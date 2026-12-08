// Which emoji the bot writes for each thread state, and the one rule every writer of them
// shares: a name Slack does not know (a mistyped or deleted custom emoji) is set aside for the
// built-in one, so a wrong setting never leaves a thread unmarked or a write retried for ever.
// The name is asked for again after a restart.
import { getThreadStatusReactions } from "../config/settings.js";
import { THREAD_STATUS_REACTION_DEFAULTS, type ThreadStatusReaction } from "../config/status-reactions.ts";

type ReactionArgs = { channel: string; timestamp: string; name: string };
type ReactionResult = { ok?: boolean; error?: string } | undefined;
type ReactionClient = { reactions: { add(args: ReactionArgs): Promise<ReactionResult> } };

const unknown = new Set<string>();

/** The emoji a state is written with now. */
export function statusReactionName(status: ThreadStatusReaction): string {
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
  const name = statusReactionName(status);
  const send = async (emoji: string) => {
    record?.(emoji);
    const result = await client.reactions.add({ ...at, name: emoji });
    if (result?.ok === false) throw Object.assign(new Error("Unable to add a thread status reaction"), { code: result.error });
  };
  try {
    await send(name);
    return name;
  } catch (error) {
    const fallback = THREAD_STATUS_REACTION_DEFAULTS[status];
    if (reactionErrorCode(error) !== "invalid_name" || name === fallback) throw error;
    if (!unknown.has(name)) console.error(`[slack] thread status reaction "${name}" is not an emoji of this workspace; using ${fallback}`);
    unknown.add(name);
    await send(fallback);
    return fallback;
  }
}

/** Test seam: forget which names Slack refused. */
export function resetUnknownStatusReactions(): void {
  unknown.clear();
}
