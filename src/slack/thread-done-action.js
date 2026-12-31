// Explicit completion on behalf of an authenticated caller. A stored owner is never enough:
// verify the Slack root, current admission/private/sudo access and caller liveness before writing.
import { getChannelEntry } from "../config/store.js";
import { onConfigChange } from "../config/change-events.js";
import { accessContext } from "./home-threads.js";
import { getSlackThread, slackThreadRootOwner, isSlackThreadEligible, slackThreadIsDone, slackThreadIsLive, setSlackThreadDone, recordSlackThreadMessage, recordSlackThreadParticipation, markSlackThreadCompletionDismissed } from "../gateway/slack-threads.js";
import { markDone, clearDone } from "../gateway/followups.js";
import { syncThreadDoneMarker } from "./thread-done-marker.js";
import { isSlackTs } from "../platforms/thread-keys.ts";
import { recordSlackThreadUserMessage } from "../gateway/thread-user-message-store.ts";

let accessVersion = 0;
onConfigChange(() => { accessVersion++; });
const denied = (message) => Object.assign(new Error(message), { status: 403 });
const accessDenied = () => denied("Could not confirm your current conversation access to mark this thread Done.");
const starterOnly = () => denied("Only the thread's starter can mark it Done. Other participants can use Hide in Activity.");
const unavailable = () => denied("Could not find this thread among the conversations available to mark Done.");

export async function completeThreadForCaller(client, { channelId, threadTs, userId, assertCurrent = () => {} }) {
  if (!channelId || !isSlackTs(threadTs) || !userId) throw accessDenied();
  const version = accessVersion;
  const currentThread = () => {
    const row = getSlackThread(channelId, threadTs);
    if (!row || !isSlackThreadEligible(row)) throw unavailable();
    if (row.starter_id !== userId) throw starterOnly();
    return row;
  };
  const check = async () => {
    const entry = await getChannelEntry(channelId);
    const ctx = await accessContext(client, userId);
    if (!await ctx.allows(entry && { ...entry, channelId }, threadTs)) throw accessDenied();
  };
  await check();
  currentThread();
  const result = await client.conversations.replies({ channel: channelId, ts: threadTs, limit: 1 });
  const root = result?.ok !== false && result?.messages?.find((message) => message.ts === threadTs);
  const rootOwner = slackThreadRootOwner(channelId, root);
  if (!rootOwner) throw denied("Could not verify the starter of this thread from its original message.");
  if (rootOwner !== userId) throw starterOnly();
  await check();
  // This callback is synchronous: after it, no awaited work separates authorization from mutation.
  assertCurrent();
  if (version !== accessVersion) throw accessDenied();
  const row = currentThread();
  const alreadyDone = slackThreadIsDone(row);
  // A running thread is never done; the caller marks it done after the work stops.
  if (!alreadyDone && slackThreadIsLive(channelId, threadTs)) throw Object.assign(new Error("That conversation is still running. Mark it done after it stops."), { code: "thread_running" });
  if (!alreadyDone && !setSlackThreadDone(channelId, threadTs, userId, true)) throw accessDenied();
  if (alreadyDone) markSlackThreadCompletionDismissed(channelId, threadTs, userId);
  markDone(userId, channelId, threadTs);
  await syncThreadDoneMarker(client, channelId, threadTs);
  const current = getSlackThread(channelId, threadTs);
  return { done: slackThreadIsDone(current), alreadyDone, markerPending: Boolean(current?.completion_marker_retry_ms), title: current?.title || row.title };
}

// A spoken task is an explicit caller request even though Slack transports it as a bot post.
// Use only its successfully posted Slack timestamp, with the caller's current access rechecked.
export async function recordVoiceThreadRequest(client, { channelId, threadTs, messageTs, userId, text = "", assertCurrent = () => {} }) {
  if (!isSlackTs(messageTs) || !isSlackTs(threadTs) || !userId) return false;
  const version = accessVersion;
  const entry = await getChannelEntry(channelId);
  const ctx = await accessContext(client, userId);
  if (!await ctx.allows(entry && { ...entry, channelId }, threadTs)) throw new Error("You no longer have access to this conversation.");
  assertCurrent();
  if (version !== accessVersion) throw new Error("You no longer have access to this conversation.");
  recordSlackThreadParticipation(channelId, threadTs, userId, messageTs);
  // The request's own words (never the bot post's markup) are the person's last message there.
  recordSlackThreadUserMessage(channelId, threadTs, messageTs, text);
  const resumed = recordSlackThreadMessage(channelId, threadTs, messageTs, { human: true });
  if (resumed) {
    clearDone(userId, channelId, threadTs);
    await syncThreadDoneMarker(client, channelId, threadTs);
  }
  return resumed;
}
