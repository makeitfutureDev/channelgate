// Which of one person's stored personal skill grants are in force right now.
//
// A person's own tier (`user.skills`) may hold a grant they could make only because one of their
// departments made an otherwise hidden skill available to them (marked in
// `departmentSkillGrants`, ./authoring.js grantSkillsToUser). Such a grant lapses while no
// department offers the skill any more (../access-grants.js lapsedDepartmentGrants): kept on the
// record, but neither loaded nor a reason to see the skill. Every reader of `user.skills` that
// decides what the person may SEE or reach asks here — the agent's skill tools, the skills
// catalog's personal tokens (./token-scope.js) and the personal picker (../user-settings.js) — so
// the rule a run applies (../access-grants.js resolveRunAccessGrants) is the rule every door
// applies. The departments are read once and handed back, so a caller never reads them twice.
import { getUser } from "../../config/store.js";
import { lapsedDepartmentGrants, sanitizeSkillGrantNames } from "../access-grants.js";
import { departmentSkillsOf, type DepartmentSkillsOfPerson } from "../departments.ts";
import { getSkill } from "./catalog.js";

export interface PersonalGrantsInForce {
  /** Every stored grant, as stored. */
  stored: string[];
  /** The stored grants in force now: `stored` without the lapsed ones. */
  inForce: string[];
  /** Lower-case names of the stored grants that lapsed. */
  lapsed: Set<string>;
  /** What the person's departments give them now (departmentSkillsOf). */
  departments: DepartmentSkillsOfPerson;
}

/**
 * `userId`'s stored grants and which are in force. `user` (the stored record) and `departments`
 * may be handed in when the caller already read them; `isAdmin` is the caller's live reading of
 * the rank (an admin's grants never lapse), the stored record's flag otherwise.
 */
export async function personalGrantsInForce(userId: string, { user, isAdmin, departments }: {
  user?: Record<string, unknown> | null;
  isAdmin?: boolean;
  departments?: DepartmentSkillsOfPerson;
} = {}): Promise<PersonalGrantsInForce> {
  const record = (user ?? (userId ? await getUser(userId) : null) ?? {}) as Record<string, unknown>;
  const fromDepartments = departments ?? (userId ? await departmentSkillsOf(userId) : { active: [], available: [] });
  const stored = sanitizeSkillGrantNames(record.skills || []) as string[];
  const admin = isAdmin ?? record.isAdmin === true;
  const lapsed = lapsedDepartmentGrants(stored, { ...record, isAdmin: admin }, fromDepartments, getSkill) as Set<string>;
  return { stored, inForce: stored.filter((name) => !lapsed.has(name.toLowerCase())), lapsed, departments: fromDepartments };
}
