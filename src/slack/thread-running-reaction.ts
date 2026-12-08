// The bot's status reaction on a Slack thread root: ▶️ while the agent works in the thread, and
// once its last turn there finished, failed or stopped, 🟠 for as long as the thread waits for a
// person: its starter has neither marked it Done (✅) nor put it off (🕒). One of the two at
// most; a new turn, Done or Later takes the pending marker off, Reopen or Resume puts it back.
// While a background job or agent launched from the thread still works, between turns, the root
// carries neither: it is not the person's turn yet.
import {
  deleteSlackRunningReaction, dueSlackRunningReactions, queueAllSlackRunningReactions, saveSlackRunningReaction,
  settleSlackRunningReaction, settledRunningSlackReactions, slackRunningReaction, type ShownReaction,
} from "../gateway/slack-running-reaction-store.ts";
import { getSlackThread, slackThreadHasBackgroundWork, slackThreadIsDone } from "../gateway/slack-threads.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { addStatusReaction, heldByAnotherMarker, reactionErrorCode, statusReactionName } from "./status-reactions.ts";
import { runQueue } from "../gateway/thread-turn-owner.ts";
import type { ThreadSnapshot } from "../gateway/thread-turn-queue.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { slackThreadFor } from "../platforms/thread-keys.ts";

type ReactionArgs = { channel: string; timestamp: string; name: string };
type ReactionMethod = (args: ReactionArgs) => Promise<{ ok?: boolean; error?: string }>;
type Client = { reactions?: { add: ReactionMethod; remove: ReactionMethod } };
const owners = new Map<string, number>();
const retryMs = 60_000;
// The built-in emoji; an administrator may choose others (Settings → Messages), read at each write.
export const STATUS_REACTIONS: Readonly<Record<ShownReaction, string>> = Object.freeze({ running: "arrow_forward", pending: "large_orange_circle" });
const STATE = { running: "working", pending: "waiting" } as const;
const currentNames = (): Record<ShownReaction, string> => ({ running: statusReactionName("working"), pending: statusReactionName("waiting") });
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
const outcomeOf = (verb: "add" | "remove", error: unknown): Outcome => {
  const code = reactionErrorCode(error);
  // An emoji the workspace no longer has cannot be on the message either.
  if (code === (verb === "add" ? "already_reacted" : "no_reaction") || (verb === "remove" && code === "invalid_name")) return "ok";
  return FINAL[verb].has(code) ? "gone" : "retry";
};

async function takeOff(client: Client, channel: string, thread: string, name: string): Promise<Outcome> {
  if (heldByAnotherMarker(channel, thread, name, "status")) return "ok";
  try {
    const result = await client.reactions!.remove({ channel, timestamp: thread, name });
    if (result?.ok === false) throw Object.assign(new Error(), { code: result.error });
    return "ok";
  } catch (error) {
    return outcomeOf("remove", error);
  }
}

async function sync(client: Client | null, channel: string, thread: string) {
  const key = channel + ":" + thread;
  const release = await acquireKeyedLock("running-reaction", key);
  try {
    const held = owners.has(key);
    // Background work launched from the thread keeps the agent working there between turns: the
    // working marker stays, and the waiting one follows once it has been delivered. No event
    // says when, so the marker pass looks at such a root again (`retryRunningReactions`).
    const working = held || slackThreadHasBackgroundWork(channel, thread);
    const wanted: ShownReaction | null = working ? "running" : awaitsPerson(channel, thread) ? "pending" : null;
    const row = slackRunningReaction(channel, thread);
    const on = row && row.shown !== "none" ? row.shown : null;
    // The emoji the marker went on with: the setting may have changed since.
    const onName = on ? row!.name || STATUS_REACTIONS[on] : "";
    const inPlace = Boolean(wanted) && on === wanted && onName === statusReactionName(STATE[wanted!]);
    if (wanted ? inPlace && row!.retry_ms === null : !row) return;
    const live = client?.reactions ? client : null;
    const next = live ? Date.now() + retryMs : 0;
    if (on && !inPlace) {
      // The other marker, or this one under its earlier emoji, comes off first. Persist BEFORE
      // the write: Slack may accept it even when the response is lost.
      saveSlackRunningReaction(channel, thread, next, on, onName);
      if (!live) return;
      const removed = await takeOff(live, channel, thread, onName);
      if (removed === "retry") return;
      if (removed === "gone") { deleteSlackRunningReaction(channel, thread); return; }
    }
    if (!wanted) { deleteSlackRunningReaction(channel, thread); return; }
    saveSlackRunningReaction(channel, thread, next, wanted, statusReactionName(STATE[wanted]));
    if (!live) return;
    // Saved again BEFORE each attempt, under the emoji about to be sent: Slack may accept a
    // write even when the response is lost.
    let added: Outcome = "ok";
    try {
      await addStatusReaction(live as Required<Client>, { channel, timestamp: thread }, STATE[wanted],
        name => saveSlackRunningReaction(channel, thread, next, wanted, name));
    } catch (error) {
      added = outcomeOf("add", error);
    }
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
  const rows = dueSlackRunningReactions(now, currentNames());
  // A working marker no turn holds is there for background work: has it been delivered? (No
  // Slack call while it has not.)
  const due = new Set(rows.map((row) => row.channel_id + ":" + row.thread_ts));
  for (const row of settledRunningSlackReactions()) {
    const key = row.channel_id + ":" + row.thread_ts;
    if (!owners.has(key) && !due.has(key)) { due.add(key); rows.push(row); }
  }
  await Promise.all(rows.map((row) => sync(client, row.channel_id, row.thread_ts)));
}
