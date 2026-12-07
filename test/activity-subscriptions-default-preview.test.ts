// Activity's "what would Make default move" preview: only an owner who is an organization
// administrator right now gets the count, the same check the change itself makes, and the preview
// moves and logs nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import type { AddressInfo } from "node:net";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Json = Record<string, any>;
const { saveSettings, getEngine } = await import("../src/config/settings.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { previewDefaultLicense } = await import("../src/gateway/default-license.ts");
const { getDb } = await import("../src/db/index.js");
const { readEvents } = await import("../src/util/logger.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await import("../src/web/activity.js") as Json;

const overrideRows = (): Json[] => getDb().prepare("SELECT slug, thread_key, kind, value FROM thread_overrides ORDER BY slug, thread_key, kind").all() as Json[];
const moves = (): Json[] => (readEvents as (query: Json) => Json[])({ limit: 200 }).filter((event) => event.event === "engine_default_changed");

test("on Activity only an administrator owner gets the count a new default would move", async (t) => {
  saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)("C_ACT_DEFAULT_PREVIEW", { name: "act-default-preview", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId: "C_ACT_DEFAULT_PREVIEW", name: entry.name, type: "channel", isDM: false, template: "custom" });
  await (saveSession as (slug: string, thread: string, id: string, engine: string) => Promise<unknown>)(entry.slug, "6001.001", "session-6001.001", "claude");

  const readSubscriptions = async () => ({ refreshAfterSeconds: 600, subscriptions: [] });
  const app = express();
  let base = "";
  app.use("/activity", createActivityRouter({ getClient: () => ({}), getTeamId: () => "TDEFPREVIEW", getBaseUrl: () => base, readSubscriptions }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => { resetActivityStateForTests(); server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const open = async (ownerId: string, isAdmin: boolean) => {
    await setUser(ownerId, { approved: true, isAdmin });
    const launch = createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TDEFPREVIEW" });
    const exchange = await fetch(base + "/activity/exchange", { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(launch).hash.slice(1) }) });
    assert.equal(exchange.status, 200);
    const session = await exchange.json() as Json;
    return { url: base + session.url, cookie: String(exchange.headers.get("set-cookie")).split(";")[0] };
  };
  const preview = async (who: { url: string; cookie: string }, engine = "codex") => {
    const response = await fetch(who.url + `/api/subscriptions/${engine}/default-preview`, { headers: { cookie: who.cookie } });
    return { status: response.status, body: await response.json() as Json };
  };
  const member = await open("U_DEF_PREVIEW_MEMBER", false);
  const admin = await open("U_DEF_PREVIEW_ADMIN", true);
  const rows = overrideRows(), logged = moves().length;

  const refused = await preview(member);
  assert.equal(refused.status, 403, "a member gets no count");
  assert.match(refused.body.error, /organization administrator/);
  assert.equal(Object.hasOwn(refused.body, "threadsMoving"), false);

  const counted = await preview(admin);
  assert.equal(counted.status, 200);
  const expected = await (previewDefaultLicense as (engine: string) => Promise<Json>)("codex");
  assert.deepEqual(counted.body, { ok: true, ...expected } as Json);
  assert.ok(counted.body.threadsMoving >= 1);
  assert.equal(counted.body.previous, "claude");
  assert.equal((await fetch(base + "/activity/not-a-session/api/subscriptions/codex/default-preview")).status, 401, "no session, no count");

  // A license that cannot be the default: its refusal, nothing counted.
  saveSettings({ engineEnabled: { claude: true, codex: false } });
  const off = await preview(admin);
  assert.equal(off.status, 200);
  assert.match(String(off.body.refusal), /switched off/);
  assert.equal(off.body.threadsMoving, 0);

  // Demoted: the count is gone at once.
  await setUser("U_DEF_PREVIEW_ADMIN", { isAdmin: false });
  assert.equal((await preview(admin)).status, 403);

  // Nothing was moved, written or logged by any of it.
  assert.deepEqual(overrideRows(), rows);
  assert.equal(moves().length, logged);
  assert.equal(getEngine(), "claude");
});
