// Effective tool grants are a live union of independently managed tiers: organization defaults +
// conversation grants (+ a thread's additions) + the active user's own grants + the skills the
// active user's DEPARTMENTS make always active for them (skills only). The union is resolved for
// every run, so changing the organization tier immediately affects existing channels; nothing is
// copied when the bot joins a channel. The thread, user and department tiers belong to one run's
// author and never reach the conversation's durable (shared) skills.
//
// `allowedMcps` is the ONE list of selected catalog connections a tier holds, whichever harness
// runs (config/connection-list.ts). A tier that still carries the retired per-harness twin is read
// as the union of both, and two tiers naming the same connection merge into one entry that keeps
// the descriptor each of them recorded.
import { connectionListOf, unionConnectionLists } from "../config/connection-list.ts";

export const ACCESS_GRANT_FIELDS = [
  "skills",
  "allowedMcps",
  "allowedChannelCodexMcps",
];

// Skill grants become directory names under an engine's project-local skills folder. Keep them
// to one safe path segment on every input path (admin API, legacy/manual config, direct store
// calls), trim whitespace, and dedupe deterministically. Colons and spaces remain valid because
// existing skill/plugin names may use them; path separators, controls, and dot traversal do not.
const SAFE_SKILL_NAME = /^(?!\.{1,2}$)[^\u0000-\u001f\u007f/\\]{1,160}$/;
export const RETIRED_STANDALONE_SKILLS = Object.freeze(["video-understanding"]);
const RETIRED_STANDALONE_SKILL_KEYS = new Set(RETIRED_STANDALONE_SKILLS.map((name) => name.toLowerCase()));

export function sanitizeSkillGrantNames(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const name = raw.trim();
    if (!SAFE_SKILL_NAME.test(name) || RETIRED_STANDALONE_SKILL_KEYS.has(name.toLowerCase()) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function entryKey(value) {
  if (typeof value === "string") return `string:${value}`;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const identity = value.id || value.name || value.serverName || value.namespace;
  return identity ? `object:${String(identity)}` : "";
}

export function unionGrantEntries(...tiers) {
  const out = new Map();
  for (const tier of tiers) {
    if (!Array.isArray(tier)) continue;
    for (const value of tier) {
      const key = entryKey(value);
      if (!key) continue;
      // More-specific tiers replace the stored shape while preserving the original stable order.
      out.set(key, value);
    }
  }
  return [...out.values()];
}

export function resolveAccessGrants({ organization = {}, channel = {}, thread = {}, user = {} } = {}) {
  return Object.fromEntries(
    ACCESS_GRANT_FIELDS.map((field) => [
      field,
      field === "skills"
        ? unionGrantEntries(
            sanitizeSkillGrantNames(organization?.[field]),
            sanitizeSkillGrantNames(channel?.[field]),
            sanitizeSkillGrantNames(thread?.[field]),
            sanitizeSkillGrantNames(user?.[field]),
          )
        : field === "allowedMcps"
          ? unionConnectionLists(connectionListOf(organization), connectionListOf(channel), connectionListOf(thread), connectionListOf(user))
          : unionGrantEntries(organization?.[field], channel?.[field], thread?.[field], user?.[field]),
    ]),
  );
}

// Is `skill` another person's personal skill, as seen by `ownerId`? An empty owner (the
// organization tier, a channel, a template) owns no personal skill, so every personal one is
// foreign to it.
export function isForeignPersonalSkill(skill, ownerId = "") {
  return skill?.visibility === "personal" && (!ownerId || skill.createdBy !== ownerId);
}

// The names in `next` that were not already in `current` and resolve to someone else's personal
// skill. Save paths refuse these: a personal skill belongs to its author's own tier only. Grants
// that were stored before this check stay untouched, so an unrelated save never fails on them; the
// run skips them (filterSkillGrants) and the admin UI offers them for removal.
export function newForeignPersonalSkillGrants(next, current = [], { ownerId = "", lookupSkill = () => null } = {}) {
  const had = new Set(sanitizeSkillGrantNames(current).map((name) => name.toLowerCase()));
  return sanitizeSkillGrantNames(next).filter((name) => !had.has(name.toLowerCase()) && isForeignPersonalSkill(lookupSkill(name), ownerId));
}

export function foreignPersonalSkillError(names, { tier = "user" } = {}) {
  const list = names.map((name) => `"${name}"`).join(", ");
  return tier === "user"
    ? `${list} ${names.length === 1 ? "is" : "are"} another person's personal skill${names.length === 1 ? "" : "s"}. Only its author can use a personal skill; make it an organization skill first to share it.`
    : `${list} ${names.length === 1 ? "is a personal skill" : "are personal skills"} and cannot be granted here. Make ${names.length === 1 ? "it" : "them"} an organization skill first.`;
}

// Tombstones preserve grants for catalog history/restoration, but an author's deleted personal
// skill is no longer an active instruction. Omit only that proven state, never an unknown or
// unavailable source. Check ownership before considering deletion, including dependencies, so
// a stale or forged grant cannot turn another author's private skill into a readable overlay.
// A grant that names another person's personal skill — directly or through `requires:` — is
// SKIPPED, never loaded, and reported in `skipped` so the run can say so; it does not fail the
// turn, because one bad stored grant would otherwise lock the person out of every message.
//
// The same rule applies to the SHARED tiers (organization, channel, its template): there the
// owner is "" and EVERY personal skill is foreign — a personal skill loads only from its author's
// own grants, never for everyone in a conversation. `tier` labels each skipped entry.
function filterSkillGrants(names, authorId, lookupSkill, tier = "user") {
  const skipped = [];
  const retained = [];
  for (const name of sanitizeSkillGrantNames(names)) {
    const skill = lookupSkill(name);
    if (isForeignPersonalSkill(skill, authorId)) {
      skipped.push({ name, tier, reason: "foreign-personal" });
      continue;
    }
    if (authorId && skill?.deleted && skill.ownerKind === "local" && skill.visibility === "personal") continue;
    // Walk this grant's dependency closure; a foreign personal skill anywhere in it means the
    // grant cannot be materialized without exposing that skill, so the whole grant is skipped.
    const visited = new Set();
    let blockedBy = "";
    const visit = (dependencyName) => {
      const key = String(dependencyName).toLowerCase();
      if (blockedBy || visited.has(key)) return;
      visited.add(key);
      const dependency = lookupSkill(dependencyName);
      if (isForeignPersonalSkill(dependency, authorId)) { blockedBy = String(dependencyName); return; }
      if (!dependency || dependency.deleted) return;
      for (const next of dependency.requires || []) visit(next);
    };
    visited.add(name.toLowerCase());
    if (skill && !skill.deleted) for (const dependency of skill.requires || []) visit(dependency);
    if (blockedBy) {
      skipped.push({ name, tier, reason: "foreign-personal-dependency", dependency: blockedBy });
      continue;
    }
    retained.push(name);
  }
  return { names: retained, skipped };
}

// The organization + channel skill names that may materialize for everyone in a conversation:
// personal skills (and grants that require one) are dropped. folders.js applies this to the
// durable workspace, run.js to the per-run grants, so neither path can load one.
export function sharedSkillGrants({ organization = [], channel = [], lookupSkill = () => null } = {}) {
  const org = filterSkillGrants(organization, "", lookupSkill, "organization");
  const chan = filterSkillGrants(channel, "", lookupSkill, "channel");
  return { organization: org.names, channel: chan.names, skipped: [...org.skipped, ...chan.skipped] };
}

// The note a run carries when grants were skipped. Personal-tier skips are the author's own
// grants; department-tier skips are a department's choice its managers must fix; shared-tier skips
// are a channel/organization setting an admin must fix. A personal grant that lapsed because no
// department makes its hidden skill available any more is named as that, never as foreign.
export function skippedSkillGrantsWarning(skipped = []) {
  if (!skipped.length) return "";
  const item = (entry) => entry.reason === "foreign-personal-dependency" ? `${entry.name} (requires ${entry.dependency})` : entry.name;
  const it = (n) => (n === 1 ? "it" : "them");
  const lines = [];
  const mine = skipped.filter((entry) => (entry.tier || "user") === "user" && entry.reason !== "department-unavailable");
  if (mine.length) {
    lines.push(`⚠️ Skipped ${mine.length === 1 ? "a skill" : `${mine.length} skills`} in your personal grants: ${mine.map(item).join(", ")} — ${mine.length === 1 ? "it is" : "they are"} another person's personal skill. An admin can remove ${it(mine.length)} under Users, or the author can make ${it(mine.length)} an organization skill. Continuing without ${it(mine.length)}.`);
  }
  const lapsed = skipped.filter((entry) => (entry.tier || "user") === "user" && entry.reason === "department-unavailable");
  if (lapsed.length) {
    lines.push(`⚠️ Not loading ${lapsed.length === 1 ? "a skill" : `${lapsed.length} skills`} you added for yourself: ${lapsed.map(item).join(", ")} — you added ${it(lapsed.length)} while one of your departments made ${it(lapsed.length)} available, and none does now. ${lapsed.length === 1 ? "It loads" : "They load"} again if a department makes ${it(lapsed.length)} available to you; remove ${it(lapsed.length)} from your skills if you no longer want ${it(lapsed.length)}. Continuing without ${it(lapsed.length)}.`);
  }
  const department = skipped.filter((entry) => entry.tier === "department");
  if (department.length) {
    const names = [...new Set(department.flatMap((entry) => (entry.departments || []).map((source) => source.name)))];
    const from = names.length ? `your department${names.length === 1 ? "" : "s"} ${names.join(", ")}` : "your departments";
    lines.push(`⚠️ Skipped ${department.length === 1 ? "a skill" : `${department.length} skills`} that ${from} make${names.length === 1 ? "s" : ""} always active: ${department.map(item).join(", ")} — a personal skill loads only for its author. A manager of the department or an admin can remove ${it(department.length)} there, or the author can make ${it(department.length)} an organization skill. Continuing without ${it(department.length)}.`);
  }
  for (const tier of ["thread", "channel", "organization"]) {
    const shared = skipped.filter((entry) => entry.tier === tier);
    if (!shared.length) continue;
    const where = tier === "thread" ? "this thread's skills" : tier === "channel" ? "this conversation's skills" : "the organization's skills";
    lines.push(`⚠️ Skipped ${shared.length === 1 ? "a skill" : `${shared.length} skills`} in ${where}: ${shared.map(item).join(", ")} — a personal skill loads only for its author. An admin can remove ${it(shared.length)} in ${tier === "organization" ? "Skills → Organization" : tier === "thread" ? "this thread's settings" : "this conversation's settings"}, or the author can make ${it(shared.length)} an organization skill. Continuing without ${it(shared.length)}.`);
  }
  return `${lines.join("\n")}\n\n`;
}

// Resolve the durable (organization + channel) grants separately from the active principal's
// effective grants. HTTP run callers supply an author id but do not authenticate that Slack user,
// so an untrusted principal must not even trigger a stored-user lookup: naming somebody else's
// public Slack id can never inherit their private connector/skill grants.
//
// `thread` is the run's settings thread's ADDITIONS (gateway/thread-settings.js threadGrantTier):
// it joins `effective` only — never `shared`, which is what the durable channel folder materializes
// — so a thread's skills ride the per-run overlay and its MCP additions the per-run config, and a
// sibling thread never sees either. Its skills are filtered exactly like a shared tier: no
// personal skill, directly or through `requires:`.
//
// `loadDepartmentSkills(authorId)` → `{ active, available }` (gateway/departments.ts
// departmentSkillsOf): what the author's departments give them, read live. Like the personal tier
// it is loaded only for a trusted principal and joins `effective` only, so the active skills ride
// the author's own per-run path and another author in the same conversation never gets them. They
// are filtered like a shared tier (owner ""): a department never carries a personal skill, directly
// or through `requires:`. `available` decides one thing here: a personal grant the author made
// while a department made a hidden skill available to them (`departmentSkillGrants` on the user
// record) lapses — skipped, reason `department-unavailable` — while no department of theirs offers
// it any more and they could not otherwise see it; it loads again if one does.
export async function resolveRunAccessGrants({
  organization = {},
  channel = {},
  thread = {},
  authorId = "",
  untrustedPrincipal = false,
  loadUser = async () => null,
  loadDepartmentSkills = async () => ({ active: [], available: [] }),
  lookupSkill = () => null,
} = {}) {
  const storedUser = untrustedPrincipal ? {} : ((await loadUser(authorId)) || {});
  const departments = untrustedPrincipal || !authorId ? { active: [], available: [] } : ((await loadDepartmentSkills(authorId)) || { active: [], available: [] });
  const userSkills = filterSkillGrants(storedUser.skills, authorId, lookupSkill, "user");
  const lapsed = lapsedDepartmentGrants(userSkills.names, storedUser, departments, lookupSkill);
  const user = { ...storedUser, skills: userSkills.names.filter((name) => !lapsed.has(name.toLowerCase())) };
  const departmentSkills = filterSkillGrants((departments.active || []).map((grant) => grant.name), "", lookupSkill, "department");
  const sources = new Map((departments.active || []).map((grant) => [String(grant.name).toLowerCase(), grant.departments || []]));
  const departmentSkipped = departmentSkills.skipped.map((entry) => ({ ...entry, departments: sources.get(entry.name.toLowerCase()) || [] }));
  const departmentTier = { skills: departmentSkills.names };
  const shared = sharedSkillGrants({ organization: organization?.skills, channel: channel?.skills, lookupSkill });
  const org = { ...organization, skills: shared.organization };
  const chan = { ...channel, skills: shared.channel };
  const threadSkills = filterSkillGrants(thread?.skills, "", lookupSkill, "thread");
  const threadTier = { ...thread, skills: threadSkills.names };
  const lapsedSkipped = userSkills.names.filter((name) => lapsed.has(name.toLowerCase())).map((name) => ({ name, tier: "user", reason: "department-unavailable" }));
  return {
    shared: resolveAccessGrants({ organization: org, channel: chan }),
    effective: resolveAccessGrants({ organization: org, channel: chan, thread: threadTier, user: { ...user, skills: unionGrantEntries(user.skills, departmentTier.skills) } }),
    user: resolveAccessGrants({ user }),
    thread: resolveAccessGrants({ thread: threadTier }),
    // The author's department skills that load, each with the departments it comes from.
    department: {
      skills: departmentSkills.names,
      sources: departmentSkills.names.map((name) => ({ name, departments: sources.get(name.toLowerCase()) || [] })),
    },
    skippedSkills: [...shared.skipped, ...threadSkills.skipped, ...userSkills.skipped, ...lapsedSkipped, ...departmentSkipped],
  };
}

// The author's personal grants that came through a department's availability and lapsed: the
// user record lists the ones made that way (`departmentSkillGrants`, lower-case names); one lapses
// while none of the author's departments offers it (active or available) and the author could not
// see it otherwise — it is not discoverable (an admin sees everything; isAdmin on the record). A
// grant of a skill the author could find anyway never lapses: anyone could make it again.
export function lapsedDepartmentGrants(names, storedUser, departments, lookupSkill) {
  const marked = new Set(sanitizeSkillGrantNames(storedUser?.departmentSkillGrants).map((name) => name.toLowerCase()));
  const lapsed = new Set();
  if (!marked.size || storedUser?.isAdmin === true) return lapsed;
  const offered = new Set([...(departments.active || []), ...(departments.available || [])].map((grant) => String(grant.name).toLowerCase()));
  for (const name of names) {
    const key = name.toLowerCase();
    if (!marked.has(key) || offered.has(key)) continue;
    const skill = lookupSkill(name);
    if (skill && skill.visibility !== "personal" && !skill.discoverable) lapsed.add(key);
  }
  return lapsed;
}

export async function resolveRunUserIdentity({
  authorId = "",
  untrustedPrincipal = false,
  needsApproval = false,
  loadComposioToken = async () => "",
  loadIsAdmin = async () => false,
  loadIsApproved = async () => false,
} = {}) {
  if (untrustedPrincipal) {
    return { composioToken: "", isAdmin: false, isApproved: false };
  }
  const [composioToken, isAdmin, isApproved] = await Promise.all([
    loadComposioToken(authorId),
    loadIsAdmin(authorId),
    needsApproval ? loadIsApproved(authorId) : false,
  ]);
  return { composioToken, isAdmin: Boolean(isAdmin), isApproved: Boolean(isApproved) };
}

export function userOnlySkillGrants({ shared = {}, effective = {} } = {}) {
  const durable = new Set(sanitizeSkillGrantNames(shared.skills));
  return sanitizeSkillGrantNames(effective.skills).filter((name) => !durable.has(name));
}
