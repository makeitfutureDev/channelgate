// Row access for src/gateway/followups.js: `followup_threads` (one row per observed thread, the
// record as JSON `data` under "<channelId>::<threadTs>"), `followup_done` (a person's done marker
// per thread, with its time) and `followup_digest_messages` (one row per posted digest, keyed by
// "<channelId>::<messageTs>").
//
// Storage only. What a thread record holds, who the AI is waiting on, when a thread is stale and
// what a reaction on a digest means are decided by the caller. Mutations touch only the affected
// row. The two digest transactions take a callback that runs INSIDE the transaction, after the
// digest's row is read: it answers what to write, or nothing, and a throw from it rolls back.
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db/index.js";

type Changes = number | bigint;
export type FollowupData = { data: string };
export type FollowupThreadRow = { thread_key: string; data: string };
export type FollowupDoneRow = { thread_key: string; done_ms: number };
export type FollowupDoneMarker = { userId: string; threadKey: string; doneMs: number };
/** What a digest transaction writes: the done markers to touch, then the digest's new record. */
export type DigestDoneWrite = { markers: FollowupDoneMarker[]; data: string };

// ── Threads ───────────────────────────────────────────────────────────────────────────────────

/** The stored record of one thread. */
export function followupThread(threadKey: string): FollowupData | undefined {
  return getDb().prepare("SELECT data FROM followup_threads WHERE thread_key = ?").get(threadKey) as FollowupData | undefined;
}

/** Stores (or replaces) the record of one thread. */
export function saveFollowupThread(threadKey: string, data: string): void {
  getDb().prepare("INSERT INTO followup_threads(thread_key, data) VALUES(?, ?) ON CONFLICT(thread_key) DO UPDATE SET data = excluded.data").run(threadKey, data);
}

/** Every thread row with its key. */
export function followupThreadRows(): FollowupThreadRow[] {
  return getDb().prepare("SELECT thread_key, data FROM followup_threads").all() as FollowupThreadRow[];
}

/** Every thread's stored record. */
export function followupThreadData(): FollowupData[] {
  return getDb().prepare("SELECT data FROM followup_threads").all() as FollowupData[];
}

export function deleteFollowupThread(threadKey: string): void {
  getDb().prepare("DELETE FROM followup_threads WHERE thread_key = ?").run(threadKey);
}

// ── Done markers ──────────────────────────────────────────────────────────────────────────────

/** Sets a person's done marker on a thread to this time, replacing an earlier or later one. */
export function saveFollowupDone(userId: string, threadKey: string, doneMs: number): void {
  getDb()
    .prepare("INSERT INTO followup_done(user_id, thread_key, done_ms) VALUES(?, ?, ?) ON CONFLICT(user_id, thread_key) DO UPDATE SET done_ms = excluded.done_ms")
    .run(userId, threadKey, doneMs);
}

export function deleteFollowupDone(userId: string, threadKey: string): void {
  getDb().prepare("DELETE FROM followup_done WHERE user_id = ? AND thread_key = ?").run(userId, threadKey);
}

/** One person's done markers. */
export function followupDoneOf(userId: string): FollowupDoneRow[] {
  return getDb().prepare("SELECT thread_key, done_ms FROM followup_done WHERE user_id = ?").all(userId) as FollowupDoneRow[];
}

/** Drops the done markers of threads that have no row any more. */
export function deleteOrphanedFollowupDone(): void {
  getDb().prepare("DELETE FROM followup_done WHERE thread_key NOT IN (SELECT thread_key FROM followup_threads)").run();
}

// ── Digest messages ───────────────────────────────────────────────────────────────────────────

const DIGEST_DATA = "SELECT data FROM followup_digest_messages WHERE message_key = ?";

/** Stores (or replaces) one digest's record and its creation time. */
export function saveFollowupDigest(messageKey: string, createdMs: number, data: string): void {
  getDb()
    .prepare(
      "INSERT INTO followup_digest_messages(message_key, created_ms, data) VALUES(?, ?, ?) " +
      "ON CONFLICT(message_key) DO UPDATE SET created_ms = excluded.created_ms, data = excluded.data",
    )
    .run(messageKey, createdMs, data);
}

/** The stored record of one digest. */
export function followupDigest(messageKey: string): FollowupData | undefined {
  return getDb().prepare(DIGEST_DATA).get(messageKey) as FollowupData | undefined;
}

/** Every digest's stored record, newest first. */
export function followupDigestsNewestFirst(): FollowupData[] {
  return getDb().prepare("SELECT data FROM followup_digest_messages ORDER BY created_ms DESC").all() as FollowupData[];
}

/** Removes one digest. The number of rows changed is 1 only when it was there. */
export function deleteFollowupDigest(messageKey: string): Changes {
  return getDb().prepare("DELETE FROM followup_digest_messages WHERE message_key = ?").run(messageKey).changes;
}

/** Drops the digests created before a time and answers how many went. */
export function deleteFollowupDigestsBefore(createdBeforeMs: number): Changes {
  return getDb().prepare("DELETE FROM followup_digest_messages WHERE created_ms < ?").run(createdBeforeMs).changes;
}

/**
 * One immediate transaction over a digest: read its row, let `decide` answer what to write, run
 * the marker statement once per marker in order, then store the digest's new record. When `decide`
 * answers null only the read happened and the transaction still commits. Any failure rolls back
 * and is thrown; a transaction that cannot open throws without a rollback.
 */
function digestDoneTransaction(messageKey: string, decide: (row: FollowupData | undefined) => DigestDoneWrite | null, markerSql: string): void {
  const db: DatabaseSync = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const write = decide(db.prepare(DIGEST_DATA).get(messageKey) as FollowupData | undefined);
    if (write) {
      const marker = db.prepare(markerSql);
      for (const { userId, threadKey, doneMs } of write.markers) marker.run(userId, threadKey, doneMs);
      db.prepare("UPDATE followup_digest_messages SET data = ? WHERE message_key = ?").run(write.data, messageKey);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * A done reaction on a digest: raises each listed thread's done marker to the reaction's time
 * (a later marker is kept) and stores the digest's new record, in one immediate transaction.
 */
export function raiseDigestDoneMarkers(messageKey: string, decide: (row: FollowupData | undefined) => DigestDoneWrite | null): void {
  digestDoneTransaction(messageKey, decide,
    "INSERT INTO followup_done(user_id, thread_key, done_ms) VALUES(?, ?, ?) " +
    "ON CONFLICT(user_id, thread_key) DO UPDATE SET done_ms = " +
    "CASE WHEN followup_done.done_ms > excluded.done_ms THEN followup_done.done_ms ELSE excluded.done_ms END");
}

/**
 * The reaction removed again: deletes each listed thread's done marker only while it still holds
 * exactly the reaction's time, and stores the digest's new record, in one immediate transaction.
 */
export function removeDigestDoneMarkers(messageKey: string, decide: (row: FollowupData | undefined) => DigestDoneWrite | null): void {
  digestDoneTransaction(messageKey, decide, "DELETE FROM followup_done WHERE user_id = ? AND thread_key = ? AND done_ms = ?");
}
