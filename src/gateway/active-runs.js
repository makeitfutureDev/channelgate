// The durable record of interactive Slack turns. Engine subprocesses run in detached process groups
// so stop/restart can kill their MCP grandchildren too; controlled daemon shutdown explicitly
// terminates those groups before systemd relaunches the gateway. The answer only ever lives
// in an in-memory Promise, so a restart can otherwise leave the thread stuck on a "Working…"
// placeholder with no follow-up. This module makes turns durable the same way background.js makes
// shell jobs durable: while a turn runs we persist a row in `active_runs` (written at start, deleted
// in the run's finally unless the daemon is shutting down). Rows marked `awaitingChoice` are durable
// busy-thread cards and remain pending across boot; every other row still present at boot was
// interrupted, so startup snapshots it and reserves its thread here, and Slack's restart recovery
// (slack/run-recovery.ts) re-runs it through the shared turn lifecycle, resuming the same
// thread/session when possible and posting the answer into the thread. The user asked for auto
// re-run, so that's the policy.
import { isDelegatedOrigin } from "./delegated-turn.ts";
import { getDb, toJson, fromJson } from "../db/index.js";
import { EventEmitter } from "node:events";
import { engineLabel, isEngineId } from "../engines/registry.js";
import { hasSavedTurnAnswer } from "./turn-answer.ts";
import { modelLabel } from "./model-info.js";
import { recordCompletedSlackMessage } from "../slack/message-receipts.js";
import { runQueue, turnReceipt } from "./thread-turn-owner.ts";
import { isForceStopping } from "./shutdown.js";
import { platformOfConversation } from "../platforms/ids.js";
import { DEFAULT_PLATFORM } from "../platforms/registry.js";
import { getUser } from "../config/store.js";

// A queued/recovered fork outlives the author's original rank check. Only a currently admin
// author may reopen unclassified native state; a member must have a known project-only source.
export async function recoveryForkSessionId(rec = {}) {
  const sourceId = String(rec.forkSourceSessionId || "");
  if (!sourceId) return "";
  if ((await getUser(rec.authorId))?.isAdmin === true) return sourceId;
  const rows = getDb().prepare("SELECT runtime FROM sessions WHERE slug = ? AND session_id = ?").all(rec.slug, sourceId);
  return rows.some((row) => {
    try {
      const runtime = JSON.parse(row.runtime);
      return runtime?.backend === "container" && (runtime.scope === "project" || runtime.history === "channel-v1");
    } catch { return false; }
  }) ? sourceId : "";
}


// In-process change signal for the admin dashboard's SSE feed. The database remains the source of
// truth; listeners only use this as an invalidation hint and re-read the complete snapshot. Disable
// the default listener warning because several open admin tabs are legitimate subscribers.
const changes = new EventEmitter();
changes.setMaxListeners(0);

export function onActiveRunsChanged(listener) {
  changes.on("change", listener);
  return () => changes.off("change", listener);
}

export function shouldClearActiveRun({ terminal = false, forceStopping = isForceStopping() } = {}) {
  return Boolean(terminal) || !forceStopping;
}

function announceChange() {
  changes.emit("change");
}

// Mark a turn as in-flight. Foreground Slack ids include the message timestamp after the
// `<slug>::<threadKey>` queue key, so the active turn and accepted turns queued behind it retain
// independent durable rows. `rec` carries
// everything needed to re-run identically: channelId, slug, authorId, threadKey, text (the exact
// prompt built for the run, incl. provenance/thread-context/attachment notes), attachments,
// startedAt. Best-effort — persistence must never break a live run.
export function recordActiveRun(id, rec) {
  try {
    getDb()
      .prepare("INSERT INTO active_runs(id, data) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
      .run(id, toJson({ id, ...rec }));
    announceChange();
  } catch {
    /* best-effort */
  }
}

// A typed reply can answer pending questions too. Preserve their exact context in the durable
// continuation before retiring the forms, in one transaction rather than a best-effort write
// followed by cancellation. Failure leaves every form available and refuses the new launch.
export function acceptQuestionReply(records, runId, rec) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const retired = records.map((snapshot) => {
      const row = db.prepare("SELECT data FROM question_requests WHERE id = ?").get(snapshot.id);
      const current = row ? fromJson(row.data, null) : null;
      if (!current || current.status !== "pending" || current.revision !== snapshot.revision) throw new Error("The pending questions changed before your reply was accepted. Please reply again.");
      if (current.authorId !== rec.authorId || current.channelId !== rec.channelId || current.slug !== rec.slug || current.threadKey !== rec.threadKey) throw new Error("Question reply identity mismatch.");
      const next = { ...current, status: "cancelled", answeredInThread: true, runId,
        revision: current.revision + 1, updatedAt: Date.now() };
      db.prepare("UPDATE question_requests SET status=?,revision=?,updated_ms=?,data=? WHERE id=?")
        .run(next.status, next.revision, next.updatedAt, toJson(next), next.id);
      return next;
    });
    db.prepare("INSERT INTO active_runs(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(runId, toJson({ ...rec, id: runId }));
    db.exec("COMMIT");
    announceChange();
    return retired;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
    throw error;
  }
}

// Enrich an already-persisted turn once runMessage has resolved the runtime that will actually
// spawn. Merge instead of replacing so restart recovery keeps the original prompt/attachments.
// Called again if Claude falls back to Codex, keeping the dashboard truthful mid-turn.
export function updateActiveRunRuntime(id, { engine = "", model = "" } = {}) {
  try {
    const row = getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id);
    const rec = row ? fromJson(row.data, null) : null;
    if (!rec) return false;
    recordActiveRun(id, { ...rec, engine, model });
    return true;
  } catch {
    return false;
  }
}

// Preserve explicit steering order if the daemon restarts before the successor can spawn.
export function prioritizeActiveRun(id) {
  const row = getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id);
  const rec = row ? fromJson(row.data, null) : null;
  if (rec) recordActiveRun(id, { ...rec, queuePriorityAt: Date.now() });
}

// Clear the in-flight marker when a turn finishes (success, error, or user-stop). Called from the
// run's finally, so a normally-completed turn leaves no row → it is never re-run.
export function clearActiveRun(id) {
  try {
    const result = getDb().prepare("DELETE FROM active_runs WHERE id = ?").run(id);
    if (result.changes) announceChange();
  } catch {
    /* best-effort */
  }
}

// Commit a terminal native message and its recovery-row retirement together. A failed commit
// leaves the row recoverable. Choice transfers and other nonterminal cleanup use clearActiveRun.
export function finishActiveRun(id) {
  const db = getDb();
  let row;
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      row = db.prepare("DELETE FROM active_runs WHERE id = ? RETURNING data").get(id);
      if (row) {
        const rec = fromJson(row.data, {});
        recordCompletedSlackMessage(db, rec.channelId, rec.slackMessageTs);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    console.warn("[slack] could not retire the terminal run:", error.code || "database error");
    return false;
  }
  if (row) announceChange();
  return true;
}

// Busy-thread messages waiting for a Slack steer/queue click use the same durable table as active
// turns, distinguished by `awaitingChoice`. Keeping the pending row here lets one atomic
// transaction replace it with the accepted active-run row, so there is no restart loss window
// between a button click and queue ownership.
export function recordPendingRunChoice(id, rec) {
  try {
    getDb()
      .prepare("INSERT INTO active_runs(id, data) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
      .run(id, toJson({ id, ...rec, awaitingChoice: true }));
    announceChange();
    return true;
  } catch {
    return false;
  }
}

export function getPendingRunChoice(id) {
  try {
    const row = getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id);
    const rec = row ? fromJson(row.data, null) : null;
    return rec?.awaitingChoice ? rec : null;
  } catch {
    return null;
  }
}

export function listPendingRunChoices() {
  try {
    return getDb()
      .prepare("SELECT data FROM active_runs ORDER BY rowid")
      .all()
      .map((row) => fromJson(row.data, null))
      .filter((rec) => rec?.awaitingChoice);
  } catch {
    return [];
  }
}

export function clearPendingRunChoice(id) {
  const rec = getPendingRunChoice(id);
  if (!rec) return false;
  clearActiveRun(id);
  return true;
}

export function clearPendingRunChoices({ channelId = "", threadKey = null } = {}) {
  const matches = listPendingRunChoices().filter((rec) =>
    (!channelId || rec.channelId === channelId) && (threadKey == null || rec.threadKey === threadKey));
  for (const rec of matches) clearActiveRun(rec.id);
  return matches;
}

export function acceptPendingRunChoice(choiceId, runId, rec) {
  const db = getDb();
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT data FROM active_runs WHERE id = ?").get(choiceId);
    const pending = row ? fromJson(row.data, null) : null;
    if (!pending?.awaitingChoice) {
      db.exec("ROLLBACK");
      return false;
    }
    db.prepare("DELETE FROM active_runs WHERE id = ?").run(choiceId);
    db.prepare("INSERT INTO active_runs(id, data) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
      .run(runId, toJson({ id: runId, ...rec }));
    db.exec("COMMIT");
    announceChange();
    return true;
  } catch {
    try { db.exec("ROLLBACK"); } catch { /* transaction never opened or already ended */ }
    return false;
  }
}

// A user stop can cover the active turn plus every accepted turn queued behind it. Clear their
// durable rows synchronously before the Slack acknowledgement is posted; owners may still unwind
// asynchronously, but a concurrent process exit must never replay work the user already stopped.
export function clearActiveRunHandles(handles = []) {
  let cleared = 0;
  for (const handle of handles) {
    if (!handle?.runId) continue;
    finishActiveRun(handle.runId);
    cleared++;
  }
  return cleared;
}

// Snapshot the currently in-flight turns (for the admin dashboard's "Active sessions" KPI). During
// normal operation every row here is a turn being processed right now — recordActiveRun wrote it at
// start and the run's finally deletes it. Read-only; never mutates. Best-effort (returns [] if the
// DB is momentarily unreadable). The caller resolves channel/author names + drops the prompt text.
// `recoveryPending` rows are excluded too: takeStaleRuns stamps them at boot and they survive
// across boots whenever Slack is unreachable, so an unfiltered read reported turns from a daemon
// that died days ago as "running right now", forever. The replay (recoverRuns in
// ../slack/run-recovery.ts) un-stamps a row the moment it actually replays it.
export function listActiveRuns() {
  try {
    return getDb()
      .prepare("SELECT data FROM active_runs ORDER BY rowid")
      .all()
      .map((r) => fromJson(r.data, null))
      .filter((rec) => rec && !rec.awaitingChoice && !rec.recoveryPending);
  } catch {
    return [];
  }
}

// Safe API projection for the admin dashboard. In particular, never return the persisted prompt or
// attachments. A DM's channel index often carries its internal `dm-U…` slug as the name, so use the
// known peer/author's display name instead.
export function activeRunForApi(run, { channels = {}, users = {} } = {}) {
  const channel = channels[run.channelId] || {};
  const authorName = users[run.authorId]?.name || run.authorId || "";
  const slug = run.slug || channel.slug || "";
  const isDm = Boolean(channel.isDM || channel.type === "im" || /^dm-/i.test(slug));
  const storedChannelName = channel.name || slug || run.channelId || "";
  const channelName = isDm && authorName && authorName !== run.authorId ? `${authorName} (DM)` : storedChannelName;
  const engine = isEngineId(run.engine) ? run.engine : "";
  const model = typeof run.model === "string" ? run.model : "";
  return {
    id: run.id,
    channelId: run.channelId,
    slug,
    channelName,
    authorId: run.authorId,
    authorName,
    engine,
    engineName: engine ? engineLabel(engine) : "",
    model,
    modelName: engine ? (model ? modelLabel({ engine, model }) : "") : "",
    startedAt: run.startedAt || null,
    attempts: run.attempts || 0,
  };
}

// Snapshot every interrupted run at boot while retaining `awaitingChoice` rows. Call this ONCE at
// boot, BEFORE Slack (re)connects — the snapshot is what recoverRuns (../slack/run-recovery.ts)
// replays, so fresh messages arriving after connect (their ids carry the new message ts) are
// never mistaken for stale turns.
// Rows are NOT deleted here: deletion happens only at a terminal delivery boundary (the replay
// delivered/failed visibly, was explicitly stopped, or exhausted its attempt cap). If Slack is
// unreachable at recovery, the rows simply survive for the next boot instead of being lost.
// The replay persists the bumped per-row attempt counter before each replay — that's the durable
// per-row claim that keeps a crash mid-replay from re-running the same turn forever.
// Only rows that can never replay (corrupt JSON, no channel/thread) are dropped here: that IS
// their terminal state. Pending cards remain clickable.
export function takeStaleRuns() {
  const db = getDb();
  try {
    const rows = db.prepare("SELECT id, data FROM active_runs ORDER BY rowid").all()
      .map((row) => ({ id: row.id, rec: fromJson(row.data, null) }));
    const del = db.prepare("DELETE FROM active_runs WHERE id = ?");
    const stamp = db.prepare("UPDATE active_runs SET data = ? WHERE id = ?");
    const stale = [];
    let dropped = 0;
    for (const { id, rec } of rows) {
      if (rec?.replySaved || hasSavedTurnAnswer(id)) { finishActiveRun(id); continue; }
      if (rec?.awaitingChoice) continue;
      // A request sent into a conversation on another chat system is resumed through that chat
      // system's own connection (./delegated-recovery.ts), never by this client.
      if (rec?.channelId && isDelegatedOrigin(rec.origin) && platformOfConversation(rec.channelId) !== DEFAULT_PLATFORM) continue;
      if (!rec?.channelId || !rec?.threadKey) {
        del.run(id); // unreplayable — keeping it would only leak rows
        dropped++;
        continue;
      }
      const snapshot = { ...rec, id: rec.id || id };
      // Mark the surviving row as "waiting to be replayed", not "running". Since rows are no longer
      // deleted here, a boot with Slack down leaves them in place indefinitely — and the dashboard
      // read (listActiveRuns) would otherwise count those ghosts as live sessions forever.
      try {
        stamp.run(toJson({ ...snapshot, recoveryPending: true }), id);
      } catch {
        /* best-effort — the replay below is what actually matters */
      }
      stale.push(snapshot);
    }
    if (dropped || stale.length) announceChange();
    return stale;
  } catch {
    return []; // DB unreadable — nothing to recover
  }
}

// Reserve every survivor before reconnecting Slack. New messages then use the ordinary busy-thread
// steer/queue contract instead of overtaking an older recovery that has not entered the queue yet.
export function reserveRecoveryRuns(stale = []) {
  const reservations = [];
  const survivors = stale.filter(rec => !rec?.awaitingChoice && rec?.channelId && rec?.threadKey).map(rec => {
    const id = rec.id || `${rec.slug}::${rec.threadKey}`;
    const runKey = `${rec.slug || rec.channelId}::${rec.threadKey}`;
    return { rec, id, runKey, receipt: turnReceipt(runKey, id) };
  });
  // A promoted turn retains its place. A steered waiting turn follows it, then FIFO by
  // durable admission sequence. Older installations retain their active_runs insertion order.
  survivors.sort((a, b) => Number(b.receipt?.state === "active") - Number(a.receipt?.state === "active")
    || (b.rec.queuePriorityAt || 0) - (a.rec.queuePriorityAt || 0)
    || (a.receipt?.sequence || 0) - (b.receipt?.sequence || 0));
  for (const { rec, id, runKey, receipt } of survivors) {
    if (runQueue.hasRun(runKey, id)) continue;
    if (receipt?.state === "cancelled" || rec.replySaved || hasSavedTurnAnswer(id)) { finishActiveRun(id); continue; }
    const handle = { aborted: false, controller: new AbortController(), authorId: rec.authorId,
      origin: rec.origin || "slack_foreground", channelId: rec.channelId, threadKey: rec.reactionThreadTs || rec.slackThreadTs || rec.threadKey,
      durable: true, recovery: true, runId: id };
    recordActiveRun(id, { ...rec, id, recoveryPending: true });
    // Attach rejection handling immediately: a full queue must not produce an unhandled rejection
    // while Slack is still connecting. The replay reports it through its normal failure path.
    const acquired = runQueue.acquire(runKey, handle).then(() => null, (error) => error);
    reservations.push({ rec, id, runKey, handle, acquired });
  }
  return reservations;
}

// The survivors still waiting to be replayed (a reconnect asks for them again).
export function pendingRecoveryRuns() {
  return getDb().prepare("SELECT data FROM active_runs ORDER BY rowid").all()
    .map((row) => fromJson(row.data, null)).filter((rec) => rec?.recoveryPending && !rec.awaitingChoice);
}
