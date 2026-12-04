// "Make default": the gateway default moves to a license, every conversation without a license of
// its own follows it — existing unpinned threads included, once — and hard-coded channels and
// pinned threads keep theirs. Drives the real orchestrator against the stub CLIs on PATH.
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings, getSettings, getEngine } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { getSessionEngine } = await import("../src/gateway/sessions.js");
const { setThreadEngine } = await import("../src/gateway/thread-engine.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { defaultRefusal, licenseDefaultFacts, makeDefaultLicense, takeFollowDefault, FOLLOW_DEFAULT_KIND } = await import("../src/gateway/default-license.ts");
const { getDb } = await import("../src/db/index.js");
const { readEvents } = await import("../src/util/logger.js");

const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-default" } })).toString("base64url")}.fixture`;
const signedInLicense = (label) => {
  const record = createLicense({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(record.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(record.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "lic-default" } }), { mode: 0o600 });
  return record;
};
const fresh = (extra = {}) => {
  resetEngineCooldowns();
  saveSettings({ engineLicenses: [], engine: "codex", enginePool: "", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true }, composioMode: "personal", ...extra });
};
const channel = async (id, name, meta = {}) => {
  const entry = await upsertChannelEntry(id, { name, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: id, name: entry.name, type: "im", isDM: true, template: "custom", cleanMode: true, allowNetwork: false, ...meta });
  return entry;
};
const turn = (channelId, authorId, text, threadKey) => runMessage({
  channelId, authorId, text, threadKey, origin: "slack_foreground", preferCold: true,
  getFallbackContext: async () => "Conversation context\n\n",
});
const enable = (...ids) => saveSettings({ engineEnabled: { ...getSettings().engineEnabled, ...Object.fromEntries(ids.map((id) => [id, true])) } });

test("only a switched-on license every conversation may use can be the default", () => {
  fresh();
  assert.match(defaultRefusal("no-such-license"), /no longer exists/);
  assert.match(defaultRefusal("codex-channel"), /each channel's own account|limited to one conversation/);
  const off = signedInLicense("Switched off seat");
  saveSettings({ engineEnabled: { ...getSettings().engineEnabled, [off.id]: false } });
  assert.match(defaultRefusal(off.id), /switched off/);
  enable(off.id);
  assert.equal(defaultRefusal(off.id), "");
});

test("Make default moves the default and every unpinned thread that follows it, and nothing hard-coded", async () => {
  fresh();
  const second = signedInLicense("Second seat");
  enable(second.id);
  await setUser("U_DEF_LIC", { name: "Default Mover", approved: true, isAdmin: false });
  const following = await channel("D_DEF_FOLLOW", "def-follow");
  const hardcoded = await channel("D_DEF_HARD", "def-hard", { engine: "codex" });
  await turn("D_DEF_FOLLOW", "U_DEF_LIC", "first", "3001.001");
  await turn("D_DEF_FOLLOW", "U_DEF_LIC", "first", "3001.002");
  await turn("D_DEF_HARD", "U_DEF_LIC", "first", "3001.003");
  await setThreadEngine(following.slug, "3001.002", "codex");
  assert.equal(await getSessionEngine(following.slug, "3001.001"), "codex");

  const facts = await licenseDefaultFacts();
  assert.equal(facts.engine, "codex");
  assert.equal(facts.licenses.codex.isDefault, true);
  assert.equal(facts.licenses[second.id].canBeDefault, true);
  assert.deepEqual(facts.licenses.codex.channels.map((item) => item.channelId), ["D_DEF_HARD"], "the channel whose own license it is");
  assert.equal(facts.licenses.codex.threads, 1);
  assert.deepEqual(facts.licenses.codex.threadChannels.map((item) => [item.channelId, item.threads]), [["D_DEF_FOLLOW", 1]]);

  const result = await makeDefaultLicense(second.id, { author: "U_ADMIN_FIXTURE" });
  assert.equal(result.previous, "codex");
  assert.equal(getEngine(), second.id);
  assert.equal(result.threadsMoving, 1, "only the unpinned thread of the channel that follows the default");
  assert.ok(readEvents({ limit: 20 }).some((event) => event.event === "engine_default_changed" && event.to === second.id && event.from === "codex"));

  const moved = await turn("D_DEF_FOLLOW", "U_DEF_LIC", "second", "3001.001");
  assert.equal(moved.engine, second.id);
  assert.equal(await getSessionEngine(following.slug, "3001.001"), second.id);
  assert.equal(moved.isNew, true, "a fresh session on the new license");
  await turn("D_DEF_FOLLOW", "U_DEF_LIC", "pinned", "3001.002");
  assert.equal(await getSessionEngine(following.slug, "3001.002"), "codex", "a pinned thread keeps its license");
  await turn("D_DEF_HARD", "U_DEF_LIC", "hard-coded", "3001.003");
  assert.equal(await getSessionEngine(hardcoded.slug, "3001.003"), "codex", "a hard-coded channel keeps its license");
  const fresher = await turn("D_DEF_FOLLOW", "U_DEF_LIC", "new thread", "3001.004");
  assert.equal(fresher.engine, second.id, "a new thread starts on the new default");
});

test("a thread's pending move is one-shot and the current default can be re-applied", async () => {
  fresh();
  const entry = await channel("D_DEF_ONCE", "def-once");
  const db = getDb();
  db.prepare("INSERT INTO sessions(slug, thread_key, session_id, engine) VALUES(?, ?, ?, ?) ON CONFLICT(slug, thread_key) DO UPDATE SET session_id = excluded.session_id, engine = excluded.engine")
    .run(entry.slug, "3002.001", "fixture-session", "claude");
  const result = await makeDefaultLicense("codex");
  assert.equal(result.previous, "codex", "the current default can be re-applied to move stragglers");
  assert.ok(result.threadsMoving >= 1);
  assert.equal(takeFollowDefault(entry.slug, "3002.001"), "codex");
  assert.equal(takeFollowDefault(entry.slug, "3002.001"), "", "one-shot");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM thread_overrides WHERE slug = ? AND kind = ?").get(entry.slug, FOLLOW_DEFAULT_KIND).n, 0);
});

test("the default's further licenses stay with its harness", async () => {
  fresh();
  const a = signedInLicense("Pool A"), b = signedInLicense("Pool B");
  enable(a.id, b.id);
  saveSettings({ enginePool: [a.id, b.id] });
  await makeDefaultLicense(a.id);
  assert.deepEqual(getSettings().enginePool, [b.id], "same harness: the list minus the new default");
  await makeDefaultLicense("claude");
  assert.equal(getSettings().enginePool, "", "another harness: the list belonged to the old one");
  await assert.rejects(makeDefaultLicense("codex-channel"), { statusCode: 400 });
});

test("on Activity only an administrator owner sees the defaults and may change them, with the session's CSRF token", async (t) => {
  fresh();
  const { default: express } = await import("express");
  const { once } = await import("node:events");
  const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await import("../src/web/activity.js");
  const second = signedInLicense("Activity seat");
  enable(second.id);
  const readSubscriptions = async () => ({ refreshAfterSeconds: 600, subscriptions: [{ provider: "codex", name: "Codex", status: "ok", windows: [] }, { provider: second.id, name: "Codex · Activity seat", status: "ok", windows: [] }] });
  const app = express();
  let base;
  app.use("/activity", createActivityRouter({ getClient: () => ({}), getTeamId: () => "TDEFLIC", getBaseUrl: () => base, readSubscriptions }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { resetActivityStateForTests(); server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const open = async (ownerId, isAdmin) => {
    await setUser(ownerId, { approved: true, isAdmin });
    const launch = createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TDEFLIC" });
    const exchange = await fetch(base + "/activity/exchange", { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(launch).hash.slice(1) }) });
    assert.equal(exchange.status, 200);
    const session = await exchange.json();
    const cookie = exchange.headers.get("set-cookie").split(";")[0];
    const html = await (await fetch(base + session.url, { headers: { cookie } })).text();
    const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(html)?.[1];
    assert.ok(csrf);
    return { url: base + session.url, cookie, csrf };
  };
  const member = await open("U_DEF_MEMBER", false);
  const admin = await open("U_DEF_ADMIN", true);
  const read = async (who) => (await fetch(who.url + "/api/subscriptions", { headers: { cookie: who.cookie } })).json();
  const post = (who, csrf) => fetch(who.url + `/api/subscriptions/${second.id}/default`, { method: "POST", headers: { cookie: who.cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf ?? who.csrf }, body: "{}" });

  const plain = await read(member);
  assert.ok(plain.subscriptions.every((row) => !Object.hasOwn(row, "defaults")) && !plain.canManageDefaults);
  const managed = await read(admin);
  assert.equal(managed.canManageDefaults, true);
  assert.equal(managed.subscriptions[0].defaults.isDefault, true);
  assert.equal(managed.subscriptions[1].defaults.canBeDefault, true);

  assert.equal((await post(member)).status, 403, "a member cannot change the default");
  assert.equal((await post(admin, "forged")).status, 403, "the session's CSRF token is required");
  assert.equal(getEngine(), "codex");
  const changed = await post(admin);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).engine, second.id);
  assert.equal(getEngine(), second.id);
  await setUser("U_DEF_ADMIN", { isAdmin: false });
  assert.ok((await read(admin)).subscriptions.every((row) => !Object.hasOwn(row, "defaults")), "a demoted admin loses the controls at once");
});
