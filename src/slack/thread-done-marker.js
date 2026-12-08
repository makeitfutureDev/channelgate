// Root markers mirror durable Done/Later choices; they never independently choose either state.
import {
  clearSlackThreadLaterMarker, clearSlackThreadMarkerRetryIfUnchanged, getSlackThread, markSlackThreadLaterMarker,
  scheduleSlackThreadMarkerRetry, setSlackThreadCompletionMirrorUser, slackThreadIsDone, slackThreadsWithMarkerRetryDue,
  updateSlackThreadRootCompletion,
} from "../gateway/slack-threads.js";
import { inspectThreadCompletion } from "../gateway/thread-completion.js";
import { observeRunningTurns, queueRunningReactionsForRecovery, retryRunningReactions, syncThreadStatusReaction } from "./thread-running-reaction.ts";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { THREAD_STATUS_REACTION_DEFAULTS } from "../config/status-reactions.ts";
import { addStatusReaction, heldByAnotherMarker, reactionErrorCode, statusReactionName } from "./status-reactions.ts";

// Takes this bot's own reaction off; a person's identical reaction is untouched. One that is
// not there, or whose emoji the workspace no longer has, is already off.
async function takeOff(client, channel, timestamp, name, failure, leaving) {
  if (heldByAnotherMarker(channel, timestamp, name, leaving)) return;
  try {
    const result = await client.reactions.remove({ channel, timestamp, name });
    if (result?.ok === false) throw Object.assign(new Error(failure), { code: result.error });
  } catch (error) {
    if (!["no_reaction", "invalid_name"].includes(reactionErrorCode(error))) throw error;
  }
}

async function putOn(client, channel, timestamp, status, record) {
  try {
    await addStatusReaction(client, { channel, timestamp }, status, record);
  } catch (error) {
    if (reactionErrorCode(error) !== "already_reacted") throw error;
  }
}

const identities = new WeakMap();
async function botIdentity(client) {
  if (!identities.has(client)) {
    const pending = client.auth.test().then((result) => {
      if (result?.ok === false || !result?.user_id) throw new Error("Unable to identify completion marker author");
      return result.user_id;
    }).catch((error) => { identities.delete(client); throw error; });
    identities.set(client, pending);
  }
  return identities.get(client);
}

async function syncLaterMarker(client, row) {
  const later = row.later_ms > 0 && !slackThreadIsDone(row);
  if (!later && !row.later_marker) return;
  // The clock comes off under the emoji it went on with: the setting may have changed since.
  const placed = row.later_marker ? row.later_marker_name || THREAD_STATUS_REACTION_DEFAULTS.later : "";
  const failure = "Unable to sync thread Later marker";
  if (!later) {
    await takeOff(client, row.channel_id, row.thread_ts, placed, failure, "later");
    clearSlackThreadLaterMarker(row.channel_id, row.thread_ts);
    return;
  }
  if (placed && placed !== statusReactionName("later")) await takeOff(client, row.channel_id, row.thread_ts, placed, failure, "later");
  // Save BEFORE sending so Resume/Done can clean up a clock even if this request crashes.
  await putOn(client, row.channel_id, row.thread_ts, "later", (name) => markSlackThreadLaterMarker(row.channel_id, row.thread_ts, name));
}

export async function syncThreadDoneMarker(client, channelId, threadTs) {
  await syncCompletionMarkers(client, channelId, threadTs);
  // The root's "waiting for a person" marker follows the same choice: Done or Later takes it
  // off, Reopen or Resume puts it back. Decoration only: its own retry queue covers a failure.
  await syncThreadStatusReaction(client, channelId, threadTs).catch(() => {});
}

async function syncCompletionMarkers(client, channelId, threadTs) {
  const release = await acquireKeyedLock("thread-done-marker", `${channelId}::${threadTs}`);
  try {
    const row = getSlackThread(channelId, threadTs);
    if (!row) return;
    const done = slackThreadIsDone(row);
    await syncLaterMarker(client, row);
    if (!done && !row.completion_mirror_user) {
      clearSlackThreadMarkerRetryIfUnchanged(channelId, threadTs, row);
      return;
    }
    const userId = await botIdentity(client);
    // Persist identity before sending: a crash or Slack event during the request must not make
    // this bot's marker count as a fresh completion choice after a restart.
    setSlackThreadCompletionMirrorUser(channelId, threadTs, userId);
    // The mark comes off under the emoji it went on with: the setting may have changed since.
    const placed = row.completion_mirror_user ? row.done_marker_name || THREAD_STATUS_REACTION_DEFAULTS.done : "";
    const failure = "Unable to sync thread completion marker";
    if (!done) {
      await takeOff(client, channelId, threadTs, placed || THREAD_STATUS_REACTION_DEFAULTS.done, failure, "done");
    } else {
      if (placed && placed !== statusReactionName("done")) await takeOff(client, channelId, threadTs, placed, failure, "done");
      await putOn(client, channelId, threadTs, "done", (name) => setSlackThreadCompletionMirrorUser(channelId, threadTs, userId, name));
    }
    clearSlackThreadMarkerRetryIfUnchanged(channelId, threadTs, row);
  } catch (error) {
    scheduleSlackThreadMarkerRetry(channelId, threadTs, Date.now() + 60_000);
    // Keep durable completion even when Slack is temporarily unavailable; the daemon
    // retries the marker. Never turn failed decoration into a lost Done/Reopen decision.
    console.error("[slack] thread completion marker failed:", error.data?.error || error.code || "slack_unavailable");
  } finally { release(); }
}

// Only outstanding writes are retried, in small batches. Intent lives beside completion so a
// restart/reconnect cannot strand a saved Done/Later choice before the Slack write completes.
export async function retryThreadDoneMarkers(client, { now = Date.now(), limit = 20 } = {}) {
  const rows = slackThreadsWithMarkerRetryDue(now, limit);
  for (const row of rows) {
    try {
      if (row.done_ms <= 0) {
        const inspected = await inspectThreadCompletion(client, row.channel_id, row.thread_ts);
        updateSlackThreadRootCompletion(row.channel_id, { ts: row.thread_ts }, inspected);
      }
      await syncThreadDoneMarker(client, row.channel_id, row.thread_ts);
    } catch {
      scheduleSlackThreadMarkerRetry(row.channel_id, row.thread_ts, now + 60_000);
    }
  }
}

export function startThreadMarkerSync({ slack, intervalMs = 60_000 } = {}) {
  queueRunningReactionsForRecovery();
  const stopObserving = observeRunningTurns(() => slack.getClient());
  let running = false;
  const sweep = async () => {
    const client = slack.getClient();
    if (running || !client) return;
    running = true;
    try { await Promise.allSettled([retryRunningReactions(client), retryThreadDoneMarkers(client)]); }
    finally { running = false; }
  };
  const timer = setInterval(() => { void sweep(); }, intervalMs);
  timer.unref?.();
  const unsubscribe = slack.onConnected(() => { void sweep(); });
  void sweep();
  return () => { clearInterval(timer); unsubscribe(); stopObserving(); };
}
