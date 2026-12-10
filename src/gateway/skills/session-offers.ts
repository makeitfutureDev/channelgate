// Skills a resumed session remembers but may no longer use.
//
// Stopping delivery is not enough once a session has seen a skill: a harness that resumes its own
// history (Claude Code lists the skills it was given in that history) still believes the skill is
// available after its grant was removed, even though this turn's plugin directory or catalog no
// longer carries it. So every attempt that continues an existing session is told, one sentence per
// skill, which of the skills that session was offered earlier are no longer granted for this turn.
// The rule is the same for every harness: the record is per session, the note is plain prompt text.
//
// What a session was offered is recorded per grant OWNER (./session-offers-store.ts): '' for the
// shared tiers (organization, conversation, thread) and the author's id for their personal
// grants. A withdrawn shared skill, or one of the author's own personal skills, is named. Another
// person's personal skills are never named to this author: one sentence without names says that
// skills offered to someone else in this conversation are not available for this request.
//
// The record is replaced after an attempt that ran (the session saw this turn's note and offer),
// so a withdrawal is said once per session and repeated only when the turn that said it failed.
import { readSessionSkillOffers, writeSessionSkillOffers } from "./session-offers-store.ts";
import type { SessionSkillOfferRows } from "./session-offers-store.ts";

/** What this turn's author is offered: the shared tiers' skills and their own personal grants. */
export interface SkillOffer {
  /** The person whose personal grants `personal` holds; "" when the turn has no trusted author. */
  owner: string;
  /** Organization, conversation and thread skills: visible to everyone in the conversation. */
  shared: string[];
  /** The author's own personal grants (with what they require), never another person's. */
  personal: string[];
}

const unique = (names: readonly unknown[]): string[] => [...new Set(names.filter((name): name is string => typeof name === "string" && name.trim() !== "").map((name) => name.trim()))];

/**
 * The offer of one turn, from its grant lists (skill-grant-lists.ts): `userSkills` minus the
 * thread tier is the author's personal grants; Lean offers nothing.
 */
export function turnSkillOffer({ authorId, sharedSkills, userSkills, threadSkills = [], clean }: {
  authorId: string;
  sharedSkills: readonly unknown[];
  userSkills: readonly unknown[];
  threadSkills?: readonly unknown[];
  clean: boolean;
}): SkillOffer {
  if (clean) return { owner: authorId || "", shared: [], personal: [] };
  const thread = new Set(unique(threadSkills).map((name) => name.toLowerCase()));
  const user = unique(userSkills);
  return {
    owner: authorId || "",
    shared: unique([...sharedSkills, ...user.filter((name) => thread.has(name.toLowerCase()))]),
    personal: authorId ? user.filter((name) => !thread.has(name.toLowerCase())) : [],
  };
}

/** The note for a session whose earlier offer was `previous`, now offered `current`. Pure. */
export function withdrawnSkillsPreamble(previous: SessionSkillOfferRows, current: SkillOffer): string {
  if (!previous.size) return "";
  const available = new Set([...current.shared, ...current.personal].map((name) => name.toLowerCase()));
  const named: string[] = [];
  let othersWithdrawn = false;
  for (const [owner, names] of previous) {
    const gone = names.filter((name) => !available.has(name.toLowerCase()));
    if (!gone.length) continue;
    if (owner === "" || (current.owner !== "" && owner === current.owner)) named.push(...gone);
    else othersWithdrawn = true;
  }
  const sentences = unique(named).sort((a, b) => a.localeCompare(b)).map((name) =>
    `[Gateway note: the skill "${name}" that this conversation offered earlier has been withdrawn and is not available now; do not use it, and do not quote or follow its instructions from memory of earlier turns.]\n\n`);
  if (othersWithdrawn) {
    sentences.push("[Gateway note: skills that were offered earlier in this conversation to another person are not available for this request; do not use them, and do not quote or follow their instructions from memory of earlier turns.]\n\n");
  }
  return sentences.join("");
}

/**
 * The note an attempt on `sessionId` leads with: "" for a session the gateway recorded no offer
 * for (a fresh one, or one older than the record), and "" when nothing was withdrawn.
 */
export function sessionSkillPreamble(slug: string, sessionId: string, current: SkillOffer | undefined): string {
  if (!slug || !sessionId || !current) return "";
  try {
    return withdrawnSkillsPreamble(readSessionSkillOffers(slug, sessionId), current);
  } catch (error) {
    console.warn(`[gateway] could not read the skills session ${sessionId} was offered: ${(error as Error).message}`);
    return "";
  }
}

/**
 * Record what an attempt that ran on `sessionId` was offered: the shared tiers and the author's
 * own personal grants are replaced; another person's personal record stays theirs.
 */
export function recordSessionSkillOffer(slug: string, sessionId: string, offer: SkillOffer | undefined): void {
  if (!slug || !sessionId || !offer) return;
  const rows = new Map<string, readonly string[]>([["", offer.shared]]);
  if (offer.owner) rows.set(offer.owner, offer.personal);
  try {
    writeSessionSkillOffers(slug, sessionId, rows);
  } catch (error) {
    console.warn(`[gateway] could not record the skills session ${sessionId} was offered: ${(error as Error).message}`);
  }
}
