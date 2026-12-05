// Row access to `user_devices` (a person's registered iPhones) and `incoming_calls` (the
// single-use invitations to an agent call, scheduled or ringing, and their outcome notices).
//
// Storage only. Every time is handed in by the caller, already computed: which clock runs, how
// long a ring lasts, how often a notice is retried and who may accept all stay with
// ./incoming.ts. An invitation's `notified` is 0 while its outcome notice is owed, 2 while one
// process holds the claim to post it (`notice_claim_ms` is the last attempt) and 1 once nothing
// more will be posted.
import { getDb } from "../../db/index.js";
import type { PushDevice } from "./apns.ts";
import type { IncomingCallSummary, RegisteredDevice } from "./incoming.ts";

type Changes = number | bigint;
/** What `SELECT 1` (or one id) answers: a row while the condition holds, nothing otherwise. */
type Presence = Record<string, unknown> | undefined;

export type DeviceRow = PushDevice & { id: string; owner_id: string; bundle_id: string; name: string; last_seen_ms: number };
export type Invitation = { id: string; owner_id: string; channel_id: string; thread_ts: string; token_hash: string; title: string; status: string; expires_ms: number; ring_ms: number; created_ms: number; call_id: string; notice_claim_ms: number };

// ── Housekeeping: what time alone decides ─────────────────────────────────────────────────────

/** Hands back the notice claims taken before a time, so another pass may post them. */
export function releaseStaleNoticeClaims(claimedBeforeMs: number): void {
  getDb().prepare("UPDATE incoming_calls SET notified=0 WHERE notified=2 AND notice_claim_ms<?").run(claimedBeforeMs);
}

/** A ring nobody answered by its expiry is missed. */
export function missExpiredRingingCalls(nowMs: number): void {
  getDb().prepare("UPDATE incoming_calls SET status='missed' WHERE status='ringing' AND expires_ms<=?").run(nowMs);
}

/** An acceptance that never finished starting its call, and expired before a time, has failed. */
export function failStuckAcceptingCalls(expiredBeforeMs: number): void {
  getDb().prepare("UPDATE incoming_calls SET status='failed' WHERE status='accepting' AND expires_ms<?").run(expiredBeforeMs);
}

/** Drops the finished invitations created before a time whose notice is settled. */
export function deleteSettledCallsBefore(createdBeforeMs: number): void {
  getDb().prepare("DELETE FROM incoming_calls WHERE created_ms<? AND status NOT IN ('scheduled','ringing','accepting') AND notified=1").run(createdBeforeMs);
}

// ── Scheduled invitations coming due ──────────────────────────────────────────────────────────

/** Up to 20 scheduled invitations whose ring time has come, the longest due first. */
export function dueScheduledCalls(nowMs: number): Invitation[] {
  return getDb().prepare("SELECT * FROM incoming_calls WHERE status='scheduled' AND ring_ms<=? ORDER BY ring_ms LIMIT 20").all(nowMs) as unknown as Invitation[];
}

/** Turns a still-scheduled invitation into a ringing one. The number of rows changed is 1 only for the caller that claimed it. */
export function ringScheduledCall(id: string, tokenHash: string, expiresMs: number): Changes {
  return getDb().prepare("UPDATE incoming_calls SET status='ringing',token_hash=?,expires_ms=? WHERE id=? AND status='scheduled'").run(tokenHash, expiresMs, id).changes;
}

/** A ringing invitation that could not be delivered has failed. */
export function failRingingCall(id: string): void {
  getDb().prepare("UPDATE incoming_calls SET status='failed' WHERE id=? AND status='ringing'").run(id);
}

// ── Outcome notices ───────────────────────────────────────────────────────────────────────────

/** Settles, and returns, the tried-and-still-owed notices of invitations that rang before a time. */
export function abandonNoticesOfCallsRungBefore(rangBeforeMs: number): Invitation[] {
  return getDb().prepare(`UPDATE incoming_calls SET notified=1 WHERE notified=0 AND notice_claim_ms>0
      AND status IN ('declined','missed','failed') AND ring_ms<? RETURNING *`).all(rangBeforeMs) as unknown as Invitation[];
}

/**
 * Up to 50 finished invitations whose notice is owed and due: never tried, or last tried at least
 * the time between its ring and that attempt ago, held between the two bounds. Untried first.
 */
export function callsWithNoticeDue(nowMs: number, retryMaxMs: number, retryMinMs: number): Invitation[] {
  return getDb().prepare(`SELECT * FROM incoming_calls WHERE notified=0 AND status IN ('declined','missed','failed')
      AND (notice_claim_ms=0 OR ?-notice_claim_ms>=MIN(?,MAX(?,notice_claim_ms-ring_ms))) ORDER BY notice_claim_ms LIMIT 50`)
    .all(nowMs, retryMaxMs, retryMinMs) as unknown as Invitation[];
}

/** Claims an owed notice for posting. The number of rows changed is 1 only for the caller that claimed it. */
export function claimCallNotice(id: string, claimMs: number): Changes {
  return getDb().prepare("UPDATE incoming_calls SET notified=2,notice_claim_ms=? WHERE id=? AND notified=0").run(claimMs, id).changes;
}

/** The notice is posted: nothing more is owed. */
export function settleCallNotice(id: string): void {
  getDb().prepare("UPDATE incoming_calls SET notified=1 WHERE id=?").run(id);
}

/** The notice could not be posted: it is owed again. */
export function releaseCallNotice(id: string): void {
  getDb().prepare("UPDATE incoming_calls SET notified=0 WHERE id=?").run(id);
}

// ── Devices ───────────────────────────────────────────────────────────────────────────────────

/** One person's devices in the listing shape (never a token), the most recently seen first. */
export function listOwnerDevices(ownerId: string): RegisteredDevice[] {
  return getDb().prepare("SELECT id, name, bundle_id AS bundleId, environment, last_seen_ms AS lastSeen FROM user_devices WHERE owner_id=? ORDER BY last_seen_ms DESC").all(ownerId) as unknown as RegisteredDevice[];
}

/** The registration that already holds this push token for an app and environment, whoever owns it. */
export function deviceByToken(token: string, bundleId: string, environment: string): { id: string; owner_id: string } | undefined {
  return getDb().prepare("SELECT id, owner_id FROM user_devices WHERE token=? AND bundle_id=? AND environment=?").get(token, bundleId, environment) as { id: string; owner_id: string } | undefined;
}

/** Stores a registration, or moves an existing id to this owner with its new name and last-seen time. */
export function saveDevice(device: { id: string; ownerId: string; token: string; bundleId: string; environment: string; name: string; createdMs: number; lastSeenMs: number }): void {
  getDb().prepare(`INSERT INTO user_devices(id,owner_id,token,bundle_id,environment,name,created_ms,last_seen_ms) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET owner_id=excluded.owner_id, name=excluded.name, last_seen_ms=excluded.last_seen_ms`)
    .run(device.id, device.ownerId, device.token, device.bundleId, device.environment, device.name, device.createdMs, device.lastSeenMs);
}

/** Removes one of a person's own registrations. */
export function deleteOwnerDevice(ownerId: string, id: string): void {
  getDb().prepare("DELETE FROM user_devices WHERE owner_id=? AND id=?").run(ownerId, id);
}

/** A row while the person has a registration for this app. */
export function ownerDeviceForApp(ownerId: string, bundleId: string): Presence {
  return getDb().prepare("SELECT 1 FROM user_devices WHERE owner_id=? AND bundle_id=?").get(ownerId, bundleId) as Presence;
}

/** A person's registrations for this app, push tokens included. */
export function ownerPushDevices(ownerId: string, bundleId: string): DeviceRow[] {
  return getDb().prepare("SELECT * FROM user_devices WHERE owner_id=? AND bundle_id=?").all(ownerId, bundleId) as unknown as DeviceRow[];
}

/** Removes a registration Apple rejected, while it still belongs to this owner. */
export function deleteRejectedDevice(id: string, ownerId: string): void {
  getDb().prepare("DELETE FROM user_devices WHERE id=? AND owner_id=?").run(id, ownerId);
}

// ── Invitations ───────────────────────────────────────────────────────────────────────────────

/** Cancels one of a person's own invitations while it is still scheduled; no notice is owed for it. */
export function cancelScheduledCall(ownerId: string, id: string): void {
  getDb().prepare("UPDATE incoming_calls SET status='cancelled',notified=1 WHERE owner_id=? AND id=? AND status='scheduled'").run(ownerId, id);
}

/** How many invitations a person created after a time. */
export function countOwnerCallsSince(ownerId: string, sinceMs: number): { n: number } {
  return getDb().prepare("SELECT COUNT(*) AS n FROM incoming_calls WHERE owner_id=? AND created_ms>?").get(ownerId, sinceMs) as { n: number };
}

/** A row while a person has an invitation scheduled, ringing or being accepted, or one created after a time. */
export function ownerPendingOrRecentCall(ownerId: string, createdAfterMs: number): Presence {
  return getDb().prepare("SELECT id FROM incoming_calls WHERE owner_id=? AND (status IN ('scheduled','ringing','accepting') OR created_ms>?)").get(ownerId, createdAfterMs) as Presence;
}

/** Stores a new invitation. */
export function insertIncomingCall(call: { id: string; ownerId: string; channelId: string; threadTs: string; tokenHash: string; title: string; status: string; createdMs: number; expiresMs: number; ringMs: number }): void {
  getDb().prepare("INSERT INTO incoming_calls(id,owner_id,channel_id,thread_ts,token_hash,title,status,created_ms,expires_ms,ring_ms) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(call.id, call.ownerId, call.channelId, call.threadTs, call.tokenHash, call.title, call.status, call.createdMs, call.expiresMs, call.ringMs);
}

/**
 * Runs an admission (the rate check and the insert it allows) in one immediate transaction, so
 * two concurrent requests cannot both pass the check. Committed when `admission` returns; rolled
 * back, and its error rethrown, when it throws.
 */
export function inIncomingCallAdmission(admission: () => void): void {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    admission();
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** A person's ringing invitation for this token hash, while it has not expired. */
export function ringingCallByToken(ownerId: string, tokenHash: string, nowMs: number): Invitation | undefined {
  return getDb().prepare("SELECT * FROM incoming_calls WHERE owner_id=? AND token_hash=? AND status='ringing' AND expires_ms>?").get(ownerId, tokenHash, nowMs) as unknown as Invitation | undefined;
}

/** Moves a ringing, unexpired invitation to its answer. The number of rows changed is 1 only for the caller that claimed it. */
export function answerRingingCall(id: string, status: "accepting" | "declined", nowMs: number): Changes {
  return getDb().prepare("UPDATE incoming_calls SET status=? WHERE id=? AND status='ringing' AND expires_ms>?").run(status, id, nowMs).changes;
}

/** The accepted invitation started a call: record it; no notice is owed. */
export function markCallAccepted(id: string, callId: string): void {
  getDb().prepare("UPDATE incoming_calls SET status='accepted',call_id=?,notified=1 WHERE id=?").run(callId, id);
}

/** The invitation failed, whatever state it was in. */
export function failIncomingCall(id: string): void {
  getDb().prepare("UPDATE incoming_calls SET status='failed' WHERE id=?").run(id);
}

/** A person's 30 newest invitations in the summary shape. */
export function ownerCallSummaries(ownerId: string): IncomingCallSummary[] {
  return getDb().prepare("SELECT id, title, status, created_ms AS createdAt, ring_ms AS scheduledAt FROM incoming_calls WHERE owner_id=? ORDER BY created_ms DESC LIMIT 30").all(ownerId) as unknown as IncomingCallSummary[];
}
