import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { createGraphClient, parseRetryAfter, retryableStatus, retryDelayMs, GraphRequestError } = await import("../src/platforms/msteams/graph-request.ts");
const { createTeamsApi } = await import("../src/platforms/msteams/api.js");

const response = (status, body = {}, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: new Headers(headers),
  json: async () => body, text: async () => JSON.stringify(body), body: null,
});
function fixture(statuses, { headers = {} } = {}) {
  const calls = [], sleeps = [];
  let tokens = 0, resets = 0;
  const auth = { token: async () => `token-${++tokens}`, reset: () => { resets++; } };
  const queue = [...statuses];
  const client = createGraphClient({
    auth, sleep: async ms => { sleeps.push(ms); }, now: () => Date.parse("2026-11-28T10:00:00Z"),
    fetchImpl: async (url, init) => { calls.push({ url, ...init }); const status = queue.shift() ?? 200; return response(status, { id: "x" }, headers[status] || {}); },
  });
  return { client, calls, sleeps, auth, counts: () => ({ tokens, resets }) };
}

test("Retry-After accepts delta-seconds and HTTP dates and ignores garbage", () => {
  const now = Date.parse("2026-11-28T10:00:00Z");
  assert.equal(parseRetryAfter("7", now), 7000);
  assert.equal(parseRetryAfter("Sat, 28 Nov 2026 10:00:05 GMT", now), 5000);
  assert.equal(parseRetryAfter("Sat, 28 Nov 2026 09:00:00 GMT", now), 0);
  assert.equal(parseRetryAfter("soon", now), null);
  assert.equal(parseRetryAfter(undefined, now), null);
  assert.equal(retryDelayMs(1, 45_000, { maxRetryAfterMs: 30_000 }), null);
  assert.equal(retryDelayMs(1, 2_000), 2_000);
  const backoff = retryDelayMs(2, null, { baseDelayMs: 1000, random: () => 1 });
  assert.equal(backoff, 2000);
});

test("only 429 always, and 503 only for a method that cannot duplicate an effect, are retryable", () => {
  for (const method of ["GET", "PUT", "PATCH", "DELETE", "POST"]) assert.equal(retryableStatus(429, method), true);
  for (const method of ["GET", "PUT", "PATCH", "DELETE"]) assert.equal(retryableStatus(503, method), true);
  assert.equal(retryableStatus(503, "POST"), false);
  assert.equal(retryableStatus(503, "POST", true), true);
  for (const status of [400, 403, 404, 409, 500, 502, 504]) assert.equal(retryableStatus(status, "GET"), false);
});

test("a throttled Graph read waits the server's Retry-After, then succeeds", async () => {
  const f = fixture([429, 200], { headers: { 429: { "retry-after": "3" } } });
  assert.deepEqual(await f.client.json("https://graph.microsoft.com/v1.0/subscriptions"), { id: "x" });
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.sleeps, [3000]);
  assert.equal(f.calls[0].redirect, "error");
});

test("a 503 on a POST is never retried; on a GET it is, up to the attempt budget", async () => {
  const post = fixture([503, 200]);
  await assert.rejects(post.client.json("https://graph.microsoft.com/v1.0/subscriptions", { method: "POST", body: { a: 1 } }),
    error => error instanceof GraphRequestError && error.status === 503);
  assert.equal(post.calls.length, 1);
  const get = fixture([503, 503, 503, 200]);
  await assert.rejects(get.client.json("https://graph.microsoft.com/v1.0/chats/x/messages"), error => error.status === 503);
  assert.equal(get.calls.length, 3);
});

test("a Retry-After beyond the cap is surfaced to the caller instead of slept in the request path", async () => {
  const f = fixture([429], { headers: { 429: { "retry-after": "120" } } });
  await assert.rejects(f.client.json("https://graph.microsoft.com/v1.0/subscriptions"), error => error.status === 429 && error.retryAfterMs === 120_000);
  assert.deepEqual(f.sleeps, []);
});

test("a 401 refreshes the token exactly once", async () => {
  const once = fixture([401, 200]);
  await once.client.json("https://graph.microsoft.com/v1.0/subscriptions", { method: "POST", body: {} });
  assert.deepEqual(once.counts(), { tokens: 2, resets: 1 });
  assert.equal(once.calls[1].headers.authorization, "Bearer token-2");
  const twice = fixture([401, 401, 200]);
  await assert.rejects(twice.client.json("https://graph.microsoft.com/v1.0/subscriptions"), error => error.status === 401);
  assert.equal(twice.calls.length, 2);
  assert.ok(!String(twice.calls.map(call => call.url)).includes("token"));
});

test("the bearer token is only ever sent to graph.microsoft.com", async () => {
  const f = fixture([200]);
  for (const url of ["https://evil.example/v1.0/me", "http://graph.microsoft.com/v1.0/me", "https://graph.microsoft.com.evil.example/v1.0", "https://user:pw@graph.microsoft.com/v1.0/me"]) {
    await assert.rejects(f.client.fetch(url), /outside graph\.microsoft\.com/);
  }
  assert.equal(f.calls.length, 0);
});

test("Bot Framework: a 429 send waits Retry-After; a 503 send is not repeated; a 503 update is", async () => {
  const sleeps = [];
  const run = statuses => {
    const calls = [];
    const api = createTeamsApi({ auth: { token: async () => "t", reset() {} }, sleep: async ms => { sleeps.push(ms); },
      fetchImpl: async (_url, init) => { calls.push(init.method); const status = statuses.shift() ?? 200; return { ok: status < 300, status, headers: new Headers(status === 429 ? { "retry-after": "2" } : {}), json: async () => ({ id: "1" }), text: async () => "" }; } });
    return { api, calls };
  };
  const throttled = run([429, 200]);
  assert.deepEqual(await throttled.api.sendActivity("19:c@thread.v2", { text: "hi" }), { messageId: "1" });
  assert.deepEqual(sleeps, [2000]);
  const unavailable = run([503, 200]);
  await assert.rejects(unavailable.api.sendActivity("19:c@thread.v2", { text: "hi" }), error => error.status === 503);
  assert.deepEqual(unavailable.calls, ["POST"]);
  for (const status of [500, 502, 504]) {
    const failed = run([status, 200]);
    await assert.rejects(failed.api.sendActivity("19:c@thread.v2", { text: "hi" }), error => error.status === status);
    assert.equal(failed.calls.length, 1);
  }
  const update = run([503, 200]);
  await update.api.updateActivity("19:c@thread.v2", "1", { text: "edit" });
  assert.deepEqual(update.calls, ["PUT", "PUT"]);
  const expired = run([401, 401]);
  await assert.rejects(expired.api.sendActivity("19:c@thread.v2", { text: "hi" }), error => error.status === 401);
  assert.equal(expired.calls.length, 2);
});
