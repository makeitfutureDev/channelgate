// Characterization of what src/gateway/voice/incoming.ts stores and returns: every exported
// operation that touches `user_devices` or `incoming_calls`, pinned row by row with an injected
// clock, so the statements can move behind a store module without changing a column.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";
import type { PushConfig, PushResult } from "../src/gateway/voice/apns.ts";
ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { createIncomingCalls, getIncomingCallList } = await import("../src/gateway/voice/incoming.ts");

const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const config: PushConfig = { enabled: true, teamId: "ABCDE12345", keyId: "FGHIJ67890", bundleId: "com.example.calls",
  privateKey: key.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
const target = { ownerId: "U_OWNER", channelId: "C_ROOM", threadTs: "1700000000.000001" };
const registration = { platform: "ios", kind: "voip", token: "AB".repeat(32), bundleId: config.bundleId, environment: "sandbox", name: "  Desk phone  " };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const START = 5_000_000_000;

type Row = Record<string, unknown>;
const devices = () => getDb().prepare("SELECT * FROM user_devices ORDER BY created_ms, id").all() as Row[];
const calls = () => getDb().prepare("SELECT * FROM incoming_calls ORDER BY created_ms, id").all() as Row[];
const call = (id: string) => ({ ...(getDb().prepare("SELECT * FROM incoming_calls WHERE id=?").get(id) as Row) });
const statusError = (status: number, pattern: RegExp) => (error: unknown) => {
  assert.equal((error as { status?: number }).status, status);
  assert.match((error as Error).message, pattern);
  return true;
};
function seedCall(row: Partial<Record<"id" | "owner_id" | "channel_id" | "thread_ts" | "token_hash" | "title" | "status" | "call_id", string>
  & Record<"created_ms" | "expires_ms" | "ring_ms" | "notified" | "notice_claim_ms", number>>) {
  const full = { id: "seed", owner_id: target.ownerId, channel_id: target.channelId, thread_ts: target.threadTs, token_hash: "", title: "Seeded",
    status: "ringing", created_ms: START, expires_ms: START + 45_000, call_id: "", notified: 0, notice_claim_ms: 0, ring_ms: START, ...row };
  getDb().prepare(`INSERT INTO incoming_calls(id,owner_id,channel_id,thread_ts,token_hash,title,status,created_ms,expires_ms,call_id,notified,notice_claim_ms,ring_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(full.id, full.owner_id, full.channel_id, full.thread_ts, full.token_hash, full.title, full.status,
    full.created_ms, full.expires_ms, full.call_id, full.notified, full.notice_claim_ms, full.ring_ms);
  return full;
}
function fixture(over: { send?: () => Promise<PushResult>; notify?: (status: string) => Promise<void>; authorize?: () => Promise<boolean> } = {}) {
  let clock = START;
  const pushes: Record<string, unknown>[] = [], outcomes: string[] = [];
  const service = createIncomingCalls({
    config: () => config, now: () => clock, voiceEnabled: () => true,
    authorize: over.authorize || (async () => true),
    send: async (_config, _device, payload) => { pushes.push(payload); return over.send ? over.send() : { status: 200, reason: "" }; },
    notify: async (_row, status) => { if (over.notify) await over.notify(status); outcomes.push(status); },
  });
  return { service, pushes, outcomes, tick: (ms: number) => { clock += ms; }, now: () => clock };
}
beforeEach(() => { getDb().exec("DELETE FROM user_devices; DELETE FROM incoming_calls;"); });

test("registerDevice stores one typed row and updates only owner, name and last-seen on re-registration", () => {
  const f = fixture();
  const first = f.service.registerDevice(target.ownerId, registration);
  assert.deepEqual(Object.keys(first), ["ok", "id"]);
  assert.equal(first.ok, true);
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(devices().map((row) => ({ ...row })), [{
    id: first.id, owner_id: "U_OWNER", token: "ab".repeat(32), bundle_id: "com.example.calls", environment: "sandbox",
    name: "Desk phone", created_ms: START, last_seen_ms: START,
  }]);

  f.tick(1_000);
  assert.deepEqual(f.service.registerDevice(target.ownerId, { ...registration, name: 42 }), { ok: true, id: first.id });
  assert.deepEqual(devices().map((row) => ({ ...row })), [{
    id: first.id, owner_id: "U_OWNER", token: "ab".repeat(32), bundle_id: "com.example.calls", environment: "sandbox",
    name: "iPhone", created_ms: START, last_seen_ms: START + 1_000,
  }]);

  // The same token registered by another person moves the row; it is never duplicated.
  f.tick(1_000);
  assert.deepEqual(f.service.registerDevice("U_OTHER", { ...registration, name: "x".repeat(200) }), { ok: true, id: first.id });
  assert.deepEqual(devices().map((row) => ({ ...row })), [{
    id: first.id, owner_id: "U_OTHER", token: "ab".repeat(32), bundle_id: "com.example.calls", environment: "sandbox",
    name: "x".repeat(80), created_ms: START, last_seen_ms: START + 2_000,
  }]);

  assert.throws(() => f.service.registerDevice("", registration), statusError(400, /Invalid iPhone registration/));
  assert.throws(() => f.service.registerDevice(target.ownerId, { ...registration, token: "zz" }), statusError(400, /Invalid iPhone registration/));
  assert.equal(devices().length, 1);
});

test("listDevices returns the listing shape newest first; the tenth device is the last one admitted", () => {
  const f = fixture();
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    ids.push(f.service.registerDevice(target.ownerId, { ...registration, token: i.toString(16).padStart(64, "0"), name: `Phone ${i}` }).id);
    f.tick(10);
  }
  const listed = f.service.listDevices(target.ownerId);
  assert.deepEqual(listed.map((device) => ({ ...device })), ids.map((id, i) => ({
    id, name: `Phone ${i}`, bundleId: "com.example.calls", environment: "sandbox", lastSeen: START + i * 10,
  })).reverse());
  assert.deepEqual(f.service.listDevices("U_NOBODY"), []);
  assert.throws(() => f.service.registerDevice(target.ownerId, { ...registration, token: "ff".repeat(32) }), statusError(429, /Remove an old device/));
  // A device the person already owns is refreshed even at the limit.
  assert.deepEqual(f.service.registerDevice(target.ownerId, { ...registration, token: "0".repeat(64), name: "Phone 0" }), { ok: true, id: ids[0] });
  assert.equal(devices().length, 10);
});

test("removeDevice deletes only the owner's own row", () => {
  const f = fixture();
  const { id } = f.service.registerDevice(target.ownerId, registration);
  assert.deepEqual(f.service.removeDevice("U_OTHER", id), { ok: true });
  assert.equal(devices().length, 1);
  assert.deepEqual(f.service.removeDevice(target.ownerId, "no-such-id"), { ok: true });
  assert.equal(devices().length, 1);
  assert.deepEqual(f.service.removeDevice(target.ownerId, id), { ok: true });
  assert.equal(devices().length, 0);
});

test("request stores a ringing row with the token's hash and returns the delivery figures", async () => {
  const f = fixture();
  f.service.registerDevice(target.ownerId, registration);
  f.tick(500);
  const result = await f.service.request(target, "  Review this thread  ");
  assert.deepEqual(result, { ok: true, id: result.id, delivered: 1, scheduledAt: 0, expiresAt: START + 500 + 45_000 });
  assert.match(result.id, /^[0-9a-f-]{36}$/);
  assert.equal(f.pushes.length, 1);
  const token = String(f.pushes[0].token);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(f.pushes[0], { aps: { "content-available": 1 }, uuid: result.id, channelId: "C_ROOM", threadTs: "1700000000.000001",
    title: "Review this thread", agent: "ChannelGate", token });
  assert.deepEqual(call(result.id), {
    id: result.id, owner_id: "U_OWNER", channel_id: "C_ROOM", thread_ts: "1700000000.000001", token_hash: digest(token),
    title: "Review this thread", status: "ringing", created_ms: START + 500, expires_ms: START + 500 + 45_000,
    call_id: "", notified: 0, notice_claim_ms: 0, ring_ms: START + 500,
  });
});

test("request with a delay stores a scheduled row without a token and delivers nothing", async () => {
  const f = fixture();
  f.service.registerDevice(target.ownerId, registration);
  const result = await f.service.request(target, "Later", 5);
  assert.deepEqual(result, { ok: true, id: result.id, delivered: 0, scheduledAt: START + 300_000, expiresAt: 0 });
  assert.equal(f.pushes.length, 0);
  assert.deepEqual(call(result.id), {
    id: result.id, owner_id: "U_OWNER", channel_id: "C_ROOM", thread_ts: "1700000000.000001", token_hash: "",
    title: "Later", status: "scheduled", created_ms: START, expires_ms: 0,
    call_id: "", notified: 0, notice_claim_ms: 0, ring_ms: START + 300_000,
  });
});

test("request and preflight refuse without writing: no device, a pending call, the hourly limit", async () => {
  const f = fixture();
  await assert.rejects(f.service.request(target, "Review"), statusError(409, /No iPhone registered/));
  await assert.rejects(f.service.preflight(target, "Review"), statusError(409, /No iPhone registered/));
  assert.equal(calls().length, 0);

  f.service.registerDevice(target.ownerId, registration);
  await f.service.preflight(target, "Review");
  assert.equal(calls().length, 0);
  await f.service.request(target, "Review");
  await assert.rejects(f.service.request(target, "Again"), statusError(429, /pending or the call limit/));
  await assert.rejects(f.service.preflight(target, "Again"), statusError(429, /pending or the call limit/));
  assert.equal(calls().length, 1);
  // The refused admission rolled its transaction back: the connection can open another at once.
  getDb().exec("BEGIN IMMEDIATE"); getDb().exec("ROLLBACK");

  // Nothing pending, nothing in the last minute, but ten calls inside the hour.
  getDb().exec("DELETE FROM incoming_calls");
  for (let i = 0; i < 10; i++) seedCall({ id: `old-${i}`, status: "missed", created_ms: START - 600_000, notified: 1 });
  await assert.rejects(f.service.request(target, "Eleventh"), statusError(429, /pending or the call limit/));
  assert.equal(calls().length, 10);
  // Nine in the hour leaves room for one more.
  getDb().prepare("DELETE FROM incoming_calls WHERE id='old-0'").run();
  assert.equal((await f.service.request(target, "Tenth")).delivered, 1);
});

test("a push Apple rejects marks the call failed; a dead registration is removed, a transient one kept", async () => {
  const gone = fixture({ send: async () => ({ status: 410, reason: "Unregistered" }) });
  gone.service.registerDevice(target.ownerId, registration);
  await assert.rejects(gone.service.request(target, "Review"), statusError(502, /Apple did not accept/));
  assert.equal(devices().length, 0);
  assert.deepEqual(calls().map((row) => row.status), ["failed"]);

  getDb().exec("DELETE FROM incoming_calls");
  const busy = fixture({ send: async () => ({ status: 503, reason: "ServiceUnavailable" }) });
  busy.service.registerDevice(target.ownerId, registration);
  await assert.rejects(busy.service.request(target, "Review"), statusError(502, /Apple did not accept/));
  assert.equal(devices().length, 1);
  assert.deepEqual(calls().map((row) => row.status), ["failed"]);

  getDb().exec("DELETE FROM incoming_calls");
  const bad = fixture({ send: async () => ({ status: 400, reason: "BadDeviceToken" }) });
  await assert.rejects(bad.service.request(target, "Review"), statusError(502, /Apple did not accept/));
  assert.equal(devices().length, 0);
});

test("cancel closes only the owner's scheduled call", async () => {
  const f = fixture();
  f.service.registerDevice(target.ownerId, registration);
  const scheduled = await f.service.request(target, "Later", 5);
  seedCall({ id: "ringing-one", status: "ringing", created_ms: START - 120_000 });
  assert.deepEqual(f.service.cancel("U_OTHER", scheduled.id), { ok: true });
  assert.equal(call(scheduled.id).status, "scheduled");
  assert.deepEqual(f.service.cancel(target.ownerId, "ringing-one"), { ok: true });
  assert.deepEqual([call("ringing-one").status, call("ringing-one").notified], ["ringing", 0]);
  assert.deepEqual(f.service.cancel(target.ownerId, scheduled.id), { ok: true });
  assert.deepEqual(call(scheduled.id), {
    id: scheduled.id, owner_id: "U_OWNER", channel_id: "C_ROOM", thread_ts: "1700000000.000001", token_hash: "",
    title: "Later", status: "cancelled", created_ms: START, expires_ms: 0, call_id: "", notified: 1, notice_claim_ms: 0, ring_ms: START + 300_000,
  });
});

test("accept records the started call; a start that throws leaves the invitation failed", async () => {
  const f = fixture();
  f.service.registerDevice(target.ownerId, registration);
  const first = await f.service.request(target, "Review");
  const seen: unknown[] = [];
  const started = await f.service.accept(target.ownerId, String(f.pushes[0].token), async (where, reason) => { seen.push([where, reason]); return { id: "CALL-1", extra: true }; });
  assert.deepEqual(started, { id: "CALL-1", extra: true });
  assert.deepEqual(seen, [[target, "Review"]]);
  assert.deepEqual(call(first.id), {
    id: first.id, owner_id: "U_OWNER", channel_id: "C_ROOM", thread_ts: "1700000000.000001", token_hash: digest(String(f.pushes[0].token)),
    title: "Review", status: "accepted", created_ms: START, expires_ms: START + 45_000, call_id: "CALL-1", notified: 1, notice_claim_ms: 0, ring_ms: START,
  });
  await assert.rejects(f.service.accept(target.ownerId, String(f.pushes[0].token), async () => ({ id: "AGAIN" })), statusError(404, /unavailable/));
  await assert.rejects(f.service.accept(target.ownerId, "not a token", async () => ({ id: "BAD" })), statusError(404, /unavailable/));

  f.tick(61_000);
  const second = await f.service.request(target, "Second");
  await assert.rejects(f.service.accept(target.ownerId, String(f.pushes[1].token), async () => { throw new Error("voice offline"); }), /voice offline/);
  assert.deepEqual([call(second.id).status, call(second.id).call_id, call(second.id).notified], ["failed", "", 0]);
});

test("an invitation handled while access is being checked answers 409 and is not claimed twice", async () => {
  let id = "";
  const f = fixture({ authorize: async () => { if (id) getDb().prepare("UPDATE incoming_calls SET status='declined' WHERE id=?").run(id); return true; } });
  f.service.registerDevice(target.ownerId, registration);
  id = (await f.service.request(target, "Review")).id;
  await assert.rejects(f.service.accept(target.ownerId, String(f.pushes[0].token), async () => ({ id: "LATE" })), statusError(409, /already handled/));
  assert.deepEqual([call(id).status, call(id).call_id], ["declined", ""]);
});

test("decline stores the outcome and posts its notice once; a notice that fails is left for a retry", async () => {
  const f = fixture();
  f.service.registerDevice(target.ownerId, registration);
  const first = await f.service.request(target, "Review");
  f.tick(2_000);
  assert.deepEqual(await f.service.decline(target.ownerId, String(f.pushes[0].token)), { ok: true });
  assert.deepEqual(f.outcomes, ["declined"]);
  assert.deepEqual([call(first.id).status, call(first.id).notified, call(first.id).notice_claim_ms], ["declined", 1, START + 2_000]);
  await f.service.flushNotices();
  assert.deepEqual(f.outcomes, ["declined"]);

  getDb().exec("DELETE FROM incoming_calls");
  const failing = fixture({ notify: async () => { throw new Error("chat offline"); } });
  const second = await failing.service.request(target, "Review");
  failing.tick(3_000);
  assert.deepEqual(await failing.service.decline(target.ownerId, String(failing.pushes[0].token)), { ok: true });
  assert.deepEqual(failing.outcomes, []);
  assert.deepEqual([call(second.id).status, call(second.id).notified, call(second.id).notice_claim_ms], ["declined", 0, START + 3_000]);
});

test("expire releases stale notice claims, misses unanswered rings, fails stuck accepts and sweeps old history", () => {
  const f = fixture();
  seedCall({ id: "claim-stale", status: "missed", notified: 2, notice_claim_ms: START - 60_001 });
  seedCall({ id: "claim-fresh", status: "missed", notified: 2, notice_claim_ms: START - 60_000 });
  seedCall({ id: "ring-due", status: "ringing", expires_ms: START });
  seedCall({ id: "ring-live", status: "ringing", expires_ms: START + 1 });
  seedCall({ id: "accept-stuck", status: "accepting", expires_ms: START - 60_001 });
  seedCall({ id: "accept-live", status: "accepting", expires_ms: START - 60_000 });
  const week = 7 * 86400_000;
  seedCall({ id: "old-done", status: "accepted", notified: 1, created_ms: START - week - 1 });
  seedCall({ id: "old-edge", status: "accepted", notified: 1, created_ms: START - week });
  seedCall({ id: "old-unnotified", status: "declined", notified: 0, created_ms: START - week - 1, notice_claim_ms: 0 });
  seedCall({ id: "old-scheduled", status: "scheduled", notified: 1, created_ms: START - week - 1 });
  assert.equal(f.service.expire(), undefined);
  const state = Object.fromEntries(calls().map((row) => [row.id, [row.status, row.notified]]));
  assert.deepEqual(state, {
    "claim-stale": ["missed", 0], "claim-fresh": ["missed", 2],
    "ring-due": ["missed", 0], "ring-live": ["ringing", 0],
    "accept-stuck": ["failed", 0], "accept-live": ["accepting", 0],
    "old-edge": ["accepted", 1], "old-unnotified": ["declined", 0], "old-scheduled": ["scheduled", 1],
  });
});

test("flushNotices rings a due schedule with a fresh token and fails a stale or revoked one", async () => {
  let allowed = true;
  const f = fixture({ authorize: async () => allowed });
  f.service.registerDevice(target.ownerId, registration);
  seedCall({ id: "due", status: "scheduled", title: "Due now", ring_ms: START + 1_000, expires_ms: 0, created_ms: START - 600_000 });
  seedCall({ id: "future", status: "scheduled", title: "Not yet", ring_ms: START + 90_000, expires_ms: 0, created_ms: START - 600_000 });
  await f.service.flushNotices();
  assert.equal(f.pushes.length, 0);
  f.tick(1_000);
  await f.service.flushNotices();
  assert.equal(f.pushes.length, 1);
  assert.deepEqual({ ...f.pushes[0], token: "" }, { aps: { "content-available": 1 }, uuid: "due", channelId: "C_ROOM", threadTs: "1700000000.000001",
    title: "Due now", agent: "ChannelGate", token: "" });
  assert.deepEqual(call("due"), {
    id: "due", owner_id: "U_OWNER", channel_id: "C_ROOM", thread_ts: "1700000000.000001", token_hash: digest(String(f.pushes[0].token)),
    title: "Due now", status: "ringing", created_ms: START - 600_000, expires_ms: START + 1_000 + 45_000, call_id: "", notified: 0, notice_claim_ms: 0, ring_ms: START + 1_000,
  });
  assert.equal(call("future").status, "scheduled");

  // More than a minute late: claimed, then failed, and its outcome is posted in the same pass.
  f.tick(89_000 + 60_001);
  await f.service.flushNotices();
  assert.equal(f.pushes.length, 1);
  assert.deepEqual([call("future").status, call("future").notified, call("future").notice_claim_ms], ["failed", 1, f.now()]);
  assert.notEqual(call("future").token_hash, "");
  assert.equal(call("future").expires_ms, f.now() + 45_000);
  // The first one rang out meanwhile.
  assert.deepEqual([call("due").status, call("due").notified], ["missed", 1]);
  assert.deepEqual(f.outcomes.sort(), ["failed", "missed"]);

  allowed = false;
  seedCall({ id: "revoked", status: "scheduled", ring_ms: f.now(), expires_ms: 0, created_ms: f.now() - 10 });
  await f.service.flushNotices();
  assert.equal(f.pushes.length, 1);
  assert.deepEqual([call("revoked").status, call("revoked").notified], ["failed", 1]);
});

test("flushNotices retries a failed notice with a growing wait and abandons it six hours after the ring", async () => {
  let failing = true;
  const f = fixture({ notify: async () => { if (failing) throw new Error("chat offline"); } });
  seedCall({ id: "tried", status: "missed", notified: 0, notice_claim_ms: START - 10_000, ring_ms: START - 20_000, expires_ms: START - 15_000 });
  seedCall({ id: "untried", status: "declined", notified: 0, notice_claim_ms: 0, ring_ms: START - 20_000, expires_ms: START - 15_000 });
  // 10 seconds after its last attempt the tried one is not due (the wait is at least 30 seconds).
  await f.service.flushNotices();
  assert.deepEqual([call("tried").notified, call("tried").notice_claim_ms], [0, START - 10_000]);
  assert.deepEqual([call("untried").notified, call("untried").notice_claim_ms], [0, START]);
  f.tick(20_000);
  await f.service.flushNotices();
  assert.deepEqual([call("tried").notified, call("tried").notice_claim_ms], [0, START + 20_000]);
  // Its wait is now 40 seconds: the time between the ring and the last attempt.
  // The other one, first tried 20 seconds after its ring, waits the 30-second minimum and is due.
  f.tick(39_999);
  await f.service.flushNotices();
  assert.equal(call("tried").notice_claim_ms, START + 20_000);
  assert.deepEqual([call("untried").notified, call("untried").notice_claim_ms], [0, START + 59_999]);
  f.tick(1);
  failing = false;
  await f.service.flushNotices();
  assert.deepEqual([call("tried").notified, call("tried").notice_claim_ms], [1, START + 60_000]);
  assert.deepEqual([call("untried").notified, call("untried").notice_claim_ms], [0, START + 59_999]);
  assert.deepEqual(f.outcomes, ["missed"]);

  seedCall({ id: "hopeless", status: "failed", notified: 0, notice_claim_ms: f.now() - 1, ring_ms: f.now() - 6 * 3600_000 - 1, expires_ms: 0, created_ms: f.now() - 1 });
  seedCall({ id: "edge", status: "failed", notified: 0, notice_claim_ms: f.now() - 1, ring_ms: f.now() - 6 * 3600_000, expires_ms: 0, created_ms: f.now() - 1 });
  failing = true;
  await f.service.flushNotices();
  assert.deepEqual([call("hopeless").notified, call("hopeless").notice_claim_ms], [1, f.now() - 1]);
  assert.equal(call("edge").notified, 0);
  assert.deepEqual(f.outcomes, ["missed"]);
});

test("getIncomingCallList returns the owner's thirty newest calls in the summary shape", () => {
  for (let i = 0; i < 32; i++) seedCall({ id: `call-${String(i).padStart(2, "0")}`, title: `Call ${i}`, status: i % 2 ? "missed" : "accepted", created_ms: START + i, ring_ms: START + i * 2 });
  seedCall({ id: "theirs", owner_id: "U_OTHER", created_ms: START + 99 });
  const list = getIncomingCallList(target.ownerId);
  assert.equal(list.length, 30);
  assert.deepEqual({ ...list[0] }, { id: "call-31", title: "Call 31", status: "missed", createdAt: START + 31, scheduledAt: START + 62 });
  assert.deepEqual({ ...list[29] }, { id: "call-02", title: "Call 2", status: "accepted", createdAt: START + 2, scheduledAt: START + 4 });
  assert.deepEqual(getIncomingCallList("U_OTHER").map((row) => row.id), ["theirs"]);
  assert.deepEqual(getIncomingCallList("U_NOBODY"), []);
});
