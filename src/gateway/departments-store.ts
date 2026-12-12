// Row access for `departments` and `department_members` (migration 76): the named groups of people
// an organization admin defines, and who is a manager or a member of each. Read and written by
// ./departments.ts only, which owns every rule (names, who may be added, standing); this module
// only stores and reads rows. Ids and names only: nothing secret is ever stored here.
//
// Every function is synchronous on purpose: the logic checks a name or a person and writes in the
// same tick, with nothing that yields in between.
import { getDb } from "../db/index.js";

export type DepartmentRole = "manager" | "member";

export interface DepartmentRow {
  id: string;
  name: string;
  /** The department's own fields beyond its name: `activeSkills` and `availableSkills`, as stored. */
  data: Record<string, unknown>;
  createdMs: number;
  updatedMs: number;
}

export interface DepartmentMemberRow {
  departmentId: string;
  userId: string;
  role: DepartmentRole;
  addedMs: number;
}

type RawDepartment = { id: string; name: string; data: string; created_ms: number; updated_ms: number };
type RawMember = { department_id: string; user_id: string; role: string; added_ms: number };

function parseData(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

const department = (row: RawDepartment): DepartmentRow => ({
  id: row.id, name: row.name, data: parseData(row.data), createdMs: Number(row.created_ms), updatedMs: Number(row.updated_ms),
});
// The CHECK constraint holds the role to the two values; anything else would be a hand edit, read as the lesser one.
const member = (row: RawMember): DepartmentMemberRow => ({
  departmentId: row.department_id, userId: row.user_id, role: row.role === "manager" ? "manager" : "member", addedMs: Number(row.added_ms),
});

/** Every department, by name (case-insensitively), then id. */
export function readDepartments(): DepartmentRow[] {
  const rows = getDb().prepare("SELECT id, name, data, created_ms, updated_ms FROM departments ORDER BY name COLLATE NOCASE, id").all() as RawDepartment[];
  return rows.map(department);
}

/** One department, or null. */
export function readDepartment(id: string): DepartmentRow | null {
  const row = getDb().prepare("SELECT id, name, data, created_ms, updated_ms FROM departments WHERE id = ?").get(id) as RawDepartment | undefined;
  return row ? department(row) : null;
}

/** The people of one department, or of every department when no id is given, in the order they were added. */
export function readDepartmentMembers(departmentId?: string): DepartmentMemberRow[] {
  const db = getDb();
  const rows = (departmentId === undefined
    ? db.prepare("SELECT department_id, user_id, role, added_ms FROM department_members ORDER BY added_ms, user_id").all()
    : db.prepare("SELECT department_id, user_id, role, added_ms FROM department_members WHERE department_id = ? ORDER BY added_ms, user_id").all(departmentId)) as RawMember[];
  return rows.map(member);
}

/** The rows that name any of these accounts, in any department. */
export function readMembershipsOf(userIds: readonly string[]): DepartmentMemberRow[] {
  const ids = [...new Set(userIds.filter((id) => typeof id === "string" && id))];
  if (!ids.length) return [];
  const rows = getDb().prepare(`SELECT department_id, user_id, role, added_ms FROM department_members
    WHERE user_id IN (${ids.map(() => "?").join(", ")}) ORDER BY department_id, user_id`).all(...ids) as RawMember[];
  return rows.map(member);
}

/**
 * A cheap first answer to "can this person's departments give them any skill?", asked before the
 * full standing read (which parses every user record twice): false when no department that has a
 * skill names this account, an account it links, the account that links it, or another account
 * that one links. One statement: the member rows through `idx_department_members_user`, and the
 * link lists read inside SQLite. It may say true where the full read says no (an unapproved
 * account, a link that no longer passes its checks), never false where the full read says yes.
 */
export function mayHaveDepartmentSkills(userId: string): boolean {
  if (typeof userId !== "string" || !userId) return false;
  const row = getDb().prepare(`
    WITH owners(id, data) AS (
      SELECT user_id, data FROM users
      WHERE json_valid(data) AND json_type(data, '$.activityIdentities') = 'array'
        AND (user_id = ?1 OR EXISTS (SELECT 1 FROM json_each(users.data, '$.activityIdentities') WHERE value = ?1))
    ),
    accounts(id) AS (
      SELECT ?1 UNION SELECT id FROM owners
      UNION SELECT linked.value FROM owners, json_each(owners.data, '$.activityIdentities') AS linked
    )
    SELECT 1 AS found FROM department_members AS m JOIN departments AS d ON d.id = m.department_id
    WHERE m.user_id IN (SELECT id FROM accounts) AND json_valid(d.data)
      AND (json_array_length(d.data, '$.activeSkills') > 0 OR json_array_length(d.data, '$.availableSkills') > 0)
    LIMIT 1`).get(userId) as { found?: number } | undefined;
  return Boolean(row?.found);
}

/** Add a department. The unique name index refuses a name that differs from a stored one only in ASCII case. */
export function insertDepartment(row: { id: string; name: string; data?: Record<string, unknown> }, now = Date.now()): void {
  getDb().prepare("INSERT INTO departments(id, name, data, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?)")
    .run(row.id, row.name, JSON.stringify(row.data ?? {}), now, now);
}

/** Rename one department. False when there is no such department. */
export function renameDepartmentRow(id: string, name: string, now = Date.now()): boolean {
  return Number(getDb().prepare("UPDATE departments SET name = ?, updated_ms = ? WHERE id = ?").run(name, now, id).changes) > 0;
}

/**
 * Replace one department's `data` blob (its skills). The caller read the row, decided and hands
 * over the whole blob in the same tick. False when there is no such department.
 */
export function writeDepartmentData(id: string, data: Record<string, unknown>, now = Date.now()): boolean {
  return Number(getDb().prepare("UPDATE departments SET data = ?, updated_ms = ? WHERE id = ?").run(JSON.stringify(data ?? {}), now, id).changes) > 0;
}

/** Delete one department; its people's rows go with it (ON DELETE CASCADE). False when there was none. */
export function deleteDepartmentRow(id: string): boolean {
  return Number(getDb().prepare("DELETE FROM departments WHERE id = ?").run(id).changes) > 0;
}

/**
 * Make one department's people exactly `people`, in one transaction: rows for accounts not named
 * go, a named account keeps the time it was first added (its role may change), a new one is added
 * now. False, with nothing written, when the department does not exist.
 */
export function replaceDepartmentMembers(departmentId: string, people: readonly { userId: string; role: DepartmentRole }[], now = Date.now()): boolean {
  const db = getDb();
  const exists = db.prepare("SELECT 1 FROM departments WHERE id = ?");
  const current = db.prepare("SELECT user_id FROM department_members WHERE department_id = ?");
  const remove = db.prepare("DELETE FROM department_members WHERE department_id = ? AND user_id = ?");
  const upsert = db.prepare(`INSERT INTO department_members(department_id, user_id, role, added_ms) VALUES (?, ?, ?, ?)
    ON CONFLICT(department_id, user_id) DO UPDATE SET role = excluded.role`);
  const touch = db.prepare("UPDATE departments SET updated_ms = ? WHERE id = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!exists.get(departmentId)) {
      db.exec("ROLLBACK");
      return false;
    }
    const keep = new Set(people.map((person) => person.userId));
    for (const row of current.all(departmentId) as { user_id: string }[]) if (!keep.has(row.user_id)) remove.run(departmentId, row.user_id);
    for (const person of people) upsert.run(departmentId, person.userId, person.role, now);
    touch.run(now, departmentId);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    throw error;
  }
}
