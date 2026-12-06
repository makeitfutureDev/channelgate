// Older gateway tool names and the gate decisions they carry.
//
// When tools are merged, an older name stays callable for one release through the alias table
// (src/mcp/tool-names.ts): a saved approval card, a skill or a guide override can still name it.
// What this file holds the change to:
//   1. the gate decides every sample call of test/fixtures/gate-decisions-base.json exactly as it
//      did when the base was frozen — through the alias table when the tool was renamed since —
//      except the reviewed changes named below, and the base covers every gated tool;
//   2. a call by an older name is translated, logged with ids only, and goes through the SAME
//      gate and handler as a call by the new name (an alias of a carded tool still posts the card);
//      an alias is never listed, never shadows a registered tool, and is never in the allow-list;
//   3. a saved card under an older name is applied by the tool that answers it now, on both
//      paths that apply one (server.invokeApproved and executeControlPlaneApproval);
//   4. a secret argument is never saved with a card, also when only one action of a merged tool
//      carries it;
//   5. every alias names the release it must be gone by, and the suite fails once that release
//      is reached; the manual's renamed-tools page and the server instructions follow the table.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { GATE_BASE_FILE, decisionKey, decisionNow, gateDecisions, gatedTools, readGateBase } from "./fixtures/gate-decision-matrix.ts";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, toolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { TOOL_ALIASES, __useToolAliases, compareVersions, expiredToolAliases, renamedToolsTable, replacesLine, resolveToolAlias, retiredToolMentions, toolAliasTarget } = await import("../src/mcp/tool-names.ts");
const { gatewayServerInstructions, NAMESPACE_LINE_WINDOW, RENAMED_TOOLS_NOTE, LISTED_FOR_REQUESTER, SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { CONTROL_PLANE_ACTION, SECRET_ARGS, executeControlPlaneApproval, secretArgNames, setControlPlaneInvoker, splitControlPlaneSecrets, __resetControlPlaneApprovals } = await load("../src/gateway/control-plane-approvals.js");
const { GATEWAY_TOOL_NAMES } = await load("../src/gateway/mcp-catalog.js");
const { applyGatewayGuide, resolvedGuideFiles } = await load("../src/gateway/guide.js");
const { readEvents } = await load("../src/util/logger.js");

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });

const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
const aliasEvents = () => (readEvents({ limit: 500 }) as any[]).filter((event) => event.event === "tool_alias_called");

/** Run `use` with a test alias table in force; the shipped one is restored after. */
async function withAliases<T>(table: Record<string, any>, use: () => Promise<T>): Promise<T> {
  const restore = __useToolAliases(Object.freeze(table));
  try { return await use(); } finally { restore(); }
}

// A test table: one old name per kind of target. `grant_org_skills_v0` maps its argument names onto
// an action of a tool with actions.
const TEST_ALIASES = {
  grant_org_skills_v0: { tool: "skill_grants", mapArgs: (args: any) => ({ action: "add", scope: "organization", slugs: args.skills }), removeAfter: "99.0.0" },
  restart_gateway_v0: { tool: "restart_gateway", removeAfter: "99.0.0" },
  admin_mode_v0: { tool: "change_setting", mapArgs: async (args: any, ctx: any) => ({ key: "posture.mode", value: args.on === true ? "admin" : "read", ...(ctx.slug ? {} : { missing: true }) }), removeAfter: "99.0.0" },
  broken_alias_v0: { tool: "restart_gateway", mapArgs: () => { throw new Error("cannot map this call"); }, removeAfter: "99.0.0" },
  orphan_alias_v0: { tool: "no_such_gateway_tool", removeAfter: "99.0.0" },
  // A registered name is never translated, even when a table names it.
  list_schedules: { tool: "restart_gateway", removeAfter: "99.0.0" },
};

// ── 1. The frozen gate ───────────────────────────────────────────────────────────────────────

// Reviewed decisions that changed since the base was frozen, each with why; every other row must
// be decided exactly as frozen. `set_channel_admin_mode` posted an organization admin's card for
// every call, also for one that changed nothing (off outside Admin mode, on inside it). Answered
// by `change_setting` since 0.7.3, a card is posted only when Admin mode is really entered or left;
// a call that changes nothing posts no card and is answered "Nothing changed"
// (test/settings-tool.test.ts). Who may ask, the card's tier and the precheck are unchanged.
const NO_CHANGE_NO_CARD = new Set([
  'member in a channel | set_channel_admin_mode | {"enabled":false}',
  'admin in a channel | set_channel_admin_mode | {"enabled":false}',
  'member in their own direct message | set_channel_admin_mode | {"enabled":false}',
  'admin in an Admin-mode channel | set_channel_admin_mode | {"enabled":true}',
  'member\'s scheduled run | set_channel_admin_mode | {"enabled":false}',
  'unvouched run naming a member | set_channel_admin_mode | {"enabled":false}',
]);
/** The decision a base row must get today: the frozen one, or its reviewed change. */
function expectedToday(row: ReturnType<typeof readGateBase>[number]) {
  if (!NO_CHANGE_NO_CARD.has(decisionKey(row))) return row;
  const { save: _save, ...rest } = row;
  return { ...rest, card: false };
}

test("every gate decision of the frozen base is made the same way today, but for the reviewed changes", async () => {
  if (process.env.WRITE_GATE_DECISIONS_BASE === "1") writeFileSync(GATE_BASE_FILE, `${JSON.stringify(await gateDecisions(), null, 1)}\n`);
  const base = readGateBase();
  assert.ok(base.length >= 600, `the base holds the matrix (${base.length} rows)`);
  assert.equal(new Set(base.map(decisionKey)).size, base.length, "one row per call");
  const keys = new Set(base.map(decisionKey));
  assert.deepEqual([...NO_CHANGE_NO_CARD].filter((key) => !keys.has(key)), [], "every reviewed change names a row of the base");
  const changed: string[] = [];
  for (const row of base) {
    const today = await decisionNow(row);
    const expected = expectedToday(row);
    if (JSON.stringify(today) !== JSON.stringify(expected)) changed.push(`${decisionKey(row)}\n  expected: ${JSON.stringify(expected)}\n  today:    ${JSON.stringify(today)}`);
  }
  assert.deepEqual(changed, [], "a gate decision changed");
});

test("the base samples every tool the gate holds, by its name or by an older name it answers", async () => {
  const base = readGateBase();
  const covered = new Set(base.map((row) => toolAliasTarget(row.tool) || row.tool));
  assert.deepEqual((await gatedTools()).filter((tool) => !covered.has(tool)), [], "a gated tool has no row in test/fixtures/gate-decisions-base.json");
  // While nothing is renamed, the base and the matrix are the same calls.
  if (!Object.keys(TOOL_ALIASES).length) assert.deepEqual((await gateDecisions()).map(decisionKey), base.map(decisionKey));
});

test("an old name keeps its frozen decisions when it is answered through an alias", async () => {
  const base = readGateBase();
  const row = base.find((candidate) => candidate.tool === "add_org_skills")!;
  // The base row, asked under an old name whose alias maps its arguments: the same decision.
  await withAliases({ grant_org_skills_v0: TEST_ALIASES.grant_org_skills_v0 }, async () => {
    const renamed = await decisionNow({ tool: "grant_org_skills_v0", context: row.context, args: { skills: row.args.slugs } });
    assert.deepEqual({ ...renamed, tool: row.tool, args: row.args }, row);
  });
  assert.equal(await decisionNow({ tool: "grant_org_skills_v0", context: row.context, args: {} }), null, "without the alias the old name decides nothing");
});

// ── 2. A call by an older name ───────────────────────────────────────────────────────────────

test("a call by an older name is translated, logged with ids only, and still posts the card", async () => {
  await withAliases(TEST_ALIASES, async () => {
    for (const place of places) {
      const before = aliasEvents().length;
      const approvals: any[] = [];
      const handlers = { approval: (body: any) => { approvals.push(body); return { pending: true, approvalId: `alias-${approvals.length}` }; } };
      await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client) => {
        const result = await client.callTool({ name: "grant_org_skills_v0", arguments: { skills: ["pdf", "csv"] } });
        assert.match(bodyText(result), /^⏳ `skill_grants` with action `add` is awaiting approval \(request alias-1\)\./, place.platform);
      }, { handlers });
      assert.equal(approvals.length, 1, `${place.platform}: the gate of the tool that answers posted its card`);
      assert.equal(approvals[0].toolName, "skill_grants");
      assert.equal(approvals[0].requiredTier, "admin");
      assert.deepEqual(approvals[0].durableAction.args, { action: "add", scope: "organization", slugs: ["pdf", "csv"] }, "the saved call is the new tool's, with mapped arguments");
      assert.equal(approvals[0].durableAction.tool, "skill_grants");
      const logged = aliasEvents().slice(0, aliasEvents().length - before);
      assert.equal(logged.length, 1);
      assert.deepEqual(Object.keys(logged[0]).sort(), ["alias", "author", "channel", "event", "slug", "tool", "ts", "via"], "ids only, never the arguments");
      assert.deepEqual([logged[0].alias, logged[0].tool, logged[0].via, logged[0].author, logged[0].channel], ["grant_org_skills_v0", "skill_grants", "call", LISTING_ADMIN, place.channel.channelId]);
    }
  });
});

test("an older name meets the same refusals as the new one: gate, capability and schema", async () => {
  await withAliases(TEST_ALIASES, async () => {
    const approvals: any[] = [];
    await withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER }, async (client) => {
      const refused = await client.callTool({ name: "grant_org_skills_v0", arguments: { skills: ["pdf"] } });
      assert.equal(bodyText(refused), "🚫 Only admins can run `skill_grants` with action `add`. Nothing was changed.");
      const restart = await client.callTool({ name: "restart_gateway_v0", arguments: {} });
      assert.equal(bodyText(restart), "🚫 Only admins can run `restart_gateway`. Nothing was changed.");
      // The new tool's own schema applies to the mapped arguments.
      const malformed = await client.callTool({ name: "grant_org_skills_v0", arguments: { skills: "pdf" } });
      assert.equal(malformed.isError, true);
      assert.match(bodyText(malformed), /Invalid arguments for tool skill_grants/);
    }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true }; } } });
    assert.deepEqual(approvals, [], "no card for a refused call");
    // A capability that no longer verifies is refused on the alias path too: before the old name
    // is mapped (a mapper may read the conversation) or logged.
    const before = aliasEvents().length;
    const mapped: string[] = [];
    const table = { ...TEST_ALIASES, restart_gateway_v0: { tool: "restart_gateway", mapArgs: (args: any) => { mapped.push("restart_gateway_v0"); return args; }, removeAfter: "99.0.0" } };
    await withAliases(table, () => withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
      const rejected = await client.callTool({ name: "restart_gateway_v0", arguments: {} });
      assert.match(bodyText(rejected), /^🚫 Gateway capability rejected \(expired in test\)/);
    }, { overrides: { verifyCapability: () => ({ ok: false, reason: "expired in test" }) } }));
    assert.deepEqual(mapped, [], "the mapper never ran for a run that does not verify");
    assert.equal(aliasEvents().length, before, "no alias event for a refused capability");
  });
});

test("an alias is never listed, never shadows a registered tool, and a broken one is answered in words", async () => {
  await withAliases(TEST_ALIASES, async () => {
    for (const place of places) {
      const { listed, registered } = await toolListing({ ...place.channel, authorId: LISTING_ADMIN });
      for (const alias of Object.keys(TEST_ALIASES)) {
        if (alias === "list_schedules") continue;
        assert.ok(!listed.includes(alias) && !registered.includes(alias), `${place.platform}: ${alias} is not a tool`);
      }
    }
    await withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER }, async (client) => {
      const schedules = await client.callTool({ name: "list_schedules", arguments: {} });
      assert.doesNotMatch(bodyText(schedules), /restart/i, "the registered tool answers its own name");
      const broken = await client.callTool({ name: "broken_alias_v0", arguments: {} });
      assert.equal(broken.isError, true);
      assert.equal(bodyText(broken), "Couldn't translate the older tool name `broken_alias_v0`: cannot map this call. Nothing was changed.");
      const orphan = await client.callTool({ name: "orphan_alias_v0", arguments: {} });
      assert.equal(orphan.isError, true);
      assert.match(bodyText(orphan), /Tool orphan_alias_v0 not found/, "an alias whose tool is not registered here is an unknown name");
    });
  });
});

test("the shipped alias table: every old name is unregistered, unlisted in the allow-list, and answered by a registered tool", async () => {
  const registered = new Set<string>();
  for (const place of places) {
    for (const toolset of ["", SSH_TOOLSET, AGENT_MESSAGE_TOOLSET, "memory-review"]) {
      for (const claims of [place.channel, place.dm]) {
        for (const name of (await toolListing({ ...claims, authorId: LISTING_ADMIN, toolset })).registered) registered.add(name);
      }
    }
  }
  for (const [alias, entry] of Object.entries(TOOL_ALIASES)) {
    assert.ok(!registered.has(alias), `${alias} is still registered: an alias only answers a name nothing registers`);
    assert.ok(registered.has(entry.tool), `${alias} → ${entry.tool}, which nothing registers`);
    assert.equal(toolAliasTarget(entry.tool), "", `${alias} → ${entry.tool}, itself an alias`);
    assert.ok(!GATEWAY_TOOL_NAMES.includes(alias), `${alias} is named in GATEWAY_TOOL_NAMES`);
  }
  assert.ok(Object.isFrozen(TOOL_ALIASES));
});

// ── 3. A saved card under an older name ──────────────────────────────────────────────────────

test("server.invokeApproved applies a card saved under an older name through the tool that answers it", async () => {
  await withAliases(TEST_ALIASES, async () => {
    const before = aliasEvents().length;
    await withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER }, async (_client, server) => {
      // The mapper reads the run's own context (its slug here); the settings layer then refuses
      // a turn's call that enters Admin mode without the card's click.
      const outcome = await server.invokeApproved("admin_mode_v0", { on: true });
      assert.deepEqual(outcome, { ok: false, text: "🚫 Switching a conversation into or out of Admin mode through the agent needs an organization admin's approval card. Nothing was changed." });
      await assert.rejects(server.invokeApproved("not_a_tool_or_alias", {}), /unknown gateway tool "not_a_tool_or_alias"/);
    });
    const logged = aliasEvents().slice(0, aliasEvents().length - before).find((event) => event.alias === "admin_mode_v0");
    assert.deepEqual([logged?.tool, logged?.via], ["change_setting", "approval"]);
  });
});

test("executeControlPlaneApproval translates an older name, with the saved call's context, before invoking", async () => {
  const place = places[0];
  const calls: any[] = [];
  setControlPlaneInvoker(async (call: any) => { calls.push(call); return { ok: true, text: "Applied in test." }; });
  try {
    await withAliases(TEST_ALIASES, async () => {
      const action = { kind: CONTROL_PLANE_ACTION, tool: "admin_mode_v0", args: { on: true }, tier: "admin", channelId: place.channel.channelId, slug: place.channel.slug, authorId: LISTING_ADMIN, threadKey: place.channel.threadKey };
      const done = await executeControlPlaneApproval({ id: "alias-saved-1", status: "executing", channelId: action.channelId, slug: action.slug, authorId: action.authorId, decidedBy: "admin UI", action });
      assert.deepEqual(done, { ok: true, completed: true, label: "change_setting", message: "Applied in test." });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].tool, "change_setting");
      assert.deepEqual(calls[0].args, { key: "posture.mode", value: "admin" }, "mapped with the saved call's own slug");
      // The old name is on the record as still in use, ids only, as for a call by it.
      const logged = aliasEvents().find((event) => event.alias === "admin_mode_v0" && event.slug === place.channel.slug && event.via === "approval" && event.author === LISTING_ADMIN);
      assert.deepEqual([logged?.tool, logged?.channel], ["change_setting", place.channel.channelId]);
      assert.deepEqual(Object.keys(logged).sort(), ["alias", "author", "channel", "event", "slug", "tool", "ts", "via"], "ids only, never the arguments");
      const events = aliasEvents().length;
      // A name that is not an alias is invoked as saved.
      await executeControlPlaneApproval({ id: "alias-saved-2", status: "executing", channelId: action.channelId, slug: action.slug, authorId: action.authorId, decidedBy: "admin UI", action: { ...action, tool: "skill_grants", args: { action: "add", scope: "organization", slugs: ["pdf"] } } });
      assert.deepEqual([calls[1].tool, calls[1].args], ["skill_grants", { action: "add", scope: "organization", slugs: ["pdf"] }]);
      assert.equal(aliasEvents().length, events, "a current name is not logged as an alias");
    });
  } finally {
    __resetControlPlaneApprovals();
  }
});

// ── 4. Secrets never ride a saved card ───────────────────────────────────────────────────────

test("a secret argument is split off the saved card, also when only one action of a merged tool carries it", () => {
  assert.deepEqual(SECRET_ARGS.add_skill_source, ["token"], "the skill source token keeps its entry");
  const saved = splitControlPlaneSecrets({ kind: CONTROL_PLANE_ACTION, tool: "add_skill_source", args: { kind: "git", url: "https://example.com/x.git", token: "ghp_example" } });
  assert.deepEqual(saved.action.args, { kind: "git", url: "https://example.com/x.git" });
  assert.deepEqual(saved.secrets, { token: "ghp_example" });
  assert.ok(!JSON.stringify(saved.action).includes("ghp_example"));
  // A merged tool declares its secret per action: a function of the call's arguments. The shipped
  // skill_sources entry and a table of the same shape answer alike.
  assert.deepEqual([secretArgNames("skill_sources", { action: "add" }), secretArgNames("skill_sources", { action: "set" })], [["token"], []]);
  const table = { skill_sources: (args: any) => (args.action === "add" ? ["token"] : []) };
  const add = splitControlPlaneSecrets({ tool: "skill_sources", args: { action: "add", url: "u", token: "ghp_example" } }, table);
  assert.deepEqual([add.action.args, add.action.secretArgNames, add.secrets], [{ action: "add", url: "u" }, ["token"], { token: "ghp_example" }]);
  assert.ok(!JSON.stringify(add.action).includes("ghp_example"));
  const set = splitControlPlaneSecrets({ tool: "skill_sources", args: { action: "set", id: 1, token: "not-a-secret-here" } }, table);
  assert.deepEqual([set.action.args, set.secrets], [{ action: "set", id: 1, token: "not-a-secret-here" }, null]);
  assert.deepEqual(secretArgNames("skill_sources", { action: "add" }, table), ["token"]);
  assert.deepEqual(secretArgNames("nothing_here", {}, table), []);
  assert.deepEqual(secretArgNames("constructor", {}), [], "only own entries");
});

test("a saved skill_sources add card carries no token through the real gate, by its name or the old one", async () => {
  const approvals: any[] = [];
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
    const byName = await client.callTool({ name: "skill_sources", arguments: { action: "add", kind: "git", url: "https://github.com/example/skills.git", token: "ghp_example_token" } });
    assert.match(bodyText(byName), /^⏳ `skill_sources` with action `add` is awaiting approval/);
    const byOldName = await client.callTool({ name: "add_skill_source", arguments: { kind: "git", url: "https://github.com/example/skills.git", token: "ghp_example_token" } });
    assert.match(bodyText(byOldName), /^⏳ `skill_sources` with action `add` is awaiting approval/);
  }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true, approvalId: `src-${approvals.length}` }; } } });
  assert.equal(approvals.length, 2);
  for (const approval of approvals) {
    assert.deepEqual([approval.toolName, approval.requiredTier, approval.durableAction.tool], ["skill_sources", "admin", "skill_sources"]);
    // What the daemon stores: the action after the split (src/gateway/approvals.ts).
    const stored = splitControlPlaneSecrets(approval.durableAction).action;
    assert.ok(!JSON.stringify(stored).includes("ghp_example_token"), "the token is never in the saved row");
    assert.ok(!JSON.stringify(approval.toolInput).includes("ghp_example_token"), "nor on the card");
    assert.deepEqual(stored.secretArgNames, ["token"]);
    assert.deepEqual(stored.args, { action: "add", kind: "git", url: "https://github.com/example/skills.git" });
  }
});

// ── 5. The table's lifetime, the manual and the instructions ─────────────────────────────────

test("every alias names the release it must be gone by, and none outlives it", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const [alias, entry] of Object.entries(TOOL_ALIASES)) {
    assert.match(String(entry.removeAfter || ""), /^\d+\.\d+\.\d+$/, `${alias}: removeAfter`);
  }
  assert.deepEqual(expiredToolAliases(version, TOOL_ALIASES), [], `package.json is at ${version}: remove these aliases (and their manual rows)`);
  // The rule itself, on a table of its own.
  const table = { a: { tool: "x", removeAfter: "0.7.4" }, b: { tool: "x", removeAfter: "0.8.0" }, c: { tool: "x", removeAfter: "" } } as any;
  assert.deepEqual(expiredToolAliases("0.7.3", table), ["c"], "an alias without a release has already expired");
  assert.deepEqual(expiredToolAliases("0.7.4", table), ["a", "c"]);
  assert.deepEqual(expiredToolAliases("0.10.0", table), ["a", "b", "c"]);
  assert.equal(compareVersions("0.7.10", "0.7.9"), 1);
  assert.equal(compareVersions("0.7.3-beta.1", "0.7.3"), 0);
  assert.equal(compareVersions("1.0", "1.0.0"), 0);
});

test("the helpers: resolution, mentions, the Replaces line and the manual's table", async () => {
  const table = Object.freeze({ old_tool: { tool: "new_tool", mapArgs: (args: any) => ({ action: "add", ...args }), removeAfter: "0.7.4" }, plain_old: { tool: "new_tool", removeAfter: "0.7.4" } });
  assert.deepEqual(await resolveToolAlias("old_tool", { name: "x" }, {}, table), { alias: "old_tool", tool: "new_tool", args: { action: "add", name: "x" } });
  assert.deepEqual(await resolveToolAlias("plain_old", undefined, {}, table), { alias: "plain_old", tool: "new_tool", args: {} });
  assert.equal(await resolveToolAlias("new_tool", {}, {}, table), null);
  assert.equal(await resolveToolAlias("toString", {}, {}, table), null, "only own entries");
  assert.deepEqual(retiredToolMentions("Call `old_tool`, not old_tool_extra or my_old_tool; plain_old too.", table), ["old_tool", "plain_old"]);
  assert.equal(replacesLine(["a_b", "c_d"]), "Replaces: a_b, c_d");
  assert.equal(replacesLine([]), "");
  assert.equal(renamedToolsTable(table), "| Older name | Use now |\n| --- | --- |\n| `old_tool` | `new_tool` |\n| `plain_old` | `new_tool` |");
  assert.equal(renamedToolsTable(Object.freeze({})), "");
});

test("the renamed-tools page ships only while an older name is answered, with the table filled in", async () => {
  const root = tempDir("cg-renamed-tools-");
  let seq = 0;
  const materialize = async (platform: string) => {
    const cwd = path.join(root, `${platform}-${seq += 1}`);
    await mkdir(cwd, { recursive: true });
    await applyGatewayGuide(cwd, { platform });
    return path.join(cwd, ".claude", "skills", "gateway-usage", "references", "renamed-tools.md");
  };
  try {
    for (const place of places) {
      assert.equal((await resolvedGuideFiles(place.platform)).has("references/renamed-tools.md"), Object.keys(TOOL_ALIASES).length > 0, place.platform);
    }
    await withAliases({ grant_org_skills_v0: TEST_ALIASES.grant_org_skills_v0 }, async () => {
      for (const place of places) {
        assert.ok((await resolvedGuideFiles(place.platform)).has("references/renamed-tools.md"), place.platform);
        const pagePath = await materialize(place.platform);
        const page = readFileSync(pagePath, "utf8");
        assert.match(page, /\| `grant_org_skills_v0` \| `skill_grants` \|/);
        assert.doesNotMatch(page, /\{\{RENAMED_TOOLS\}\}/);
        // The manual's capability map leads to the page.
        const index = readFileSync(path.join(path.dirname(path.dirname(pagePath)), "SKILL.md"), "utf8");
        assert.match(index, /^\| A skill, a rule or a note names a gateway tool that is not in your list \| `references\/renamed-tools\.md` \|/m, place.platform);
      }
    });
    await withAliases({}, async () => {
      for (const place of places) {
        assert.equal((await resolvedGuideFiles(place.platform)).has("references/renamed-tools.md"), false, `${place.platform}: dropped while nothing was renamed`);
        // …and its row in the capability map goes with it.
        const index = readFileSync(path.join(path.dirname(path.dirname(await materialize(place.platform))), "SKILL.md"), "utf8");
        assert.doesNotMatch(index, /renamed-tools/, place.platform);
      }
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the server instructions end with the renamed-tools note only while an older name is answered", async () => {
  const toolsets = ["full", SSH_TOOLSET, AGENT_MESSAGE_TOOLSET, "memory-review"];
  const without = await withAliases({}, async () => toolsets.map((toolset) => gatewayServerInstructions({ toolset, progressReport: true }) as string));
  for (const text of without) assert.ok(!text.includes(RENAMED_TOOLS_NOTE));
  await withAliases({ grant_org_skills_v0: TEST_ALIASES.grant_org_skills_v0 }, async () => {
    toolsets.forEach((toolset, index) => {
      const text = gatewayServerInstructions({ toolset, progressReport: true }) as string;
      assert.ok(text.endsWith(` ${RENAMED_TOOLS_NOTE}`), `${toolset}: the note is last`);
      assert.equal(text, `${without[index]} ${RENAMED_TOOLS_NOTE}`, `${toolset}: nothing before it moved`);
    });
    const full = gatewayServerInstructions({ toolset: "full", progressReport: true }) as string;
    const first = LISTED_FOR_REQUESTER.slice(0, LISTED_FOR_REQUESTER.indexOf(".") + 1);
    assert.ok(full.indexOf(first) + first.length <= NAMESPACE_LINE_WINDOW, "the critical clauses still end inside the namespace-line window");
    assert.ok(full.indexOf("search this namespace by name") < NAMESPACE_LINE_WINDOW);
  });
  assert.equal(RENAMED_TOOLS_NOTE, "Older tool names were merged in 0.7.3: each tool's description lists the names it replaces.");
});
