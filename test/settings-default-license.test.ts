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
const { takeFollowDefault } = await import("../src/gateway/default-license.ts");
const { readEvents } = await import("../src/util/logger.js");

type Json = Record<string, any>;
const app = express();
app.use(express.json());
app.use("/api", (createSettingsRouter as (options: Json) => express.Router)({}));
app.use((error: { statusCode?: number; status?: number; message: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(error.statusCode || error.status || 500).json({ error: error.message }); });
const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
after(() => { server.closeAllConnections(); server.close(); });
const put = async (body: Json) => {
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ connectSlack: false, ...body }) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Json };
};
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
