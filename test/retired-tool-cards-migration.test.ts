// Migration 71 (src/db/retired-tool-cards-migration.ts): a pending approval card saved under a
// gateway tool name retired in 0.7.3 is translated to the call that name stands for now, or closed;
// an "approve forever" grant of a retired name is removed, never translated. What this file holds
// the migration to:
//   1. its frozen table says what src/mcp/tool-names.ts RETIRED_TOOLS says for the same names
//      (tool, routing, renamed and dropped fields, the names whose card is closed), and covers
//      every retired name whose gate posted a card;
//   2. every pending row is translated or closed exactly per the table; the routing fields come
//      from the table even when the old arguments carry stray ones; nothing that is not a pending
//      control-plane row under a retired name changes; the action key is approvalActionKey's;
//   3. a translated card's call is decided by today's gate exactly as the old call is (who may ask,
//      the card's tier, whether a card is posted), and never asks for more than the old call did;
//   4. a click on a translated card applies the new call once, as the requester, and fails when
//      the requester lost the authority; a click on a closed card answers the notice and applies
//      nothing;
//   5. forever grants only shrink; the migration is idempotent and advances user_version, and the
//      first daemon boot after the update runs it once more (never again).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { RETIRED_TOOL_CARDS, RETIRED_TOOL_CARDS_BOOT_KEY, RETIRED_TOOL_NAMES_073, RETIRED_TOOL_CARD_PREFIX, controlPlaneActionKey, retiredToolCardsAfterUpgrade, retiredToolCardsMigration, translateRetiredCard } = await import("../src/db/retired-tool-cards-migration.ts");
const { RETIRED_TOOLS, RETIRED_IN_073, retiredCall } = await import("../src/mcp/tool-names.ts");
const { migrations } = await load("../src/db/migrations.js");
const { runMigrations, getDb } = await load("../src/db/index.js");
const { approvalActionKey, createApprovalRequest, getApprovalRequest } = await load("../src/gateway/approval-requests.js");
const cp = await load("../src/gateway/control-plane-approvals.js");
const { replacedCardNotice, REPLACED_CARD_NOTICE, RETIRED_CARD_PREFIX } = await import("../src/gateway/user-approval-requests.ts");
const { handlePlatformApproval, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await load("../src/config/store.js");
const { decisionNow, readGateBase } = await import("./fixtures/gate-decision-matrix.ts");
const { retiredCallForTest } = await import("./fixtures/retired-calls.ts");

type Args = Record<string, any>;
const ROUTING = ["action", "type", "scope", "key", "value"];
const CLOSED_CALLS: [string, Args][] = [["set_channel_admin_mode", { enabled: false }], ["set_channel_bash", { enabled: true }]];

// ── 1. The frozen table ──────────────────────────────────────────────────────────────────────

test("the frozen table says what RETIRED_TOOLS says for the same names, and covers every retired name that posted a card", () => {
  const rules = RETIRED_TOOL_CARDS as Record<string, any>;
  assert.ok(Object.isFrozen(rules) && Object.isFrozen(RETIRED_TOOL_NAMES_073));
  assert.deepEqual(Object.keys(rules).sort(), ["add_channel_folder", "add_org_skills", "add_skill_source", "allow_channel_private_host", "allow_channel_ssh_host",
    "allow_secret_host", "archive_code_channel", "create_public_file_link", "create_schedule", "decide_skill_proposal", "grant_channel_ssh", "open_code_channel",
    "set_channel_admin_mode", "set_channel_bash", "set_secret_mode", "update_gateway_guide", "update_schedule", "update_skill_template"]);
  for (const name of RETIRED_TOOL_NAMES_073) {
    const entry = (RETIRED_TOOLS as Record<string, any>)[name];
    assert.ok(entry, `${name} is not retired`);
    assert.equal(entry.retiredIn, RETIRED_IN_073, name);
  }
  assert.equal(new Set(RETIRED_TOOL_NAMES_073).size, RETIRED_TOOL_NAMES_073.length);
  // And the other way: every name RETIRED_TOOLS retires in 0.7.3 is in the frozen list, so a forever
  // grant or a pending card under it is not skipped. A name retired in 0.7.3 by a slice that lands
  // after this one must be added here before 0.7.3 ships; after that, a new migration.
  const retiredIn073 = Object.keys(RETIRED_TOOLS).filter((name) => (RETIRED_TOOLS as Record<string, any>)[name].retiredIn === RETIRED_IN_073);
  assert.deepEqual([...RETIRED_TOOL_NAMES_073].sort(), retiredIn073.sort(), "the frozen list names exactly the tools retired in 0.7.3");
  for (const [name, rule] of Object.entries(rules)) {
    const entry = (RETIRED_TOOLS as Record<string, any>)[name];
    assert.ok(RETIRED_TOOL_NAMES_073.includes(name), name);
    assert.equal(rule.tool, entry.tool, `${name}: tool`);
    assert.deepEqual(rule.rename || {}, entry.rename || {}, `${name}: renamed fields`);
    assert.deepEqual(rule.drop || [], entry.drop || [], `${name}: dropped fields`);
    assert.equal(Boolean(rule.cases), entry.savedCard === "close", `${name}: only the names RETIRED_TOOLS marks close per argument`);
    if (rule.cases) {
      for (const option of rule.cases) assert.deepEqual(retiredCall(name, { [option.arg]: option.is })!.args, option.route, `${name}: ${option.arg} ${option.is}`);
    } else {
      assert.deepEqual(retiredCall(name, {})!.args, rule.route || {}, `${name}: routing`);
    }
    for (const field of rule.keep || []) assert.ok(ROUTING.includes(field) && !Object.hasOwn(rule.route || {}, field), `${name}: keeps ${field}, which its route does not set`);
  }
  // Every retired name whose gate posted a card when the gate was frozen has a rule; a name
  // retired later in 0.7.3 that posted none needs none (its pending row would be closed).
  const carded = new Set(readGateBase().filter((row) => row.card && (RETIRED_TOOLS as Record<string, any>)[row.tool]).map((row) => row.tool));
  assert.deepEqual([...carded].sort(), Object.keys(rules).sort());
});

test("translation: routing fields last and from the table, the composed folder value, closed calls", () => {
  const stray = { action: "remove", type: "api_token", scope: "personal", key: "posture.auto", value: "on" };
  assert.deepEqual(translateRetiredCard("add_org_skills", { slugs: ["pdf"], ...stray }), { tool: "skill_grants", args: { slugs: ["pdf"], action: "add", scope: "organization" } });
  assert.deepEqual(translateRetiredCard("allow_secret_host", { ...stray, scope: "conversation", name: "K", host: "api.example.com" }),
    { tool: "change_credential", args: { scope: "conversation", name: "K", allow_host: "api.example.com", type: "secret" } }, "a secret's own scope is kept, its host renamed");
  assert.deepEqual(translateRetiredCard("set_channel_admin_mode", { enabled: true, ...stray }), { tool: "change_setting", args: { key: "posture.mode", value: "admin" } });
  assert.deepEqual(translateRetiredCard("set_channel_bash", { enabled: false, ...stray }), { tool: "change_setting", args: { key: "posture.mode", value: "read" } });
  for (const [name, args] of CLOSED_CALLS) assert.ok("close" in translateRetiredCard(name, args)!, `${name} ${JSON.stringify(args)}`);
  assert.ok("close" in translateRetiredCard("set_channel_admin_mode", {})!, "no enabled: closed");
  const folder = (args: Args) => translateRetiredCard("add_channel_folder", args);
  assert.deepEqual(folder({ path: "/srv/shared", mode: "ro" }), { tool: "change_setting", args: { key: "workspace.extraFolders", value: "add /srv/shared ro" } });
  assert.deepEqual(folder({ path: "/srv/shared", mode: "rw", ...stray }), { tool: "change_setting", args: { key: "workspace.extraFolders", value: "add /srv/shared rw" } });
  assert.deepEqual(folder({ path: "/srv/shared" }), { tool: "change_setting", args: { key: "workspace.extraFolders", value: "add /srv/shared rw" } }, "the mode word is always written");
  assert.deepEqual(folder({ path: "/srv/my rw" }), { tool: "change_setting", args: { key: "workspace.extraFolders", value: "add /srv/my rw rw" } }, "a path ending in a mode word keeps it");
  for (const args of [{}, { mode: "ro" }, { path: "" }, { path: 7 }, { path: "/srv/a\n/srv/b" }, { path: "/srv/shared", mode: "root" }]) {
    assert.ok("close" in folder(args)!, JSON.stringify(args));
  }
  assert.equal(translateRetiredCard("skill_grants", {}), null, "a current name has no rule");
  assert.equal(translateRetiredCard("toString", {}), null, "own entries only");
});

test("the frozen action key is approvalActionKey's for every control-plane action", () => {
  const base = { kind: "control_plane", channelId: "C1", slug: "s", authorId: "U1", threadKey: "1.2", tier: "admin" };
  for (const action of [
    { ...base, tool: "skill_grants", args: { slugs: ["b", "a"], action: "add", scope: "organization" } },
    { ...base, tool: "change_setting", args: { value: "add /x rw", key: "workspace.extraFolders" }, requesterTier: "" },
    { ...base, tool: "schedules", args: { action: "create", nested: { z: 1, a: [{ y: 2, b: 3 }] } }, secretArgNames: ["token"] },
    { kind: "control_plane", tool: "x", args: {} },
  ]) assert.equal(controlPlaneActionKey(action), approvalActionKey(action), JSON.stringify(action));
});

// ── 2. The migration over a database at the release before ───────────────────────────────────

const CHANNEL = "C_RETIRED_CARDS";
const SLUG = "retired-cards";
const NOW = 1_800_000_000_000;

function databaseAt(version: number) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT)");
  for (const migration of migrations.filter((item: any) => item.version <= version)) {
    migration.up(db);
    db.exec(`PRAGMA user_version = ${migration.version}`);
  }
  return db;
}

function savedRow(db: DatabaseSync, { id, status = "pending", tool, args, tier = "admin", threadKey, authorId = "U_REQ", extra = {}, kind = "control_plane" }: {
  id: string; status?: string; tool: string; args: Args; tier?: string; threadKey: string; authorId?: string; extra?: Args; kind?: string;
}) {
  const action = { kind, tool, args, tier, channelId: CHANNEL, slug: SLUG, authorId, threadKey, ...extra };
  const record = { id, actionKey: approvalActionKey(action), status, channelId: CHANNEL, msgTs: `1700000000.${id}`, runKey: `${SLUG}::${threadKey}`, slug: SLUG, toolName: tool,
    authorId, approvalType: "agent", requiredTier: tier, target: `The card's own text for ${id}`, approveText: "Approve", denyText: "Deny", action, createdAt: 1000, updatedAt: 1000 };
  db.prepare("INSERT INTO approval_requests(id, action_key, status, created_ms, updated_ms, data) VALUES(?, ?, ?, ?, ?, ?)")
    .run(id, record.actionKey, status, 1000, 1000, JSON.stringify(record));
  return record;
}
const rowOf = (db: DatabaseSync, id: string) => db.prepare("SELECT id, action_key, status, created_ms, updated_ms, data FROM approval_requests WHERE id = ?").get(id) as any;

// The calls each retired name's frozen gate rows carried, plus the same with stray routing fields.
function callsPerName(): [string, Args][] {
  const calls = new Map<string, [string, Args]>();
  const add = (name: string, args: Args) => calls.set(`${name} ${JSON.stringify(args)}`, [name, args]);
  for (const row of readGateBase()) {
    if (!row.card || !Object.hasOwn(RETIRED_TOOL_CARDS, row.tool)) continue;
    add(row.tool, row.args);
    add(row.tool, { action: "remove", type: "api_token", scope: "personal", key: "posture.auto", value: "on", ...row.args });
  }
  for (const [name, args] of CLOSED_CALLS) add(name, args);
  add("add_channel_folder", { path: "/srv/shared", mode: "root" });
  return [...calls.values()];
}

test("every pending row under a retired name is translated or closed per the table; nothing else changes", async () => {
  const db = databaseAt(70);
  const calls = callsPerName();
  const pending: { id: string; name: string; args: Args; record: Args }[] = [];
  calls.forEach(([name, args], index) => {
    const id = `p${index}`;
    const extra = name === "add_skill_source" && args.token ? { secretArgNames: ["token"] } : name === "grant_channel_ssh" ? { requesterTier: "" } : {};
    const stored = name === "add_skill_source" ? { ...args, token: undefined } : args;
    pending.push({ id, name, args, record: savedRow(db, { id, tool: name, args: JSON.parse(JSON.stringify(stored)), threadKey: `1700.${index}`, extra }) });
  });
  // Rows the migration must leave exactly as they are.
  const untouched = [
    savedRow(db, { id: "consumed", status: "consumed", tool: "add_org_skills", args: { slugs: ["pdf"] }, threadKey: "9.1" }),
    savedRow(db, { id: "denied", status: "denied", tool: "set_channel_admin_mode", args: { enabled: false }, threadKey: "9.1" }),
    savedRow(db, { id: "failed", status: "failed", tool: "add_channel_folder", args: { path: "/srv/x" }, threadKey: "9.1" }),
    savedRow(db, { id: "executing", status: "executing", tool: "update_gateway_guide", args: { content: "x" }, threadKey: "9.1" }),
    savedRow(db, { id: "current", tool: "skill_grants", args: { action: "add", scope: "organization", slugs: ["csv"] }, threadKey: "9.2" }),
    savedRow(db, { id: "shell", kind: "background_shell", tool: "", args: {}, threadKey: "9.3", extra: { command: "echo set_channel_bash add_org_skills" } }),
  ].map((record) => rowOf(db, record.id));
  // A retired name that never posted a card has no rule: its pending row is closed.
  savedRow(db, { id: "no-rule", tool: "set_channel_network", args: { enabled: true }, threadKey: "9.4" });

  const result = retiredToolCardsMigration(db, NOW);
  const closedIds = ["no-rule"];
  for (const { id, name, args, record } of pending) {
    const row = rowOf(db, id);
    const data = JSON.parse(row.data);
    const rule = (RETIRED_TOOL_CARDS as Record<string, any>)[name];
    const translation = translateRetiredCard(name, record.action.args)!;
    assert.equal(row.updated_ms, NOW, id);
    if ("close" in translation) {
      closedIds.push(id);
      assert.equal(row.status, "failed", `${name} ${JSON.stringify(args)}`);
      assert.ok(data.error.startsWith(RETIRED_TOOL_CARD_PREFIX), data.error);
      assert.equal(row.action_key, record.actionKey, "a closed row keeps its key");
      assert.deepEqual({ ...data, error: undefined, status: undefined, updatedAt: undefined }, { ...record, status: undefined, updatedAt: undefined, error: undefined }, "a closed row keeps everything else");
      continue;
    }
    assert.equal(row.status, "pending", `${name} ${JSON.stringify(args)}`);
    const action = data.action;
    // The routing fields are the table's, whatever the old call carried.
    const routing: Args = { ...(rule.route || {}), ...(rule.cases?.find((option: any) => args[option.arg] === option.is)?.route || {}) };
    for (const [field, value] of Object.entries(routing)) assert.equal(action.args[field], value, `${name}: ${field}`);
    if (rule.compose) assert.match(action.args.value, /^add \S.* (ro|rw)$/, name);
    // Never more than the old call asked for: every field is an old one (renamed), or the table's.
    const allowed = new Set([...Object.keys(record.action.args).map((field) => rule.rename?.[field] || field), ...Object.keys(routing), ...Object.keys(rule.compose || {})]);
    for (const field of Object.keys(action.args)) assert.ok(allowed.has(field), `${name}: ${field} was not in the old call`);
    for (const field of ROUTING) {
      if (Object.hasOwn(action.args, field) && !Object.hasOwn(routing, field) && !Object.hasOwn(rule.compose || {}, field)) {
        assert.ok(rule.keep?.includes(field) && action.args[field] === record.action.args[field], `${name}: ${field} came from the old call`);
      }
    }
    // A call the old gate understood is the call the reviewed mappers of the gate base make.
    if (!Object.hasOwn(args, "action")) assert.deepEqual(translation, await retiredCallForTest(name, record.action.args), `${name}: the reviewed mapper's call`);
    assert.deepEqual(action, { ...record.action, tool: rule.tool, args: translation.args }, `${name}: only the tool and arguments change`);
    assert.equal(row.action_key, approvalActionKey(action), `${name}: the key of the call now`);
    assert.deepEqual(data, { ...record, toolName: rule.tool, action, actionKey: row.action_key, updatedAt: NOW }, `${name}: the card keeps everything else`);
  }
  for (const before of untouched) assert.deepEqual(rowOf(db, before.id), before, `${before.id} is untouched`);
  const noRule = rowOf(db, "no-rule");
  assert.equal(noRule.status, "failed");
  assert.match(JSON.parse(noRule.data).error, /^Retired tool: this card was saved under `set_channel_network`, a gateway tool name retired in 0\.7\.3;/);
  assert.deepEqual(result, { translated: pending.length - closedIds.length + 1, closed: closedIds.length, grantsRemoved: 0 });
  assert.ok(result.translated >= 40 && result.closed >= 4, JSON.stringify(result));

  // The token of a skill source never kept: the row is translated, still naming the argument, so
  // the click answers "not kept, call skill_sources again".
  const tokenRow = pending.find((row) => row.name === "add_skill_source" && row.record.action.secretArgNames)!;
  assert.deepEqual(JSON.parse(rowOf(db, tokenRow.id).data).action.secretArgNames, ["token"]);
  db.close();
});

test("a translated row whose call is already waiting on another card is closed", () => {
  const db = databaseAt(70);
  savedRow(db, { id: "new", tool: "skill_grants", args: { action: "add", scope: "organization", slugs: ["pdf"] }, threadKey: "5.1" });
  savedRow(db, { id: "old", tool: "add_org_skills", args: { slugs: ["pdf"] }, threadKey: "5.1" });
  // Two old rows that become one call: the first keeps it.
  savedRow(db, { id: "a", tool: "allow_secret_host", args: { scope: "conversation", name: "K", host: "h.example" }, threadKey: "5.2" });
  savedRow(db, { id: "b", tool: "allow_secret_host", args: { scope: "conversation", name: "K", host: "h.example", mode: "readable" }, threadKey: "5.2" });
  assert.deepEqual(retiredToolCardsMigration(db, NOW), { translated: 1, closed: 2, grantsRemoved: 0 });
  assert.equal(rowOf(db, "new").updated_ms, 1000, "the waiting card is untouched");
  for (const id of ["old", "b"]) {
    assert.equal(rowOf(db, id).status, "failed", id);
    assert.match(JSON.parse(rowOf(db, id).data).error, /the same request is already waiting on another card/);
  }
  assert.equal(rowOf(db, "a").status, "pending");
  db.close();
});

test("forever grants of retired gateway tools are removed, never translated; nothing else in the record moves", () => {
  const db = databaseAt(70);
  const meta = { channelId: CHANNEL, name: "Retired cards", approvedTools: ["Bash", "mcp__gateway__set_channel_bash", "WebFetch", "mcp__gateway__list_skills",
    "mcp__gateway__slack_post_table", "mcp__gateway__skill_grants", "set_channel_bash", "mcp__other__add_org_skills", 7], adminMode: false, env: { A: { last4: "1234" } } };
  db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?)").run(SLUG, JSON.stringify(meta));
  db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?)").run("clean", '{ "approvedTools": ["Bash"],  "name": "spaced" }');
  db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?)").run("none", '{"name":"no list"}');
  db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?)").run("broken", "not json");
  assert.deepEqual(retiredToolCardsMigration(db, NOW), { translated: 0, closed: 0, grantsRemoved: 3 });
  const kept = ["Bash", "WebFetch", "mcp__gateway__skill_grants", "set_channel_bash", "mcp__other__add_org_skills", 7];
  assert.equal((db.prepare("SELECT data FROM channel_meta WHERE slug = ?").get(SLUG) as any).data, JSON.stringify({ ...meta, approvedTools: kept }));
  for (const [slug, data] of [["clean", '{ "approvedTools": ["Bash"],  "name": "spaced" }'], ["none", '{"name":"no list"}'], ["broken", "not json"]]) {
    assert.equal((db.prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug) as any).data, data, `${slug}: byte-identical`);
  }
  db.close();
});

test("migration 71 runs once from the release before, advances user_version, and a second run changes nothing", () => {
  const db = databaseAt(70);
  savedRow(db, { id: "x", tool: "add_org_skills", args: { slugs: ["pdf"] }, threadKey: "3.1" });
  savedRow(db, { id: "y", tool: "set_channel_admin_mode", args: { enabled: false }, threadKey: "3.1" });
  db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?)").run(SLUG, JSON.stringify({ approvedTools: ["mcp__gateway__add_org_skills", "Bash"] }));
  // Migration 71 is followed since by 72 (`platform_own_messages`); a run applies both.
  const newest = Math.max(...migrations.map((item: any) => item.version));
  assert.ok(newest >= 71);
  runMigrations(db);
  assert.equal((db.prepare("PRAGMA user_version").get() as any).user_version, newest);
  assert.equal(rowOf(db, "x").status, "pending");
  assert.equal(JSON.parse(rowOf(db, "x").data).action.tool, "skill_grants");
  assert.equal(rowOf(db, "y").status, "failed");
  const snapshot = () => JSON.stringify([db.prepare("SELECT * FROM approval_requests ORDER BY id").all(), db.prepare("SELECT * FROM channel_meta ORDER BY slug").all()]);
  const before = snapshot();
  assert.deepEqual(retiredToolCardsMigration(db, NOW + 1), { translated: 0, closed: 0, grantsRemoved: 0 });
  assert.equal(snapshot(), before);
  db.close();
});

test("the first daemon boot after the update runs it once more, for what the previous daemon saved after provisioning; later boots do not", () => {
  const db = databaseAt(70);
  runMigrations(db);
  // The previous daemon kept serving until the drained restart and saved these after migration 71.
  savedRow(db, { id: "late", tool: "add_channel_folder", args: { path: "/srv/shared", mode: "ro" }, threadKey: "4.1" });
  db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?)").run(SLUG, JSON.stringify({ approvedTools: ["Bash", "mcp__gateway__set_channel_vpn"] }));
  assert.deepEqual(retiredToolCardsAfterUpgrade(db, NOW), { translated: 1, closed: 0, grantsRemoved: 1 });
  assert.equal(JSON.parse(rowOf(db, "late").data).action.tool, "change_setting");
  assert.deepEqual(JSON.parse(rowOf(db, "late").data).action.args, { key: "workspace.extraFolders", value: "add /srv/shared ro" });
  assert.ok(db.prepare("SELECT 1 AS hit FROM _meta WHERE key = ?").get(RETIRED_TOOL_CARDS_BOOT_KEY));
  // Any later boot leaves the store alone (a later tool reusing a retired name keeps its grants).
  db.prepare("UPDATE channel_meta SET data = ? WHERE slug = ?").run(JSON.stringify({ approvedTools: ["mcp__gateway__set_channel_vpn"] }), SLUG);
  assert.equal(retiredToolCardsAfterUpgrade(db, NOW + 1), null);
  assert.deepEqual(JSON.parse((db.prepare("SELECT data FROM channel_meta WHERE slug = ?").get(SLUG) as any).data).approvedTools, ["mcp__gateway__set_channel_vpn"]);
  db.close();
});

// ── 3. The gate decides a translated card's call as it decided the old call ──────────────────

test("every card a frozen retired call posted: its translated call gets the same authorization, tier and card", async () => {
  let checked = 0;
  for (const row of readGateBase()) {
    if (!row.card || !Object.hasOwn(RETIRED_TOOL_CARDS, row.tool)) continue;
    const translation = translateRetiredCard(row.tool, row.args)!;
    if ("close" in translation) {
      assert.ok(CLOSED_CALLS.some(([name, args]) => name === row.tool && JSON.stringify(args) === JSON.stringify(row.args)), `${row.tool} ${JSON.stringify(row.args)} closed`);
      continue;
    }
    const now = await decisionNow({ tool: translation.tool, context: row.context, args: translation.args });
    const old = await decisionNow(row);
    const pick = (decision: any) => ({ authz: decision.authz, tier: decision.tier, card: decision.card, save: decision.save, requesterTier: decision.requesterTier, precheck: decision.precheck, prepare: decision.prepare });
    const where = `${row.context} | ${row.tool} ${JSON.stringify(row.args)}`;
    assert.deepEqual(pick(now), pick(old), where);
    // Who may ask and who must click never moved from the frozen base (test/retired-tool-names.test.ts
    // holds the old call's decision to the base, but for its reviewed changes).
    assert.deepEqual([now!.authz, now!.tier, now!.requesterTier], [row.authz, row.tier, row.requesterTier], where);
    checked += 1;
  }
  assert.ok(checked >= 200, `${checked} card rows checked`);
});

// ── 4. A click on a migrated card ────────────────────────────────────────────────────────────

const ADMIN = "U_RTC_ADMIN";
const MEMBER = "U_RTC_MEMBER";
const FORMER = "U_RTC_FORMER_ADMIN";
await setUser(ADMIN, { name: "RTC Admin", approved: true, isAdmin: true });
await setUser(MEMBER, { name: "RTC Member", approved: true, isAdmin: false });
await setUser(FORMER, { name: "RTC Former", approved: true, isAdmin: true });
const entry = await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), channelId: CHANNEL, access: "approved", manageAccess: "admins" });

const invoked: Args[] = [];
cp.setControlPlaneInvoker(async (call: Args) => { invoked.push(call); return { ok: true, text: "Applied in test." }; });
setDurableApprovalExecutor((record: Args) => cp.executeControlPlaneApproval(record));
after(() => { cp.__resetControlPlaneApprovals(); setDurableApprovalExecutor(null); });

function savedCard(id: string, tool: string, args: Args, authorId: string, tier = "admin", more: Args = {}) {
  const action = { ...cp.buildControlPlaneAction({ channelId: CHANNEL, slug: entry.slug, createdBy: authorId, threadKey: `1700000000.${id}` }, { tool, args, tier }), ...more };
  return createApprovalRequest({ id, actionKey: approvalActionKey(action), status: "pending", channelId: CHANNEL, msgTs: `card-${id}`, runKey: `${entry.slug}::${action.threadKey}`,
    slug: entry.slug, toolName: tool, authorId, approvalType: "agent", requiredTier: tier, target: `Card ${id}`, approveText: "Approve", denyText: "Deny", action });
}
const click = (id: string, actorId = ADMIN) => handlePlatformApproval({ id, conversationId: CHANNEL, messageId: `card-${id}`, actorId, scope: "once" });

test("a click on a translated card applies the new call once, as the requester; a requester who lost the authority still fails", async () => {
  savedCard("rtc-org", "add_org_skills", { slugs: ["pdf"] }, ADMIN);
  savedCard("rtc-former", "add_org_skills", { slugs: ["csv"] }, FORMER);
  savedCard("rtc-ssh", "grant_channel_ssh", {}, MEMBER, "manage", { requesterTier: "" });
  savedCard("rtc-source", "add_skill_source", { kind: "gateway", url: "https://peer.example" }, ADMIN, "admin", { secretArgNames: ["token"] });
  retiredToolCardsMigration(getDb(), NOW);
  for (const id of ["rtc-org", "rtc-former", "rtc-ssh", "rtc-source"]) assert.equal(getApprovalRequest(id).status, "pending", id);
  assert.equal(getApprovalRequest("rtc-org").toolName, "skill_grants");

  const applied = await click("rtc-org");
  assert.equal(applied.ok, true, applied.error);
  assert.deepEqual(invoked.map((call) => [call.tool, call.args, call.authorId, call.approvedBy]), [["skill_grants", { slugs: ["pdf"], action: "add", scope: "organization" }, ADMIN, ADMIN]]);
  assert.equal(getApprovalRequest("rtc-org").status, "consumed");
  assert.equal((await click("rtc-org")).ok, false, "once");

  // A member's own SSH access: the click is still a manager's, and runs as the member.
  assert.equal((await click("rtc-ssh", MEMBER)).ok, false, "the requester's own click is not a manager's");
  assert.equal((await click("rtc-ssh")).ok, true);
  assert.deepEqual(invoked.slice(1).map((call) => [call.tool, call.args, call.authorId]), [["channel_ssh", { action: "grant" }, MEMBER]]);

  // The requester is no longer an admin: the translated card fails like any card would.
  await setUser(FORMER, { name: "RTC Former", approved: true, isAdmin: false });
  await click("rtc-former");
  assert.equal(getApprovalRequest("rtc-former").status, "failed");
  assert.match(getApprovalRequest("rtc-former").error, /The requester is no longer an admin/);
  // The secret given with a skill source was never kept across the update: named, not applied.
  await click("rtc-source");
  assert.match(getApprovalRequest("rtc-source").error, /`token` given with this request was not kept across a gateway restart\. Call skill_sources \(action `add`\) again/);
  assert.equal(invoked.length, 2, "nothing else ran");
});

test("a click on a closed card answers the retired-name notice and applies nothing", async () => {
  savedCard("rtc-admin-off", "set_channel_admin_mode", { enabled: false }, ADMIN);
  retiredToolCardsMigration(getDb(), NOW);
  const record = getApprovalRequest("rtc-admin-off");
  assert.equal(record.status, "failed");
  assert.equal(replacedCardNotice(record), "This request was made with a tool name retired in 0.7.3 and decides nothing any more. Ask the agent again.");
  assert.equal(replacedCardNotice(record), cp.RETIRED_TOOL_CARD_NOTICE);
  const before = invoked.length;
  for (const actorId of [ADMIN, MEMBER]) {
    const answer = await click("rtc-admin-off", actorId);
    assert.deepEqual([answer.ok, answer.code, answer.error], [false, 409, cp.RETIRED_TOOL_CARD_NOTICE], actorId);
  }
  assert.equal(invoked.length, before, "nothing applied");
  assert.equal(getApprovalRequest("rtc-admin-off").status, "failed");
  // The two kinds of retired record keep their own words; any other record has none.
  assert.equal(cp.RETIRED_TOOL_CARD_PREFIX, RETIRED_TOOL_CARD_PREFIX);
  assert.ok(!RETIRED_TOOL_CARD_PREFIX.startsWith(RETIRED_CARD_PREFIX));
  assert.equal(replacedCardNotice({ status: "failed", error: `${RETIRED_CARD_PREFIX} gone` }), REPLACED_CARD_NOTICE);
  assert.equal(replacedCardNotice({ status: "consumed", error: `${RETIRED_TOOL_CARD_PREFIX} x` }), "");
  assert.equal(replacedCardNotice({ status: "failed", error: "Gateway restarted" }), "");
});
