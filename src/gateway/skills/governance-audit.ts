// The audit record of a catalog skill's governance switches: Enabled (in the catalog at all),
// Discoverable (offered to conversations that did not ask for it) and Mandatory (granted to every
// conversation of the organization). They change what every conversation receives, so every door
// that flips one (the admin dashboard's Skills page and the agent's `skill` / `skill_sources` /
// `skill_grants` tools) wraps its writes in `auditSkillGovernance`: the switches are read before
// and after, as stored, and ONE `skill_governance_changed` event names what moved, including the
// implied moves (Mandatory on turns Enabled and Discoverable on, disabling drops Mandatory). A
// request that changed nothing writes nothing. Only slugs and booleans: no file content, no secret.
import { getSkill } from "./catalog.js";
import { getOrgAccessGrants } from "../../config/settings.js";
import { logEvent } from "../../util/logger.js";

export const SKILL_GOVERNANCE_EVENT = "skill_governance_changed";

export type GovernanceFlag = "enabled" | "discoverable" | "mandatory";
export type GovernanceState = Record<GovernanceFlag, boolean>;
export type GovernanceChanges = Record<string, Partial<Record<GovernanceFlag, { from: boolean; to: boolean }>>>;

// Who asked and through which door, recorded the way the door's neighbouring events record it:
// the admin dashboard as `admin-ui`, the tool door as the verified author with the conversation.
export interface GovernanceDoor {
  author: string;
  source: string;
  channel?: string;
  slug?: string;
}

const FLAGS: readonly GovernanceFlag[] = ["enabled", "discoverable", "mandatory"];

// The stored switches of each known skill (unknown slugs are left out: nothing of theirs can move).
export function readSkillGovernance(slugs: readonly string[]): Map<string, GovernanceState> {
  const mandatory = new Set<string>((getOrgAccessGrants().skills || []).map((name: unknown) => String(name).toLowerCase()));
  const out = new Map<string, GovernanceState>();
  for (const key of slugs) {
    const skill = getSkill(key);
    if (!skill || out.has(skill.slug)) continue;
    out.set(skill.slug, { enabled: !skill.deleted, discoverable: Boolean(skill.discoverable), mandatory: mandatory.has(String(skill.slug).toLowerCase()) });
  }
  return out;
}

// What moved between two readings, per skill and per switch; skills with no move are left out.
export function governanceChanges(before: Map<string, GovernanceState>, after: Map<string, GovernanceState>): GovernanceChanges {
  const changes: GovernanceChanges = {};
  for (const [slug, now] of after) {
    const was = before.get(slug);
    if (!was) continue;
    for (const flag of FLAGS) {
      if (was[flag] === now[flag]) continue;
      (changes[slug] ||= {})[flag] = { from: was[flag], to: now[flag] };
    }
  }
  return changes;
}

// Run one door's governance writes and record what they changed. The record is written even when
// the writes throw part-way, so a partial change is never unaudited; the throw still propagates.
export async function auditSkillGovernance<T>(slugs: readonly string[], door: GovernanceDoor, change: () => T | Promise<T>): Promise<T> {
  const keys = slugs.map((slug) => String(slug ?? "")).filter(Boolean);
  const before = readSkillGovernance(keys);
  try {
    return await change();
  } finally {
    const changes = governanceChanges(before, readSkillGovernance(keys));
    const skills = Object.keys(changes);
    if (skills.length) {
      await logEvent(SKILL_GOVERNANCE_EVENT, {
        ...(skills.length === 1 ? { skill: skills[0] } : {}),
        skills,
        changes,
        author: door.author,
        source: door.source,
        ...(door.channel ? { channel: door.channel } : {}),
        ...(door.slug ? { slug: door.slug } : {}),
      });
    }
  }
}
