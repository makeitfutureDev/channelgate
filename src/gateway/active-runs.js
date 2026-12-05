// Restart recovery for interactive Slack turns. Engine subprocesses run in detached process groups
// so stop/restart can kill their MCP grandchildren too; controlled daemon shutdown explicitly
// terminates those groups before systemd relaunches the gateway. The answer only ever lives
// in an in-memory Promise, so a restart can otherwise leave the thread stuck on a "Working…"
// placeholder with no follow-up. This module makes turns durable the same way background.js makes
// shell jobs durable: while a turn runs we persist a row in `active_runs` (written at start, deleted
// in the run's finally unless the daemon is shutting down). Rows marked `awaitingChoice` are durable
// busy-thread cards and remain pending across boot; every other row still present at boot was
// interrupted, so startup auto-re-runs it, resuming the same thread/session when possible and posting
// the answer into the thread. The user asked for auto re-run, so that's the policy.
import { beginDelegatedExecution, canResumeDelegated, delegatedKind, isDelegatedOrigin, reportDelegatedResult } from "./delegated-turn.ts";
import { getDb, toJson, fromJson } from "../db/index.js";
import { EventEmitter } from "node:events";
import { logEvent } from "../util/logger.js";
import { engineLabel, isEngineId } from "../engines/registry.js";
import { runMessage, isEmptyResult } from "./run.js";
import { deliverResult, postNoticeWithMenu } from "../platforms/deliver.ts";
import { answerSavedBefore, deliverTurnAnswer, slackAnswer, slackDeliveryIdentity, hasSavedTurnAnswer } from "./turn-answer.ts";
import { emptyResultText } from "./turn-lifecycle.ts";
import { footerText } from "./reply-stats.js";
import { startRunningReaction } from "../slack/thread-running-reaction.ts";
import { startProgress } from "../slack/progress.js";
import { slackThreadFor } from "../platforms/thread-keys.ts";
import { getDirectory } from "../platforms/mention-directory.ts";
import { recordUsage, createUsageBank } from "./usage.js";
import { maybeDiagnoseRunError } from "./diagnosis.js";
import { modelLabel } from "./model-info.js";
import { recordCompletedSlackMessage } from "../slack/message-receipts.js";
import { runQueue, turnReceipt } from "./thread-turn-owner.ts";
import { isForceStopping } from "./shutdown.js";
import { postNotice } from "../platforms/notify.js";
import { platformOfConversation } from "../platforms/ids.js";
import { DEFAULT_PLATFORM } from "../platforms/registry.js";
import { assertQuestionAccess } from "./question-access.js";
import { getChannelMeta, getUser } from "../config/store.js";
import { assertChannelMembership } from "./channel-membership.js";
import { recordSlackThreadOutcome } from "./slack-threads.js";
import { runAdmissionRefusalKind } from "./run-admission-result.js";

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
// that died days ago as "running right now", forever. recoverRuns un-stamps a row the moment it
// actually replays it.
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
// boot, BEFORE Slack (re)connects — the snapshot is what recoverRuns replays, so fresh messages
// arriving after connect (their ids carry the new message ts) are never mistaken for stale turns.
// Rows are NOT deleted here: deletion happens only at a terminal delivery boundary (the replay
// delivered/failed visibly, was explicitly stopped, or exhausted its attempt cap). If Slack is
// unreachable at recovery, the rows simply survive for the next boot instead of being lost.
// recoverRuns persists the bumped per-row attempt counter before each replay — that's the durable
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

// How many boot-recovery attempts one turn gets before we give up loudly. Attempt-capped
// re-tracking replaced the old "never re-track replays" policy: that policy silently LOST a turn
// whenever a restart interrupted the replay itself (the next boot had no row for it). The cap
// keeps the original crash-loop protection: a turn that keeps killing the daemon stops after
// MAX_RECOVER_ATTEMPTS boots instead of looping forever.
const MAX_RECOVER_ATTEMPTS = 2;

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

function pendingRecoveryRuns() {
  return getDb().prepare("SELECT data FROM active_runs ORDER BY rowid").all()
    .map((row) => fromJson(row.data, null)).filter((rec) => rec?.recoveryPending && !rec.awaitingChoice);
}

// Can this survivor's conversation run YET? After a restart or a reconnect every Slack channel is
// unverified until the membership pass has read the bot's complete channel list, and the runtime
// resolver refuses a turn there. A replay started in that window used to fail with "membership
// has not been verified" and ask the person to send the message again — the opposite of
// recovering it. Anything else the resolver would refuse (an archived channel, a missing record)
// is admitted, so the replay's own failure path names the real reason.
export async function membershipAdmitsRecovery(rec) {
  let meta = null;
  try { meta = await getChannelMeta(rec.slug); } catch { /* the replay reports it */ }
  if (!meta || meta.archived) return true;
  try {
    assertChannelMembership({ ...meta, channelId: meta.channelId || rec.channelId });
    return true;
  } catch (error) {
    return error?.code !== "channel_membership_unverified";
  }
}

// How long a survivor waits for its channel's membership check before it is replayed anyway and
// fails with the reason in its thread. Verification normally takes seconds and retries every 30.
const RECOVERY_MEMBERSHIP_HOLD_MS = 2 * 60_000;
const RECOVERY_MEMBERSHIP_FRESH_WINDOWS = 5;

// Arm before Slack connects; reconnect callbacks are idempotent and never block connection setup.
// Survivors whose channel is not admitted yet (`options.admit`, default membershipAdmitsRecovery)
// keep their reserved place in the thread queue and are replayed by a later start(): the daemon
// calls it when a membership verification completes, and a bounded timer calls it when none does.
export function createRunRecovery(stale, options) {
  let reservations = reserveRecoveryRuns(stale);
  let running = null;
  let requested = true;
  let heldSince = 0;
  let holdTimer = null;
  let freshWindows = RECOVERY_MEMBERSHIP_FRESH_WINDOWS;
  const admit = options.admit || membershipAdmitsRecovery;
  const maxHoldMs = Number.isFinite(options.maxHoldMs) ? options.maxHoldMs : RECOVERY_MEMBERSHIP_HOLD_MS;
  const retry = () => start().catch((error) => console.error("[gateway] reconnect recovery failed:", error.message));
  const start = () => {
    if (running) return running;
    if ((!requested && !reservations.length) || !options.slack?.snapshot?.().connected || !options.slack.getClient?.()) return Promise.resolve();
    // Only a connection asks for the durable rows again; a verification or the hold timer replays
    // just the survivors already waiting here.
    const rescan = requested;
    requested = false;
    running = (async () => {
      const candidates = [...reservations, ...(rescan ? reserveRecoveryRuns(pendingRecoveryRuns()) : [])];
      reservations = [];
      const expired = heldSince > 0 && Date.now() - heldSince >= maxHoldMs;
      const batch = [];
      for (const entry of candidates) {
        const ready = expired || entry.handle.aborted || await Promise.resolve().then(() => admit(entry.rec)).catch(() => true);
        (ready ? batch : reservations).push(entry);
      }
      clearTimeout(holdTimer);
      holdTimer = null;
      if (reservations.length) {
        if (!heldSince) {
          heldSince = Date.now();
          await logEvent("run_recover_wait", { count: reservations.length, reason: "slack channel membership not verified yet" });
        }
        holdTimer = setTimeout(retry, Math.max(0, heldSince + maxHoldMs - Date.now()) + 5);
        holdTimer.unref?.();
      } else {
        heldSince = 0;
      }
      await recoverRuns([], { ...options, reservations: batch });
    })().finally(() => {
      running = null;
      if (requested) queueMicrotask(retry);
    });
    return running;
  };
  // A new connection starts a new verification, so survivors still waiting get a fresh window —
  // a bounded number of times, or a socket that keeps reconnecting would hold them silently.
  const unsubscribeConnected = options.slack?.onConnected?.(() => {
    requested = true;
    if (heldSince && freshWindows > 0) { heldSince = 0; freshWindows -= 1; }
    return start();
  });
  const unsubscribe = () => { clearTimeout(holdTimer); holdTimer = null; return unsubscribeConnected?.(); };
  return { start, unsubscribe };
}

// Every thread receives progress immediately. Independent threads use the existing global engine
// admission limit; turns in one thread keep their reserved queue order. No slow recovery can hide
// the other interrupted threads for an entire model turn.
export async function recoverRuns(stale, {
  slack,
  runner = runMessage,
  deliver = deliverResult,
  usageRecorder = recordUsage,
  progressFactory = startProgress,
  directoryResolver = getDirectory,
  forceStopping = isForceStopping,
  reservations,
} = {}) {
  if (!stale?.length && !reservations?.length) return;
  const client = slack?.snapshot?.().connected ? slack.getClient?.() ?? null : null;
  if (!client) {
    // No Slack client → we can't deliver the answer, so re-running would just burn a turn silently.
    // The boot coordinator retains queue ownership and retries when Slack reconnects.
    await logEvent("run_recover_skip", { count: reservations?.length || stale?.length || 0, reason: "slack not connected" });
    return;
  }
  const batch = reservations || reserveRecoveryRuns(stale);
  await logEvent("run_recover_begin", { count: batch.length });
  await Promise.all(batch.map(async ({ rec, id, runKey, handle, acquired }) => {
    if (isDelegatedOrigin(rec.origin) && ((rec.workspaceId && rec.workspaceId !== slack.snapshot().teamId)
      || (rec.botUserId && rec.botUserId !== slack.snapshot().botUserId))) {
      runQueue.release(runKey, handle);
      await logEvent("run_recover_skip", { slug: rec.slug, threadKey: rec.threadKey, reason: "delegated request workspace unavailable" });
      return;
    }
    if (rec.replySaved || hasSavedTurnAnswer(id) || handle.aborted || handle.controller.signal.aborted) {
      finishActiveRun(id);
      runQueue.release(runKey, handle);
      return;
    }
    const attempts = (rec.attempts || 0) + 1;
    if (attempts > MAX_RECOVER_ATTEMPTS) {
      // The attempt cap is this turn's explicit terminal failure — only now is its row deleted.
      recordSlackThreadOutcome(rec.channelId, rec.slackThreadTs || rec.threadKey, { error: true });
      finishActiveRun(id);
      runQueue.release(runKey, handle);
      await logEvent("run_recover_giveup", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, attempts });
      try {
        await postNotice(client, {
          conversationId: rec.channelId,
          threadKey: rec.threadKey,
          text: "⚠️ I was interrupted repeatedly while working on your last message and have stopped retrying — please resend it (or `continue`) when you're ready.",
        });
      } catch {
        /* ignore */
      }
      return;
    }
    await logEvent("run_recover_queued", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey });
    // Heads-up so the dangling "Working…" placeholder above it is explained and the thread shows
    // the turn is being picked up again before the (possibly slow) re-run finishes.
    try {
      if (!isDelegatedOrigin(rec.origin)) await postNotice(client, {
        conversationId: rec.channelId,
        threadKey: rec.threadKey,
        text: "🔁 I was interrupted by a gateway restart while working on your last message — picking it back up now…",
      });
    } catch {
      /* non-fatal */
    }
    // Re-track the replay with the bumped attempt counter, so a restart landing mid-replay
    // retries on the next boot (up to the cap) instead of silently dropping the turn.
    // …and drop the boot stamp: from here on this row IS a live run again.
    recordActiveRun(id, { ...rec, id, recoveryPending: undefined });
    // Start native progress without delaying recovery on directory hydration. The mutable object is
    // shared with the formatter, so later name resolution applies to subsequent streamed deltas.
    const liveDirectory = { map: new Map(), maxWords: 5 };
    let status = null;
    let stopRunningReaction;
    let statusClosed = false;
    const stopStatus = async () => {
      if (!status || statusClosed) return;
      statusClosed = true;
      await Promise.resolve(status.stop?.()).catch(() => {});
    };
    let terminal = false;
    // Set when this replay produced NOTHING the user can see (neither the answer nor the failure
    // notice reached Slack). The row must then outlive the run — the finally below clears it
    // otherwise, and the turn would be lost with no trace.
    let keepRow = false;
    const markTerminal = () => {
      terminal = true;
      finishActiveRun(id);
    };
    // Idempotent, pre-delivery accounting for this replay (see createUsageBank).
    const bankUsage = createUsageBank(usageRecorder);
    // The replay's answer was saved: the durable outbox owns it (gateway/turn-answer.ts).
    let answerSaved = false;
    try {
      if (handle.aborted) { markTerminal(); return; }
      if (forceStopping()) return;
      // A queued /fork is a gateway command, not an engine prompt. Re-enter the Slack
      // command path only after its source reservation is acquired, so it snapshots the
      // completed source turn and rechecks the author's current access before forking.
      if (rec.queuedFork) {
        const queueError = await acquired;
        if (queueError) throw queueError;
        if (handle.aborted || handle.controller.signal.aborted) { markTerminal(); return; }
        if (forceStopping()) return;
        recordActiveRun(id, { ...rec, id, attempts, recoveryPending: undefined });
        await logEvent("run_recover", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, attempts });
        const { processMessageEvent } = await import("../slack/message-pipeline.js");
        if (handle.aborted || handle.controller.signal.aborted) { markTerminal(); return; }
        if (forceStopping()) return;
        await processMessageEvent(rec.queuedFork.event, client, {
          botUserId: rec.queuedFork.botUserId || "",
          teamId: rec.queuedFork.teamId || rec.workspaceId || process.env.CG_SLACK_TEAM_ID || "",
          bypassMention: true,
          queuedForkHandle: handle,
        });
        if (forceStopping()) return;
        markTerminal();
        return;
      }
      // A recovered turn is still an interactive Slack turn. Reconnect it to the same two native
      // surfaces as a foreground run whenever the Slack SDK supports native streaming. Older SDKs
      // and test clients retain the safe final-only delivery path instead of losing the recovery.
      if (typeof client.chatStream === "function" && typeof client.apiCall === "function") {
        Promise.resolve()
          .then(() => directoryResolver(client))
          .then((directory) => {
            if (!directory?.map) return;
            liveDirectory.map = directory.map;
            liveDirectory.maxWords = Math.max(1, Math.min(5, Number(directory.maxWords) || 1));
          })
          .catch(() => {});
        try {
          status = progressFactory?.("stream", client, rec.channelId, rec.threadKey, {
            authorId: rec.authorId,
            teamId: rec.workspaceId || process.env.CG_SLACK_TEAM_ID || "",
            isDM: rec.isDM ?? String(rec.channelId).startsWith("D"),
            dir: liveDirectory,
            reactionThreadTs: null, // Queue ownership below starts the running marker.
          }) || null;
        } catch (error) {
          await logEvent("run_recover_progress_unavailable", { slug: rec.slug, error: error.message }).catch(() => {});
          status = null;
        }
      }
      status?.onEvent?.({ kind: "engine_note", text: "waiting to resume after gateway restart" });
      const queueError = await acquired;
      const { retireQueuedMessageControls } = await import("../slack/busy-thread-choice.js");
      if (!forceStopping() || handle.aborted || terminal) await retireQueuedMessageControls(id, client);
      if (queueError) throw queueError;
      // Submitting a form authenticates the requester at that instant. A restart (or its queue
      // wait) can outlive that grant, so never replay their answers under stale access rights.
      if (rec.questionSubmissionId) {
        try {
          await assertQuestionAccess(rec, client);
        } catch {
          markTerminal();
          await postNotice(client, {
            conversationId: rec.channelId,
            threadKey: rec.threadKey,
            text: "The submitted answers were not resumed because the requester no longer has access or access could not be verified.",
          }).catch(() => {});
          return;
        }
      }
      if (handle.aborted) { markTerminal(); return; }
      if (handle.controller.signal.aborted) { markTerminal(); return; }
      if (forceStopping()) return;
      recordActiveRun(id, { ...rec, id, attempts, recoveryPending: undefined });
      await logEvent("run_recover", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, attempts });
      stopRunningReaction = startRunningReaction(client, rec.channelId, rec.reactionThreadTs || rec.slackThreadTs || rec.threadKey);
      const delegated = delegatedKind(rec.origin);
      if (delegated) {
        const canRun = !rec.voiceExecutionStarted && await canResumeDelegated(client, rec);
        if (handle.aborted || handle.controller.signal.aborted) { markTerminal(); return; }
        if (forceStopping()) return;
        if (!canRun || !beginDelegatedExecution(id)) {
          const text = rec.voiceExecutionStarted ? delegated.unknownOutcome : delegated.accessLost;
          await postNotice(client, { conversationId: rec.channelId, threadKey: rec.threadKey, text });
          await reportDelegatedResult(client, rec, { failure: text });
          markTerminal();
          return;
        }
      }
      const result = await runner({
        channelId: rec.channelId,
        authorId: rec.authorId,
        workspaceId: rec.workspaceId || process.env.CG_SLACK_TEAM_ID || "",
        // A delegated request keeps what the engine was to receive beside what the thread shows.
        text: rec.engineText || rec.text,
        threadKey: rec.threadKey,
        forkSourceSessionId: await recoveryForkSessionId(rec),
        getForkFallbackContext: rec.forkFallback?.sourceThreadTs
          ? (await import("../slack/message-pipeline.js")).forkFallbackContextGetter(client, { channelId: rec.channelId, botUserId: rec.queuedFork?.botUserId || "", fallback: rec.forkFallback })
          : null,
        overrides: rec.runtimeOverrides || null,
        attachments: Array.isArray(rec.attachments) ? rec.attachments : [],
        ...(rec.questionSubmissionId ? { questionSubmissionId: rec.questionSubmissionId,
          verifyQuestionAccess: () => assertQuestionAccess(rec, client) } : {}),
        origin: delegated ? rec.origin : "recovery",
        signal: handle.controller.signal,
        onDelta: status?.onDelta,
        onEvent: status?.onEvent,
        // Match the live Slack launch fingerprint, including the progress-report MCP capability,
        // across the restart boundary.
        progressReport: true,
        onRuntimeResolved: (runtime) => {
          updateActiveRunRuntime(id, runtime);
          status?.onRuntimeResolved?.(runtime);
        },
      });
      const bank = () => bankUsage({ channelId: rec.channelId, slug: rec.slug, authorId: rec.authorId,
        engine: result.engine, taskKind: delegated ? delegated.taskKind : "interactive", result });
      const stopped = () => handle.aborted || (handle.controller.signal.aborted && !handle.steered && !forceStopping());
      if (stopped() || (handle.steered && (result.interrupted || isEmptyResult(result)))) {
        await bank();
        markTerminal();
        await stopStatus();
        return;
      }
      if (isEmptyResult(result)) {
        await bank();
        // The same failure, and the same hint, as a turn that was not replayed (turn-lifecycle.ts).
        throw new Error(emptyResultText(result.engine));
      }
      const answer = slackAnswer({ ...rec, access: delegated ? delegated.answerAccess : rec.questionSubmissionId ? "question" : undefined, threadKey: rec.slackThreadTs ?? slackThreadFor(rec.threadKey) ?? "",
        sessionKey: rec.threadKey, identity: slackDeliveryIdentity(rec.workspaceId || slack.snapshot().teamId, slack.snapshot().botUserId), preview: status?.answerPreviewStarted, text: result.content || "", footer: footerText(result) });
      const outcome = await deliverTurnAnswer(answer, id, async () => {
        await bank();
        if (!status?.ownsFinal) await stopStatus();
        return stopped() ? "cancel" : forceStopping() ? "defer" : "send";
      }, async () => {
        if (stopped()) return false;
        if (status?.ownsFinal) { await status.finalize(result); statusClosed = true; }
        else await deliver(client, { channel: rec.channelId, threadKey: rec.threadKey, result });
      }, { signal: handle.controller.signal, cancelled: stopped });
      answerSaved = true;
      if (outcome !== "delivered") { markTerminal(); return; }
      if (delegated) await reportDelegatedResult(client, rec, { result });
      recordSlackThreadOutcome(rec.channelId, rec.slackThreadTs || rec.threadKey, { error: Boolean(runAdmissionRefusalKind(result) || result.engineError) });
      markTerminal();
    } catch (err) {
      await stopStatus();
      if (handle.steered && handle.controller.signal.aborted) {
        // A live message explicitly steered this recovered turn. Its successor owns the thread;
        // do not report the intentional process abort as a failed restart recovery.
        markTerminal();
        return;
      }
      if (handle.aborted) {
        markTerminal(); // an explicit stop already told the thread; never replay it
        return;
      }
      if (forceStopping()) return; // final sweep interrupted us; keep the row for next boot
      // A saved answer is delivered, or still will be, by the outbox. A failure beside it (the
      // send itself, or a step after delivery) is not a failed replay: saying "it failed, send it
      // again" next to an answer that arrives would make the person run the work twice. Audited,
      // never announced — the rule every turn follows (turn-lifecycle.ts deliverTurn).
      if (answerSaved || answerSavedBefore(err)) {
        await logEvent("run_recover_error", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, error: err.message, answerSaved: true }).catch(() => {});
        markTerminal();
        return;
      }
      await logEvent("run_recover_error", { slug: rec.slug, error: err.message });
      recordSlackThreadOutcome(rec.channelId, rec.slackThreadTs || rec.threadKey, { error: true });
      let told = false;
      try {
        await postNoticeWithMenu(client, {
          channel: rec.channelId,
          threadKey: rec.threadKey,
          text: `⚠️ I tried to resume your last message after a restart, but it failed: ${String(err.message).replace(/\.$/, "")}. Send it again and I'll retry.`,
        });
        told = true;
      } catch {
        /* ignore */
      }
      // A request sent from a direct message is told there too, once the thread itself was told.
      if (told && isDelegatedOrigin(rec.origin)) await reportDelegatedResult(client, rec, { failure: `it failed after a gateway restart: ${err.message}` });
      // Failed recoveries deserve the same self-diagnosis as failed interactive runs (the module
      // rate-limits and refuses recursion; fire-and-forget so recovery never stalls on it).
      maybeDiagnoseRunError({ client, err, channelId: rec.channelId, slug: rec.slug, threadKey: rec.threadKey, authorId: rec.authorId })
        .catch((e) => console.warn("[diagnosis] failed:", e.message));
      // "Terminal" means the USER saw something. Here the answer never landed (that's why we're in
      // the catch) — so if the failure notice ALSO failed to post, nothing visible happened and
      // deleting the row would silently drop the turn. Keep it; the attempt cap above is the
      // terminal bound, and the next boot retries.
      if (told) markTerminal();
      else keepRow = true; // already attempted: reconnect must not replay uncertain side effects
    } finally {
      stopRunningReaction?.();
      await stopStatus();
      const { retireQueuedMessageControls } = await import("../slack/busy-thread-choice.js");
      if (!forceStopping() || handle.aborted || terminal) await retireQueuedMessageControls(id, client);
      runQueue.release(runKey, handle);
      if (!terminal && !keepRow && shouldClearActiveRun({ forceStopping: forceStopping() })) clearActiveRun(id);
    }
  }));
  await logEvent("run_recover_done", { count: batch.length });
}
