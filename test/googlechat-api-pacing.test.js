// Google Chat REST client: per-space write pacing (1 write/s, shared by every app in a space),
// retries with jitter that honor Retry-After, and creates that can be retried without ever posting
// twice (Google's documented `requestId` idempotency).
import test from "node:test";
import assert from "node:assert/strict";
import { createChatApi, MAX_RETRY_AFTER_MS } from "../src/platforms/googlechat/api.js";
import { createSpacePacer, parseRetryAfter, backoffDelay, retryDelay, PacerBacklogError } from "../src/platforms/googlechat/write-pacer.ts";

const auth = { token: async () => "t", reset() {} };
const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const fail = (status, headers = {}) => ({ ok: false, status, headers: new Headers(headers), json: async () => ({}), text: async () => "busy" });

function clock() {
  const state = { at: 1_000_000, slept: [] };
  state.now = () => state.at;
  state.sleep = async (ms) => { state.slept.push(ms); state.at += ms; };
  return state;
}

test("writes to one space are paced one second apart; other spaces and reads are not held", async () => {
  const c = clock();
  const seen = [];
  const api = createChatApi({ auth, now: c.now, sleep: c.sleep, fetchImpl: async (url, init) => {
    seen.push({ at: c.at, method: init.method, path: new URL(url).pathname });
    return ok({ name: "spaces/A/messages/1", thread: { name: "spaces/A/threads/1" } });
  } });
  await api.createMessage("spaces/A", { text: "one" });
  await api.createMessage("spaces/A", { text: "two" });
  await api.patchMessage("spaces/A/messages/1", { text: "three" });
  await api.createMessage("spaces/B", { text: "elsewhere" });
  await api.getMessage("spaces/A/messages/1");
  const at = seen.map((s) => s.at - 1_000_000);
  assert.deepEqual(at, [0, 1000, 2000, 2000, 2000], "same-space writes 1 s apart; another space and a read go at once");
});

test("concurrent writes to one space keep their order and each get their own slot", async () => {
  const slept = [];
  const order = [];
  // A frozen clock: every write is reserved at the same instant, so the waits show the queue.
  const api = createChatApi({ auth, now: () => 0, sleep: async (ms) => { slept.push(ms); }, fetchImpl: async (_url, init) => { order.push(JSON.parse(init.body).text); return ok({ name: "spaces/A/messages/1" }); } });
  await Promise.all(["a", "b", "c"].map((text) => api.createMessage("spaces/A", { text })));
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(slept, [1000, 2000]);
});

test("a create carries a requestId, and a 5xx or a dropped connection retries with the SAME id", async () => {
  const c = clock();
  const ids = [];
  let n = 0;
  const api = createChatApi({ auth, now: c.now, sleep: c.sleep, random: () => 0.5, fetchImpl: async (url) => {
    ids.push(new URL(url).searchParams.get("requestId"));
    n += 1;
    if (n === 1) return fail(503);
    if (n === 2) throw new TypeError("fetch failed");
    return ok({ name: "spaces/A/messages/1", thread: { name: "spaces/A/threads/1" } });
  } });
  const res = await api.createMessage("spaces/A", { text: "once" });
  assert.equal(res.messageId, "spaces/A/messages/1");
  assert.equal(ids.length, 3);
  assert.match(ids[0], /^[0-9a-f-]{36}$/);
  assert.ok(ids.every((id) => id === ids[0]), "Google returns the first attempt's message for a repeated requestId");

  const fresh = [];
  const api2 = createChatApi({ auth, paceMs: 0, sleep: async () => {}, fetchImpl: async (url) => { fresh.push(new URL(url).searchParams.get("requestId")); return ok({ name: "spaces/A/messages/2" }); } });
  await api2.createMessage("spaces/A", { text: "a" });
  await api2.createMessage("spaces/A", { text: "b" });
  assert.notEqual(fresh[0], fresh[1], "two creates are two messages");
});

test("Retry-After is honored, the backoff is jittered, and a wait beyond the cap is refused, not slept", async () => {
  const c = clock();
  const waits = [];
  let n = 0;
  const api = createChatApi({ auth, paceMs: 0, now: c.now, sleep: c.sleep, random: () => 0, onWait: (w) => waits.push(w),
    fetchImpl: async () => (++n === 1 ? fail(429, { "retry-after": "7" }) : ok({ name: "spaces/A/messages/1" })) });
  await api.getSpace("spaces/A");
  assert.deepEqual(c.slept, [7000], "the server's Retry-After beats the shorter own backoff");
  assert.equal(waits[0].reason, "retry");
  assert.equal(waits[0].status, 429);

  const c2 = clock();
  let calls = 0;
  const api2 = createChatApi({ auth, now: c2.now, sleep: c2.sleep, fetchImpl: async () => { calls += 1; return fail(429, { "retry-after": String(MAX_RETRY_AFTER_MS / 1000 + 60) }); } });
  await assert.rejects(api2.createMessage("spaces/A", { text: "x" }), (err) => err.status === 429 && /asked to wait 90s/.test(err.message) && err.retryAfterMs === 90_000);
  assert.equal(calls, 1, "no silent multi-minute wait");
  // …and the space is slowed for the next write instead of hammering it.
  const before = c2.at;
  await assert.rejects(api2.createMessage("spaces/A", { text: "y" }));
  assert.ok(c2.at - before >= 90_000);

  assert.equal(backoffDelay(1, 500, () => 0), 250);
  assert.equal(backoffDelay(1, 500, () => 1), 500);
  assert.equal(backoffDelay(3, 500, () => 0), 1000);
  assert.equal(retryDelay({ attempt: 2, baseMs: 500, retryAfterMs: 100, random: () => 0 }), 500);
  assert.equal(parseRetryAfter("3"), 3000);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6000);
  assert.equal(parseRetryAfter("soon"), null);
  assert.equal(parseRetryAfter(""), null);
});

test("a 429 on one write slows every write to that space through the shared pacer", async () => {
  const c = clock();
  const seen = [];
  let n = 0;
  const api = createChatApi({ auth, now: c.now, sleep: c.sleep, random: () => 0, fetchImpl: async (_url, init) => {
    seen.push({ at: c.at - 1_000_000, text: JSON.parse(init.body).text });
    return ++n === 1 ? fail(429, { "retry-after": "5" }) : ok({ name: "spaces/A/messages/1" });
  } });
  await api.createMessage("spaces/A", { text: "first" });
  await api.createMessage("spaces/A", { text: "second" });
  assert.deepEqual(seen.map((s) => s.at), [0, 5000, 6000]);
});

test("a 403 is never retried and a write backlog is refused instead of waiting without bound", async () => {
  const c = clock();
  let calls = 0;
  const api = createChatApi({ auth, now: c.now, sleep: c.sleep, fetchImpl: async () => { calls += 1; return fail(403); } });
  await assert.rejects(api.createMessage("spaces/A", { text: "x" }), /403/);
  assert.equal(calls, 1);

  const pacer = createSpacePacer({ intervalMs: 1000, maxWaitMs: 2500, now: () => 0, sleep: async () => {} });
  await pacer.acquire("s");
  await pacer.acquire("s");
  await pacer.acquire("s");
  await assert.rejects(pacer.acquire("s"), PacerBacklogError);
  assert.equal(await pacer.acquire("other"), 0);
});
