// The reactions the bot puts on a thread's first message to show the thread's state, and the
// rules for an administrator's own choice of them (Settings → Messages). A value is an emoji's
// short name as the chat system knows it, a workspace's custom emoji included; the colons around
// it are optional on the way in and never stored.
//
// This module imports nothing: the settings table, the settings route and the chat system that
// writes the reactions all read it.

export const THREAD_STATUS_REACTION_DEFAULTS = Object.freeze({
  working: "arrow_forward",
  waiting: "large_orange_circle",
  done: "white_check_mark",
  later: "clock3",
} as const);
export type ThreadStatusReaction = keyof typeof THREAD_STATUS_REACTION_DEFAULTS;
export type ThreadStatusReactions = Record<ThreadStatusReaction, string>;
export const THREAD_STATUS_REACTIONS = Object.freeze(Object.keys(THREAD_STATUS_REACTION_DEFAULTS) as ThreadStatusReaction[]);

const LABELS: ThreadStatusReactions = { working: "Working", waiting: "Waiting for a person", done: "Done", later: "Later" };
// A check mark on a thread is how a person marks it Done: no other state may look like one.
const CHECK_MARKS: readonly string[] = ["white_check_mark", "heavy_check_mark"];
const NAME = /^[a-z0-9_+-]{1,100}(?:::skin-tone-[2-6])?$/;
// A reaction with one of these stops a running turn (the reaction handler reads this list).
export const STOP_REACTION_NAMES: readonly string[] = Object.freeze([
  "octagonal_sign", "stop_sign", "x", "no_entry", "no_entry_sign",
  "raised_hand", "hand", "raised_back_of_hand", "palm_up_hand", "no_good",
]);

// The rules a set of four must keep whatever else is configured, as the sentence an
// administrator reads, or "" when it keeps them. People click a reaction that is already on a
// message, so a marker must never be an emoji that means something when a person adds it.
function brokenRule(effective: ThreadStatusReactions): string {
  for (const status of THREAD_STATUS_REACTIONS) {
    const name = effective[status];
    const base = name.split("::")[0];
    if (status !== "done" && CHECK_MARKS.includes(base))
      return `${LABELS[status]} reaction: a check mark is how people mark a thread Done; choose another emoji`;
    if (STOP_REACTION_NAMES.includes(base))
      return `${LABELS[status]} reaction: ${name} stops a running turn when someone reacts with it; choose another emoji`;
    const twin = THREAD_STATUS_REACTIONS.find(other => other !== status && effective[other] === name);
    if (twin) return `${LABELS[status]} and ${LABELS[twin]} cannot use the same reaction (${name})`;
  }
  return "";
}

/**
 * A thread status reaction that is also one of the reactions people give the bot an order with:
 * `activation` starts a turn, `followupDone` clears a follow-up (Done may be one of those). The
 * sentence to refuse a save with, or "". Asked whenever any of the three settings changes.
 */
export function threadStatusReactionConflict(effective: ThreadStatusReactions, others: { activation?: readonly string[]; followupDone?: readonly string[] }): string {
  for (const status of THREAD_STATUS_REACTIONS) {
    const name = effective[status];
    if (others.activation?.includes(name))
      return `The ${LABELS[status]} thread status reaction (${name}) is also an activation reaction, which starts a turn when someone reacts with it; choose different emoji`;
    if (status !== "done" && others.followupDone?.includes(name))
      return `The ${LABELS[status]} thread status reaction (${name}) is also a follow-up done reaction; choose different emoji`;
  }
  return "";
}

/** An emoji name as typed (":name:", "name", any case) → the stored form, or "" when it is not one. */
export function reactionName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value.trim().toLowerCase().replace(/^:(.*):$/, "$1");
  return NAME.test(name) ? name : "";
}

/**
 * The four reactions in effect: the stored choice where it is a usable name, else the built-in
 * one. A stored set that breaks the rules (a hand-edited settings file) is not used at all.
 */
export function threadStatusReactionsFromSettings(settings: { threadStatusReactions?: unknown } | null | undefined): ThreadStatusReactions {
  const stored = settings?.threadStatusReactions;
  const own = stored && typeof stored === "object" && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  const result = { ...THREAD_STATUS_REACTION_DEFAULTS } as ThreadStatusReactions;
  for (const status of THREAD_STATUS_REACTIONS) {
    const name = Object.hasOwn(own, status) ? reactionName(own[status]) : "";
    if (name) result[status] = name;
  }
  return brokenRule(result) ? { ...THREAD_STATUS_REACTION_DEFAULTS } : result;
}

/**
 * What a save stores: only the reactions that differ from the built-in ones, so a blank box is
 * "the default" and a later release's new default is not shadowed. A state the request leaves
 * out keeps the choice `current` holds (the stored setting); a blank one goes back to the
 * built-in reaction. Throws with the sentence the administrator reads.
 */
export function validateThreadStatusReactions(value: unknown, current?: { threadStatusReactions?: unknown } | null): Partial<ThreadStatusReactions> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Thread status reactions must be given as one emoji name per state");
  const given = value as Record<string, unknown>;
  const kept = threadStatusReactionsFromSettings(current);
  const effective = { ...THREAD_STATUS_REACTION_DEFAULTS } as ThreadStatusReactions;
  const stored: Partial<ThreadStatusReactions> = {};
  for (const status of THREAD_STATUS_REACTIONS) {
    const raw = Object.hasOwn(given, status) ? given[status] : kept[status];
    if (raw === null || (typeof raw === "string" && !raw.trim())) continue;
    const name = reactionName(raw);
    if (!name) throw new Error(`${LABELS[status]} reaction: use one emoji name, such as ${THREAD_STATUS_REACTION_DEFAULTS[status]} or the name of a custom emoji`);
    effective[status] = name;
    if (name !== THREAD_STATUS_REACTION_DEFAULTS[status]) stored[status] = name;
  }
  const broken = brokenRule(effective);
  if (broken) throw new Error(broken);
  return stored;
}
