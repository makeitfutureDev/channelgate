// The release headers and the epoch gate (src/web/ui-headers.ts) on both routers: the admin app's
// /api and an Activity session's /activity/<id>/api. Headers only on an authorized JSON answer;
// a tab running a revoked release is refused reads, writes and its live stream.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
const { getDb } = await import("../src/db/index.js");
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { activityApp, harnessOverlay, overlaySource } = await import("./ui-browser-fixture.ts");
const { UI_API_VERSION } = await import("../src/web/ui-contract.ts");

beforeEach(() => {
  for (const table of ["users", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

const HEADERS = ["x-cg-ui", "x-cg-api", "x-cg-ui-epoch"];
const none = (response: Response, what: string) => {
  for (const header of HEADERS) assert.equal(response.headers.get(header), null, `${what}: no ${header}`);
};

// The admin app over HTTP with an injected release source, and an administrator's cookie.
async function adminApp(t: any, source = overlaySource(harnessOverlay())) {
  saveSettings({ publicUrl: "", adminPassword: "disposable-ui-headers-fixture", apiKey: "" });
  await setUser("UHEADERADMIN", { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("UHEADERADMIN"));
  const app = createWebApp({ uiSource: source });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { base: `http://localhost:${(server.address() as AddressInfo).port}`, cookie, source };
}

// One SSE response read frame by frame: `next(event)` is its next frame of that event, or null
// when the stream ends first; `ends()` whether the server closes it.
function sse(response: Response) {
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(event: string, timeoutMs = 3000): Promise<unknown> {
      const timer = setTimeout(() => reader.cancel(), timeoutMs);
      try {
        while (true) {
          const frames = buffer.split("\n\n");
          buffer = frames.pop()!;
          const index = frames.findIndex(frame => frame.startsWith(`event: ${event}\n`));
          if (index >= 0) {
            buffer = frames.slice(index + 1).map(frame => frame + "\n\n").join("") + buffer;
            return JSON.parse(frames[index].split("data: ")[1]);
          }
          const { value, done } = await reader.read();
          if (done) return null;
          buffer += decoder.decode(value, { stream: true });
        }
      } finally { clearTimeout(timer); }
    },
    async ends(timeoutMs = 3000) {
      const timer = setTimeout(() => reader.cancel(), timeoutMs);
      try { while (!(await reader.read()).done) { /* drain */ } return true; } catch { return false; } finally { clearTimeout(timer); }
    },
    close() { reader.cancel().catch(() => {}); },
  };
}
const nextEvent = (response: Response, event: string) => { const stream = sse(response); return stream.next(event).finally(() => stream.close()); };

test("no release header on a refusal, an unauthenticated route or a webhook; all three on an authorized JSON answer", async (t) => {
  const admin = await adminApp(t);
  const refused = await fetch(`${admin.base}/api/x`);
  assert.equal(refused.status, 401);
  none(refused, "/api/x without a session");
  const health = await fetch(`${admin.base}/api/health`);
  assert.equal(health.status, 200);
  none(health, "unauthenticated /api/health");
  const webhook = await fetch(`${admin.base}/api/teams/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.ok(webhook.status >= 400, "the Teams webhook refuses an unsigned post");
  none(webhook, "/api/teams/messages");
  const authorized = await fetch(`${admin.base}/api/channels`, { headers: { cookie: admin.cookie } });
  assert.equal(authorized.status, 200);
  const current = (await (await fetch(`${admin.base}/api/health`, { headers: { cookie: admin.cookie } })).json() as any).uiView;
  assert.match(current.revision, /^[0-9a-f]{64}$/);
  assert.equal(authorized.headers.get("x-cg-ui"), current.revision);
  assert.equal(authorized.headers.get("x-cg-api"), String(UI_API_VERSION));
  assert.equal(authorized.headers.get("x-cg-ui-epoch"), "0");
  const missing = await fetch(`${admin.base}/api/no-such-route`, { headers: { cookie: admin.cookie } });
  assert.ok(missing.status >= 400);
  none(missing, "an authorized error");

  const f = await activityApp(t);
  const session = await f.signIn("slack");
  const anonymous = await fetch(`${session.base}/api/threads`);
  assert.equal(anonymous.status, 401);
  none(anonymous, "/activity/<id>/api/threads without the cookie");
  const threads = await f.get(session, "/api/threads");
  assert.equal(threads.status, 200);
  assert.equal(threads.headers.get("x-cg-ui"), f.store.current()!.revision);
  assert.equal(threads.headers.get("x-cg-api"), String(UI_API_VERSION));
  assert.equal(threads.headers.get("x-cg-ui-epoch"), "0");
  await setUser("U_SHELL", { approved: false });
  const revoked = await f.get(session, "/api/threads");
  assert.equal(revoked.status, 403);
  none(revoked, "a revoked account");
});

test("a tab on a revoked release is refused reads, writes and its stream; a release of the same epoch is not", async (t) => {
  const source = overlaySource(harnessOverlay());
  const f = await activityApp(t, { source });
  const session = await f.signIn("slack");
  const first = f.store.current()!.revision;
  // A dashboard-only change of the same epoch: the old revision is still served.
  source.set(harnessOverlay({ files: { "activity/harness.css": "#cg-app{outline:1px solid red}\n" } }));
  const second = f.store.current()!.revision;
  assert.notEqual(second, first);
  assert.equal((await f.get(session, "/api/threads", { "X-CG-UI-Client": first })).status, 200, "same epoch: still allowed");
  assert.deepEqual(await nextEvent(await f.get(session, `/stream?ui=${first}`), "release"), { ui: second, api: UI_API_VERSION, epoch: 0 }, "the stream names the served release");
  // A raised epoch revokes both earlier revisions.
  source.set(harnessOverlay({ epoch: 1, files: { "activity/harness.css": "#cg-app{outline:2px solid red}\n" } }));
  const third = f.store.current()!.revision;
  for (const stale of [first, second, "f".repeat(64)]) {
    const read = await f.get(session, "/api/threads", { "X-CG-UI-Client": stale });
    assert.equal(read.status, 409, "a read");
    assert.equal((await read.json() as { code: string }).code, "ui_reload_required");
    none(read, "a refused read");
    const write = await f.post(session, "/api/theme", { theme: "dark" }, { "X-CG-UI-Client": stale });
    assert.equal(write.status, 409, "a write");
    const stream = await f.get(session, `/stream?ui=${stale}`);
    assert.deepEqual(await nextEvent(stream, "reload-required"), {});
  }
  assert.equal(await sse(await f.get(session, `/stream?ui=${first}`)).ends(), true, "the server closes a stale stream");
  assert.equal((await f.get(session, "/api/threads", { "X-CG-UI-Client": third })).status, 200, "the current release");
  assert.equal((await f.get(session, "/api/threads")).status, 200, "a legacy page sends no revision");
  // While the stream is open, a raise reaches it too.
  const open = sse(await f.get(session, `/stream?ui=${third}`));
  assert.deepEqual(await open.next("release"), { ui: third, api: UI_API_VERSION, epoch: 1 });
  source.set(harnessOverlay({ epoch: 2, files: { "activity/harness.css": "#cg-app{outline:3px solid red}\n" } }));
  const fourth = f.store.current()!.revision;
  assert.deepEqual(await open.next("release"), { ui: fourth, api: UI_API_VERSION, epoch: 2 });
  assert.deepEqual(await open.next("reload-required"), {});
  assert.equal(await open.ends(), true);
});

test("the admin app refuses a revoked release's requests and tells its live stream", async (t) => {
  const admin = await adminApp(t);
  const headers = (rev: string) => ({ cookie: admin.cookie, "X-CG-UI-Client": rev });
  const before = ((await (await fetch(`${admin.base}/api/health`, { headers: { cookie: admin.cookie } })).json()) as any).uiView.revision;
  admin.source.set(harnessOverlay({ epoch: 1, files: { "activity/harness.css": "#cg-app{outline:2px solid red}\n" } }));
  const read = await fetch(`${admin.base}/api/channels`, { headers: headers(before) });
  assert.equal(read.status, 409);
  assert.equal((await read.json() as { code: string }).code, "ui_reload_required");
  const write = await fetch(`${admin.base}/api/settings`, { method: "PUT", headers: { ...headers(before), Origin: admin.base, "X-CG-Request": "1", "Content-Type": "application/json" }, body: "{}" });
  assert.equal(write.status, 409);
  const stream = await fetch(`${admin.base}/api/active-runs/stream?ui=${before}`, { headers: { cookie: admin.cookie } });
  assert.equal(stream.status, 200);
  assert.deepEqual(await nextEvent(stream, "reload-required"), {});
  const current = await fetch(`${admin.base}/api/active-runs/stream`, { headers: { cookie: admin.cookie } });
  const release = await nextEvent(current, "release") as { ui: string; epoch: number };
  assert.equal(release.epoch, 1);
  assert.notEqual(release.ui, before);
  // The open paths are never gated: a stale header on health still answers.
  assert.equal((await fetch(`${admin.base}/api/health`, { headers: { "X-CG-UI-Client": before } })).status, 200);
});
