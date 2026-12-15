import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { getDb } from "../db/index.js";
import { logEvent } from "../util/logger.js";
import { claimFinish, type TurnHandle } from "./thread-turn-queue.ts";

// `rerun`: this is the event's one re-run after a restart. `trackTurn`: its inbox re-runs
// interrupted turns, so the row records when its engine turn starts.
type Inbox = { namespace: string; eventId: string; owner: string; rerun?: boolean; trackTurn?: boolean };
const inbound = new AsyncLocalStorage<Inbox>();
export function withInboundAnswerScope<T>(scope: Inbox, handle: () => T): T { return inbound.run(scope, handle); }

export function inboundRequestId(namespace: string, eventId: string) {
  return JSON.stringify(["inbox", namespace, eventId]);
}
export function currentInboundRequestId() {
  const scope = inbound.getStore();
  return scope && inboundRequestId(scope.namespace, scope.eventId);
}
export function currentInboundRerun() {
  return inbound.getStore()?.rerun === true;
}
// From here on a restart finds a TURN on this row, not a command or intake still deciding what the
// message is: only such a row is re-run (src/platforms/durable-inbox.js).
export function markInboundTurnStarted() {
  const scope = inbound.getStore();
  if (!scope?.trackTurn) return;
  getDb().prepare("UPDATE inbound_events SET data=json_set(data,'$.inboxTurn',1) WHERE namespace=? AND event_id=? AND owner=? AND status='running'")
    .run(scope.namespace, scope.eventId, scope.owner);
}
// The turn ended on something a restart must not undo and that is not a saved answer: a card that
// waits on a person's click (platforms/harness-switch-choice.ts). Its row closes now, as a saved
// answer's does in `checkpoint`, so no later start reads it as a turn a restart interrupted.
export function settleInboundTurn() {
  const scope = inbound.getStore();
  if (!scope) return;
  getDb().prepare("UPDATE inbound_events SET status='done', data='{}' WHERE namespace=? AND event_id=? AND owner=? AND status='running'")
    .run(scope.namespace, scope.eventId, scope.owner);
}
// True while an intake request's row is still open (queued, running or interrupted): the inbox — or
// its one re-run after a restart — still owns that message. A closed or pruned row, and an id that
// names no intake row, are not open.
export function inboundRequestOpen(requestId: string | undefined) {
  let key: unknown;
  try { key = JSON.parse(requestId || "null"); } catch { return false; }
  if (!Array.isArray(key) || key.length !== 3 || key[0] !== "inbox") return false;
  const row = getDb().prepare("SELECT status FROM inbound_events WHERE namespace=? AND event_id=?").get(String(key[1]), String(key[2])) as { status?: string } | undefined;
  return Boolean(row) && row?.status !== "done";
}
type Posted = { messageId: string; conversationId?: string; threadKey?: string };
export type SavedAnswer = {
  privateAccess?: boolean;
  platform: string; channelId: string; rawChannelId: string; threadKey: string; sessionKey: string;
  authorId: string; slug: string; isDM: boolean; text: string; footer: string;
  identity?: string; preview?: boolean; access?: "voice" | "delegated" | "question"; placeholder?: Posted | null; menu?: object | null;
};
// Workspace, bot and destination must continue to identify the same sending account on reconnect.
export function slackDeliveryIdentity(team?: string | null, bot?: string | null) {
  return team && bot ? JSON.stringify([team, bot]) : "";
}
export function slackAnswer({ channelId, threadKey, sessionKey, authorId, slug, isDM, identity, text, footer, access, preview }: {
  channelId: string; threadKey: string; sessionKey: string; authorId: string; slug: string;
  isDM?: boolean; identity?: string; text: string; footer?: string; preview?: boolean; access?: "voice" | "delegated" | "question";
}): SavedAnswer {
  return { platform: "slack", rawChannelId: channelId, channelId, threadKey, sessionKey, authorId, slug,
    isDM: Boolean(isDM), text, identity, access, preview, footer: footer || "" };
}

const held = new Set<string>();
const retention = 7 * 24 * 60 * 60_000;
const maxAttempts = 3;
type Action = "send" | "cancel" | "defer";
type Outcome = "delivered" | "cancelled" | "pending" | "duplicate";
type Sender = () => Promise<void | false>;
type Row = { id: string; platform: string; attempts: number; payload: string };
function terminal(id: string, state: "delivered" | "cancelled" | "abandoned") {
  getDb().prepare("UPDATE turn_answers SET state=?, payload='{}' WHERE id=?").run(state, id);
}
// A saved answer that did not go out is never silent: every failed send, and the one moment an
// answer is given up on, is an Audit feed event an owner can see. The person in the thread is not
// told "failed" for an answer that can still arrive. Facts only: where, whose, why — never text.
function auditDelivery(event: "answer_delivery_retry" | "answer_delivery_abandoned", payload: string | Partial<SavedAnswer> | undefined, facts: Record<string, unknown>) {
  let saved: Partial<SavedAnswer> = {};
  try { saved = typeof payload === "string" ? JSON.parse(payload) : payload || {}; } catch { /* a wiped payload names nobody */ }
  void logEvent(event, { channel: saved.channelId, author: saved.authorId, slug: saved.slug, platform: saved.platform,
    threadKey: saved.sessionKey, ...facts });
}
const failureName = (error: unknown) => String(error && typeof error === "object" && "message" in error ? error.message : error).slice(0, 300);
const payloadOf = (id: string) => (getDb().prepare("SELECT payload FROM turn_answers WHERE id=?").get(id) as { payload?: string } | undefined)?.payload;
// An error thrown after the answer was saved: the outbox still owns that answer and will retry it.
const savedBefore = new WeakSet<object>();
export function answerSavedBefore(error: unknown) {
  return typeof error === "object" && error !== null && savedBefore.has(error);
}
export function hasSavedTurnAnswer(id: string) {
  return Boolean(getDb().prepare("SELECT 1 FROM turn_answers WHERE id=?").get(id));
}

function checkpoint(id: string, payload: SavedAnswer, cancelled: boolean, scope?: Inbox) {
  const db = getDb();
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const saved = db.prepare("INSERT OR IGNORE INTO turn_answers(id,platform,state,due_ms,created_ms,payload) VALUES(?,?,?,?,?,?)")
      .run(id, payload.platform, cancelled ? "cancelled" : "pending", now, now, cancelled ? "{}" : JSON.stringify(payload));
    db.prepare("UPDATE active_runs SET data=json_set(data,'$.replySaved',1) WHERE id=?").run(id);
    if (scope) db.prepare("UPDATE inbound_events SET status='done', data='{}' WHERE namespace=? AND event_id=? AND owner=? AND status='running'")
      .run(scope.namespace, scope.eventId, scope.owner);
    db.exec("COMMIT");
    return Boolean(saved.changes);
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
async function attempt(id: string, previous: number, send: Sender, propagateError = false): Promise<Outcome> {
  const db = getDb();
  // A dead process leaves 'attempting' on disk. The remote server may already have accepted it.
  const claimed = db.prepare("UPDATE turn_answers SET state='attempting', attempts=attempts+1 WHERE id=? AND attempts=? AND state IN ('pending','attempting','uncertain')")
    .run(id, previous);
  if (!claimed.changes) return "duplicate";
  try {
    if (await send() === false) {
      terminal(id, "cancelled");
      return "cancelled";
    }
  } catch (error) {
    if (db.prepare("SELECT 1 FROM turn_answers WHERE id=? AND state='cancelled'").get(id)) return "cancelled";
    const saved = payloadOf(id);
    if (previous + 1 >= maxAttempts) {
      terminal(id, "abandoned");
      console.warn(`[reply] delivery exhausted after ${maxAttempts} attempts for ${id}`);
      auditDelivery("answer_delivery_abandoned", saved, { reason: "attempts", attempts: previous + 1, error: failureName(error) });
    } else {
      db.prepare("UPDATE turn_answers SET state='uncertain', due_ms=? WHERE id=?").run(Date.now() + 30_000 * (previous + 1), id);
      auditDelivery("answer_delivery_retry", saved, { attempts: previous + 1, error: failureName(error) });
    }
    if (propagateError) throw error;
    return "pending";
  }
  terminal(id, "delivered");
  return "delivered";
}

// Saving and claiming ownership are synchronous up to the first await. Preparation can bank
// usage or close a preview. A crash during preparation leaves a definitely unsent final.
// `handle`: the turn's queue handle. The answer is claimed on it (thread-turn-queue.ts
// claimFinish) in the same synchronous step that starts the send: a stop that came first cancels
// the answer, and a stop that comes after is told the turn had finished, never "Stopped".
export async function deliverTurnAnswer(payload: SavedAnswer, runId: string | undefined,
  prepare: () => Promise<Action>, send: Sender,
  options: { signal?: AbortSignal; cancelled?: () => boolean; propagateError?: boolean; handle?: TurnHandle } = {}): Promise<Outcome> {
  const scope = inbound.getStore();
  const sourceId = currentInboundRequestId();
  const id = runId || sourceId || randomUUID();
  const stopped = () => !options.cancelled || options.cancelled();
  const cancelled = Boolean(options.signal?.aborted && stopped());
  if (!checkpoint(id, payload, cancelled, id === sourceId ? scope : undefined)) return "duplicate";
  held.add(id);
  const cancelIfStopped = () => {
    if (stopped()) {
      getDb().prepare("UPDATE turn_answers SET state='cancelled', payload='{}' WHERE id=? AND state IN ('pending','attempting')").run(id);
    }
  };
  options.signal?.addEventListener("abort", cancelIfStopped, { once: true });
  try {
    let action: Action;
    try { action = await prepare(); }
    catch (error) {
      // Nothing was sent. An answer that is still saved and unsent is delivered by recovery.
      if (getDb().prepare("SELECT 1 FROM turn_answers WHERE id=? AND state='pending'").get(id)) {
        auditDelivery("answer_delivery_retry", payload, { attempts: 0, error: failureName(error) });
      }
      throw error;
    }
    if (cancelled || action === "cancel") { terminal(id, "cancelled"); return "cancelled"; }
    if (action === "defer") return "pending";
    // No await between this claim and the send's start (attempt() claims its row synchronously).
    if (options.handle && !claimFinish(options.handle)) { terminal(id, "cancelled"); return "cancelled"; }
    return await attempt(id, 0, send, options.propagateError);
  } catch (error) {
    if (typeof error === "object" && error !== null) savedBefore.add(error);
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", cancelIfStopped);
    held.delete(id);
  }
}

type Route = false | "cancel" | Sender;
export async function recoverTurnAnswers(route: (saved: SavedAnswer, ambiguous: boolean) => Promise<Route>, now = Date.now()) {
  const db = getDb();
  // An answer nobody could be handed for the whole retention window is given up on, once, aloud.
  for (const row of db.prepare("SELECT payload FROM turn_answers WHERE created_ms < ? AND state IN ('pending','attempting','uncertain')").all(now - retention) as { payload: string }[]) {
    auditDelivery("answer_delivery_abandoned", row.payload, { reason: "expired" });
  }
  db.prepare("DELETE FROM turn_answers WHERE created_ms < ?").run(now - retention);
  const rows = db.prepare("SELECT id, platform, attempts, payload FROM turn_answers WHERE state IN ('pending','attempting','uncertain') AND due_ms <= ? ORDER BY due_ms,rowid LIMIT 50").all(now) as Row[];
  for (const row of rows) {
    if (held.has(row.id)) continue;
    held.add(row.id);
    try {
      // Revisit unavailable routes later so they cannot starve connected conversations.
      db.prepare("UPDATE turn_answers SET due_ms=? WHERE id=?").run(now + 60_000, row.id);
      if (row.attempts >= maxAttempts) {
        terminal(row.id, "abandoned");
        auditDelivery("answer_delivery_abandoned", row.payload, { reason: "attempts", attempts: row.attempts });
        continue;
      }
      const send = await route(JSON.parse(row.payload) as SavedAnswer, row.attempts > 0);
      // The conversation is gone or disabled, or its requester may no longer be answered there:
      // this answer can never be delivered.
      if (send === "cancel") {
        terminal(row.id, "cancelled");
        auditDelivery("answer_delivery_abandoned", row.payload, { reason: "refused", attempts: row.attempts });
      }
      else if (send) await attempt(row.id, row.attempts, send);
    } catch (error) { console.warn(`[reply] recovery check failed for ${row.id}`, (error as Error).name); }
    finally { held.delete(row.id); }
  }
}
