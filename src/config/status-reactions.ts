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
const NAME = /^[a-z0-9_+'-]{1,100}(?:::skin-tone-[2-6])?$/;

/** An emoji name as typed (":name:", "name", any case) → the stored form, or "" when it is not one. */
export function reactionName(value: unknown): string {
  if (typeof value !== "string") return "";
  const name = value.trim().toLowerCase().replace(/^:(.*):$/, "$1");
  return NAME.test(name) ? name : "";
}

/** The four reactions in effect: the stored choice where it is a usable name, else the built-in one. */
export function threadStatusReactionsFromSettings(settings: { threadStatusReactions?: unknown } | null | undefined): ThreadStatusReactions {
  const stored = settings?.threadStatusReactions;
  const own = stored && typeof stored === "object" && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  const result = { ...THREAD_STATUS_REACTION_DEFAULTS } as ThreadStatusReactions;
  for (const status of THREAD_STATUS_REACTIONS) {
    const name = Object.hasOwn(own, status) ? reactionName(own[status]) : "";
    if (name) result[status] = name;
  }
  return result;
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
  for (const status of THREAD_STATUS_REACTIONS) {
    if (status !== "done" && CHECK_MARKS.includes(effective[status].split("::")[0]))
      throw new Error(`${LABELS[status]} reaction: a check mark is how people mark a thread Done; choose another emoji`);
    const twin = THREAD_STATUS_REACTIONS.find(other => other !== status && effective[other] === effective[status]);
    if (twin) throw new Error(`${LABELS[status]} and ${LABELS[twin]} cannot use the same reaction (${effective[status]})`);
  }
  return stored;
}
