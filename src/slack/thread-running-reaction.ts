// The bot's status reaction on a Slack thread root: ▶️ while the agent works in the thread, and
// once its last turn there finished, failed or stopped, 🟠 for as long as the thread waits for a
// person: its starter has neither marked it Done (✅) nor put it off (🕒). One of the two at
// most; a new turn, Done or Later takes the pending marker off, Reopen or Resume puts it back.
// While a background job or agent launched from the thread still works, between turns, the root
// carries neither: it is not the person's turn yet.
import {
  deleteSlackRunningReaction, dueSlackRunningReactions, queueAllSlackRunningReactions, saveSlackRunningReaction,
  settleSlackRunningReaction, slackRunningReaction, type ShownReaction,
} from "../gateway/slack-running-reaction-store.ts";
import { getSlackThread, slackThreadHasBackgroundWork, slackThreadIsDone } from "../gateway/slack-threads.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { runQueue } from "../gateway/thread-turn-owner.ts";
import type { ThreadSnapshot } from "../gateway/thread-turn-queue.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { slackThreadFor } from "../platforms/thread-keys.ts";

type ReactionArgs = { channel: string; timestamp: string; name: string };
type ReactionMethod = (args: ReactionArgs) => Promise<{ ok?: boolean; error?: string }>;
type Client = { reactions?: { add: ReactionMethod; remove: ReactionMethod } };
const owners = new Map<string, number>();
const retryMs = 60_000;
export const STATUS_REACTIONS: Readonly<Record<ShownReaction, string>> = Object.freeze({ running: "arrow_forward", pending: "large_orange_circle" });
// Slack's answers that no later attempt changes. A marker cannot be put on a root that is gone,
// in a conversation the bot has left or that is archived, or on a message that takes no more
// reactions. One that is already there is given up on only when its root or conversation no
// longer exists: an archived conversation can be restored and the bot invited back, and the
// row is what remembers that its marker is still on the message.
const FINAL: Readonly<Record<"add" | "remove", ReadonlySet<string>>> = {
  add: new Set(["message_not_found", "channel_not_found", "not_in_channel", "is_archived", "not_reactable", "too_many_reactions", "too_many_emoji"]),
  remove: new Set(["message_not_found", "channel_not_found"]),
};

// A thread a person started and has neither marked Done nor put off: once the agent stops
// working in it, it is that person's turn.
function awaitsPerson(channel: string, thread: string): boolean {
  const row = getSlackThread(channel, thread) as { starter_id?: string; later_ms?: number } | null;
  return Boolean(row?.starter_id && !slackThreadIsDone(row) && !(Number(row.later_ms) > 0));
}

type Outcome = "ok" | "gone" | "retry";
async function write(client: Client, verb: "add" | "remove", channel: string, thread: string, shown: ShownReaction): Promise<Outcome> {
  try {
    const result = await client.reactions![verb]({ channel, timestamp: thread, name: STATUS_REACTIONS[shown] });
    if (result?.ok === false) throw Object.assign(new Error(), { code: result.error });
    return "ok";
  } catch (error) {
    const apiError = error as { data?: { error?: string }; code?: string } | null;
    const code = apiError?.data?.error || apiError?.code || "";
    if (code === (verb === "add" ? "already_reacted" : "no_reaction")) return "ok";
    return FINAL[verb].has(code) ? "gone" : "retry";
  }
}

async function sync(client: Client | null, channel: string, thread: string) {
  const key = channel + ":" + thread;
  const release = await acquireKeyedLock("running-reaction", key);
  try {
    const held = owners.has(key);
    // Background work between turns: the pending marker waits until it has been delivered. No
    // event says when, so the row stays due and the next pass looks again.
    const owed = !held && awaitsPerson(channel, thread);
    const working = owed && slackThreadHasBackgroundWork(channel, thread);
    const wanted: ShownReaction | null = held ? "running" : owed && !working ? "pending" : null;
    const row = slackRunningReaction(channel, thread);
    if (wanted ? row?.shown === wanted && row.retry_ms === null : !row && !working) return;
    const live = client?.reactions ? client : null;
    const next = live ? Date.now() + retryMs : 0;
    const on = row && row.shown !== "none" ? row.shown : null;
    if (on && on !== wanted) {
      // The other marker comes off first. Persist BEFORE the write: Slack may accept it even
      // when the response is lost.
      saveSlackRunningReaction(channel, thread, next, on);
      if (!live) return;
      const removed = await write(live, "remove", channel, thread, on);
      if (removed === "retry") return;
      if (removed === "gone") { deleteSlackRunningReaction(channel, thread); return; }
    }
    if (!wanted) {
      if (working) saveSlackRunningReaction(channel, thread, Date.now() + retryMs, "none");
      else deleteSlackRunningReaction(channel, thread);
      return;
    }
    saveSlackRunningReaction(channel, thread, next, wanted);
    if (!live) return;
    const added = await write(live, "add", channel, thread, wanted);
    if (added === "ok") settleSlackRunningReaction(channel, thread);
    else if (added === "gone") deleteSlackRunningReaction(channel, thread);
  } finally {
    release();
  }
}

/** Brings one root's status reaction in line after its thread was marked Done or Later, reopened or resumed. */
export async function syncThreadStatusReaction(client: Client | null, channel: string, threadKey: string | null): Promise<void> {
  const thread = slackThreadFor(threadKey);
  if (thread && channel) await sync(client, channel, thread);
}

// Several producers can work in one thread. Only the last release clears the bot's reaction.
export function startRunningReaction(client: Client, channel: string, threadKey: string | null) {
  const thread = slackThreadFor(threadKey);
  if (!thread || !channel || !client?.reactions?.add || !client.reactions.remove) return () => {};
  return holdRunningReaction(() => client, channel, thread);
}

function holdRunningReaction(getClient: () => Client | null, channel: string, thread: string) {
  const key = channel + ":" + thread;
  const count = owners.get(key) || 0;
  owners.set(key, count + 1);
  // Keep all Slack I/O off the engine/delivery critical path, including rate-limit waits.
  const update = () => { void sync(getClient(), channel, thread).catch(() => {}); };
  if (!count) update();
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    const remaining = (owners.get(key) || 1) - 1;
    if (remaining) {
      owners.set(key, remaining);
    } else {
      owners.delete(key);
      update();
    }
  };
}

// Keep the root marked for the whole owned turn, including text/voice handoffs on the same
// session. Native progress (including legacy jobs) shares the underlying reference count.
export function observeRunningTurns(getClient: () => Client | null) {
  const held = new Map<string, { channel: string; thread: string; release: () => void }>();
  function update(key: string, { active }: ThreadSnapshot) {
    const channel = active?.channelId || "";
    const thread = active?.visible && platformOfConversation(channel) === "slack" ? slackThreadFor(active.threadKey) : null;
    const current = held.get(key);
    if (current?.channel === channel && current.thread === thread) return;
    if (current) { current.release(); held.delete(key); }
    if (thread) held.set(key, { channel, thread, release: holdRunningReaction(getClient, channel, thread) });
  }
  const unsubscribe = runQueue.subscribe(update);
  for (const key of runQueue.keys()) update(key, runQueue.snapshot(key));
  return () => {
    unsubscribe();
    for (const lease of held.values()) lease.release();
    held.clear();
  };
}

export function queueRunningReactionsForRecovery() {
  // A previous daemon's leases no longer exist. A replay takes a new lease when it starts.
  queueAllSlackRunningReactions();
}

export async function retryRunningReactions(client: Client, now = Date.now()) {
  const rows = dueSlackRunningReactions(now);
  await Promise.all(rows.map((row) => sync(client, row.channel_id, row.thread_ts)));
}
