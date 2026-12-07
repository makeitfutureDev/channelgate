// Google Chat people are keyed in the gateway by e-mail (the transport records their Chat resource
// name `users/NNN` as `googleChatUserName`), and a direct message is opened by that resource name.
// Every caller passes the gateway's own id; the Google Chat connector resolves an e-mail to the
// recorded resource name, and nothing recorded means no direct message — never a guess, never a
// public post. Covered: postDirectMessage itself, the scheduler's dm-on-match result and its
// failure-streak notice, and the admin sign-in code delivery (the default adminIdentityDelivery).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
const { createGoogleChatConnector } = await import("../src/platforms/googlechat/connector.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { postDirectMessage } = await import("../src/platforms/notify.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { setUser } = await import("../src/config/store.js");
const { addSchedule, getSchedules, deleteSchedule } = await import("../src/config/schedules.js");
const scheduler = await import("../src/gateway/scheduler.js");
const { saveSettings } = await import("../src/config/settings.js");
const { hashPassword } = await import("../src/web/security.js");
const { createWebApp } = await import("../src/web/app.js");

type Call = { op: string; user?: string; space?: string; body?: { text?: string } };

// A recording Chat API: the direct message with `users/NNN` is the space `spaces/DM-NNN`.
function chatFixture() {
  const calls: Call[] = [];
  const api = {
    async findDirectMessage(user: string) { calls.push({ op: "dm", user }); return `spaces/DM-${user.slice("users/".length)}`; },
    async createMessage(space: string, body: { text?: string }) {
      calls.push({ op: "create", space, body });
      return { messageId: `${space}/messages/${calls.length}`, threadName: "" };
    },
    async patchMessage(name: string) { return { messageId: name }; },
    async deleteMessage() {},
    async listMembers() { return []; },
  };
  const connector = createGoogleChatConnector({ capabilities: googleChatAdapter.capabilities, api } as never);
  const created = () => calls.filter(call => call.op === "create");
  return { calls, connector, created };
}

function connect(connector: unknown) {
  registerTransport("googlechat", { getConnector: () => connector, snapshot: () => ({ status: "connected", connected: true }) });
}
after(() => { unregisterTransport("googlechat"); scheduler.resetSchedulerState(); });

await setUser("ana-dm@example.com", { name: "Ana", approved: true, googleChatUserName: "users/123" });
await setUser("bo-dm@example.com", { name: "Bo", approved: true });

test("a direct message to an e-mail-keyed Google Chat person opens their recorded users/NNN", async () => {
  const { calls, connector, created } = chatFixture();
  const sent = await postDirectMessage(connector, { userId: "ana-dm@example.com", text: "hello Ana" });
  assert.ok(sent?.messageId, "the message is delivered");
  assert.deepEqual(calls.filter(call => call.op === "dm").map(call => call.user), ["users/123"]);
  assert.deepEqual(created().map(call => [call.space, call.body?.text]), [["spaces/DM-123", "hello Ana"]]);
});

test("an e-mail with no recorded resource name sends nothing and opens nothing", async () => {
  const { calls, connector } = chatFixture();
  assert.equal(await postDirectMessage(connector, { userId: "bo-dm@example.com", text: "hello Bo" }), null);
  assert.equal(await postDirectMessage(connector, { userId: "nobody-dm@example.com", text: "hello?" }), null);
  assert.deepEqual(calls, [], "no directory lookup, no guessed recipient, no public post");
});

test("a resource name and a bare id still address the person directly", async () => {
  const { calls, connector, created } = chatFixture();
  await postDirectMessage(connector, { userId: "users/456", text: "by resource" });
  await postDirectMessage(connector, { userId: "789", text: "by bare id" });
  assert.deepEqual(calls.filter(call => call.op === "dm").map(call => call.user), ["users/456", "users/789"]);
  assert.deepEqual(created().map(call => call.space), ["spaces/DM-456", "spaces/DM-789"]);
});

test("an injected user loader is the one the lookup reads", async () => {
  const calls: Call[] = [];
  const connector = createGoogleChatConnector({ capabilities: googleChatAdapter.capabilities,
    loadUsers: async () => ({ "cy-dm@example.com": { googleChatUserName: "users/321" }, "dee-dm@example.com": { googleChatUserName: "not-a-resource" } }),
    api: { async findDirectMessage(user: string) { calls.push({ op: "dm", user }); return "spaces/DM"; } } } as never);
  assert.equal(await connector.openDm("cy-dm@example.com"), "spaces/DM");
  assert.equal(await connector.openDm("dee-dm@example.com"), "", "only a real users/NNN is used");
  assert.deepEqual(calls.map(call => call.user), ["users/321"]);
});

test("a conditional schedule's finding reaches its Google Chat creator by direct message", async () => {
  const { connector, created } = chatFixture();
  connect(connector);
  const sched = addSchedule({ channelId: "gchat:spaces/QUIETDM", slug: "gchat-quiet-dm", createdBy: "ana-dm@example.com",
    intervalDays: 14, runAt: new Date(Date.now() - 60_000).toISOString(), delivery: "dm-on-match",
    matchPrefix: "FOUND:", prompt: "Check the docs", description: "Docs check" } as never);
  try {
    await scheduler.runSchedule(sched, { runner: async () => ({ content: "FOUND: a new page", engine: "claude" }) });
    assert.deepEqual(created().map(call => call.space), ["spaces/DM-123"]);
    assert.match(String(created()[0].body?.text), /^FOUND: a new page/);
    assert.equal(getSchedules().find((row: any) => row.id === sched.id)?.lastStatus?.startsWith("error"), false, "delivered, not a delivery failure");
  } finally {
    deleteSchedule(sched.id);
    unregisterTransport("googlechat");
  }
});

test("three failures in a row are told to the Google Chat creator by direct message", async () => {
  const { created } = (() => { const f = chatFixture(); connect(f.connector); return f; })();
  const sched = addSchedule({ channelId: "gchat:spaces/STREAKDM", slug: "gchat-streak-dm", createdBy: "ana-dm@example.com",
    intervalDays: 1, runAt: new Date(Date.now() - 60_000).toISOString(), prompt: "Fail", description: "Flaky task" } as never);
  try {
    for (let i = 0; i < 3; i++) {
      const current = getSchedules().find((row: any) => row.id === sched.id)!;
      await scheduler.runSchedule({ ...current, enabled: true, executionState: "" }, {
        runner: async () => { throw Object.assign(new Error("fixture failure"), { details: { replaySafe: true } }); } });
    }
    const dms = created().filter(call => call.space === "spaces/DM-123");
    assert.equal(dms.length, 1, "one streak notice, in the creator's direct message");
    assert.match(String(dms[0].body?.text), /Flaky task\* failed 3 runs in a row/);
  } finally {
    deleteSchedule(sched.id);
    unregisterTransport("googlechat");
  }
});

test("the admin identity code reaches a Google Chat administrator's recorded users/NNN, and nobody else", async (t) => {
  const password = "disposable-gchat-dm-known-id";
  saveSettings({ publicUrl: "", adminPassword: await hashPassword(password), apiKey: "" });
  await setUser("admin-dm@example.com", { name: "Chat admin", isAdmin: true, googleChatUserName: "users/900" });
  await setUser("admin-nores-dm@example.com", { name: "Chat admin without resource", isAdmin: true });
  const { calls, connector, created } = chatFixture();
  connect(connector);
  t.after(() => unregisterTransport("googlechat"));
  const app = createWebApp({});
  const server: any = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${server.address().port}`;
  async function request(route: string, body?: unknown, cookie = "") {
    const response = await fetch(`${base}${route}`, { method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-CG-Request": "1", Origin: base, Cookie: cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] || "" };
  }
  const login = await request("/api/login", { password });
  assert.equal(login.status, 200);
  const proof = await request("/api/auth/link/options", { userId: "admin-dm@example.com" }, login.cookie);
  assert.equal(proof.status, 200, JSON.stringify(proof.body));
  assert.deepEqual(created().map(call => call.space), ["spaces/DM-900"]);
  assert.match(String(created()[0].body?.text), /Your verification code is: \d{8}/);
  const unreachable = await request("/api/auth/link/options", { userId: "admin-nores-dm@example.com" }, login.cookie);
  assert.equal(unreachable.status, 503, "an administrator with no recorded resource name cannot be reached");
  assert.equal(created().length, 1, "never a public conversation, never a guessed recipient");
  assert.deepEqual(calls.filter(call => call.op === "dm").map(call => call.user), ["users/900"]);
});
