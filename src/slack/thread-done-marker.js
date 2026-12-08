// Root markers mirror durable Done/Later choices; they never independently choose either state.
import {
  clearSlackThreadLaterMarker, clearSlackThreadMarkerRetryIfUnchanged, getSlackThread, markSlackThreadLaterMarker,
  scheduleSlackThreadMarkerRetry, setSlackThreadCompletionMirrorUser, slackThreadIsDone, slackThreadsWithMarkerRetryDue,
  updateSlackThreadRootCompletion,
} from "../gateway/slack-threads.js";
import { inspectThreadCompletion } from "../gateway/thread-completion.js";
import { observeRunningTurns, queueRunningReactionsForRecovery, retryRunningReactions, syncThreadStatusReaction } from "./thread-running-reaction.ts";
import { acquireKeyedLock } from "../util/keyed-lock.js";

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
  if (later) {
    // Save BEFORE sending so Resume/Done can clean up a clock even if this request crashes.
    markSlackThreadLaterMarker(row.channel_id, row.thread_ts);
  }
  try {
    const result = await client.reactions[later ? "add" : "remove"]({ channel: row.channel_id, timestamp: row.thread_ts, name: "clock3" });
    if (result?.ok === false) throw Object.assign(new Error("Unable to sync thread Later marker"), { code: result.error });
  } catch (error) {
    const code = error.data?.error || error.code;
    if (code !== (later ? "already_reacted" : "no_reaction")) throw error;
  }
  if (!later) {
    // reactions.remove removes only this bot's clock; human reactions remain untouched.
    clearSlackThreadLaterMarker(row.channel_id, row.thread_ts);
  }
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
    try {
      const result = await client.reactions[done ? "add" : "remove"]({ channel: channelId, timestamp: threadTs, name: "white_check_mark" });
      if (result?.ok === false) throw Object.assign(new Error("Unable to sync thread completion marker"), { code: result.error });
    } catch (error) {
      const code = error.data?.error || error.code;
      if (code !== (done ? "already_reacted" : "no_reaction")) throw error;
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
