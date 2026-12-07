// Older gateway tool names and the gate decisions they carry.
//
// When tools are merged, the older names are retired (src/mcp/tool-names.ts): never registered,
// never listed, and never executed, translated or mapped on any path that runs a call. A call by
// one is refused with the tool, action and fields to use now, so the agent learns the new name
// (owner, 2026-12-06). What this file holds the change to:
//   1. the gate decides every sample call of test/fixtures/gate-decisions-base.json exactly as it
//      did when the base was frozen — through the call a retired name stands for
//      (test/fixtures/retired-calls.ts) when the tool was renamed since — except the reviewed
//      changes named below, and the base covers every gated tool. NO_CHANGE_NO_CARD and
//      ONLY_FROM_A_PERSONS_TURN are the ONLY places a reviewed difference is declared; the base is
//      never regenerated for a rename;
//   2. a call by a retired name, on every chat system, is answered with an error naming the new
//      call, logged with ids only, and reaches no handler, no gate and no card; the answer never
//      repeats a value the caller gave;
//   3. a saved card under a retired name is never applied, on both paths that apply one
//      (server.invokeApproved and executeControlPlaneApproval);
//   4. a secret argument is never saved with a card, also when only one action of a merged tool
//      carries it;
//   5. every retired name points at a registered tool and routing fields it takes; the manual's
//      renamed-tools page and the server instructions follow the table.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { GATE_BASE_FILE, decisionKey, decisionNow, gateDecisions, gatedTools, readGateBase } from "./fixtures/gate-decision-matrix.ts";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, toolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";
import { RETIRED_CALL_OVERRIDES } from "./fixtures/retired-calls.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { RETIRED_IN_073, RETIRED_TOOLS, __useRetiredTools, renamedToolsTable, replacementOf, retiredCall, retiredMentionsWarning, retiredTool, retiredToolAnswer, retiredToolMentions } = await import("../src/mcp/tool-names.ts");
const { gatewayServerInstructions, NAMESPACE_LINE_WINDOW, RENAMED_TOOLS_NOTE, LISTED_FOR_REQUESTER, SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { CONTROL_PLANE_ACTION, SECRET_ARGS, executeControlPlaneApproval, secretArgNames, setControlPlaneInvoker, splitControlPlaneSecrets, __resetControlPlaneApprovals } = await load("../src/gateway/control-plane-approvals.js");
const { GATEWAY_TOOL_NAMES } = await load("../src/gateway/mcp-catalog.js");
const { applyGatewayGuide, resolvedGuideFiles } = await load("../src/gateway/guide.js");
const { readEvents } = await load("../src/util/logger.js");
const { SETTINGS } = await load("../src/gateway/settings/registry.ts");

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });

const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
const retiredEvents = () => (readEvents({ limit: 2000 }) as any[]).filter((event) => event.event === "retired_tool_called");

/** Run `use` with a test retired-name table in force; the shipped one is restored after. */
async function withRetired<T>(table: Record<string, any>, use: () => Promise<T>): Promise<T> {
  const restore = __useRetiredTools(Object.freeze(table));
  try { return await use(); } finally { restore(); }
}

// A test table: an old name whose argument names differ from the new tool's.
const TEST_RETIRED = {
  grant_org_skills_v0: { tool: "skill_grants", route: { action: "add", scope: "organization" }, rename: { skills: "slugs" }, retiredIn: "0.7.3" },
};

// Arguments holding a sentinel in every field a retired call may carry: renamed and dropped fields,
// routing fields an old call might try to choose, and free text. No answer may repeat one.
const SENTINEL = "SENTINEL-7c1f";
function sentinelArgs(entry: any): Record<string, unknown> {
  const fields = ["action", "type", "scope", "key", "value", "slugs", "slug", "name", "text", "prompt", "path", "url", "id", "thread", "limit",
    ...Object.keys(entry.rename || {}), ...(entry.drop || [])];
  return Object.fromEntries(fields.map((field) => [field, `${SENTINEL}-${field}`]));
}

// ── 1. The frozen gate ───────────────────────────────────────────────────────────────────────

// Reviewed decisions that changed since the base was frozen, each with why; every other row must
// be decided exactly as frozen. This is the ONLY place a later change may declare such a
// difference; the base is never regenerated for a rename.
// `set_channel_admin_mode` posted an organization admin's card for every call, also for one that
// changed nothing (off outside Admin mode, on inside it). Its call is `change_setting` since
// 0.7.3: a card is posted only when Admin mode is really entered or left; a call that changes
// nothing posts no card and is answered "Nothing changed" (test/settings-tool.test.ts). Who may
// ask, the card's tier and the precheck are unchanged.
const NO_CHANGE_NO_CARD = new Set([
  'member in a channel | set_channel_admin_mode | {"enabled":false}',
  'admin in a channel | set_channel_admin_mode | {"enabled":false}',
  'member in their own direct message | set_channel_admin_mode | {"enabled":false}',
  'admin in an Admin-mode channel | set_channel_admin_mode | {"enabled":true}',
  'member\'s scheduled run | set_channel_admin_mode | {"enabled":false}',
  'unvouched run naming a member | set_channel_admin_mode | {"enabled":false}',
]);
// The work folder, additional folder, Drive folder, VPN and agent profile tools changed a
// conversation's settings from any run. Their call is `change_setting` since 0.7.3, whose gate
// refuses every conversation setting before any card unless a person started the turn and is
// watching it: conversation settings change only from a turn a person started. Who may ask, the
// card's tier and whether a card would be posted are unchanged.
const ONLY_FROM_A_PERSONS_TURN = new Set([
  'member\'s scheduled run | add_channel_folder | {"path":"/srv/shared","mode":"ro"}',
  'member\'s scheduled run | add_channel_folder | {"path":"/srv/shared","mode":"rw"}',
  'member\'s scheduled run | add_channel_folder | {"path":"/srv/shared"}',
  'member\'s scheduled run | clear_channel_drive_folder | {}',
  'member\'s scheduled run | clear_channel_workdir | {}',
  'member\'s scheduled run | remove_channel_folder | {"path":"/srv/shared"}',
  'member\'s scheduled run | set_channel_agent_profile | {"description":"Answers billing questions."}',
  'member\'s scheduled run | set_channel_drive_folder | {"folder":"https://drive.google.com/drive/folders/abc"}',
  'member\'s scheduled run | set_channel_vpn | {"enabled":true}',
  'member\'s scheduled run | set_channel_vpn | {"enabled":false}',
  'member\'s scheduled run | set_channel_workdir | {"path":"/srv/project"}',
]);
const STARTED_BY_A_PERSON = "Settings can be changed only from a turn a person started and is watching, not from scheduled or background work.";
/** The decision a base row must get today: the frozen one, or its reviewed change. */
function expectedToday(row: ReturnType<typeof readGateBase>[number]) {
  if (ONLY_FROM_A_PERSONS_TURN.has(decisionKey(row))) return { ...row, precheck: STARTED_BY_A_PERSON };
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
  assert.deepEqual([...NO_CHANGE_NO_CARD, ...ONLY_FROM_A_PERSONS_TURN].filter((key) => !keys.has(key)), [], "every reviewed change names a row of the base");
  const changed: string[] = [];
  for (const row of base) {
    const today = await decisionNow(row);
    const expected = expectedToday(row);
    if (JSON.stringify(today) !== JSON.stringify(expected)) changed.push(`${decisionKey(row)}\n  expected: ${JSON.stringify(expected)}\n  today:    ${JSON.stringify(today)}`);
  }
  assert.deepEqual(changed, [], "a gate decision changed");
});

test("the base samples every tool the gate holds, by its name or by a retired name that became it", async () => {
  const base = readGateBase();
  const covered = new Set(base.map((row) => retiredTool(row.tool)?.tool || row.tool));
  assert.deepEqual((await gatedTools()).filter((tool) => !covered.has(tool)), [], "a gated tool has no row in test/fixtures/gate-decisions-base.json");
  // The fixture's overrides name retired names only, each the old mapper that read the conversation.
  for (const name of RETIRED_CALL_OVERRIDES) assert.ok(retiredTool(name), `${name}: an override for a name that is not retired`);
});

test("a retired name keeps its frozen decisions through the call it stands for", async () => {
  const base = readGateBase();
  const row = base.find((candidate) => candidate.tool === "add_org_skills")!;
  await withRetired(TEST_RETIRED, async () => {
    const renamed = await decisionNow({ tool: "grant_org_skills_v0", context: row.context, args: { skills: row.args.slugs } });
    assert.deepEqual({ ...renamed, tool: row.tool, args: row.args }, row);
  });
  await withRetired({}, async () => {
    assert.equal(await decisionNow({ tool: "grant_org_skills_v0", context: row.context, args: {} }), null, "a name that is not retired decides nothing");
  });
});

// ── 2. A call by a retired name ──────────────────────────────────────────────────────────────

test("a call by each retired name, on every chat system, is refused with the new call, logged with ids only, and reaches nothing", async () => {
  for (const place of places) {
    const daemonCalls: string[] = [];
    const record = (kind: string) => (body: any) => { daemonCalls.push(kind); return { pending: true, approvalId: "never", body }; };
    const handlers = Object.fromEntries(["approval", "question", "secret", "skills", "schedule", "settings"].map((kind) => [kind, record(kind)]));
    const before = retiredEvents().length;
    await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client, server) => {
      for (const [name, entry] of Object.entries(RETIRED_TOOLS) as [string, any][]) {
        const args = { ...sentinelArgs(entry), enabled: true };
        const result = await client.callTool({ name, arguments: args });
        const offered = server.toolAudiences.has(entry.tool);
        assert.equal(result.isError, true, `${place.platform}: ${name}`);
        assert.equal(bodyText(result), retiredToolAnswer(name, { offered, args }), `${place.platform}: ${name} is answered with the retired-name error and nothing else`);
        assert.ok(bodyText(result).startsWith(`\`${name}\` is not a gateway tool any more (renamed in 0.7.3); nothing was run.`), `${place.platform}: ${name}`);
        if (offered) {
          assert.match(bodyText(result), new RegExp(`Call \`${entry.tool}\``), `${place.platform}: ${name} names its tool`);
          const route = retiredCall(name, { enabled: true })!.args;
          if (typeof route.action === "string") assert.ok(bodyText(result).includes(`action \`${route.action}\``), `${place.platform}: ${name} names its action`);
        }
        assert.ok(!bodyText(result).includes(SENTINEL), `${place.platform}: ${name} repeats a caller value`);
      }
    }, { handlers });
    assert.deepEqual(daemonCalls, [], `${place.platform}: a retired name reached the daemon (a card, a question, a write)`);
    const logged = retiredEvents().slice(0, retiredEvents().length - before);
    assert.equal(logged.length, Object.keys(RETIRED_TOOLS).length, `${place.platform}: one event per call`);
    for (const event of logged) {
      assert.deepEqual(Object.keys(event).sort(), ["author", "channel", "event", "name", "slug", "tool", "ts", "via"], "ids only, never the arguments");
      assert.deepEqual([event.author, event.channel, event.via, event.tool], [LISTING_ADMIN, place.channel.channelId, "call", (RETIRED_TOOLS as any)[event.name].tool]);
      assert.ok(!JSON.stringify(event).includes(SENTINEL));
    }
  }
});

test("a carded retired name posts no card, and a member's call gets the same guidance as an admin's", async () => {
  const approvals: any[] = [];
  for (const place of places) {
    for (const authorId of [LISTING_ADMIN, LISTING_MEMBER]) {
      await withGatewayClient({ ...place.channel, authorId }, async (client) => {
        for (const [name, args] of [["add_org_skills", { slugs: ["pdf"] }], ["set_channel_admin_mode", { enabled: true }], ["allow_secret_host", { scope: "conversation", name: "STRIPE_KEY", host: "api.stripe.com" }]] as const) {
          const result = await client.callTool({ name, arguments: args });
          assert.equal(result.isError, true);
          assert.equal(bodyText(result), retiredToolAnswer(name, { args }), `${place.platform}: ${name}`);
        }
      }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true }; } } });
    }
  }
  assert.deepEqual(approvals, [], "no card for a retired name");
  assert.equal(retiredToolAnswer("add_org_skills"), "`add_org_skills` is not a gateway tool any more (renamed in 0.7.3); nothing was run. "
    + "Call `skill_grants` with action `add`, scope `organization`. Keep your other arguments.");
  assert.equal(retiredToolAnswer("set_channel_admin_mode", { args: { enabled: true } }), "`set_channel_admin_mode` is not a gateway tool any more (renamed in 0.7.3); nothing was run. "
    + "Call `change_setting` with key `posture.mode`, value `admin`. Leave out `enabled`. Pass value `admin` to enter Admin mode; `worker` or `read` to leave it. Keep your other arguments.");
  assert.equal(retiredToolAnswer("set_channel_network", { args: { enabled: false } }), "`set_channel_network` is not a gateway tool any more (renamed in 0.7.3); nothing was run. "
    + "Call `change_setting` with key `posture.network`, value `off`. Leave out `enabled`. Keep your other arguments.");
  assert.equal(retiredToolAnswer("allow_secret_host"), "`allow_secret_host` is not a gateway tool any more (renamed in 0.7.3); nothing was run. "
    + "Call `change_credential` with type `secret`. Pass `host` as `allow_host`. Leave out `mode`. Keep your other arguments.");
  assert.equal(retiredToolAnswer("clear_my_composio_token"), "`clear_my_composio_token` is not a gateway tool any more (renamed in 0.7.3); nothing was run. "
    + "Call `change_setting` with key `personal.composioToken`, an empty `value`. Keep your other arguments.");
  assert.equal(retiredToolAnswer("list_skills", { offered: false }), "`list_skills` is not a gateway tool any more (renamed in 0.7.3); nothing was run. It was renamed to `skill_catalog`, which this session does not offer.");
  assert.equal(retiredToolAnswer("not_retired"), "");
});

test("a rejected capability gets the capability text, before anything is logged", async () => {
  const before = retiredEvents().length;
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
    const rejected = await client.callTool({ name: "add_org_skills", arguments: { slugs: ["pdf"] } });
    assert.equal(bodyText(rejected), "🚫 Gateway capability rejected (expired in test). Start a fresh run and try again.");
  }, { overrides: { verifyCapability: () => ({ ok: false, reason: "expired in test" }) } });
  assert.equal(retiredEvents().length, before, "no event for a refused capability");
});

test("a session that does not offer the new tool says so; a registered name and an unknown name answer as before", async () => {
  for (const toolset of [SSH_TOOLSET, AGENT_MESSAGE_TOOLSET, "memory-review"]) {
    await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN, toolset }, async (client, server) => {
      const missing = (Object.entries(RETIRED_TOOLS) as [string, any][]).find(([, entry]) => !server.toolAudiences.has(entry.tool));
      assert.ok(missing, `${toolset}: some retired name's tool is not offered here`);
      const result = await client.callTool({ name: missing![0], arguments: {} });
      assert.equal(result.isError, true);
      assert.equal(bodyText(result), `\`${missing![0]}\` is not a gateway tool any more (renamed in 0.7.3); nothing was run. It was renamed to \`${missing![1].tool}\`, which this session does not offer.`);
    });
  }
  // A registered name is never answered as retired, even when a table names it.
  await withRetired({ channel_connections: { tool: "restart_gateway", retiredIn: "0.7.3" } }, () => withGatewayClient({ ...places[0].channel, authorId: LISTING_MEMBER }, async (client) => {
    const mcps = await client.callTool({ name: "channel_connections", arguments: { action: "list" } });
    assert.doesNotMatch(bodyText(mcps), /restart|not a gateway tool/i, "the registered tool answers its own name");
    const unknown = await client.callTool({ name: "no_such_gateway_tool", arguments: {} });
    assert.equal(unknown.isError, true);
    assert.match(bodyText(unknown), /Tool no_such_gateway_tool not found/, "an unknown name keeps the SDK's own answer");
  }));
});

test("the shipped table: every retired name is unregistered, absent from the allow-list, and points at a registered tool and routing it takes", async () => {
  const registered = new Set<string>();
  const schemas = new Map<string, any>();
  for (const place of places) {
    for (const toolset of ["", SSH_TOOLSET, AGENT_MESSAGE_TOOLSET, "memory-review"]) {
      for (const claims of [place.channel, place.dm]) {
        for (const name of (await toolListing({ ...claims, authorId: LISTING_ADMIN, toolset })).registered) registered.add(name);
      }
    }
    await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client) => {
      for (const tool of (await client.listTools()).tools) if (!schemas.has(tool.name)) schemas.set(tool.name, tool.inputSchema);
    });
  }
  assert.equal(Object.keys(RETIRED_TOOLS).length, 111, "the names merged in 0.7.3 so far");
  for (const [name, entry] of Object.entries(RETIRED_TOOLS) as [string, any][]) {
    assert.ok(!registered.has(name), `${name} is still registered: a retired name is one nothing registers`);
    assert.ok(registered.has(entry.tool), `${name} → ${entry.tool}, which nothing registers`);
    assert.equal(retiredTool(entry.tool), null, `${name} → ${entry.tool}, itself retired`);
    assert.ok(!GATEWAY_TOOL_NAMES.includes(name), `${name} is named in GATEWAY_TOOL_NAMES`);
    assert.equal(entry.retiredIn, RETIRED_IN_073, name);
    assert.ok(Object.isFrozen(entry), name);
    // The routing an old call is given, for every argument shape a route reads.
    const schema = schemas.get(entry.tool);
    assert.ok(schema, `${name} → ${entry.tool}: its schema is listed to an admin`);
    for (const args of [{}, { enabled: true }, { enabled: false }]) {
      const route = retiredCall(name, args)!.args;
      for (const field of ["action", "type", "scope"]) {
        if (route[field] === undefined) continue;
        assert.ok(schema.properties?.[field]?.enum?.includes(route[field]), `${name}: ${field} ${route[field]} is not in ${entry.tool}'s enum`);
      }
      if (route.key !== undefined) {
        assert.ok(schema.properties?.key, `${name}: ${entry.tool} takes no key`);
        assert.ok(SETTINGS.get(route.key), `${name}: ${route.key} is no setting`);
      }
    }
    for (const to of Object.values(entry.rename || {}) as string[]) assert.ok(schema.properties?.[to], `${name}: ${entry.tool} has no field ${to}`);
  }
  assert.ok(Object.isFrozen(RETIRED_TOOLS));
  assert.deepEqual(Object.entries(RETIRED_TOOLS).filter(([, entry]: [string, any]) => entry.savedCard === "close").map(([name]) => name), ["set_channel_admin_mode", "set_channel_bash"]);
});

test("no answer repeats a value the caller gave: every entry, fuzzed", () => {
  for (const [name, entry] of Object.entries(RETIRED_TOOLS) as [string, any][]) {
    for (const enabled of [true, false, `${SENTINEL}-enabled`, undefined]) {
      for (const offered of [true, false]) {
        const answer = retiredToolAnswer(name, { offered, args: { ...sentinelArgs(entry), enabled } });
        assert.ok(answer.startsWith(`\`${name}\``), name);
        assert.ok(!answer.includes(SENTINEL), `${name}: ${answer}`);
      }
    }
    // The routing fields come last: an old call never chooses another action, type, scope or key.
    const call = retiredCall(name, sentinelArgs(entry))!;
    const fixed = retiredCall(name, {})!.args;
    for (const field of ["action", "type", "scope", "key"]) {
      if (fixed[field] !== undefined) assert.equal(call.args[field], fixed[field], `${name}: ${field}`);
    }
  }
});

test("no source file still logs or reads the old alias event", () => {
  const offenders: string[] = [];
  for (const file of readdirSync(path.join(REPO, "src"), { recursive: true }) as string[]) {
    if (!/\.(?:js|ts|mjs)$/.test(file)) continue;
    if (readFileSync(path.join(REPO, "src", file), "utf8").includes("tool_alias_called")) offenders.push(`src/${file}`);
  }
  assert.deepEqual(offenders, []);
});

// ── 3. A saved card under a retired name ─────────────────────────────────────────────────────

test("server.invokeApproved never applies a retired name", async () => {
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (_client, server) => {
    await assert.rejects(server.invokeApproved("add_org_skills", { slugs: ["pdf"] }), /unknown gateway tool "add_org_skills"/);
    await assert.rejects(server.invokeApproved("set_channel_admin_mode", { enabled: true }), /unknown gateway tool "set_channel_admin_mode"/);
    await assert.rejects(server.invokeApproved("not_a_tool", {}), /unknown gateway tool "not_a_tool"/);
  });
});

test("executeControlPlaneApproval refuses a row saved under a retired name and runs nothing", async () => {
  const place = places[0];
  const calls: any[] = [];
  setControlPlaneInvoker(async (call: any) => { calls.push(call); return { ok: true, text: "Applied in test." }; });
  try {
    const action = { kind: CONTROL_PLANE_ACTION, tool: "set_channel_admin_mode", args: { enabled: true }, tier: "admin", channelId: place.channel.channelId, slug: place.channel.slug, authorId: LISTING_ADMIN, threadKey: place.channel.threadKey };
    const before = retiredEvents().length;
    for (const [tool, args, now] of [["set_channel_admin_mode", { enabled: true }, "change_setting"], ["add_org_skills", { slugs: ["pdf"] }, "skill_grants"], ["add_skill_source", { kind: "git", url: "https://example.com/x.git" }, "skill_sources"]] as const) {
      const done = await executeControlPlaneApproval({ id: `retired-saved-${tool}`, status: "executing", channelId: action.channelId, slug: action.slug, authorId: action.authorId, decidedBy: "admin UI", action: { ...action, tool, args } });
      assert.deepEqual(done, { ok: false, error: `This request was saved under \`${tool}\`, which became \`${now}\` in 0.7.3, and is no longer applied under the old name. Ask again; nothing was changed.` });
    }
    assert.deepEqual(calls, [], "nothing was invoked");
    assert.equal(retiredEvents().length, before, "a refused card is not a call");
    // A current name is invoked as saved.
    const done = await executeControlPlaneApproval({ id: "retired-saved-current", status: "executing", channelId: action.channelId, slug: action.slug, authorId: action.authorId, decidedBy: "admin UI", action: { ...action, tool: "skill_grants", args: { action: "add", scope: "organization", slugs: ["pdf"] } } });
    assert.deepEqual(done, { ok: true, completed: true, label: "skill_grants", message: "Applied in test." });
    const [invoked] = calls as { tool: string; args: unknown }[];
    assert.deepEqual([invoked.tool, invoked.args], ["skill_grants", { action: "add", scope: "organization", slugs: ["pdf"] }]);
  } finally {
    __resetControlPlaneApprovals();
  }
});

// ── 4. Secrets never ride a saved card ───────────────────────────────────────────────────────

test("a secret argument is split off the saved card, also when only one action of a merged tool carries it", () => {
  assert.equal(Object.hasOwn(SECRET_ARGS, "add_skill_source"), false, "no card is saved under a retired name any more");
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

test("a saved skill_sources add card carries no token through the real gate; the old name saves nothing", async () => {
  const approvals: any[] = [];
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client) => {
    const byName = await client.callTool({ name: "skill_sources", arguments: { action: "add", kind: "git", url: "https://github.com/example/skills.git", token: "ghp_example_token" } });
    assert.match(bodyText(byName), /^⏳ `skill_sources` with action `add` is awaiting approval/);
    const byOldName = await client.callTool({ name: "add_skill_source", arguments: { kind: "git", url: "https://github.com/example/skills.git", token: "ghp_example_token" } });
    assert.equal(byOldName.isError, true);
    assert.ok(!bodyText(byOldName).includes("ghp_example_token"), "the refusal never repeats the token");
    assert.match(bodyText(byOldName), /Call `skill_sources` with action `add`/);
  }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true, approvalId: `src-${approvals.length}` }; } } });
  assert.equal(approvals.length, 1, "only the call by the new name posted a card");
  const [approval] = approvals;
  assert.deepEqual([approval.toolName, approval.requiredTier, approval.durableAction.tool], ["skill_sources", "admin", "skill_sources"]);
  const stored = splitControlPlaneSecrets(approval.durableAction).action;
  assert.ok(!JSON.stringify(stored).includes("ghp_example_token"), "the token is never in the saved row");
  assert.ok(!JSON.stringify(approval.toolInput).includes("ghp_example_token"), "nor on the card");
  assert.deepEqual(stored.secretArgNames, ["token"]);
  assert.deepEqual(stored.args, { action: "add", kind: "git", url: "https://github.com/example/skills.git" });
});

// ── 5. The helpers, the manual and the instructions ──────────────────────────────────────────

test("the helpers: the call, mentions, the replacement, the warning and the manual's table", () => {
  const table = Object.freeze({
    old_tool: { tool: "new_tool", route: { action: "add" }, retiredIn: "0.7.3" },
    plain_old: { tool: "new_tool", retiredIn: "0.7.3" },
    switch_old: { tool: "new_tool", route: (args: any) => ({ key: "a.b", ...(args.enabled === true ? { value: "on" } : {}) }), rename: { from: "to" }, drop: ["enabled", "stale"], retiredIn: "0.7.3" },
  });
  assert.deepEqual(retiredCall("old_tool", { name: "x", action: "remove" }, table), { tool: "new_tool", args: { name: "x", action: "add" } }, "the route wins");
  assert.deepEqual(retiredCall("plain_old", undefined, table), { tool: "new_tool", args: {} });
  assert.deepEqual(retiredCall("switch_old", { enabled: true, from: 1, stale: 2, key: "other" }, table), { tool: "new_tool", args: { to: 1, key: "a.b", value: "on" } });
  assert.equal(retiredCall("new_tool", {}, table), null);
  assert.equal(retiredCall("toString", {}, table), null, "only own entries");
  assert.equal(retiredTool("", table), null);
  assert.equal(retiredTool(undefined, table), null);
  assert.equal(retiredToolAnswer("switch_old", { args: { enabled: true } }, table),
    "`switch_old` is not a gateway tool any more (renamed in 0.7.3); nothing was run. Call `new_tool` with key `a.b`, value `on`. Pass `from` as `to`. Leave out `enabled`, `stale`. Keep your other arguments.");
  assert.deepEqual(retiredToolMentions("Call `old_tool`, not old_tool_extra or my_old_tool; plain_old too.", table), ["old_tool", "plain_old"]);
  assert.equal(replacementOf("old_tool", table), "`new_tool` action `add`");
  assert.equal(replacementOf("plain_old", table), "`new_tool`");
  assert.equal(replacementOf("new_tool", table), "");
  assert.equal(retiredMentionsWarning(["old_tool", "plain_old", "not_retired"], "This skill", table),
    "⚠️ This skill names gateway tools that are refused since 0.7.3: `old_tool` (now `new_tool` action `add`); `plain_old` (now `new_tool`). An agent that follows it gets an error instead; update it with the new names.");
  assert.equal(retiredMentionsWarning([], "This skill", table), "");
  assert.equal(retiredMentionsWarning(["not_retired"], "This skill", table), "");
  assert.equal(renamedToolsTable(table), "| Older name | Call now |\n| --- | --- |\n| `old_tool` | `new_tool` action `add` |\n| `plain_old` | `new_tool` |\n| `switch_old` | `new_tool` key `a.b` |");
  assert.equal(renamedToolsTable(Object.freeze({})), "");
  assert.match(renamedToolsTable(), /^\| `add_org_skills` \| `skill_grants` action `add`, scope `organization` \|$/m);
});

test("the renamed-tools page ships only while a name is retired, with the table filled in", async () => {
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
      assert.equal((await resolvedGuideFiles(place.platform)).has("references/renamed-tools.md"), Object.keys(RETIRED_TOOLS).length > 0, place.platform);
    }
    await withRetired(TEST_RETIRED, async () => {
      for (const place of places) {
        assert.ok((await resolvedGuideFiles(place.platform)).has("references/renamed-tools.md"), place.platform);
        const pagePath = await materialize(place.platform);
        const page = readFileSync(pagePath, "utf8");
        assert.match(page, /\| `grant_org_skills_v0` \| `skill_grants` action `add`, scope `organization` \|/);
        assert.match(page, /no longer work: a call by one is refused/);
        assert.doesNotMatch(page, /\{\{RENAMED_TOOLS\}\}/);
        // The manual's capability map leads to the page.
        const index = readFileSync(path.join(path.dirname(path.dirname(pagePath)), "SKILL.md"), "utf8");
        assert.match(index, /^\| A skill, a rule or a note names a gateway tool that is not in your list \| `references\/renamed-tools\.md` \|/m, place.platform);
      }
    });
    await withRetired({}, async () => {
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

test("the server instructions end with the renamed-tools note only while a name is retired", async () => {
  const toolsets = ["full", SSH_TOOLSET, AGENT_MESSAGE_TOOLSET, "memory-review"];
  const without = await withRetired({}, async () => toolsets.map((toolset) => gatewayServerInstructions({ toolset, progressReport: true }) as string));
  for (const text of without) assert.ok(!text.includes(RENAMED_TOOLS_NOTE));
  await withRetired(TEST_RETIRED, async () => {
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
  assert.equal(RENAMED_TOOLS_NOTE, "Tool names changed in 0.7.3: an older name is refused; the gateway-usage manual's references/renamed-tools.md names the tool to call.");
});
