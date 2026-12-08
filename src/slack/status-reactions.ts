// Which emoji the bot writes for each thread state, and the one rule every writer of them
// shares: a name Slack does not know (a mistyped or deleted custom emoji) is set aside for the
// built-in one, so a wrong setting never leaves a thread unmarked or a write retried for ever.
// The name is asked for again after a restart and after any settings save (the emoji may have
// been added since).
//
// The bot holds ONE reaction per emoji on a message. While a changed setting is still reaching
// the threads, two markers of one thread can be recorded under the same emoji (the Done mark
// chosen as the emoji the waiting marker still carries): `heldByAnotherMarker` is how a marker
// that comes off leaves that reaction to the marker that now owns it.
import { getSettingsVersion, getThreadStatusReactions } from "../config/settings.js";
import { slackRunningReaction } from "../gateway/slack-running-reaction-store.ts";
import { getSlackThread, slackThreadIsDone } from "../gateway/slack-threads.js";
import { THREAD_STATUS_REACTION_DEFAULTS, type ThreadStatusReaction } from "../config/status-reactions.ts";

type ReactionArgs = { channel: string; timestamp: string; name: string };
type ReactionResult = { ok?: boolean; error?: string } | undefined;
type ReactionClient = { reactions: { add(args: ReactionArgs): Promise<ReactionResult> } };

const unknown = new Set<string>();
let unknownAsOf = "";

/** The emoji a state is written with now. */
export function statusReactionName(status: ThreadStatusReaction): string {
  const version = getSettingsVersion();
  if (version !== unknownAsOf) { unknown.clear(); unknownAsOf = version; }
  const name = getThreadStatusReactions()[status];
  return unknown.has(name) ? THREAD_STATUS_REACTION_DEFAULTS[status] : name;
}

export const reactionErrorCode = (error: unknown): string => {
  const apiError = error as { data?: { error?: string }; code?: string } | null;
  return apiError?.data?.error || apiError?.code || "";
};

/**
 * Adds a state's reaction to a message and returns the emoji that went on. A name Slack answers
 * `invalid_name` for is replaced, once, by the built-in emoji. Any other refusal is thrown with
 * its `code`, `already_reacted` included: what it means is the caller's to say. `record` is
 * called with the emoji before each attempt, for a caller that saves what it is about to write.
 */
export async function addStatusReaction(client: ReactionClient, at: { channel: string; timestamp: string }, status: ThreadStatusReaction, record?: (name: string) => void): Promise<string> {
  const chosen = statusReactionName(status);
  const fallback = THREAD_STATUS_REACTION_DEFAULTS[status];
  // One await between the caller and Slack: the order of a turn's Slack calls is recorded in tests.
  for (const name of chosen === fallback ? [chosen] : [chosen, fallback]) {
    record?.(name);
    let failure: unknown;
    try {
      const result = await client.reactions.add({ ...at, name });
      if (result?.ok !== false) return name;
      failure = Object.assign(new Error("Unable to add a thread status reaction"), { code: result.error });
    } catch (error) {
      failure = error;
    }
    if (reactionErrorCode(failure) !== "invalid_name" || name === fallback) throw failure;
    if (!unknown.has(name)) console.error(`[slack] thread status reaction "${name}" is not an emoji of this workspace; using ${fallback}`);
    unknown.add(name);
  }
  return fallback;
}

export type ThreadMarker = "status" | "done" | "later";

/**
 * Whether another marker of this thread is recorded on its first message under `name`. Then
 * the reaction is that marker's now, and the one coming off (`leaving`) only forgets it.
 */
export function heldByAnotherMarker(channel: string, thread: string, name: string, leaving: ThreadMarker): boolean {
  if (leaving !== "status") {
    const row = slackRunningReaction(channel, thread);
    const shown = row?.shown === "running" ? "working" : row?.shown === "pending" ? "waiting" : null;
    if (shown && (row!.name || THREAD_STATUS_REACTION_DEFAULTS[shown]) === name) return true;
  }
  const record = getSlackThread(channel, thread);
  if (!record) return false;
  const done = slackThreadIsDone(record);
  if (leaving !== "done" && done && record.completion_mirror_user && (record.done_marker_name || THREAD_STATUS_REACTION_DEFAULTS.done) === name) return true;
  return leaving !== "later" && !done && record.later_ms > 0 && Boolean(record.later_marker)
    && (record.later_marker_name || THREAD_STATUS_REACTION_DEFAULTS.later) === name;
}

/** Test seam: forget which names Slack refused. */
export function resetUnknownStatusReactions(): void {
  unknown.clear();
}
