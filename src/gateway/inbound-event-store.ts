// Row access to `inbound_events` for the chat systems' own lanes: the statements a transport runs
// beside the durable intake (src/platforms/durable-inbox.js, which keeps its own), and the small
// private namespaces that reuse the table as an indexed journal (Slack's completed-message
// receipts, the Teams welcome claim, a Teams "Run again" choice).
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
