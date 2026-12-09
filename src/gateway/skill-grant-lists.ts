// Which skill grants a run materializes, decided once for every place that starts an engine with
// a conversation's skills: a chat turn (run-stages/settings.ts, environment.ts, grants.ts) and an
// SSH session's `claude` (ssh-skills.ts).
//
//  • the grant tiers: the organization's grants, the conversation's (its skill template's current
//    skills plus its own additions — the caller hands over the meta withTemplateSkills produced),
//    a thread's additions and the principal's own personal grants (access-grants.js);
//  • the two lists an engine receives: the SHARED skills (organization ∪ conversation, the
//    durable `gateway-shared-skills` plugin) and the principal's USER-ONLY skills (personal and
//    thread grants, a private per-principal plugin); Lean (`clean`) gives neither. The gateway's
//    own operating skills are not grants: they ride the shared plugin from the work folder in
//    every mode, Lean included.
import { getOrgAccessGrants } from "../config/settings.js";
import { getUser } from "../config/store.js";
import { getSkill } from "./skills/catalog.js";
import { resolveRunAccessGrants, userOnlySkillGrants } from "./access-grants.js";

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
