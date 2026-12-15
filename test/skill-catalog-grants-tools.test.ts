// skill_catalog and skill_grants (src/mcp/tools/skills.js): eleven skill tools merged into two
// tools with an `action` in 0.7.3. What this file holds the change to:
//   1. an organization grant decides at the gate exactly as add_org_skills / remove_org_skills did
//      (test/fixtures/gate-decisions-base.json): adding keeps its admin card, removing stays
//      automatic, and channel and personal grants post no card for anyone;
//   2. the personal scope stays the verified author's own: the HTTP run API principal is refused
//      on every chat system and nothing is written;
//   3. the actions do what the old tools did, under the new names and under the old ones (the
//      alias table, src/mcp/tool-names.ts), and a field of another action is refused in words.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { decisionNow, readGateBase, GATE_CONTEXTS, gatePlaneFor } from "./fixtures/gate-decision-matrix.ts";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { RETIRED_TOOLS, retiredCall } = await import("../src/mcp/tool-names.ts");
const { gateAuthz, gateCardTier, gateEntryFor } = await load("../src/mcp/gateway-server.js");
const { API_PRINCIPAL } = await load("../src/config/api-principal.js");
const { getUser, getChannelMeta } = await load("../src/config/store.js");
const catalog = await load("../src/gateway/skills/catalog.js");
const { readEvents } = await load("../src/util/logger.js");

let places: ListingPlace[] = [];
test.before(async () => {
  places = await seedToolListing();
  for (const slug of ["grants-pdf", "grants-brand-guide"]) {
    catalog.putSkillRevision({ files: [{ path: "SKILL.md", content: `---\nname: ${slug}\ndescription: Grant fixture ${slug}.\n---\nFollow the fixture.\n` }] });
  }
});

const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");

const OLD_NAMES: Record<string, { tool: string; args: Record<string, unknown> }> = {
  list_skills: { tool: "skill_catalog", args: { action: "list" } },
  get_skill_info: { tool: "skill_catalog", args: { action: "info" } },
  get_skill_file: { tool: "skill_catalog", args: { action: "file" } },
  skill_usage_report: { tool: "skill_catalog", args: { action: "usage" } },
  show_channel_skills: { tool: "skill_grants", args: { action: "show" } },
  add_channel_skills: { tool: "skill_grants", args: { action: "add", scope: "channel" } },
  remove_channel_skills: { tool: "skill_grants", args: { action: "remove", scope: "channel" } },
  add_my_skills: { tool: "skill_grants", args: { action: "add", scope: "personal" } },
  remove_my_skills: { tool: "skill_grants", args: { action: "remove", scope: "personal" } },
  add_org_skills: { tool: "skill_grants", args: { action: "add", scope: "organization" } },
  remove_org_skills: { tool: "skill_grants", args: { action: "remove", scope: "organization" } },
};

// ── 1. The gate ───────────────────────────────────────────────────────────────────────────────

test("each old skill tool name stands for its action and scope, and an old call cannot pick another action", () => {
  for (const [name, expected] of Object.entries(OLD_NAMES)) {
    assert.equal(RETIRED_TOOLS[name]?.tool, expected.tool, name);
    assert.equal(RETIRED_TOOLS[name].retiredIn, "0.7.3", name);
    const call = retiredCall(name, { slugs: ["grants-pdf"], action: "show", scope: "organization" });
    assert.deepEqual(call, { tool: expected.tool, args: { slugs: ["grants-pdf"], action: "show", scope: "organization", ...expected.args } }, name);
  }
});

test("an organization grant decides as add_org_skills and remove_org_skills did, in every kind of conversation", async () => {
  const rows = readGateBase().filter((row) => row.tool === "add_org_skills" || row.tool === "remove_org_skills");
  assert.equal(rows.length, GATE_CONTEXTS.length * 2, "one row per tool and kind of conversation");
  for (const row of rows) {
    assert.deepEqual(await decisionNow(row), row, `${row.context}: ${row.tool}`);
    if (row.tool === "add_org_skills") assert.deepEqual([row.authz, row.tier, row.card, row.save], ["admin", "admin", true, "saved"], "the base holds the admin card");
    else assert.deepEqual([row.authz, row.card], ["admin", false], "the base holds an automatic removal");
  }
});

test("channel and personal grants and the show action are automatic for anyone, in every kind of conversation", async () => {
  for (const context of GATE_CONTEXTS) {
    const gate = (await gatePlaneFor(context)).get("skill_grants");
    for (const args of [{ action: "show" }, ...["add", "remove"].flatMap((action) => ["channel", "personal"].map((scope) => ({ action, scope, slugs: ["grants-pdf"] })))]) {
      const entry = gateEntryFor(gate, args);
      assert.equal(gateAuthz(entry, args), "any", `${context.name}: ${JSON.stringify(args)}`);
      assert.equal(gateCardTier(entry, args), "");
      assert.equal(await entry.details(args), null, `${context.name}: ${JSON.stringify(args)} posts no card`);
    }
    assert.equal((await gatePlaneFor(context)).has("skill_catalog"), false, "the catalog reads are not gated, as before");
  }
});

// ── 2. The personal scope is the verified author's ───────────────────────────────────────────

test("a personal grant is refused for the HTTP run API principal on every chat system, and nothing is written", async () => {
  for (const place of places) {
    await withGatewayClient({ ...place.channel, authorId: API_PRINCIPAL, origin: "api_foreground" }, async (client) => {
      const add = await client.callTool({ name: "skill_grants", arguments: { action: "add", scope: "personal", slugs: ["grants-brand-guide"] } });
      assert.equal(bodyText(add), "Only approved members have personal skill grants.", place.platform);
      const remove = await client.callTool({ name: "skill_grants", arguments: { action: "remove", scope: "personal", slugs: ["grants-brand-guide"] } });
      assert.match(bodyText(remove), /^No verified user context/, place.platform);
      // The old name is refused with the call to use now, before anything reads who is asking.
      const old = await client.callTool({ name: "add_my_skills", arguments: { slugs: ["grants-brand-guide"] } });
      assert.equal(old.isError, true, place.platform);
      assert.match(bodyText(old), /Call `skill_grants` with action `add`, scope `personal`\./, place.platform);
    });
  }
  assert.equal(await getUser(API_PRINCIPAL), null, "no personal record is ever created for the API principal");
});

// ── 3. The actions ────────────────────────────────────────────────────────────────────────────

test("a member grants a skill here and to themselves, and reads the catalog, on every chat system", async () => {
  for (const place of places) {
    const approvals: any[] = [];
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      const call = async (name: string, args: Record<string, unknown>) => bodyText(await client.callTool({ name, arguments: args }));
      assert.match(await call("skill_grants", { action: "add", scope: "channel", slugs: ["grants-pdf"] }), /Active here: `grants-pdf`[\s\S]*Mention this skill change in your reply/);
      assert.ok((await getChannelMeta(place.channel.slug)).skills.includes("grants-pdf"), `${place.platform}: granted to the conversation`);
      assert.match(await call("skill_grants", { action: "show" }), /`grants-pdf` — added to this channel/);
      assert.match(await call("skill_grants", { action: "add", scope: "personal", slugs: ["grants-brand-guide"] }), /Added to your skills: `grants-brand-guide`|Added to your skills: \(nothing new\)/);
      assert.ok((await getUser(LISTING_MEMBER)).skills.includes("grants-brand-guide"));
      assert.match(await call("skill_catalog", { action: "list", query: "grants-" }), /`grants-pdf`[\s\S]*skill_grants action `add`/);
      assert.match(await call("skill_catalog", { action: "info", skill: "grants-pdf" }), /^`grants-pdf` — grants-pdf/);
      assert.match(await call("skill_catalog", { action: "file", skill: "grants-pdf" }), /Follow the fixture\./);
      assert.match(await call("skill_catalog", { action: "usage", days: 7 }), /grants-pdf/);
      assert.match(await call("skill_grants", { action: "remove", scope: "channel", slugs: ["grants-pdf"] }), /Deactivated here: `grants-pdf`/);
      assert.match(await call("skill_grants", { action: "remove", scope: "personal", slugs: ["grants-brand-guide"] }), /Removed 1 of your grant\(s\): grants-brand-guide/);
    }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true }; } } });
    assert.deepEqual(approvals, [], `${place.platform}: no card for a member's channel or personal grant`);
  }
});

// The catalog page is ordered by catalog-wide usage and cut at `limit`, so a skill active here can
// fall off it. An unfiltered list leads with what skill_grants `show` lists for this caller, and a
// cut page says how much is left. Another person's personal grant never shows.
test("an unfiltered catalog list leads with the skills active here and names a cut page, on every chat system", async () => {
  for (const slug of ["grants-zz-active", "grants-aa-other", "grants-admin-own"]) {
    catalog.putSkillRevision({ files: [{ path: "SKILL.md", content: `---\nname: ${slug}\ndescription: Paging fixture ${slug}.\n---\nFollow the fixture.\n` }] });
  }
  for (const place of places) {
    await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client) => {
      assert.match(bodyText(await client.callTool({ name: "skill_grants", arguments: { action: "add", scope: "personal", slugs: ["grants-admin-own"] } })), /grants-admin-own/);
    });
    await withGatewayClient({ ...place.channel, authorId: LISTING_MEMBER }, async (client) => {
      const call = async (name: string, args: Record<string, unknown>) => bodyText(await client.callTool({ name, arguments: args }));
      await call("skill_grants", { action: "add", scope: "channel", slugs: ["grants-zz-active"] });
      const shown = await call("skill_grants", { action: "show" });
      const activeHere = [...shown.matchAll(/^• `([^`]+)`/gm)].map((m) => m[1]);
      assert.ok(activeHere.includes("grants-zz-active"), `${place.platform}: ${shown}`);
      const list = await call("skill_catalog", { action: "list", limit: 1 });
      const lead = /^Active in this conversation \((\d+)\): ([^\n]*)\. Tiers and details: skill_grants action `show`\.\n/.exec(list);
      assert.ok(lead, `${place.platform}: the list leads with the active skills: ${list}`);
      assert.deepEqual([...lead![2].matchAll(/`([^`]+)`/g)].map((m) => m[1]), activeHere, `${place.platform}: exactly what skill_grants show lists`);
      assert.equal(Number(lead![1]), activeHere.length);
      assert.doesNotMatch(lead![2], /grants-admin-own/, `${place.platform}: another person's personal grant is not shown as active`);
      assert.match(list, /\nCatalog: 1 of (\d+) skill\(s\), most used first; \d+ more not shown — narrow with `query` or `category`, or raise `limit` \(up to 200\):\n• `/, place.platform);
      // A search keeps its old shape: no leading line, no paging note when everything fits.
      const search = await call("skill_catalog", { action: "list", query: "grants-zz-" });
      assert.match(search, /^1 skill\(s\) matching "grants-zz-":\n• `grants-zz-active`/, place.platform);
      await call("skill_grants", { action: "remove", scope: "channel", slugs: ["grants-zz-active"] });
    });
  }
});

test("an old name is refused and on the record; a field of another action is refused before any card", async () => {
  const place = places[0];
  const approvals: any[] = [];
  await withGatewayClient({ ...place.channel, authorId: LISTING_ADMIN }, async (client) => {
    const before = (readEvents({ limit: 500 }) as any[]).filter((event) => event.event === "retired_tool_called").length;
    const older = await client.callTool({ name: "add_channel_skills", arguments: { slugs: ["grants-pdf"] } });
    assert.equal(older.isError, true);
    assert.match(bodyText(older), /Call `skill_grants` with action `add`, scope `channel`\./);
    assert.ok(!(await getChannelMeta(place.channel.slug)).skills?.includes("grants-pdf"), "nothing was granted");
    const logged = (readEvents({ limit: 500 }) as any[]).filter((event) => event.event === "retired_tool_called");
    assert.equal(logged.length, before + 1);
    assert.deepEqual([logged[0].name, logged[0].tool], ["add_channel_skills", "skill_grants"]);
    const wrong = await client.callTool({ name: "skill_grants", arguments: { action: "show", scope: "organization", slugs: ["grants-pdf"] } });
    assert.equal(wrong.isError, true);
    assert.equal(bodyText(wrong), "`skill_grants` with action `show`: `scope`, `slugs` are not an argument of this action. It takes `department`. Nothing was changed.");
    const missing = await client.callTool({ name: "skill_grants", arguments: { action: "add", slugs: ["grants-pdf"] } });
    assert.match(bodyText(missing), /^`skill_grants` with action `add`: `scope`: /);
    // An admin's organization grant still posts its card, under the new name.
    const org = await client.callTool({ name: "skill_grants", arguments: { action: "add", scope: "organization", slugs: ["grants-pdf"] } });
    assert.match(bodyText(org), /^⏳ `skill_grants` with action `add` is awaiting approval/);
  }, { handlers: { approval: (body: any) => { approvals.push(body); return { pending: true, approvalId: "grants-1" }; } } });
  assert.equal(approvals.length, 1, "only the organization grant asked for a card");
  assert.equal(approvals[0].requiredTier, "admin");
  assert.deepEqual(approvals[0].durableAction.args, { action: "add", scope: "organization", slugs: ["grants-pdf"] });
  assert.match(approvals[0].toolInput.details, /^Grant skill\(s\) ORGANIZATION-WIDE \(every conversation\): grants-pdf/);
});

// ── 4. A value narrower than its action (src/mcp/tool-actions.ts `values`) ────────────────────

test("an action may narrow single values of its enum fields: declared, checked and computed per caller", async () => {
  const { z } = await import("zod");
  const { actionTool, hiddenFieldValues } = await import("../src/mcp/tool-actions.ts");
  const registered: any[] = [];
  const server = { registerTool: (_name: string, definition: object) => { registered.push(definition); return definition; } };
  const ok = async () => ({ content: [{ type: "text", text: "ok" }] });
  const scope = z.enum(["mine", "team", "everyone"]);
  const spec = (values: any, fields: any = { scope }) => ({ name: "probe_values", header: "Probe.", actions: {
    look: { audience: "everyone" as const, fields: {}, line: "look", handler: ok },
    give: { audience: "everyone" as const, fields, values, line: "give", handler: ok },
  } });
  assert.throws(() => actionTool(server, {}, spec({ name: { x: "admin" } }, { scope, name: z.string() })), /narrows values of "name", which is not one of its enum fields/);
  assert.throws(() => actionTool(server, {}, spec({ scope: { nobody: "admin" } })), /narrows "scope" value "nobody", which the field does not take/);
  assert.throws(() => actionTool(server, {}, spec({ scope: { everyone: "root" } })), /unknown audience "root"/);
  actionTool(server, {}, spec({ scope: { everyone: "admin", team: "manager" } }, { scope: scope.optional() }));
  const definition = registered.at(-1);
  const member = { admin: false, manager: false, dmOwner: false };
  const manager = { admin: false, manager: true, dmOwner: false };
  const admin = { admin: true, manager: true, dmOwner: false };
  assert.deepEqual(hiddenFieldValues(definition, ["look", "give"], member), { scope: ["everyone", "team"] });
  assert.deepEqual(hiddenFieldValues(definition, ["look", "give"], manager), { scope: ["everyone"] });
  assert.deepEqual(hiddenFieldValues(definition, ["look", "give"], admin), {});
  assert.deepEqual(hiddenFieldValues(definition, ["look"], admin), { scope: ["everyone", "team"] }, "no offered action takes the field");
  assert.deepEqual(hiddenFieldValues({}, ["look"], member), {}, "a definition actionTool did not build narrows nothing");
});
