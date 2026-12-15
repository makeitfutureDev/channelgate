// A channel's meta record IS its security posture. Turning Allow-network on, switching a channel to
// Full access, or repointing its working folder used to persist with ZERO rows in `events` — the
// per-channel environment secrets were audited, the posture that decides what a run can reach was
// not. These tests pin the trail down on all three surfaces that can change it: the admin API, the
// gateway control MCP tools, and the diff helper both share.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();

// The admin UI's workDir field (and the setting workspace.workDir) only accept a directory inside the
// allowlisted root, so pin the root at a scratch dir before anything reads it.
const FS_ROOT = tempDir("cg-audit-root-");
process.env.CG_FS_ROOT = FS_ROOT;
const PROJECT_DIR = path.join(FS_ROOT, "project");
mkdirSync(PROJECT_DIR, { recursive: true });

const { policyDiff, ADMIN_UI_ACTOR } = await import("../src/config/channel-audit.js");
const { readEvents } = await import("../src/util/logger.js");
const { createAdminRouter } = await import("../src/web/routes/admin.js");
const { defaultChannelMeta, getChannelMeta, saveChannelMeta, upsertChannelEntry, setUser } = await import("../src/config/store.js");
const { register: registerSettings } = await import("../src/mcp/tools/settings.ts");
const { egressProvider, setEgressProvider } = await import("../src/runtimes/container/egress-hook.js");
const { ctxFromClaims } = await import("../src/mcp/gateway-server.js");

const CHANNEL_ID = "C_POLICY_AUDIT";
const ADMIN_ID = "U_POLICY_ADMIN";

await setUser(ADMIN_ID, { name: "Policy Admin", isAdmin: true, approved: true });
const entry = await upsertChannelEntry(CHANNEL_ID, { name: "policy-audit", type: "channel", isDM: false });
await saveChannelMeta(entry.slug, defaultChannelMeta({ channelId: CHANNEL_ID, name: "policy-audit", type: "channel", isDM: false }));

const app = express();
app.use(express.json());
app.use(createAdminRouter({ slack: { snapshot: () => ({ status: "disconnected", connected: false }) } }));
const server = await new Promise((resolve) => {
  const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
});
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

async function request(url, { method = "GET", body } = {}) {
  const response = await fetch(base + url, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, json: await response.json() };
}

const policyEvents = () => readEvents({ limit: 200 }).filter((e) => e.event === "channel_meta_changed" && e.slug === entry.slug);

// ── The diff helper ───────────────────────────────────────────────────────────────────────────

test("policyDiff reports only the policy keys that actually changed", () => {
  const before = { adminMode: false, allowNetwork: false, allowBash: true, engine: "claude", workDir: "" };
  const after = { adminMode: true, allowNetwork: true, allowBash: true, engine: "claude", workDir: "/srv/project" };
  const changes = policyDiff(before, after);
  assert.deepEqual(Object.keys(changes).sort(), ["adminMode", "allowNetwork", "workDir"]);
  assert.deepEqual(changes.allowNetwork, { from: false, to: true });
  assert.deepEqual(changes.workDir, { from: "", to: "/srv/project" });
  assert.equal("allowBash" in changes, false, "an unchanged key must not appear");
  assert.equal("engine" in changes, false);
});

test("policyDiff can never carry a token, an env value, or any other non-policy field", () => {
  const changes = policyDiff(
    { composioToken: "comp_old_1111", makeToolboxKey: "mk_old", env: { SUPABASE_ACCESS_TOKEN: { value: "sk-old" } }, memory: false, allowNetwork: false },
    { composioToken: "comp_new_2222", makeToolboxKey: "mk_new", env: { SUPABASE_ACCESS_TOKEN: { value: "sk-new" } }, memory: true, allowNetwork: true },
  );
  assert.deepEqual(Object.keys(changes), ["allowNetwork"], "only the allowlisted policy key is diffed");
  const blob = JSON.stringify(changes);
  for (const secret of ["comp_old_1111", "comp_new_2222", "mk_old", "mk_new", "sk-old", "sk-new"]) {
    assert.ok(!blob.includes(secret), `${secret} must never reach an audit row`);
  }
});

test("skills are reported as counts, but a same-size swap is still a change", () => {
  assert.deepEqual(policyDiff({ skills: ["a"] }, { skills: ["a", "b"] }).skills, { from: 1, to: 2 });
  // Swapping one grant for another changes what every future run loads — a count comparison alone
  // would call that no change at all.
  assert.deepEqual(policyDiff({ skills: ["a"] }, { skills: ["b"] }).skills, { from: 1, to: 1 });
  assert.deepEqual(policyDiff({ skills: ["a", "b"] }, { skills: ["b", "a"] }), {}, "reordering is not a change");
});

test("list keys normalize to sorted names, so a reorder is not a change", () => {
  assert.deepEqual(policyDiff({ managers: ["U2", "U1"] }, { managers: ["U1", "U2"] }), {});
  assert.deepEqual(
    policyDiff({ allowedMcps: [{ name: "github", command: "x" }] }, { allowedMcps: [{ name: "github", command: "y" }, { name: "linear" }] }).allowedMcps,
    { from: ["github"], to: ["github", "linear"] },
    "an MCP selection is reported by name — never by its transport/config fields",
  );
});

// ── Object-valued keys: the additional folders, and every other audited key ──────────────────
// A conversation's additional folders are stored as `[{ path, mode }]`. The diff once fell through
// to String(value) for them, so a row read `"to": "[object Object]"` and two different lists of the
// same length compared EQUAL (no row at all when one folder was swapped for another).

test("an added additional folder is recorded by path and mode", () => {
  const changes = policyDiff({ extraFolders: [] }, { extraFolders: [{ path: "/srv/shared", mode: "ro" }] });
  assert.deepEqual(changes.extraFolders, { from: [], to: ["/srv/shared (ro)"] });
});

test("a folder's mode change is a recorded change", () => {
  const changes = policyDiff({ extraFolders: [{ path: "/srv/shared", mode: "ro" }] }, { extraFolders: [{ path: "/srv/shared", mode: "rw" }] });
  assert.deepEqual(changes.extraFolders, { from: ["/srv/shared (ro)"], to: ["/srv/shared (rw)"] });
});

test("one folder swapped for another of the same count writes a row", () => {
  const changes = policyDiff({ extraFolders: [{ path: "/srv/a", mode: "rw" }] }, { extraFolders: [{ path: "/srv/b", mode: "rw" }] });
  assert.deepEqual(changes.extraFolders, { from: ["/srv/a (rw)"], to: ["/srv/b (rw)"] });
});

test("clearing the folders records what was removed, and a reorder is not a change", () => {
  const two = [{ path: "/srv/b", mode: "ro" }, { path: "/srv/a", mode: "rw" }];
  assert.deepEqual(policyDiff({ extraFolders: two }, { extraFolders: [] }).extraFolders, { from: ["/srv/a (rw)", "/srv/b (ro)"], to: [] });
  assert.deepEqual(policyDiff({ extraFolders: two }, { extraFolders: [...two].reverse() }), {});
  // The empty list and an absent field both read as no folders — no row when nothing is mounted either way.
  assert.deepEqual(policyDiff({}, { extraFolders: [] }), {});
});

test("a long folder list still collapses to counts under the row's size bound", () => {
  const many = Array.from({ length: 16 }, (_, i) => ({ path: `/srv/${"x".repeat(600)}/${i}`, mode: i % 2 ? "ro" : "rw" }));
  assert.deepEqual(policyDiff({ extraFolders: [] }, { extraFolders: many }).extraFolders, { fromCount: 0, toCount: 16, truncated: true });
});

test("no audited key ever records an object as the text [object Object]", async () => {
  const { POLICY_KEYS, RETIRED_POLICY_KEYS } = await import("../src/config/channel-audit.js");
  const samples = [
    { path: "/srv/one", mode: "ro", nested: { deep: true } },
    [{ path: "/srv/one", mode: "ro" }, { other: 1 }],
  ];
  for (const key of [...POLICY_KEYS, ...RETIRED_POLICY_KEYS]) {
    for (const sample of samples) {
      const changes = policyDiff({}, { [key]: sample });
      assert.ok(!JSON.stringify(changes).includes("[object Object]"), `${key} recorded [object Object]: ${JSON.stringify(changes)}`);
    }
    // A list of objects is a change for every key: nothing is silently dropped to "no change".
    assert.ok(key in policyDiff({}, { [key]: samples[1] }), `${key}: a list of objects must record a change`);
  }
});

test("an undeclared object value is recorded as bounded JSON", () => {
  const huge = { note: "y".repeat(5000) };
  const changes = policyDiff({ runtime: "" }, { runtime: huge });
  assert.equal(typeof changes.runtime.to, "string");
  assert.ok(changes.runtime.to.startsWith('{"note":"yyy'));
  assert.ok(changes.runtime.to.length <= 512, "a stray object cannot grow the row without bound");
});

test("no masked, omitted or projected channel field is on the audit allowlist", async () => {
  const { POLICY_KEYS, RETIRED_POLICY_KEYS } = await import("../src/config/channel-audit.js");
  const { CHANNEL_SETTINGS_FIELDS } = await import("../src/config/channel-settings.ts");
  const diffed = new Set([...POLICY_KEYS, ...RETIRED_POLICY_KEYS]);
  for (const field of CHANNEL_SETTINGS_FIELDS) {
    if (field.listing) assert.equal(diffed.has(field.name), false, `${field.name} (${field.listing}) must never be diffed into an audit row`);
  }
});

// ── The admin API ─────────────────────────────────────────────────────────────────────────────

test("a policy change through the API logs exactly one channel_meta_changed with before/after", async () => {
  const before = policyEvents().length;
  const saved = await request(`/channels/${CHANNEL_ID}/meta`, {
    method: "PUT",
    body: { allowNetwork: true, adminMode: true, workDir: PROJECT_DIR },
  });
  assert.equal(saved.response.status, 200);
  assert.equal((await getChannelMeta(entry.slug)).allowNetwork, true);

  const events = policyEvents();
  assert.equal(events.length, before + 1, "exactly one row per save");
  const e = events[0];
  // Admin mode asked for by its flag is written by the one mode function (src/web/admin-posture-door.ts):
  // shell access and the mode's name move with it.
  assert.deepEqual(e.keys.sort(), ["adminMode", "allowBash", "allowNetwork", "profile", "workDir"], "only the keys that moved");
  assert.deepEqual(e.changes.allowNetwork, { from: false, to: true });
  assert.deepEqual(e.changes.adminMode, { from: false, to: true });
  assert.deepEqual(e.changes.workDir, { from: "", to: PROJECT_DIR });
  assert.equal("access" in e.changes, false, "an unchanged key writes nothing");
  assert.equal("composioToken" in e.changes, false);
  assert.equal(e.actor, ADMIN_UI_ACTOR, "the admin UI authenticates one shared password — no personal identity");
  assert.equal(e.author, ADMIN_UI_ACTOR, "and the principal is in the author column too, so the row is never unattributed");
  assert.equal(e.source, "admin-ui");
  assert.equal(e.channel, CHANNEL_ID);
});

test("a save that changes no policy key writes no audit row at all", async () => {
  const before = policyEvents().length;
  // The UI round-trips the whole form on every save; re-submitting it unchanged must not fill the
  // audit with noise.
  const again = await request(`/channels/${CHANNEL_ID}/meta`, {
    method: "PUT",
    body: { allowNetwork: true, adminMode: true, workDir: PROJECT_DIR, memory: true },
  });
  assert.equal(again.response.status, 200);
  assert.equal(policyEvents().length, before, "memory is not a policy key — nothing is logged");
});

test("an environment-secret change stays in its own name-only audit and never duplicates into the policy row", async () => {
  const before = policyEvents().length;
  const set = await request(`/channels/${CHANNEL_ID}/env/SUPABASE_ACCESS_TOKEN`, { method: "PUT", body: { value: "sk-should-never-be-logged" } });
  assert.equal(set.response.status, 200);

  assert.equal(policyEvents().length, before, "an env write is not a policy change");
  const envEvent = readEvents({ limit: 50 }).find((e) => e.event === "channel_env_set" && e.slug === entry.slug);
  assert.ok(envEvent, "the env audit still fires");
  assert.equal(envEvent.name, "SUPABASE_ACCESS_TOKEN");
  assert.ok(!JSON.stringify(readEvents({ limit: 200 })).includes("sk-should-never-be-logged"), "no audit row may carry the value");
});

// ── The MCP twins ─────────────────────────────────────────────────────────────────────────────

// The conversation's switches are settings: `change_setting` (src/mcp/tools/settings.ts), whose
// older single-switch names (`set_channel_network`, `set_channel_admin_mode`, …) answer through it.
const claimsOf = (authorId, extra = {}) => ({ channelId: CHANNEL_ID, slug: entry.slug, authorId, threadKey: "1700000000.000100", principalTrusted: true, engine: "claude", origin: "slack_foreground", ...extra });
function settingsTools(claims) {
  const tools = new Map();
  const definitions = new Map();
  registerSettings({ registerTool: (name, definition, handler) => { tools.set(name, handler); definitions.set(name, definition); } }, ctxFromClaims(claims));
  return { definitions, change: async (key, value) => (await tools.get("change_setting")({ key, value })).content[0].text };
}

test("the network setting's description distinguishes proxy enforcement from direct-host policy", () => {
  const description = settingsTools(claimsOf(ADMIN_ID)).definitions.get("change_setting").description;
  assert.match(description, /ordinary proxy-mode containers/i);
  assert.match(description, /\/sudo direct-host.*advisory.*no OS-level egress cutoff/i);
  assert.match(description, /legacy open-bridge.*rawNetwork.*advisory/i);
  assert.match(description, /Raw protocols tunnelled through the proxy remain subject to this policy/);
  assert.match(description, /any public host.*no domain allowlist/i);
  assert.match(description, /off limits.*engine endpoints.*selected connectors/i);
  assert.match(description, /Private and loopback addresses are refused unless an organization admin approved that exact host and port for this channel/);
  assert.match(description, /cloud-metadata addresses are always refused/i);
  assert.doesNotMatch(description, /raw sockets make the policy advisory|Private, loopback and cloud-metadata.*never reachable/);
  const guide = readFileSync(new URL("../src/gateway/gateway-usage/references/administration.md", import.meta.url), "utf8");
  assert.match(guide, /private and loopback addresses are refused unless an organization admin approved that exact host and port for this channel/);
  assert.match(guide, /Cloud-metadata addresses are always refused/);
  assert.match(description, /no host credential files or mounts/);
});

test("network scope guidance directs another channel's request to its own controls or an admin", () => {
  const definition = settingsTools(claimsOf(ADMIN_ID, { engine: "codex" })).definitions.get("change_setting");
  assert.match(definition.description, /changes only the conversation this turn runs in/i);
  assert.match(definition.description, /another channel.*tell the user.*\/settings.*request in that channel.*ask an admin/i);
  assert.deepEqual(Object.keys(definition.inputSchema), ["key", "value"], "no foreign channel argument is offered");
});

test("network authorization refusal names who may, without changing the policy", async () => {
  await setUser("U_POLICY_MEMBER", { name: "Policy Member", isAdmin: false, approved: true });
  const before = await getChannelMeta(entry.slug);
  const auditCount = policyEvents().length;
  // The gate refuses a member first, with no card …
  const { withGatewayClient } = await import("./fixtures/gateway-tool-listing.ts");
  const refused = await withGatewayClient(claimsOf("U_POLICY_MEMBER", { engine: "codex" }), async (client) => (await client.callTool({ name: "change_setting", arguments: { key: "posture.network", value: before.allowNetwork ? "off" : "on" } })).content[0].text);
  assert.equal(refused, "🚫 Only organization admins can change that. Nothing was changed.");
  // … and the settings layer behind it refuses the same caller in its own words.
  assert.equal(await settingsTools(claimsOf("U_POLICY_MEMBER", { engine: "codex" })).change("posture.network", before.allowNetwork ? "off" : "on"),
    "🚫 Only organization admins can change that. Nothing was changed.");
  assert.deepEqual(await getChannelMeta(entry.slug), before);
  assert.equal(policyEvents().length, auditCount);
});

test("the agent's network change logs the change with the chat author", async () => {
  const { change } = settingsTools(claimsOf(ADMIN_ID));
  const before = policyEvents().length;
  assert.match(await change("posture.network", "off"), /^✅ Network OFF/);
  assert.equal((await getChannelMeta(entry.slug)).allowNetwork, false);

  const events = policyEvents();
  assert.equal(events.length, before + 1);
  const e = events[0];
  assert.deepEqual(e.keys, ["allowNetwork"]);
  assert.deepEqual(e.changes.allowNetwork, { from: true, to: false });
  assert.equal(e.actor, ADMIN_ID, "chat changes name the person who made them");
  assert.equal(e.author, ADMIN_ID, "and land in the author column the audit feed filters by");
  assert.equal(e.source, "mcp");

  // A no-op flip still writes nothing: the diff, not the call, decides.
  const noop = policyEvents().length;
  assert.equal(await change("posture.network", "off"), "Nothing changed: this conversation already has that.");
  assert.equal(policyEvents().length, noop, "re-setting the same value is not a change");
});

test("the network-on response preserves the approved private route exception", async () => {
  const previousProvider = egressProvider();
  setEgressProvider({ running: () => true, socketDirFor: () => "/unused-test-socket", caBundlePath: () => "/unused-test-ca" });
  const { change } = settingsTools(claimsOf(ADMIN_ID));
  try {
    const result = await change("posture.network", "on");
    assert.match(result, /private and loopback destinations require organization-admin approval for the exact host and port/);
    assert.match(result, /cloud-metadata addresses stay blocked/);
  } finally {
    await change("posture.network", "off");
    setEgressProvider(previousProvider);
  }
});

test("a saved admin-mode card and the workdir twin are audited too", async () => {
  const ctx = ctxFromClaims(claimsOf(ADMIN_ID, { origin: "approval" }));
  // A saved card leaving Admin mode, applied on the click as the daemon does.
  const { createGatewayMcpServer } = await import("../src/mcp/gateway-server.js");
  const applied = await createGatewayMcpServer(ctx).invokeApproved("change_setting", { key: "posture.mode", value: "worker" });
  assert.equal(applied.ok, true, applied.text);
  assert.deepEqual(policyEvents()[0].changes.adminMode, { from: true, to: false });
  assert.equal(policyEvents()[0].source, "mcp");

  // The work folder is a setting since 0.7.3: clearing it from a chat turn audits the same row.
  const { change } = settingsTools(claimsOf(ADMIN_ID));
  assert.match(await change("workspace.workDir", "none"), /^✅ Reverted to the default gateway working folder \(on the next message\)\./);
  const e = policyEvents()[0];
  assert.deepEqual(e.keys, ["workDir"]);
  assert.deepEqual(e.changes.workDir, { from: PROJECT_DIR, to: "" });
  assert.equal(e.actor, ADMIN_ID);
});


test("web base-mode saves preserve independent options and canonicalize the Worker fallback", async () => {
  const fixture = await upsertChannelEntry("C_MODE_OPTIONS_WEB", { name: "mode-options-web", type: "channel", isDM: false });
  await saveChannelMeta(fixture.slug, { ...defaultChannelMeta({ channelId: "C_MODE_OPTIONS_WEB", name: "mode-options-web", type: "channel" }), autoMode: true, cleanMode: true });
  for (const profile of ["admin", "worker", "admin"]) {
    const result = await request("/channels/C_MODE_OPTIONS_WEB/meta", { method: "PUT", body: { profile } });
    assert.equal(result.response.status, 200);
    const stored = await getChannelMeta(fixture.slug);
    assert.equal(stored.autoMode, true);
    assert.equal(stored.cleanMode, true);
    assert.equal(stored.allowBash, true);
    assert.equal(stored.adminMode, profile === "admin");
  }
  await request("/channels/C_MODE_OPTIONS_WEB/meta", { method: "PUT", body: { profile: "read" } });
  const read = await getChannelMeta(fixture.slug);
  assert.equal(read.autoMode, false);
  assert.equal(read.cleanMode, true);
  assert.equal(read.allowBash, false);
  await request("/channels/C_MODE_OPTIONS_WEB/meta", { method: "PUT", body: { profile: "worker", autoMode: true, cleanMode: false } });
  const auto = await getChannelMeta(fixture.slug);
  assert.equal(auto.autoMode, true);
  assert.equal(auto.cleanMode, false);
});
