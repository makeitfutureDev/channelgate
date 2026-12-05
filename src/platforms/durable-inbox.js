// Durable transport intake. Acceptance means the event is in SQLite, not that an engine finished.
// Queued events resume after a restart. An event whose engine turn was running when the daemon
// stopped is re-run ONCE, where the inbox opts in (`rerunInterrupted`): a person who asked for
// something expects it to finish, on every chat system, and the turn resumes its engine session
// rather than starting over. The bound is durable and written before the re-run starts, so a turn
// that takes the daemon down with it is reported the second time instead of looping. Everything
// else that was running (a command, intake that had not reached its turn, an inbox that did not
// opt in, a handler that failed while the daemon stayed up) is reported, never repeated.
import { notifyInboxThread } from "./inbox-thread-change.ts";
import { withInboundAnswerScope } from "../gateway/turn-answer.ts";
import { isForceStopping } from "../gateway/shutdown.js";
import { randomUUID } from "node:crypto";
import { getDb, toJson, fromJson } from "../db/index.js";

const capacityGroups = new Map();
const activeConversations = new Set();
const pumps = new Set();
const MAX_ACTIVE = 4;
const MAX_PENDING = 1000;
// How long a completed event's id is kept. It is also the replay window of the transports that
// dedupe on it: a Teams bearer token is valid for about an hour, so a captured request replayed
// verbatim at any point in its token's life finds its id here (msteams/verify.js → REPLAY).
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const INBOUND_RETENTION_MS = RETENTION_MS;
const CLEANUP_INTERVAL_MS = 60_000;
const CLEANUP_BATCH = 500;
// The inbox's own two keys beside a stored payload; handlers never see them. `inboxTurn` is set
// when the event's engine turn starts (markInboundTurnStarted), `inboxRerun` is "pending" from the
// restart that found the turn running until its one re-run is claimed, and "used" from then on.
const TURN_KEY = "inboxTurn";
const RERUN_KEY = "inboxRerun";
function payloadOf(data) {
  const { [TURN_KEY]: _turn, [RERUN_KEY]: _rerun, ...payload } = data || {};
  return payload;
}

export function createDurableInbox({ namespace, handle, interrupted = async () => {}, log = console, now = Date.now, concurrencyGroup = "default", conversationKey = null, queuedNamespace = null, isReady = /** @type {((conversationId: string) => boolean) | null} */ (null),
  // Which interrupted turns this inbox re-runs after a restart (a predicate over the payload).
  // Without it nothing is re-run: control lanes and non-turn inboxes keep the report.
  rerunInterrupted = /** @type {((payload: any) => boolean) | null} */ (null), forceStopping = isForceStopping } = {}) {
  if (!namespace || typeof handle !== "function") throw new TypeError("Inbox requires a namespace and handler");
  const owner = randomUUID();
  // Ordinary work shares four slots. Explicit control intake can use a separate bounded group
  // so /stop and /status still reach their authorization gate while four engines are occupied.
  if (!capacityGroups.has(concurrencyGroup)) capacityGroups.set(concurrencyGroup, new Set());
  const active = capacityGroups.get(concurrencyGroup);
  let stopped = true;
  const db = getDb();
  let cleanupTimer = null;
  let lastCleanup = -Infinity;
  function cleanup() {
    const stamp = now();
    if (stamp - lastCleanup < CLEANUP_INTERVAL_MS) return;
    // Keep each sweep bounded. The namespace/status/time index excludes pending work and avoids
    // loading old payloads into JavaScript; a large backlog drains over subsequent accepts/ticks.
    const result = db.prepare(`DELETE FROM inbound_events WHERE rowid IN (
      SELECT rowid FROM inbound_events WHERE namespace = ? AND status = 'done' AND created_ms < ?
      ORDER BY created_ms LIMIT ?
    )`).run(namespace, stamp - RETENTION_MS, CLEANUP_BATCH);
    lastCleanup = result.changes === CLEANUP_BATCH ? -Infinity : stamp;
  }

  function readyRows(limit) {
    // Group only the bounded pending set (at most MAX_PENDING), never completed history. A
    // running row remains the head of its conversation, preventing a later queued event passing
    // it after reconnect. Read payloads only for the few heads this pump can actually dispatch.
    return db.prepare(`WITH heads AS (
      SELECT min(rowid) AS head FROM inbound_events
      WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted') GROUP BY conversation_id
    ) SELECT event_id, conversation_id, status FROM inbound_events
      WHERE rowid IN (SELECT head FROM heads) AND status IN ('queued', 'interrupted')
      ORDER BY rowid LIMIT ?`).all(namespace, limit);
  }

  function pump() {
    if (stopped) return;
    if (active.size >= MAX_ACTIVE) return;
    for (const row of readyRows(isReady ? MAX_PENDING : MAX_ACTIVE - active.size)) {
      if (active.size >= MAX_ACTIVE) break;
      const key = `${namespace}:${row.event_id}`;
      const conversation = `${namespace}:${row.conversation_id}`;
      if (active.has(key) || activeConversations.has(conversation)) continue;
      if (isReady && !isReady(row.conversation_id)) continue;
      const wasInterrupted = row.status === "interrupted";
      const claimed = db.prepare("UPDATE inbound_events SET status = 'running', owner = ? WHERE namespace = ? AND event_id = ? AND status = ?")
        .run(owner, namespace, row.event_id, row.status);
      if (!claimed.changes) continue;
      notifyInboxThread(row.conversation_id);
      const saved = db.prepare("SELECT data FROM inbound_events WHERE namespace = ? AND event_id = ?").get(namespace, row.event_id);
      const data = fromJson(saved.data, {});
      // The one re-run is spent here, before the handler starts: a restart during it finds "used".
      const rerun = wasInterrupted && data[RERUN_KEY] === "pending";
      if (rerun) db.prepare("UPDATE inbound_events SET data = json_set(data, '$.' || ?, 'used') WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'")
        .run(RERUN_KEY, namespace, row.event_id, owner);
      const noticeOnly = wasInterrupted && !rerun;
      const payload = payloadOf(data);
      active.add(key);
      activeConversations.add(conversation);
      Promise.resolve().then(() => noticeOnly ? interrupted(payload, { rerunAttempted: data[RERUN_KEY] === "used" })
        : withInboundAnswerScope({ namespace, eventId: row.event_id, owner, rerun, trackTurn: Boolean(rerunInterrupted) }, () => handle(payload)))
        .then(() => db.prepare("UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'").run(namespace, row.event_id, owner))
        .catch((error) => {
          // The final sweep of a daemon exit ended this handler. The row stays 'running', which
          // is what the next start reads as "interrupted by a restart".
          if (forceStopping()) return;
          // A handler may fail AFTER side effects. Keep an explicit interruption record, never
          // silently turn it back into queued execution. A failed notice waits for reconnect.
          // The failed handler's row drops the inbox's marks in the same statement: it is owed a
          // report, so a restart while that report is being posted must not find a turn to
          // re-run, and a re-run that failed on its own was not "interrupted again".
          db.prepare(`UPDATE inbound_events SET status = ?${noticeOnly ? "" : ", data = json_remove(data, '$.' || ?, '$.' || ?)"} WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'`)
            .run(noticeOnly ? "notice_failed" : "interrupted", ...(noticeOnly ? [] : [TURN_KEY, RERUN_KEY]), namespace, row.event_id, owner);
          log.error?.(`[inbox] ${namespace} event interrupted: ${error?.message || error}`);
        })
        .finally(() => {
          active.delete(key);
          activeConversations.delete(conversation);
          for (const next of pumps) queueMicrotask(next);
        });
    }
  }

  return {
    wake: () => queueMicrotask(pump),
    accept({ id, conversationId, payload }) {
      if (stopped) throw new Error("Inbound transport is stopped; event was not accepted");
      if (!id || !conversationId) throw new Error("Inbound event requires stable event and conversation identifiers");
      cleanup();
      if (db.prepare("SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?").get(namespace, id)) return { duplicate: true };
      const pending = db.prepare("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted', 'notice_failed')").get(namespace).n;
      if (pending >= MAX_PENDING) throw new Error("Inbound queue is full; the provider must redeliver later");
      db.prepare("INSERT OR IGNORE INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'queued', ?, '', ?)")
        .run(namespace, id, conversationId, now(), toJson(payload));
      notifyInboxThread(conversationId);
      queueMicrotask(pump);
      return { accepted: true };
    },
    start() {
      stopped = false;
      cleanup();
      // A transport may refine its scheduling key without changing stable event identities.
      // Re-key pending legacy rows before pumping so they retain FIFO and cancellation scope.
      if (conversationKey || queuedNamespace) {
        const pending = db.prepare("SELECT event_id, conversation_id, status, data FROM inbound_events WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted', 'notice_failed')").all(namespace);
        for (const row of pending) {
          const payload = fromJson(row.data, {});
          const conversationId = conversationKey?.(payload);
          if (conversationId && conversationId !== row.conversation_id) {
            db.prepare("UPDATE inbound_events SET conversation_id = ? WHERE namespace = ? AND event_id = ?").run(conversationId, namespace, row.event_id);
          }
          const target = row.status === 'queued' ? queuedNamespace?.(payload) : null;
          if (target && target !== namespace) {
            db.exec("BEGIN IMMEDIATE");
            try {
              // Only definitely unstarted work changes lanes. An existing target identity wins
              // over a duplicate source, including a previously completed control outcome.
              db.prepare("UPDATE OR IGNORE inbound_events SET namespace = ? WHERE namespace = ? AND event_id = ? AND status = 'queued'").run(target, namespace, row.event_id);
              db.prepare(`DELETE FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'
                AND EXISTS (SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?)`).run(namespace, row.event_id, target, row.event_id);
              db.exec("COMMIT");
            } catch (error) { db.exec("ROLLBACK"); throw error; }
          }
        }
      }
      if (!cleanupTimer) {
        cleanupTimer = setInterval(() => {
          try { cleanup(); } catch (error) { log.error?.(`[inbox] ${namespace} cleanup failed: ${error?.message || error}`); }
        }, CLEANUP_INTERVAL_MS);
        cleanupTimer.unref?.();
      }
      const recoveryRows = db.prepare("SELECT event_id, status, data FROM inbound_events WHERE namespace = ? AND status IN ('running', 'notice_failed')").all(namespace);
      for (const row of recoveryRows) {
        if (row.status === "running" && !active.has(`${namespace}:${row.event_id}`)) {
          // No live handler owns this row: the process that ran it is gone. Its turn is owed one
          // re-run unless that was already spent; a stopped turn never gets here (the stop closed
          // its row), and neither does one whose answer was saved (delivery recovery owns it).
          const data = fromJson(row.data, {});
          const rerun = Boolean(rerunInterrupted && data[TURN_KEY] && data[RERUN_KEY] !== "used" && rerunInterrupted(payloadOf(data)));
          // A row that is only reported loses its turn mark, so no later start reads it as a turn.
          db.prepare(`UPDATE inbound_events SET status = 'interrupted', data = ${rerun ? "json_set(data, '$.' || ?, 'pending')" : "json_remove(data, '$.' || ?)"} WHERE namespace = ? AND event_id = ?`)
            .run(rerun ? RERUN_KEY : TURN_KEY, namespace, row.event_id);
        } else if (row.status === "notice_failed") {
          db.prepare("UPDATE inbound_events SET status = 'interrupted' WHERE namespace = ? AND event_id = ?").run(namespace, row.event_id);
        }
      }
      pumps.add(pump);
      queueMicrotask(pump);
    },
    stop() { stopped = true; pumps.delete(pump); clearInterval(cleanupTimer); cleanupTimer = null; },
  };
}
