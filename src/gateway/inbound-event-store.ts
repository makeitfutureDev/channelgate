// Row access to `inbound_events`: the durable intake's own statements (the queue, the pump and
// restart recovery of src/platforms/durable-inbox.js, in the last section), the statements a
// transport runs beside it on its own lanes, and the small private namespaces that reuse the table
// as an indexed journal (Slack's completed-message receipts, the Teams welcome claim, a Teams
// "Run again" choice).
//
// Storage only. A caller passes its own namespace and decides what a row means; nothing here
// names a chat system, parses a payload or notifies anyone. A row's `conversation_id` is whatever
// key its lane queues under (the transports store `JSON.stringify([conversationId, sessionKey])`).
// Where two lanes ask the same question with different SQL (one namespace, or either of two),
// each keeps its own statement.
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db/index.js";

type Changes = number | bigint;
/** What `SELECT 1` answers: a row while the condition holds, nothing otherwise. */
type Presence = Record<string, unknown> | undefined;

export type QueuedInboundEvent = { event_id: string; data: string };
export type QueuedLaneEvent = { namespace: string; event_id: string; data: string };
export type QueuedInboundEventDetail = { conversation_id: string; data: string };
export type HeldInboundEvent = { created_ms: number; data: string };

// ── Waiting work ──────────────────────────────────────────────────────────────────────────────

/** Rows queued or running under one conversation key in a namespace. */
export function countWaitingInboundEvents(namespace: string, conversationKey: string): number {
  return (getDb().prepare("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND conversation_id = ? AND status IN ('queued', 'running')")
    .get(namespace, conversationKey) as { n: number }).n;
}

/** Rows queued or running under one conversation key in either of two namespaces. */
export function countWaitingInboundEventsInEither(namespaceA: string, namespaceB: string, conversationKey: string): number {
  return (getDb().prepare(`SELECT count(*) AS n FROM inbound_events
      WHERE namespace IN (?, ?) AND conversation_id = ? AND status IN ('queued', 'running')`)
    .get(namespaceA, namespaceB, conversationKey) as { n: number }).n;
}

/**
 * Rows under one conversation key that still stand in its queue: queued, running or interrupted
 * (the statuses whose oldest row is the conversation's head in `readyInboundEventHeads`).
 */
export function countOpenInboundEvents(namespace: string, conversationKey: string): number {
  return (getDb().prepare("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND conversation_id = ? AND status IN ('queued', 'running', 'interrupted')")
    .get(namespace, conversationKey) as { n: number }).n;
}

/** A row while this event is still queued (not started, cancelled or done). */
export function inboundEventQueued(namespace: string, eventId: string): Presence {
  return getDb().prepare("SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'")
    .get(namespace, eventId) as Presence;
}

/** The queued rows of one conversation key in a namespace, oldest first. */
export function queuedInboundEvents(namespace: string, conversationKey: string): QueuedInboundEvent[] {
  return getDb().prepare(`SELECT event_id, data FROM inbound_events
    WHERE namespace = ? AND conversation_id = ? AND status = 'queued' ORDER BY rowid`)
    .all(namespace, conversationKey) as QueuedInboundEvent[];
}

/** The queued rows of one conversation key in either of two namespaces, oldest first. */
export function queuedInboundEventsInEither(namespaceA: string, namespaceB: string, conversationKey: string): QueuedLaneEvent[] {
  return getDb().prepare(`SELECT namespace, event_id, data FROM inbound_events
      WHERE namespace IN (?, ?) AND conversation_id = ? AND status = 'queued' ORDER BY rowid`)
    .all(namespaceA, namespaceB, conversationKey) as QueuedLaneEvent[];
}

const CLOSE_QUEUED = "UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace = ? AND event_id = ? AND status = 'queued'";

/**
 * Closes every queued row of one conversation key in a namespace, in one immediate transaction.
 * Returns the rows as they were read inside it and how many were still queued when closed.
 */
export function cancelQueuedInboundEvents(namespace: string, conversationKey: string): { rows: QueuedInboundEvent[]; cancelled: number } {
  const db: DatabaseSync = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = queuedInboundEvents(namespace, conversationKey);
    const cancel = db.prepare(CLOSE_QUEUED);
    let cancelled = 0;
    for (const row of rows) cancelled += Number(cancel.run(namespace, row.event_id).changes);
    db.exec("COMMIT");
    return { rows, cancelled };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** The same for a conversation key whose rows sit in either of two namespaces. */
export function cancelQueuedInboundEventsInEither(namespaceA: string, namespaceB: string, conversationKey: string): { rows: QueuedLaneEvent[]; cancelled: number } {
  const db: DatabaseSync = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = queuedInboundEventsInEither(namespaceA, namespaceB, conversationKey);
    const cancel = db.prepare(CLOSE_QUEUED);
    let cancelled = 0;
    for (const row of rows) cancelled += Number(cancel.run(row.namespace, row.event_id).changes);
    db.exec("COMMIT");
    return { rows, cancelled };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** Closes the queued rows, in either of two namespaces, whose payload names this reaction. */
export function closeQueuedReactionEvents(namespaceA: string, namespaceB: string, reactionName: string): { conversation_id: string }[] {
  return getDb().prepare(`UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace IN (?, ?) AND status = 'queued'
      AND json_extract(data, '$.event.reaction.name') = ? RETURNING conversation_id`)
    .all(namespaceA, namespaceB, reactionName) as { conversation_id: string }[];
}

/** One event while it is still queued: its conversation key and payload. */
export function queuedInboundEvent(namespace: string, eventId: string): QueuedInboundEventDetail | undefined {
  return getDb().prepare("SELECT conversation_id,data FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'")
    .get(namespace, eventId) as QueuedInboundEventDetail | undefined;
}

/** Removes a still-queued event entirely (no tombstone), so the same id can be accepted again. */
export function deleteQueuedInboundEvent(namespace: string, eventId: string): void {
  getDb().prepare("DELETE FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'").run(namespace, eventId);
}

// ── A running row's payload ───────────────────────────────────────────────────────────────────

/** The stored payload of an event while it is running. */
export function runningInboundEventData(namespace: string, eventId: string): { data: string } | undefined {
  return getDb().prepare("SELECT data FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'running'")
    .get(namespace, eventId) as { data: string } | undefined;
}

/** Replaces the stored payload of an event that is still running. */
export function writeRunningInboundEventData(namespace: string, eventId: string, data: string): void {
  getDb().prepare("UPDATE inbound_events SET data = ? WHERE namespace = ? AND event_id = ? AND status = 'running'")
    .run(data, namespace, eventId);
}

// ── Held rows: a request parked until a person chooses ────────────────────────────────────────

/** Parks a payload as a held row. */
export function holdInboundEvent(namespace: string, eventId: string, conversationKey: string, createdMs: number, data: string): void {
  getDb().prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'held', ?, '', ?)")
    .run(namespace, eventId, conversationKey, createdMs, data);
}

/** A held row: when it was parked and its payload. */
export function heldInboundEvent(namespace: string, eventId: string): HeldInboundEvent | undefined {
  return getDb().prepare("SELECT created_ms, data FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'held'")
    .get(namespace, eventId) as HeldInboundEvent | undefined;
}

/** Closes a held row. The number of rows changed is 1 only for the caller that claimed it. */
export function closeHeldInboundEvent(namespace: string, eventId: string): Changes {
  return getDb().prepare("UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace = ? AND event_id = ? AND status = 'held'")
    .run(namespace, eventId).changes;
}

/** Drops every row of a namespace created before a time, whatever its status. */
export function deleteInboundEventsBefore(namespace: string, createdBeforeMs: number): void {
  getDb().prepare("DELETE FROM inbound_events WHERE namespace = ? AND created_ms < ?").run(namespace, createdBeforeMs);
}

// ── Any status ────────────────────────────────────────────────────────────────────────────────

/** A row while this event id exists in a namespace. */
export function inboundEventExists(namespace: string, eventId: string): Presence {
  return getDb().prepare("SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?").get(namespace, eventId) as Presence;
}

/** A row while this event id exists in either of two namespaces. */
export function inboundEventExistsInEither(namespaceA: string, namespaceB: string, eventId: string): Presence {
  return getDb().prepare("SELECT 1 FROM inbound_events WHERE namespace IN (?, ?) AND event_id = ?")
    .get(namespaceA, namespaceB, eventId) as Presence;
}

/** A row while this event id exists in a namespace and was created (or refreshed) after a time. */
export function inboundEventCreatedAfter(namespace: string, eventId: string, afterMs: number): Presence {
  return getDb().prepare(`SELECT 1 FROM inbound_events
    WHERE namespace = ? AND event_id = ? AND created_ms > ?`)
    .get(namespace, eventId, afterMs) as Presence;
}

/** Removes one event id from a namespace, whatever its status. */
export function deleteInboundEvent(namespace: string, eventId: string): void {
  getDb().prepare("DELETE FROM inbound_events WHERE namespace = ? AND event_id = ?").run(namespace, eventId);
}

// ── Done markers: an id recorded once ─────────────────────────────────────────────────────────

/** Inserts a closed marker row unless the id is already there. The number of rows changed is 1 only for the caller that inserted it. */
export function insertDoneInboundEventOnce(namespace: string, eventId: string, conversationId: string, createdMs: number): Changes {
  return getDb().prepare("INSERT OR IGNORE INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'done', ?, '', '{}')")
    .run(namespace, eventId, conversationId, createdMs).changes;
}

/**
 * Records (or refreshes) a closed receipt, then trims the namespace's closed rows: first those
 * created at or before `expireThroughMs`, then everything beyond the newest `keep`. Runs on the
 * caller's connection because the caller owns the transaction these three statements belong to.
 */
export function recordInboundReceipt(db: DatabaseSync, { namespace, eventId, conversationId, now, expireThroughMs, keep }: {
  namespace: string; eventId: string; conversationId: string; now: number; expireThroughMs: number; keep: number;
}): void {
  db.prepare(`INSERT INTO inbound_events
    (namespace, event_id, conversation_id, status, created_ms, data) VALUES (?, ?, ?, 'done', ?, '{}')
    ON CONFLICT(namespace, event_id) DO UPDATE SET created_ms = excluded.created_ms`)
    .run(namespace, eventId, conversationId, now);
  db.prepare(`DELETE FROM inbound_events WHERE namespace = ? AND status = 'done' AND created_ms <= ?`)
    .run(namespace, expireThroughMs);
  db.prepare(`DELETE FROM inbound_events WHERE rowid IN (
    SELECT rowid FROM inbound_events WHERE namespace = ? AND status = 'done'
    ORDER BY created_ms DESC, rowid DESC LIMIT -1 OFFSET ?)`).run(namespace, keep);
}

// ── The durable intake (src/platforms/durable-inbox.js) ───────────────────────────────────────
// A row moves queued → running → done. A handler that failed leaves it `interrupted` (owed a
// report), a report that failed leaves it `notice_failed` until the next start. The intake's
// "pending" set is those four statuses without `done`. A payload key named by the caller is a
// top-level key of the row's JSON `data` (the intake's own marks beside the transport's payload).

export type ReadyInboundEvent = { event_id: string; conversation_id: string; status: string };
export type PendingInboundEvent = { event_id: string; conversation_id: string; status: string; data: string };
export type UnfinishedInboundEvent = { event_id: string; status: string; data: string };

/** Drops up to `limit` closed rows of a namespace created before a time, oldest first, and answers how many went. */
export function deleteDoneInboundEventsBatch(namespace: string, createdBeforeMs: number, limit: number): Changes {
  return getDb().prepare(`DELETE FROM inbound_events WHERE rowid IN (
      SELECT rowid FROM inbound_events WHERE namespace = ? AND status = 'done' AND created_ms < ?
      ORDER BY created_ms LIMIT ?
    )`).run(namespace, createdBeforeMs, limit).changes;
}

/**
 * Up to `limit` conversations' heads that can be dispatched, oldest first: the first row of each
 * conversation among the queued, running and interrupted ones, when that row is queued or
 * interrupted. A running row stays its conversation's head, so nothing behind it is returned.
 */
export function readyInboundEventHeads(namespace: string, limit: number): ReadyInboundEvent[] {
  return getDb().prepare(`WITH heads AS (
      SELECT min(rowid) AS head FROM inbound_events
      WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted') GROUP BY conversation_id
    ) SELECT event_id, conversation_id, status FROM inbound_events
      WHERE rowid IN (SELECT head FROM heads) AND status IN ('queued', 'interrupted')
      ORDER BY rowid LIMIT ?`).all(namespace, limit) as ReadyInboundEvent[];
}

/** Takes a row for this owner while it still has the status it was read with. The number of rows changed is 1 only for the caller that claimed it. */
export function claimInboundEvent(namespace: string, eventId: string, fromStatus: string, owner: string): Changes {
  return getDb().prepare("UPDATE inbound_events SET status = 'running', owner = ? WHERE namespace = ? AND event_id = ? AND status = ?")
    .run(owner, namespace, eventId, fromStatus).changes;
}

/** The stored payload of one event, whatever its status. */
export function inboundEventData(namespace: string, eventId: string): { data: string } | undefined {
  return getDb().prepare("SELECT data FROM inbound_events WHERE namespace = ? AND event_id = ?").get(namespace, eventId) as { data: string } | undefined;
}

/** Sets a payload key of a row this owner is running to 'used'. */
export function markRunningInboundEventKeyUsed(namespace: string, eventId: string, owner: string, key: string): void {
  getDb().prepare("UPDATE inbound_events SET data = json_set(data, '$.' || ?, 'used') WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'")
    .run(key, namespace, eventId, owner);
}

/** Closes a row this owner is running and drops its payload. */
export function finishRunningInboundEvent(namespace: string, eventId: string, owner: string): void {
  getDb().prepare("UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'").run(namespace, eventId, owner);
}

/** Moves a row this owner is running to another status, payload untouched. */
export function moveRunningInboundEvent(namespace: string, eventId: string, owner: string, status: string): void {
  getDb().prepare("UPDATE inbound_events SET status = ? WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'")
    .run(status, namespace, eventId, owner);
}

/** The same, removing two payload keys in that statement. */
export function moveRunningInboundEventDroppingKeys(namespace: string, eventId: string, owner: string, status: string, keyA: string, keyB: string): void {
  getDb().prepare("UPDATE inbound_events SET status = ?, data = json_remove(data, '$.' || ?, '$.' || ?) WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'")
    .run(status, keyA, keyB, namespace, eventId, owner);
}

/** Rows of a namespace that are not closed: queued, running, interrupted or owed a failed notice. */
export function countPendingInboundEvents(namespace: string): number {
  return (getDb().prepare("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted', 'notice_failed')")
    .get(namespace) as { n: number }).n;
}

/** Stores an accepted event as a queued row unless its id is already there. */
export function queueInboundEventOnce(namespace: string, eventId: string, conversationKey: string, createdMs: number, data: string): void {
  getDb().prepare("INSERT OR IGNORE INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'queued', ?, '', ?)")
    .run(namespace, eventId, conversationKey, createdMs, data);
}

/** The rows of a namespace that are not closed, with their payloads. */
export function pendingInboundEvents(namespace: string): PendingInboundEvent[] {
  return getDb().prepare("SELECT event_id, conversation_id, status, data FROM inbound_events WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted', 'notice_failed')")
    .all(namespace) as PendingInboundEvent[];
}

/** Files one event under another conversation key. */
export function rekeyInboundEvent(namespace: string, eventId: string, conversationKey: string): void {
  getDb().prepare("UPDATE inbound_events SET conversation_id = ? WHERE namespace = ? AND event_id = ?").run(conversationKey, namespace, eventId);
}

/**
 * Moves a still-queued event to another namespace in one immediate transaction. An id the target
 * already holds wins: the move is ignored and the queued source row is deleted instead.
 */
export function moveQueuedInboundEventToNamespace(namespace: string, eventId: string, targetNamespace: string): void {
  const db: DatabaseSync = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE OR IGNORE inbound_events SET namespace = ? WHERE namespace = ? AND event_id = ? AND status = 'queued'").run(targetNamespace, namespace, eventId);
    db.prepare(`DELETE FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'
                AND EXISTS (SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?)`).run(namespace, eventId, targetNamespace, eventId);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/** The rows a stopped process can have left unfinished: running, or owed a failed notice. */
export function unfinishedInboundEvents(namespace: string): UnfinishedInboundEvent[] {
  return getDb().prepare("SELECT event_id, status, data FROM inbound_events WHERE namespace = ? AND status IN ('running', 'notice_failed')")
    .all(namespace) as UnfinishedInboundEvent[];
}

/** Marks one event interrupted and sets a payload key to 'pending' in that statement. */
export function interruptInboundEventSettingKeyPending(namespace: string, eventId: string, key: string): void {
  getDb().prepare("UPDATE inbound_events SET status = 'interrupted', data = json_set(data, '$.' || ?, 'pending') WHERE namespace = ? AND event_id = ?")
    .run(key, namespace, eventId);
}

/** Marks one event interrupted and removes a payload key in that statement. */
export function interruptInboundEventRemovingKey(namespace: string, eventId: string, key: string): void {
  getDb().prepare("UPDATE inbound_events SET status = 'interrupted', data = json_remove(data, '$.' || ?) WHERE namespace = ? AND event_id = ?")
    .run(key, namespace, eventId);
}

/** Marks one event interrupted, payload untouched. */
export function interruptInboundEvent(namespace: string, eventId: string): void {
  getDb().prepare("UPDATE inbound_events SET status = 'interrupted' WHERE namespace = ? AND event_id = ?").run(namespace, eventId);
}
