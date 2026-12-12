// Which skill grants a run materializes, decided once for every place that starts an engine with
// a conversation's skills: a chat turn (run-stages/settings.ts, environment.ts, grants.ts) and an
// SSH session's `claude` (ssh-skills.ts).
//
//  • the grant tiers: the organization's grants, the conversation's (its skill template's current
//    skills plus its own additions — the caller hands over the meta withTemplateSkills produced),
//    a thread's additions, the principal's own personal grants and the skills the principal's
//    departments make always active for them (access-grants.js; departments.ts
//    departmentSkillsOf, read live per author);
//  • the two lists an engine receives: the SHARED skills (organization ∪ conversation, the
//    durable `gateway-shared-skills` plugin) and the principal's USER-ONLY skills (personal,
//    department and thread grants, a private per-principal plugin); Lean (`clean`) gives neither. The gateway's
//    own operating skills are not grants: they ride the shared plugin from the work folder in
//    every mode, Lean included.
import { getOrgAccessGrants } from "../config/settings.js";
import { getUser } from "../config/store.js";
import { getSkill } from "./skills/catalog.js";
import { resolveRunAccessGrants, userOnlySkillGrants } from "./access-grants.js";
import { departmentSkillsOf } from "./departments.ts";

type Untyped = (...args: any[]) => any;
export type RunGrants = Record<string, any>;

/** The grant tiers for one principal in one conversation (resolveRunAccessGrants). */
export async function principalAccessGrants({ channelMeta, thread = {}, authorId = "", untrustedPrincipal = false }: {
  channelMeta: Record<string, any>;
  thread?: Record<string, any>;
  authorId?: string;
  untrustedPrincipal?: boolean;
}): Promise<RunGrants> {
  return (resolveRunAccessGrants as Untyped)({
    organization: getOrgAccessGrants(),
    channel: channelMeta,
    thread,
    authorId,
    untrustedPrincipal,
    loadUser: getUser,
    loadDepartmentSkills: departmentSkillsOf,
    lookupSkill: getSkill,
  });
}

/** The two skill lists an engine run receives. */
export function skillGrantLists(runGrants: RunGrants, { clean }: { clean: boolean }): { sharedSkills: string[]; userSkills: string[] } {
  return {
    sharedSkills: clean ? [] : (runGrants?.shared?.skills || []),
    userSkills: clean ? [] : (userOnlySkillGrants as Untyped)(runGrants),
  };
}

/**
 * Whether this author's user-only skills may be published as a content-addressed plugin that
 * outlives the turn (run-grant-artifacts.js `stableUserSkills`), so a department person's Claude
 * turns keep the warm pool. Only when every user-only skill is one of their DEPARTMENT's always
 * active skills (no personal or thread grant), and each of them and everything it requires is an
 * enabled organization skill that is discoverable — readable in the catalog by anyone this
 * conversation admits, so leaving it on the conversation's runtime files exposes nothing. A hidden
 * or personal skill anywhere keeps the per-run copy (and the cold start that goes with it).
 */
export function stableUserSkillPlugin(runGrants: RunGrants, userSkills: readonly string[], lookupSkill: (name: string) => any = getSkill): boolean {
  if (!userSkills.length) return false;
  const department = new Set<string>((runGrants?.department?.skills || []).map((name: string) => String(name).toLowerCase()));
  if (!userSkills.every((name) => department.has(String(name).toLowerCase()))) return false;
  const seen = new Set<string>();
  const publicSkill = (name: string): boolean => {
    const key = String(name).toLowerCase();
    if (seen.has(key)) return true;
    seen.add(key);
    const skill = lookupSkill(name);
    if (!skill || skill.deleted || skill.visibility === "personal" || !skill.discoverable) return false;
    return (skill.requires || []).every(publicSkill);
  };
  return userSkills.every(publicSkill);
}
