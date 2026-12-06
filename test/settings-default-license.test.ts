// The gateway Settings form's default-license change goes through the one function that moves
// the default (src/gateway/default-license.ts makeDefaultLicense), as "Make default" does: the
// conversations that follow the default move with it — every unpinned thread on its next turn —
// and the change is logged. The form still stores the default with the rest of its fields.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createSettingsRouter } = await import("../src/web/routes/settings.js");
const { saveSettings, getEngine, getEnginePool, getSettingsVersion, isEngineEnabled } = await import("../src/config/settings.js");
const { upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { setThreadEngine } = await import("../src/gateway/thread-engine.js");
const { takeFollowDefault, makeDefaultLicense, previewDefaultLicense, threadsToFollow } = await import("../src/gateway/default-license.ts");
const { createLicensesRouter } = await import("../src/web/routes/licenses.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { getDb } = await import("../src/db/index.js");
const { readEvents } = await import("../src/util/logger.js");

type Json = Record<string, any>;
const app = express();
app.use(express.json());
app.use("/api", (createSettingsRouter as (options: Json) => express.Router)({}));
app.use("/api", (createLicensesRouter as (options?: Json) => express.Router)());
app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode || error.status || 500).json({ error: error.message }); });
const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
after(() => { server.closeAllConnections(); server.close(); });
const putTo = async (to: Server, body: Json) => {
  const response = await fetch(`http://127.0.0.1:${(to.address() as AddressInfo).port}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ connectSlack: false, ...body }) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Json };
};
const put = (body: Json) => putTo(server, body);
const moves = (): Json[] => (readEvents as (query: Json) => Json[])({ limit: 200 }).filter((event) => event.event === "engine_default_changed");
const taken = (slug: string, thread: string): string => (takeFollowDefault as (slug: string, thread: string) => string)(slug, thread);

async function conversation(id: string, meta: Json = {}): Promise<string> {
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId: id, name: entry.name, type: "channel", isDM: false, template: "custom", ...meta });
  return entry.slug;
}
const session = (slug: string, thread: string, engine: string) => (saveSession as (slug: string, thread: string, id: string, engine: string) => Promise<unknown>)(slug, thread, `session-${thread}`, engine);

test("a new default on the Settings form moves the unpinned threads that follow it, and is logged", async () => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
  const following = await conversation("C_SET_DEFAULT_FOLLOWS");
  const own = await conversation("C_SET_DEFAULT_OWN", { engine: "claude" });
  await session(following, "5001.001", "claude");
  await session(following, "5001.002", "claude");
  await session(own, "5001.003", "claude");
  await setThreadEngine(following, "5001.002", "claude");
  const before = moves().length, version = getSettingsVersion();

  const saved = await put({ engine: "codex", enginePool: "", settingsVersion: version });
  assert.equal(saved.status, 200);
  assert.equal(getEngine(), "codex");
  const logged = moves();
  assert.equal(logged.length, before + 1);
  const event = logged.find((item) => item.to === "codex" && item.from === "claude") as Json;
  assert.ok(event, "the event names the default that was replaced");
  assert.equal(event.threadsMoving, 1);
  assert.equal(event.author, "admin-ui");
  // One move, for the thread that follows the default; a pinned thread and a conversation with a
  // license of its own keep theirs.
  assert.equal(taken(following, "5001.001"), "codex");
  assert.equal(taken(following, "5001.002"), "");
  assert.equal(taken(own, "5001.003"), "");
});

test("the form's own save decides what is stored: the default and its further licenses in one write", async () => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: false } });
  const version = getSettingsVersion();
  // Switched on and made the default in the same request, which "Make default" alone would refuse.
  const saved = await put({ engine: "codex", enginePool: "", engineEnabled: { codex: true }, settingsVersion: version });
  assert.equal(saved.status, 200);
  assert.equal(isEngineEnabled("codex"), true);
  assert.equal(getEngine(), "codex");
  assert.equal(getEnginePool(), "");
  assert.ok(moves().some((event) => event.from === "claude" && event.to === "codex"));
});

test("a save that leaves the default where it is moves nothing and logs nothing", async () => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
  const slug = await conversation("C_SET_DEFAULT_SAME");
  await session(slug, "5002.001", "codex");
  const before = moves().length;
  assert.equal((await put({ engine: "claude", showMessageCost: true })).status, 200);
  assert.equal((await put({ showMessageCost: false })).status, 200);
  assert.equal(moves().length, before);
  assert.equal(taken(slug, "5002.001"), "");
});

test("a refused save moves nothing", async () => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: false } });
  const slug = await conversation("C_SET_DEFAULT_REFUSED");
  await session(slug, "5003.001", "claude");
  const before = moves().length;
  const refused = await put({ engine: "codex" });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /disabled/);
  // A form filled before somebody else saved is refused as stale, before anything moves.
  saveSettings({ engineEnabled: { claude: true, codex: true } });
  assert.equal((await put({ engine: "codex", settingsVersion: "not-the-version" })).status, 409);
  assert.equal(getEngine(), "claude");
  assert.equal(moves().length, before);
  assert.equal(taken(slug, "5003.001"), "");
});

test("the move follows the form's own write at once, and never writes the default a second time", async (t) => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, slackBotToken: "fixture-bot-token", slackAppToken: "fixture-app-token", slackSigningSecret: "fixture-signing-secret" });
  t.after(() => saveSettings({ slackBotToken: "", slackAppToken: "", slackSigningSecret: "" }));
  const slug = await conversation("C_SET_DEFAULT_ORDER");
  await session(slug, "5004.001", "claude");
  const before = moves().length;
  // The Slack reconnect every save makes takes seconds. Somebody else makes another license the
  // default while it runs.
  const seen: Json = {};
  const slack = {
    snapshot: () => ({ status: "connected", connected: true }),
    connect: async () => {
      seen.default = getEngine();
      seen.logged = moves().length - before;
      seen.marked = taken(slug, "5004.001");
      await (makeDefaultLicense as (engine: string, options?: Json) => Promise<Json>)("claude", { author: "somebody-else" });
      return { status: "connected", connected: true };
    },
  };
  const reconnecting = express();
  reconnecting.use(express.json());
  reconnecting.use("/api", (createSettingsRouter as (options: Json) => express.Router)({ slack }));
  const other = await new Promise<Server>((resolve) => { const started = reconnecting.listen(0, "127.0.0.1", () => resolve(started)); });
  t.after(() => { other.closeAllConnections(); other.close(); });

  const saved = await putTo(other, { engine: "codex", enginePool: "", connectSlack: true, settingsVersion: getSettingsVersion() });
  assert.equal(saved.status, 200);
  // Before the reconnect began the form's default was stored, logged and its thread marked.
  assert.deepEqual(seen, { default: "codex", logged: 1, marked: "codex" });
  // (Threads of the conversations above follow the default too: at least this one moved.)
  assert.equal(saved.body.defaultLicense.previous, "claude");
  assert.ok(saved.body.defaultLicense.threadsMoving >= 1);
  assert.equal(saved.body.defaultLicense.notMoved, undefined);
  // The later change stands: the form's request wrote nothing after it.
  assert.equal(getEngine(), "claude");
  assert.deepEqual(moves().slice(0, moves().length - before).map((event) => `${event.from}>${event.to}:${event.author}`).sort(), ["claude>codex:admin-ui", "codex>claude:somebody-else"]);
});

test("a default that was changed again before the move is left alone: nothing written, moved or logged", async () => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
  const slug = await conversation("C_SET_DEFAULT_SUPERSEDED");
  await session(slug, "5005.001", "claude");
  const before = moves().length, version = getSettingsVersion();
  // The caller says its save replaced claude with codex, yet the stored default is claude again.
  const result = await (makeDefaultLicense as (engine: string, options?: Json) => Promise<Json>)("codex", { author: "admin-ui", replaced: "claude" });
  assert.equal(result.superseded, true);
  assert.equal(result.threadsMoving, 0);
  assert.equal(getEngine(), "claude");
  assert.equal(getSettingsVersion(), version);
  assert.equal(moves().length, before);
  assert.equal(taken(slug, "5005.001"), "");
});

const overrideRows = (): Json[] => getDb().prepare("SELECT slug, thread_key, kind, value FROM thread_overrides ORDER BY slug, thread_key, kind").all() as Json[];
const previewOf = (engine: string) => (previewDefaultLicense as (engine: string) => Promise<Json>)(engine);
const adminPreview = async (engine: string) => {
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/engine-licenses/${encodeURIComponent(engine)}/default-preview`);
  return { status: response.status, body: await response.json() as Json };
};

test("the preview counts the threads a new default would move, and moves and logs nothing", async () => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
  // A seat of a third license: a thread whose session it minted follows the default too.
  const other = (createLicense as unknown as (fields: Json) => { id: string })({ kind: "codex-login", label: "Preview seat", type: "business" });
  const following = await conversation("C_SET_DEFAULT_PREVIEW");
  const own = await conversation("C_SET_DEFAULT_PREVIEW_OWN", { engine: "claude" });
  await session(following, "5006.001", "claude");      // follows, on the old default: moves
  await session(following, "5006.002", "claude");      // pinned: stays
  await setThreadEngine(following, "5006.002", "claude");
  await session(following, "5006.003", "codex");       // already on the new license: stays
  await session(following, "5006.004", other.id);      // follows, on another license: moves
  await session(own, "5006.005", "claude");            // a hard-coded conversation: stays
  const mine = (engine: string) => (threadsToFollow as (engine: string, following: Set<string>) => Json[])(engine, new Set([following]))
    .filter((row) => row.slug === following || row.slug === own).map((row) => row.thread_key).sort();
  assert.deepEqual(mine("codex"), ["5006.001", "5006.004"]);

  const rows = overrideRows(), logged = moves().length, version = getSettingsVersion();
  const preview = await previewOf("codex");
  assert.equal(preview.engine, "codex");
  assert.equal(preview.previous, "claude");
  assert.equal(preview.refusal, undefined);
  assert.ok(preview.threadsMoving >= 2);
  assert.ok(preview.conversationsFollowing >= 1);
  const viaAdmin = await adminPreview("codex");
  assert.equal(viaAdmin.status, 200);
  assert.deepEqual(viaAdmin.body, { ok: true, ...preview } as Json);
  // Nothing was written: no pending move, no event, no settings change.
  assert.deepEqual(overrideRows(), rows);
  assert.equal(moves().length, logged);
  assert.equal(getSettingsVersion(), version);
  assert.equal(getEngine(), "claude");

  // The Settings form's save then moves exactly the threads the preview counted.
  const saved = await put({ engine: "codex", enginePool: "", settingsVersion: version });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.defaultLicense.threadsMoving, preview.threadsMoving);
  assert.equal(moves()[0].threadsMoving, preview.threadsMoving, "the newest event reports the same count");

  // And so does Make default, on the same threads (their sessions did not change).
  await (makeDefaultLicense as (engine: string, options?: Json) => Promise<Json>)("claude");
  const again = await previewOf("codex");
  const made = await (makeDefaultLicense as (engine: string, options?: Json) => Promise<Json>)("codex");
  assert.equal(made.threadsMoving, again.threadsMoving);
  assert.equal(again.threadsMoving, preview.threadsMoving);
  assert.equal(taken(following, "5006.001"), "codex");
  assert.equal(taken(following, "5006.004"), "codex");
  for (const thread of ["5006.002", "5006.003"]) assert.equal(taken(following, thread), "");
  assert.equal(taken(own, "5006.005"), "");
});

test("the preview of a license that cannot be the default answers its refusal and counts no move", async () => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: false } });
  const slug = await conversation("C_SET_DEFAULT_PREVIEW_REFUSED");
  await session(slug, "5007.001", "claude");
  const rows = overrideRows(), logged = moves().length;
  const off = await previewOf("codex");
  assert.match(String(off.refusal), /switched off/);
  assert.equal(off.threadsMoving, 0);
  assert.equal(off.previous, "claude");
  const gone = await adminPreview("no-such-license");
  assert.equal(gone.status, 200);
  assert.match(String(gone.body.refusal), /no longer exists/);
  assert.equal(gone.body.threadsMoving, 0);
  assert.deepEqual(overrideRows(), rows);
  assert.equal(moves().length, logged);
  assert.equal(getEngine(), "claude");
});
