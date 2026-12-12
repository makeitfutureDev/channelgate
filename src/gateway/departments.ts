// Departments: named groups of people an organization admin defines on the admin dashboard. Each
// person of a department is either one of its MANAGERS or one of its MEMBERS (a manager counts as
// one of the department's people wherever a department gives its people something). A person may
// be in several departments.
//
// This module is the logic; ./departments-store.ts holds the rows. Two kinds of function:
//   - the admin's writes (create, rename, delete, set the people), each validated here, audited
//     with ids only and announced as a `department` config change;
//   - the STANDING helpers every later use of a department asks (departmentsOf, managedDepartments,
//     departmentAuthority). They read the store and the user records on every call and cache
//     nothing, so a person who stops being approved, is taken off a department or loses a linked
//     account loses what the department gave them at the next question.
//
// People are stored by the account id the user records use, on whichever chat system it is; no
// chat system is special here. A person's linked accounts on other chat systems
// (./person-identities.ts) share their standing: being named under any of them counts, but only
// while the account asking is itself approved or an admin.
//
// A department's SKILLS (its row's `data`: `activeSkills`, `availableSkills`) are chosen by its
// managers and by organization admins (setDepartmentSkills, the one write every door calls). What
// they give a person is read live, per author, by departmentSkillsOf: the run's grant resolution
// (./access-grants.js, the `department` tier) loads the active ones for that author only, and the
// available ones become visible and self-grantable for them (./skills/authoring.js canSeeSkill).
import { randomBytes } from "node:crypto";
import { emitConfigChange } from "../config/change-events.js";
import { getUsers, userRolesNow } from "../config/store.js";
import { logEvent } from "../util/logger.js";
import { sanitizeSkillGrantNames } from "./access-grants.js";
import {
  deleteDepartmentRow, type DepartmentRole, type DepartmentRow, insertDepartment, readDepartment, readDepartmentMembers,
  mayHaveDepartmentSkills, readDepartments, readMembershipsOf, renameDepartmentRow, replaceDepartmentMembers, writeDepartmentData,
} from "./departments-store.ts";
import { personIdentities } from "./person-identities.ts";
import { canSeeSkill as canSeeSkillJs } from "./skills/authoring.js";
import { getSkill as getSkillJs, listSkills as listSkillsJs } from "./skills/catalog.js";

/** What the skills catalog says about one skill, as far as departments read it. */
interface CatalogSkill {
  slug: string;
  name: string;
  description: string;
  visibility: string;
  discoverable: boolean;
  deleted: boolean;
  createdBy: string;
}
const getSkill = getSkillJs as (key: string) => CatalogSkill | null;
const listSkills = listSkillsJs as (options: { viewer?: string }) => CatalogSkill[];
const canSeeSkill = canSeeSkillJs as (skill: CatalogSkill, options: { userId?: string; isAdmin?: boolean; active?: boolean }) => boolean;

export type { DepartmentRole } from "./departments-store.ts";

/** One person of a department as the admin sees them. */
export interface DepartmentPerson {
  id: string;
  /** The user record's name, or the id when it has none (or there is no record any more). */
  name: string;
  /** Approved or an admin right now: only then does the department give them anything. */
  standing: boolean;
}

export interface Department {
  id: string;
  name: string;
  managers: DepartmentPerson[];
  members: DepartmentPerson[];
  /** Skills always active for the department's people (setDepartmentSkills). */
  activeSkills: string[];
  /** Skills available to the department's people, to switch on for themselves (never one of `activeSkills`). */
  availableSkills: string[];
  createdMs: number;
  updatedMs: number;
}

/** A department a person currently stands in, and as what. */
export interface DepartmentStanding {
  id: string;
  name: string;
  role: DepartmentRole;
}

/** Who made a change, for the audit row: `actor` as the admin audit names an admin, `source` the door. */
export interface DepartmentActor {
  actor: string;
  source: string;
  /** The chat user the admin account is linked to, when it is. */
  userId?: string;
}

export type DepartmentErrorCode = "invalid" | "duplicate" | "not-found" | "unknown-user" | "forbidden";

/** A refused change, in words a person can act on; `code` is what a door maps to its status. */
export class DepartmentError extends Error {
  code: DepartmentErrorCode;
  constructor(code: DepartmentErrorCode, message: string) {
    super(message);
    this.name = "DepartmentError";
    this.code = code;
  }
}

export const DEPARTMENT_NAME_MAX = 80;
export const DEPARTMENT_PEOPLE_MAX = 500;
// Longer than any account id a chat system hands out; a bound so one request cannot carry a giant string.
const USER_ID_MAX = 256;
const ID_SHAPE = /^dep-[0-9a-f]{12}$/;
// Control characters and line breaks would make a name render on several lines or hide in a log.
const FORBIDDEN_IN_NAME = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** Whether `id` has the shape of a department id (a door refuses anything else before a lookup). */
export function isDepartmentId(id: unknown): id is string {
  return typeof id === "string" && ID_SHAPE.test(id);
}

const newId = () => `dep-${randomBytes(6).toString("hex")}`;
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
const byName = (a: { name: string; id: string }, b: { name: string; id: string }) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id);
// Case-insensitive across scripts: SQLite's NOCASE index folds ASCII only, so the full check is here.
const nameKey = (name: string) => name.toLowerCase();
// The unique name index refused a write (another process stored the same name since the check).
const nameTaken = (error: unknown) => /UNIQUE constraint failed: departments\.name/.test(String((error as Error)?.message));

// ── Validation ──────────────────────────────────────────────────────────────────────────────────

/** A department name as it is stored: trimmed, 1–80 characters, no control characters. */
export function validDepartmentName(value: unknown): string {
  if (typeof value !== "string") throw new DepartmentError("invalid", "Give the department a name.");
  const name = value.normalize("NFC").trim();
  if (!name) throw new DepartmentError("invalid", "Give the department a name.");
  if ([...name].length > DEPARTMENT_NAME_MAX) throw new DepartmentError("invalid", `A department name is at most ${DEPARTMENT_NAME_MAX} characters.`);
  if (FORBIDDEN_IN_NAME.test(name)) throw new DepartmentError("invalid", "A department name cannot contain line breaks or control characters.");
  return name;
}

function assertNameFree(name: string, except = ""): void {
  const taken = readDepartments().find((row) => row.id !== except && nameKey(row.name) === nameKey(name));
  if (taken) throw new DepartmentError("duplicate", `There is already a department named “${taken.name}”.`);
}

function idList(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DepartmentError("invalid", `${label} must be a list of user ids.`);
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim() || item !== item.trim() || item.length > USER_ID_MAX) {
      throw new DepartmentError("invalid", `${label} must be a list of user ids.`);
    }
    ids.push(item);
  }
  return ids;
}

function existing(id: string): DepartmentRow {
  const row = isDepartmentId(id) ? readDepartment(id) : null;
  if (!row) throw new DepartmentError("not-found", "There is no such department. It may have been deleted; reload the page.");
  return row;
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────────

function shape(row: DepartmentRow, people: { userId: string; role: DepartmentRole }[], users: Record<string, any>): Department {
  const person = (id: string): DepartmentPerson => ({ id, name: String(users[id]?.name || id), standing: Boolean(users[id]?.approved || users[id]?.isAdmin) });
  const of = (role: DepartmentRole) => people.filter((entry) => entry.role === role).map((entry) => person(entry.userId)).sort(byName);
  const levels = levelsOf(row.data);
  return {
    id: row.id,
    name: row.name,
    managers: of("manager"),
    members: of("member"),
    activeSkills: levels.active,
    availableSkills: levels.available,
    createdMs: row.createdMs,
    updatedMs: row.updatedMs,
  };
}

/** Every department with its managers and members (each by name), by department name. */
export async function listDepartments(): Promise<Department[]> {
  const users = (await getUsers()) as Record<string, any>;
  const people = new Map<string, { userId: string; role: DepartmentRole }[]>();
  for (const row of readDepartmentMembers()) {
    const list = people.get(row.departmentId) ?? [];
    list.push({ userId: row.userId, role: row.role });
    people.set(row.departmentId, list);
  }
  return readDepartments().map((row) => shape(row, people.get(row.id) ?? [], users));
}

/** One department, or null. */
export async function getDepartment(id: string): Promise<Department | null> {
  const row = isDepartmentId(id) ? readDepartment(id) : null;
  if (!row) return null;
  const users = (await getUsers()) as Record<string, any>;
  return shape(row, readDepartmentMembers(row.id), users);
}

// ── The admin's writes ──────────────────────────────────────────────────────────────────────────

async function audit(event: string, by: DepartmentActor, fields: Record<string, unknown>): Promise<void> {
  await logEvent(event, { ...fields, actor: by.actor, author: by.actor, ...(by.userId ? { userId: by.userId } : {}), source: by.source });
}

function changed(id: string): void {
  emitConfigChange("department", { departmentId: id });
}

/** Add a department with no people. */
export async function createDepartment(input: { name: unknown }, by: DepartmentActor): Promise<Department> {
  const name = validDepartmentName(input?.name);
  // The check and the write run in one tick, so no other write in this process can come between.
  assertNameFree(name);
  const id = newId();
  try {
    insertDepartment({ id, name, data: {} });
  } catch (error) {
    // The unique index: another process wrote the same name since the check.
    if (nameTaken(error)) throw new DepartmentError("duplicate", `There is already a department named “${name}”.`);
    throw error;
  }
  await audit("department_created", by, { department: id, name });
  changed(id);
  return (await getDepartment(id))!;
}

/** Give a department another name. The same name again changes nothing. */
export async function renameDepartment(id: string, value: unknown, by: DepartmentActor): Promise<Department> {
  const row = existing(id);
  const name = validDepartmentName(value);
  if (name !== row.name) {
    assertNameFree(name, row.id);
    try {
      if (!renameDepartmentRow(row.id, name)) throw new DepartmentError("not-found", "There is no such department. It may have been deleted; reload the page.");
    } catch (error) {
      if (nameTaken(error)) throw new DepartmentError("duplicate", `There is already a department named “${name}”.`);
      throw error;
    }
    await audit("department_renamed", by, { department: row.id, name, from: row.name });
    changed(row.id);
  }
  return (await getDepartment(row.id))!;
}

/** Delete a department and its people's places in it. The people themselves are untouched. */
export async function deleteDepartment(id: string, by: DepartmentActor): Promise<{ id: string; name: string }> {
  const row = existing(id);
  const people = readDepartmentMembers(row.id);
  if (!deleteDepartmentRow(row.id)) throw new DepartmentError("not-found", "There is no such department. It may have been deleted; reload the page.");
  await audit("department_deleted", by, {
    department: row.id, name: row.name,
    managers: people.filter((entry) => entry.role === "manager").length,
    members: people.filter((entry) => entry.role === "member").length,
  });
  changed(row.id);
  return { id: row.id, name: row.name };
}

/**
 * Make a department's managers and members exactly these lists. An id in both lists is a manager.
 * A person newly added must be a user who is approved or an admin right now; someone already in
 * the department may stay while they are not (they simply have no standing until approved again),
 * so a person losing approval never blocks the next edit of their department.
 */
export async function setDepartmentPeople(id: string, input: { managers?: unknown; members?: unknown }, by: DepartmentActor): Promise<Department> {
  const managers = idList(input?.managers, "Managers");
  const members = idList(input?.members, "Members");
  const row = existing(id);
  const wanted = new Map<string, DepartmentRole>();
  for (const userId of members) wanted.set(userId, "member");
  for (const userId of managers) wanted.set(userId, "manager");
  if (wanted.size > DEPARTMENT_PEOPLE_MAX) throw new DepartmentError("invalid", `A department has at most ${DEPARTMENT_PEOPLE_MAX} people.`);

  // Read, check and write in one tick: what is checked is what is stored.
  const before = new Map(readDepartmentMembers(row.id).map((entry) => [entry.userId, entry.role] as const));
  const refused = [...wanted.keys()].filter((userId) => !before.has(userId) && !userRolesNow(userId).isApproved);
  if (refused.length) {
    throw new DepartmentError("unknown-user", `Only approved users and admins can be added to a department. Not approved or unknown: ${refused.join(", ")}.`);
  }
  const diff = (role: DepartmentRole) => ({
    added: [...wanted].filter(([userId, next]) => next === role && before.get(userId) !== role).map(([userId]) => userId),
    removed: [...before].filter(([userId, was]) => was === role && wanted.get(userId) !== role).map(([userId]) => userId),
  });
  const manager = diff("manager");
  const member = diff("member");
  if (manager.added.length || manager.removed.length || member.added.length || member.removed.length) {
    const people = [...wanted].map(([userId, role]) => ({ userId, role }));
    if (!replaceDepartmentMembers(row.id, people)) throw new DepartmentError("not-found", "There is no such department. It may have been deleted; reload the page.");
    await audit("department_people_changed", by, {
      department: row.id, name: row.name,
      managersAdded: manager.added, managersRemoved: manager.removed,
      membersAdded: member.added, membersRemoved: member.removed,
    });
    changed(row.id);
  }
  return (await getDepartment(row.id))!;
}

// ── Standing ────────────────────────────────────────────────────────────────────────────────────

// The departments the given accounts of one person stand in, strongest role per department. The
// caller has already resolved the accounts; this reads the user records and the rows in one tick.
function standingOf(accounts: readonly string[], asked: string): DepartmentStanding[] {
  if (!userRolesNow(asked).isApproved) return [];
  // Every linked account is approved by construction (activityIdentityIds checks it), asked again
  // here so a link and an approval change at the same moment cannot widen anything.
  const live = accounts.filter((account) => account === asked || userRolesNow(account).isApproved);
  const roles = new Map<string, DepartmentRole>();
  for (const row of readMembershipsOf(live)) {
    if (row.role === "manager" || !roles.has(row.departmentId)) roles.set(row.departmentId, row.role);
  }
  if (!roles.size) return [];
  return readDepartments()
    .filter((row) => roles.has(row.id))
    .map((row) => ({ id: row.id, name: row.name, role: roles.get(row.id)! }));
}

async function accountsOf(userId: string): Promise<string[]> {
  return (await personIdentities(userId)).map((identity) => identity.userId);
}

/**
 * The departments this person stands in right now, by department name, as manager or member:
 * named under this account or under one of its linked accounts, and only while this account is
 * approved or an admin. Empty otherwise.
 */
export async function departmentsOf(userId: string): Promise<DepartmentStanding[]> {
  if (typeof userId !== "string" || !userId) return [];
  const accounts = await accountsOf(userId);
  return standingOf(accounts, userId);
}

/** The departments this person manages right now (departmentsOf, role `manager`). */
export async function managedDepartments(userId: string): Promise<DepartmentStanding[]> {
  return (await departmentsOf(userId)).filter((entry) => entry.role === "manager");
}

/**
 * The first department, by name, that `managerId`'s person manages right now and `memberId`'s
 * person is in right now (as a manager or a member), or null. Both must be approved or an admin
 * at this moment, and two accounts of the same person never give each other authority.
 */
export async function departmentAuthority(managerId: string, memberId: string): Promise<{ id: string; name: string } | null> {
  if (typeof managerId !== "string" || typeof memberId !== "string" || !managerId || !memberId) return null;
  const [managerAccounts, memberAccounts] = await Promise.all([accountsOf(managerId), accountsOf(memberId)]);
  if (managerAccounts.includes(memberId) || memberAccounts.some((account) => managerAccounts.includes(account))) return null;
  // Both standings in one tick, after every await.
  const managed = standingOf(managerAccounts, managerId).filter((entry) => entry.role === "manager");
  if (!managed.length) return null;
  const memberIn = new Set(standingOf(memberAccounts, memberId).map((entry) => entry.id));
  const found = managed.find((entry) => memberIn.has(entry.id));
  return found ? { id: found.id, name: found.name } : null;
}

// ── Skills ──────────────────────────────────────────────────────────────────────────────────────

/** Where one skill stands in one department. */
export type DepartmentSkillLevel = "off" | "available" | "active";

/** At most this many skills in each of a department's two lists. */
export const DEPARTMENT_SKILLS_MAX = 200;
const SKILL_KEY_MAX = 160;

/** Who changes a department's skills, for the authority check and the audit row. */
export interface DepartmentSkillsActor extends DepartmentActor {
  /**
   * The door proved an organization admin's dashboard session for this very request (the admin
   * REST routes). Every other door names the person in `userId`, whose standing is read live.
   */
  adminSession?: boolean;
  /** The door, as `via` on the audit row (e.g. `activity_skills`, `gateway-mcp`). */
  via?: string;
}

const lowerSet = (names: readonly string[]) => new Set(names.map((name) => name.toLowerCase()));
const levelsOf = (data: Record<string, unknown>) => {
  const active = sanitizeSkillGrantNames(strings(data.activeSkills)) as string[];
  const activeKeys = lowerSet(active);
  // A skill in both lists is active; it is stored once, in `activeSkills`.
  const available = (sanitizeSkillGrantNames(strings(data.availableSkills)) as string[]).filter((name) => !activeKeys.has(name.toLowerCase()));
  return { active, available };
};

function skillList(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > DEPARTMENT_SKILLS_MAX
    || !value.every((item) => typeof item === "string" && item.trim() && item.length <= SKILL_KEY_MAX)) {
    throw new DepartmentError("invalid", `${label} must be a list of at most ${DEPARTMENT_SKILLS_MAX} skill names.`);
  }
  return sanitizeSkillGrantNames(value) as string[];
}

/**
 * Whether `by` may choose department `id`'s skills right now, read live: an admin dashboard
 * session, an organization admin, or a person who currently manages the department (under this
 * account or a linked one). → `{ admin }` when allowed, null when not.
 */
export async function departmentSkillsAuthority(id: string, by: DepartmentSkillsActor): Promise<{ admin: boolean } | null> {
  if (by?.adminSession === true) return { admin: true };
  const userId = typeof by?.userId === "string" ? by.userId : "";
  if (!userId) return null;
  const managed = (await managedDepartments(userId)).some((entry) => entry.id === id);
  // The rank is read after every await, in the same tick as the caller's write.
  const admin = userRolesNow(userId).isAdmin === true;
  return admin || managed ? { admin } : null;
}

/**
 * Whether `skill` may be newly chosen for a department by someone with this rank. A catalog skill
 * that is enabled and nobody's personal skill; a non-admin chooses as a conversation's member
 * picks its skills (skills/channel-picker.js): what they can see — a discoverable skill — and
 * nothing hidden from them, even one another of their departments makes available.
 */
function choosable(skill: CatalogSkill | null, { admin, userId }: { admin: boolean; userId: string }): boolean {
  if (!skill || skill.deleted || skill.visibility === "personal") return false;
  return admin || canSeeSkill(skill, { userId, isAdmin: false, active: false });
}

/**
 * Make one department's skills exactly these lists: `active` always active for its people,
 * `available` theirs to switch on (a name in both lists is active). The one write every door
 * calls (the admin page, the Activity page, the agent tool). The authority is checked here, live,
 * right before the write: a current manager of this department or an organization admin
 * (departmentSkillsAuthority). Only a skill NEW to the department is checked against the catalog
 * (`choosable`); one already in either list may move between the levels or go, whatever has
 * happened to it since, so a deleted skill never blocks the next edit.
 */
export async function setDepartmentSkills(id: string, input: { active?: unknown; available?: unknown }, by: DepartmentSkillsActor): Promise<Department> {
  // Authority first, before the input and before existence: someone who may not choose this
  // department's skills gets the same answer for a real department and an unknown id; an
  // organization admin learns it is gone (existing, below).
  const authority = await departmentSkillsAuthority(id, by);
  if (!authority) throw new DepartmentError("forbidden", "Only this department's managers or an organization admin can choose its skills.");
  const wantedActive = skillList(input?.active, "Always active skills");
  const wantedAvailable = skillList(input?.available, "Available skills");

  // From here to the write: one tick, so what is checked is what is stored.
  const row = existing(id);
  const before = levelsOf(row.data);
  const had = lowerSet([...before.active, ...before.available]);
  const viewer = { admin: authority.admin, userId: typeof by.userId === "string" ? by.userId : "" };
  const canonical = (name: string): string => {
    if (had.has(name.toLowerCase())) return [...before.active, ...before.available].find((stored) => stored.toLowerCase() === name.toLowerCase()) ?? name;
    const skill = getSkill(name);
    if (!skill || !choosable(skill, viewer)) {
      throw new DepartmentError("invalid", skill && !skill.deleted && skill.visibility === "personal"
        ? `“${name}” is a personal skill and cannot be given to a department. Its author can make it an organization skill first.`
        : `“${name}” is not a catalog skill you can choose for a department.`);
    }
    return skill.slug;
  };
  const active = [...new Map(wantedActive.map(canonical).map((name) => [name.toLowerCase(), name])).values()];
  const activeKeys = lowerSet(active);
  const available = [...new Map(wantedAvailable.map(canonical).filter((name) => !activeKeys.has(name.toLowerCase())).map((name) => [name.toLowerCase(), name])).values()];
  const delta = (next: string[], prev: string[]) => ({
    added: next.filter((name) => !lowerSet(prev).has(name.toLowerCase())),
    removed: prev.filter((name) => !lowerSet(next).has(name.toLowerCase())),
  });
  const activeDelta = delta(active, before.active);
  const availableDelta = delta(available, before.available);
  if (activeDelta.added.length || activeDelta.removed.length || availableDelta.added.length || availableDelta.removed.length) {
    if (!writeDepartmentData(row.id, { ...row.data, activeSkills: active, availableSkills: available })) {
      throw new DepartmentError("not-found", "There is no such department. It may have been deleted; reload the page.");
    }
    await audit("department_skills_changed", by, {
      department: row.id, name: row.name,
      activeAdded: activeDelta.added, activeRemoved: activeDelta.removed,
      availableAdded: availableDelta.added, availableRemoved: availableDelta.removed,
      ...(by.via ? { via: by.via } : {}),
    });
    changed(row.id);
  }
  return (await getDepartment(row.id))!;
}

/** One department a skill comes from. */
export interface DepartmentSkillSource { id: string; name: string }
/** One skill a person's departments give them, with every department that gives it (by name). */
export interface DepartmentSkillGrant { name: string; departments: DepartmentSkillSource[] }
/** What a person's departments give them right now. */
export interface DepartmentSkillsOfPerson {
  /** Always active in every run they start (a skill active in one department and available in another is active). */
  active: DepartmentSkillGrant[];
  /** Theirs to switch on for themselves, even when the organization does not list the skill for everyone. */
  available: DepartmentSkillGrant[];
}

const NO_DEPARTMENT_SKILLS = (): DepartmentSkillsOfPerson => ({ active: [], available: [] });

/**
 * The skills `userId`'s departments give them right now (departmentsOf: this account and its linked
 * accounts, only while approved or an admin). Read live on every call; empty for anyone else.
 *
 * On every turn's path and every skill tool call, so a person no department with skills names is
 * answered by one statement (departments-store.ts mayHaveDepartmentSkills) before the full standing
 * read. A failure to read is logged and answered with NO department skills, never thrown: a turn of
 * someone in no department must not fail because this table cannot be read, and for someone in one
 * it fails closed — their department skills are missing for that turn (and a grant they made through
 * a department's availability lapses with them, access-grants.js lapsedDepartmentGrants), never
 * widened or someone else's.
 */
export async function departmentSkillsOf(userId: string): Promise<DepartmentSkillsOfPerson> {
  try {
    if (typeof userId !== "string" || !userId || !mayHaveDepartmentSkills(userId)) return NO_DEPARTMENT_SKILLS();
    return await readDepartmentSkillsOf(userId);
  } catch (error) {
    console.warn(`[departments] could not read the department skills of ${userId}; this turn runs without them: ${(error as Error)?.message || error}`);
    return NO_DEPARTMENT_SKILLS();
  }
}

async function readDepartmentSkillsOf(userId: string): Promise<DepartmentSkillsOfPerson> {
  const standing = await departmentsOf(userId);
  if (!standing.length) return NO_DEPARTMENT_SKILLS();
  const ids = new Set(standing.map((entry) => entry.id));
  const active = new Map<string, DepartmentSkillGrant>();
  const available = new Map<string, DepartmentSkillGrant>();
  const add = (into: Map<string, DepartmentSkillGrant>, name: string, row: DepartmentRow) => {
    const key = name.toLowerCase();
    const grant = into.get(key) ?? { name, departments: [] };
    grant.departments.push({ id: row.id, name: row.name });
    into.set(key, grant);
  };
  // readDepartments is by name, so every list of departments below is too.
  for (const row of readDepartments().filter((entry) => ids.has(entry.id))) {
    const levels = levelsOf(row.data);
    for (const name of levels.active) add(active, name, row);
    for (const name of levels.available) add(available, name, row);
  }
  for (const key of active.keys()) available.delete(key);
  return { active: [...active.values()], available: [...available.values()] };
}

/** One skill row of a department's skills editor. */
export interface DepartmentSkillRow {
  key: string;
  name: string;
  description: string;
  level: DepartmentSkillLevel;
  /** Chosen for the department but no longer a catalog skill it can load (deleted, personal or gone): it can only be switched off. */
  unavailable: boolean;
}

/**
 * The rows of one department's skills editor for someone who may choose them (the caller checked
 * that with departmentSkillsAuthority): every catalog skill they could choose now, and every skill
 * the department already has whatever has happened to it since. By level (active, available,
 * off), then name.
 */
export function departmentSkillRows(department: Pick<Department, "activeSkills" | "availableSkills">, viewer: { admin: boolean; userId?: string }): DepartmentSkillRow[] {
  const levels = levelsOf({ activeSkills: department.activeSkills, availableSkills: department.availableSkills });
  const levelOf = new Map<string, DepartmentSkillLevel>([
    ...levels.available.map((name) => [name.toLowerCase(), "available"] as const),
    ...levels.active.map((name) => [name.toLowerCase(), "active"] as const),
  ]);
  const options = { admin: viewer.admin, userId: viewer.userId || "" };
  const rows = new Map<string, DepartmentSkillRow>();
  for (const skill of listSkills({ viewer: viewer.admin ? "*" : options.userId })) {
    if (!choosable(skill, options) && !levelOf.has(skill.slug.toLowerCase())) continue;
    const loadable = !skill.deleted && skill.visibility !== "personal";
    rows.set(skill.slug.toLowerCase(), { key: skill.slug, name: skill.name || skill.slug, description: String(skill.description || "").slice(0, 600), level: levelOf.get(skill.slug.toLowerCase()) ?? "off", unavailable: !loadable });
  }
  for (const [key, level] of levelOf) {
    if (rows.has(key)) continue;
    const name = [...levels.active, ...levels.available].find((stored) => stored.toLowerCase() === key) ?? key;
    const skill = getSkill(name);
    const loadable = Boolean(skill && !skill.deleted && skill.visibility !== "personal");
    rows.set(key, { key: skill?.slug || name, name: skill?.name || name, description: String(skill?.description || "").slice(0, 600), level, unavailable: !loadable });
  }
  const order: Record<DepartmentSkillLevel, number> = { active: 0, available: 1, off: 2 };
  return [...rows.values()].sort((a, b) => order[a.level] - order[b.level] || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}
