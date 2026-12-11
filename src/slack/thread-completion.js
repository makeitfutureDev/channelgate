import { getChannelEntry } from "../config/store.js";
import { getSlackThread, slackThreadRootOwner, isSlackThreadEligible, setSlackThreadDone, setSlackThreadLater, updateSlackThreadRootCompletion, isSlackThreadParticipant, markSlackThreadCompletionDismissed } from "../gateway/slack-threads.js";
import { inspectThreadCompletion } from "../gateway/thread-completion.js";
import { isCompletionReaction } from "../gateway/completion-reactions.js";
import { accessContext } from "./home-threads.js";
import { onConfigChange } from "../config/change-events.js";
import { syncThreadDoneMarker } from "./thread-done-marker.js";
import { addStatusReaction } from "./status-reactions.ts";
let accessVersion = 0;
onConfigChange(() => { accessVersion++; });

// Root and reply reactions use the same durable completion evidence. On removal inspect the
// whole thread, since a second check on another message may still keep it complete.
export async function syncThreadCompletionReaction(client, event, { added = false } = {}) {
  if (!isCompletionReaction(event?.reaction) || event.item?.type !== "message") return;
  const channelId = event.item.channel;
  if (!await getChannelEntry(channelId)) return;
  const result = await client.reactions.get({ channel: channelId, timestamp: event.item.ts, full: true });
  if (result?.ok === false || !result?.message) return;
  const threadTs = result.message.thread_ts || result.message.ts || event.item.ts;
  if (!getSlackThread(channelId, threadTs)) return;
  const inspected = await inspectThreadCompletion(client, channelId, threadTs);
  // A delayed mirror event must not promote an old human check past a newer prompt/Reopen.
  const mirrorEvent = event.user === getSlackThread(channelId, threadTs)?.completion_mirror_user;
  updateSlackThreadRootCompletion(channelId, { ts: threadTs }, {
    ...inspected, reopenedAt: !added ? Math.floor(Number(event.event_ts) * 1000) || 0 : 0, reactionAt: added && !mirrorEvent ? Math.floor(Number(event.event_ts) * 1000) || 0 : 0,
  });
  if (added && !mirrorEvent && event.user && isSlackThreadParticipant(channelId, threadTs, event.user)) {
    const version = accessVersion;
    const entry = await getChannelEntry(channelId);
    const access = await accessContext(client, event.user);
    if (await access.allows(entry && { ...entry, channelId }, threadTs) && version === accessVersion) {
      markSlackThreadCompletionDismissed(channelId, threadTs, event.user, Math.floor(Number(event.event_ts) * 1000));
    }
  }
  await syncThreadDoneMarker(client, channelId, threadTs);
}

// The owner's native 👍 feedback also means Done. Its untrusted button value cannot name a
// different conversation/thread or bypass current admission, private membership or sudo rules.
export async function completeThreadFromFeedback(input) {
  return (await changeThreadFromFeedback(input, "up")).changed;
}

export async function postponeThreadFromFeedback(input) {
  return (await changeThreadFromFeedback(input, "down")).changed;
}

// The same press, answered with WHY nothing changed, so the clicker can be told: `not-owner`
// names the person who started the thread (the root every reader of the thread already sees),
// `unavailable` covers every other refusal and says nothing about which one.
export async function threadFeedbackOutcome(input) {
  const verdict = input?.parsed?.verdict;
  if (verdict !== "up" && verdict !== "down") return UNAVAILABLE;
  return changeThreadFromFeedback(input, verdict);
}

const UNAVAILABLE = Object.freeze({ changed: false, reason: "unavailable", ownerId: "" });

async function changeThreadFromFeedback({ client, body, parsed }, verdict) {
  const channelId = body?.channel?.id || body?.container?.channel_id;
  const threadTs = body?.message?.thread_ts || body?.message?.ts;
  const userId = body?.user?.id;
  if (parsed?.verdict !== verdict || !channelId || !threadTs || !userId || parsed.channel !== channelId || parsed.threadTs !== threadTs) return UNAVAILABLE;
  const row = getSlackThread(channelId, threadTs);
  if (!row || !isSlackThreadEligible(row)) return UNAVAILABLE;
  if (row.starter_id !== userId) return { changed: false, reason: "not-owner", ownerId: row.starter_id };
  const version = accessVersion;
  const entry = await getChannelEntry(channelId);
  if (!entry) return UNAVAILABLE;
  const access = await accessContext(client, userId);
  if (!await access.allows({ ...entry, channelId }, threadTs)) return UNAVAILABLE;
  const page = await client.conversations.replies({ channel: channelId, ts: threadTs, limit: 1 });
  const root = page?.ok !== false && page?.messages?.find((message) => message.ts === threadTs);
  if (slackThreadRootOwner(channelId, root) !== userId) return UNAVAILABLE;
  const freshAccess = await accessContext(client, userId);
  const freshEntry = await getChannelEntry(channelId);
  if (!await freshAccess.allows(freshEntry && { ...freshEntry, channelId }, threadTs) || version !== accessVersion) return UNAVAILABLE;
  const changed = verdict === "down" ? setSlackThreadLater(channelId, threadTs, userId, true)
    : setSlackThreadDone(channelId, threadTs, userId, true);
  if (changed) await syncThreadDoneMarker(client, channelId, threadTs);
  // The root shows the thread's state; the liked answer also gets visible confirmation.
  // Only write after the same ownership/access checks, and keep Done if decoration fails.
  // Native feedback can put the answer timestamp in the container while message carries
  // only thread_ts. Match the feedback event's target resolution in agent-interface.js.
  const messageTs = body?.message?.ts || body?.container?.message_ts;
  if (changed && verdict === "up" && messageTs && messageTs !== threadTs && getSlackThread(channelId, threadTs)?.completion_mirror_user) {
    try {
      await addStatusReaction(client, { channel: channelId, timestamp: messageTs }, "done");
    } catch (error) {
      const code = error.data?.error || error.code;
      if (code !== "already_reacted") console.error("[slack] liked answer marker failed:", code || "slack_unavailable");
    }
  }
  return changed ? { changed: true } : UNAVAILABLE;
}
