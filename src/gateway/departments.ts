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
import { randomBytes } from "node:crypto";
import { emitConfigChange } from "../config/change-events.js";
import { getUsers, userRolesNow } from "../config/store.js";
import { logEvent } from "../util/logger.js";
import {
  deleteDepartmentRow, type DepartmentRole, type DepartmentRow, insertDepartment, readDepartment, readDepartmentMembers,
  readDepartments, readMembershipsOf, renameDepartmentRow, replaceDepartmentMembers,
} from "./departments-store.ts";
import { personIdentities } from "./person-identities.ts";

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
  /** Skills always active for the department's people (written by a later release; [] until then). */
  activeSkills: string[];
  /** Skills available to the department's people. */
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

export type DepartmentErrorCode = "invalid" | "duplicate" | "not-found" | "unknown-user";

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
  return {
    id: row.id,
    name: row.name,
    managers: of("manager"),
    members: of("member"),
    activeSkills: strings(row.data.activeSkills),
    availableSkills: strings(row.data.availableSkills),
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
