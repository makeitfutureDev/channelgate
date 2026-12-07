// The Slack reaction events. reaction_added is decided by the reaction's kind, each its own step
// below, in this order: a reminder's acknowledgment, a completion (follow-up digest) reaction, a
// stop reaction, and the mention-by-reaction that activates the bot on a message. reaction_removed
// reopens a completed thread. Moved out of src/slack/app.js, which registers them through
// registerAdded() and registerRemoved() at the places the inline registrations stood
// (test/slack-app-registrations.test.ts pins that order).
import type { App } from "@slack/bolt";
import { getChannelEntry, getUser } from "../../config/store.js";
import { getFollowupDoneReactions, getMentionReactions } from "../../config/settings.js";
import { deleteAck, findAckByMessage } from "../../config/acks.js";
import { isCompletionReaction } from "../../gateway/completion-reactions.js";
import { applyDigestDoneReaction, clearDone, markDone, removeDigestDoneReaction } from "../../gateway/followups.js";
import { closeReminderCards } from "../../gateway/reminder-acks.ts";
import { getSessionMap } from "../../gateway/sessions.js";
import { getSlackThread } from "../../gateway/slack-threads.js";
import { isOwnSlackPost } from "../../gateway/slack-own-posts.ts";
import { logEvent } from "../../util/logger.js";
import { processMessageEvent, stopRunsInChannel as stopRunsInChannelJs } from "../message-pipeline.js";
import { syncThreadCompletionReaction } from "../thread-completion.js";
import type { SeenEvents } from "./messages.ts";

interface ReactionEvent {
  user: string;
  reaction: string;
  event_ts?: string;
  item?: { type?: string; channel?: string; ts?: string };
}
// A message as conversations.replies / reactions.get return it, with the fields read here.
interface ReactedMessage {
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  files?: unknown;
  blocks?: unknown;
  attachments?: unknown;
}
interface ReactionsClient {
  reactions: { get: (request: { channel: string; timestamp: string; full: boolean }) => Promise<{ message?: ReactedMessage }> };
  conversations: { replies: (request: Record<string, unknown>) => Promise<{ messages?: ReactedMessage[]; response_metadata?: { next_cursor?: string } }> };
  chat: { postMessage: (message: Record<string, unknown>) => Promise<unknown> };
}
interface ReactionArgs { event: ReactionEvent; client: ReactionsClient; body?: { event_id?: string } }
// The reacted message's conversation, as every step below reads it.
type Reacted = { event: ReactionEvent; client: ReactionsClient; channelId: string };
type ControlEntry = { slug: string } | null;
// ../message-pipeline.js (untyped JavaScript): its thread key defaults to null (every thread).
const stopRunsInChannel = stopRunsInChannelJs as (client: unknown, channelId: string, slug: string, userId: string, threadKey?: string | null) => Promise<number>;

/** What the reaction handlers need from src/slack/app.js connectAndWire. */
export interface ReactionDeps {
  botUserId: string;
  teamId: string;
  seenEvents: SeenEvents;
  // app.js authorizedControlEntry: the run-control gate (/stop, /status and the stop reaction).
  authorizedControlEntry: (channelId: string, userId: string) => Promise<ControlEntry>;
  // app.js syntheticChannelType: the kind a synthetic event may claim (only a DM is certain).
  channelTypeOf: (channelId: string) => string | undefined;
}

// Emoji reactions that cancel an in-flight run (works in the assistant DM where the composer is
// locked while the bot is responding — you can still react to a message).
const STOP_REACTIONS = new Set([
  "octagonal_sign", "stop_sign", "x", "no_entry", "no_entry_sign",
  "raised_hand", "hand", "raised_back_of_hand", "palm_up_hand", "no_good",
]);

// A 🤖 reaction needs the thread-ownership check below only when it lands on a REPLY inside a
// thread. A thread's root message carries `thread_ts === ts` once it has replies, but it is still
// the message that starts the conversation, so a reaction on it always engages — exactly like a
// top-level message with no replies yet. DMs are always this bot's own surface. Pure — exported for
// tests.
export function reactionNeedsThreadOwnership(channelId: string, message: ReactedMessage | null | undefined): boolean {
  if (String(channelId || "").startsWith("D")) return false;
  const threadTs = message?.thread_ts;
  return Boolean(threadTs) && threadTs !== message?.ts;
}

// Decide whether a 🤖 reaction may engage this gateway inside an existing thread. A live session
// is the cheap ownership proof. Threads can also be ours WITHOUT ever minting a session — a
// reminder/daemon root, or a thread whose only turns so far were daemon-side commands (`/model`,
// `/help`, `/mode`, …), which answer in-thread without ever spawning an engine. So when there is
// no session, the fallback is "has this bot actually spoken in this thread": its own root, or any
// reply it posted. Anything else (another agent's thread, an unreadable thread, a lookup failure)
// stays fail-closed — an explicit @mention is still the way in.
const ENGAGE_SCAN_PAGE = 200; // Slack's recommended conversations.replies page size
const ENGAGE_SCAN_MAX_PAGES = 5; // bounded walk — a thread this long almost always has a session
export async function canEngageThreadByReaction(
  client: Pick<ReactionsClient, "conversations">,
  { channelId, threadTs, botUserId, hasSession = false }: { channelId?: string; threadTs?: string; botUserId?: string; hasSession?: boolean },
): Promise<boolean> {
  if (hasSession) return true;
  if (!channelId || !threadTs || !botUserId) return false;
  try {
    let cursor = "";
    for (let page = 0; page < ENGAGE_SCAN_MAX_PAGES; page += 1) {
      const response = await client.conversations.replies({
        channel: channelId,
        ts: threadTs,
        limit: ENGAGE_SCAN_PAGE,
        ...(cursor ? { cursor } : {}),
      });
      const messages = response?.messages || [];
      // `user === botUserId` is what our own chat.postMessage calls carry, and a request posted
      // under a person's name carries our own bot id instead; a different app's bot_message has
      // its own bot_id and no user, so it can never satisfy this.
      if (messages.some((message) => isOwnSlackPost(message, botUserId))) return true;
      cursor = response?.response_metadata?.next_cursor || "";
      if (!cursor) break;
    }
    return false;
  } catch (error) {
    console.error(
      "[slack] thread ownership check failed:",
      String((error as Error)?.message || error).slice(0, 300),
    );
    return false;
  }
}

// The thread of the reacted message: a reaction on any message in a thread (root or reply)
// resolves to that thread's key; a reaction on a top-level message uses its own ts.
async function reactedThreadTs(client: ReactionsClient, channelId: string, ts: string): Promise<string> {
  const res = await client.reactions.get({ channel: channelId, timestamp: ts, full: true }).catch(() => null);
  return res?.message?.thread_ts ?? ts;
}

// Reminder acknowledgment: a ✅ on a tracked reminder message resolves its escalation chain.
// Checked BEFORE the follow-up step below — both use ✅, but only a tracked reminder message
// matches here, so this closes the ack first and stops rather than recording a follow-up.
async function acknowledgeReminder({ event, client, channelId }: Reacted): Promise<boolean> {
  const ack = findAckByMessage(channelId, event.item?.ts);
  if (!(ack && event.reaction === ack.ackEmoji)) return false;
  deleteAck(ack.id);
  await logEvent("ack_resolved", { id: ack.id, by: event.user });
  // Every notice of the reminder loses its Acknowledge button, as a click on it does.
  const by = (await getUser(event.user).catch(() => null))?.name || "a participant";
  await closeReminderCards(null, ack, by).catch(() => {});
  try {
    await client.chat.postMessage({ channel: channelId, thread_ts: ack.threadTs || event.item?.ts, text: `✅ Acknowledged by <@${event.user}> — reminder closed.` });
  } catch {
    /* ignore */
  }
  return true;
}

// Core completion reactions close indexed threads through the shared gate (syncThreadCompletionReaction,
// run first for every reaction). Preserve legacy per-user digest dismissal for other configured
// reactions or unindexed threads.
async function completeFollowup({ event, client, channelId }: Reacted): Promise<boolean> {
  if (!((isCompletionReaction(event.reaction) || getFollowupDoneReactions().includes(event.reaction)) && event.item?.type === "message")) return false;
  // A scheduled DM digest is an aggregate snapshot: its ✅ dismisses every source thread
  // visibly listed in that exact message. Consume it before treating the DM itself as a
  // source thread.
  if (applyDigestDoneReaction(event.user, channelId, event.item.ts)) return true;
  const res = await client.reactions.get({ channel: channelId, timestamp: event.item.ts as string, full: true }).catch(() => null);
  const threadTs = res?.message?.thread_ts ?? event.item.ts;
  if (!isCompletionReaction(event.reaction) || !getSlackThread(channelId, threadTs)) markDone(event.user, channelId, threadTs);
  return true;
}

// A stop emoji (🛑 / ✋ / ❌ …) cancels the in-flight run of the reacted message's thread, not the
// whole channel, for a reactor who passes the run-control gate.
async function stopByReaction({ event, client, channelId }: Reacted, deps: ReactionDeps): Promise<boolean> {
  if (!STOP_REACTIONS.has(event.reaction)) return false;
  const entry = await deps.authorizedControlEntry(channelId, event.user);
  if (!entry) return true;
  const threadKey = await reactedThreadTs(client, channelId, event.item?.ts as string);
  await stopRunsInChannel(client, channelId, entry.slug, event.user, threadKey);
  return true;
}

// Mention-by-reaction: react with a configured emoji (default robot_face) to have the bot act
// on that message's content, as if the reactor had @mentioned it.
async function activateByReaction({ event, client, channelId }: Reacted, deps: ReactionDeps): Promise<void> {
  const { botUserId, teamId } = deps;
  if (!(getMentionReactions().includes(event.reaction) && event.item?.type === "message")) return;
  const res = await client.reactions.get({ channel: channelId, timestamp: event.item.ts as string, full: true }).catch(() => null);
  const msg = res?.message;
  if (!msg) return;
  if (msg.bot_id || msg.user === botUserId) return; // don't act on the bot's own messages

  // Multi-agent hygiene: with several Claude bots in a workspace, a 🤖 reaction must only
  // auto-engage THIS gateway for work it already owns. It acts on (a) DMs (1:1 with this bot),
  // (b) a top-level message — a thread's root starts the conversation whether or not it has
  // replies yet, or (c) a reply in a thread this gateway already manages (a session exists or
  // this bot has posted there). On a reply in a thread another agent manages, the bare
  // reaction is ignored — an explicit @mention is required.
  if (reactionNeedsThreadOwnership(channelId, msg)) {
    const entry = await getChannelEntry(channelId);
    const sess = entry ? await getSessionMap(entry.slug) : {};
    const canEngage = await canEngageThreadByReaction(client, {
      channelId,
      threadTs: msg.thread_ts,
      botUserId,
      hasSession: Boolean((sess as Record<string, unknown>)[msg.thread_ts as string]),
    });
    if (!canEngage) {
      console.log(`[slack] 🤖 in a thread this agent doesn't manage (${channelId}/${msg.thread_ts}) — ignoring; mention to engage`);
      return;
    }
  }
  const synthetic = {
    channel: channelId,
    channel_type: deps.channelTypeOf(channelId),
    user: event.user, // the reactor is the requester (authz + per-user tokens)
    text: msg.text || "",
    ts: msg.ts,
    thread_ts: msg.thread_ts, // reply in the reacted message's thread
    files: msg.files,
    blocks: msg.blocks,
    attachments: msg.attachments,
  };
  await processMessageEvent(synthetic, client, { botUserId, teamId, bypassMention: true,
    reactionId: event.event_ts || `${event.user}:${event.reaction}:${event.item.ts}` });
}

async function onReactionAdded({ event, client, body }: ReactionArgs, deps: ReactionDeps): Promise<void> {
  try {
    if (event.user === deps.botUserId) return;
    await syncThreadCompletionReaction(client, event, { added: true }).catch(() => {});
    // Same redelivery guard as the message handler (a repeat would re-run 🤖/stop/ack actions).
    const eventKey = body?.event_id || `rx:${event.event_ts}:${event.user}:${event.reaction}`;
    if (!deps.seenEvents.add(eventKey)) return;
    const channelId = event.item?.channel;
    if (!channelId) return;
    const reacted: Reacted = { event, client, channelId };
    if (await acknowledgeReminder(reacted)) return;
    if (await completeFollowup(reacted)) return;
    if (await stopByReaction(reacted, deps)) return;
    await activateByReaction(reacted, deps);
  } catch (e) {
    console.error("[slack] reaction_added error:", (e as Error).message);
  }
}

// Reactions: a reminder's ✅ acknowledges it, a completion reaction closes a follow-up, a stop
// emoji cancels the in-flight run, and a configured "mention" emoji (default 🤖) treats the reacted
// message as if the bot had been mentioned and runs it.
export function registerAdded(app: App, deps: ReactionDeps) {
  app.event("reaction_added", (args) => onReactionAdded(args as unknown as ReactionArgs, deps));
}

// Removing a ✅ re-opens that thread in the reactor's follow-up digest (the inverse of marking
// it done). Other removed reactions are acknowledged as no-ops.
export function registerRemoved(app: App, deps: Pick<ReactionDeps, "botUserId">) {
  const { botUserId } = deps;
  app.event("reaction_removed", async (args) => {
    const { event, client } = args as unknown as ReactionArgs;
    try {
      if (event.user === botUserId) return;
      await syncThreadCompletionReaction(client, event).catch(() => {});
      const channelId = event.item?.channel;
      if (!channelId || event.item?.type !== "message") return;
      if (!isCompletionReaction(event.reaction) && !getFollowupDoneReactions().includes(event.reaction)) return;
      // Reopen only done markers still owned by this digest reaction; a newer direct source-thread
      // dismissal survives. Unknown messages fall through to the existing direct-thread behavior.
      if (removeDigestDoneReaction(event.user, channelId, event.item.ts)) return;
      const res = await client.reactions.get({ channel: channelId, timestamp: event.item.ts as string, full: true }).catch(() => null);
      const threadTs = res?.message?.thread_ts ?? event.item.ts;
      clearDone(event.user, channelId, threadTs);
    } catch (e) {
      console.error("[slack] reaction_removed error:", (e as Error).message);
    }
  });
}
