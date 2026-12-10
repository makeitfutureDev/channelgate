// Row access for `session_skill_offers`: which skills one engine session of a conversation was
// last offered, one row per grant owner ('' for the shared tiers, a person's id for their personal
// grants). Read and written by ./session-offers.ts only. Skill names only, never their contents.
//
// Rows age out: a write deletes, at most every SWEEP_MS, the rows nobody wrote for TTL_MS. A
// session resumed after that is simply not told about withdrawals (nothing to compare with).
import { getDb } from "../../db/index.js";

export const SESSION_SKILL_OFFER_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const SWEEP_MS = 6 * 60 * 60 * 1000;
let lastSweep = 0;

/** owner ('' = shared tiers) → the skill names that owner's grants offered the session. */
export type SessionSkillOfferRows = Map<string, string[]>;

function parseNames(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** Every owner's last recorded offer to one session; empty when nothing was recorded. */
export function readSessionSkillOffers(slug: string, sessionId: string): SessionSkillOfferRows {
  const rows = new Map<string, string[]>();
  if (!slug || !sessionId) return rows;
  const found = getDb().prepare("SELECT owner, skills FROM session_skill_offers WHERE slug = ? AND session_id = ?")
    .all(slug, sessionId) as { owner: string; skills: string }[];
  for (const row of found) rows.set(row.owner, parseNames(row.skills));
  return rows;
}

/**
 * Replace the offer of the given owners to one session, in one transaction. An owner with no
 * names loses its row; owners not named keep theirs (another person's personal grants).
 */
export function writeSessionSkillOffers(slug: string, sessionId: string, offers: ReadonlyMap<string, readonly string[]>, now = Date.now()): void {
  if (!slug || !sessionId || !offers.size) return;
  const db = getDb();
  const upsert = db.prepare(`INSERT INTO session_skill_offers(slug, session_id, owner, skills, updated_ms) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(slug, session_id, owner) DO UPDATE SET skills = excluded.skills, updated_ms = excluded.updated_ms`);
  const remove = db.prepare("DELETE FROM session_skill_offers WHERE slug = ? AND session_id = ? AND owner = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const [owner, names] of offers) {
      if (names.length) upsert.run(slug, sessionId, owner, JSON.stringify([...names]), now);
      else remove.run(slug, sessionId, owner);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (now - lastSweep >= SWEEP_MS) {
    lastSweep = now;
    try { pruneSessionSkillOffers(now); } catch { /* best effort: the next sweep retries */ }
  }
}

/** Delete the rows nobody wrote for the age bound. Returns how many were deleted. */
export function pruneSessionSkillOffers(now = Date.now()): number {
  return Number(getDb().prepare("DELETE FROM session_skill_offers WHERE updated_ms < ?").run(now - SESSION_SKILL_OFFER_TTL_MS).changes);
}
