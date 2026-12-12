// What Admin → Departments reads and writes (type-only): the organization's departments, each with
// its managers and members (src/web/routes/departments.ts over src/gateway/departments.ts).
//
//   GET    /api/departments                                 DepartmentsList
//   POST   /api/departments            { name }             DepartmentChange (201)
//   PATCH  /api/departments/:id        { name }             DepartmentChange
//   DELETE /api/departments/:id                             DepartmentDeleted
//   PUT    /api/departments/:id/people { managers, members } DepartmentChange
//
// A refusal is a DepartmentRefusal: 400 `invalid` (a name or a list that cannot be stored), 404
// `not-found`, 409 `duplicate` (the name is taken), 400 `unknown-user` (a person newly added who is
// not an approved user or an admin). People are named by user id and the name their user record
// carries; no answer carries anything secret. Every field the page shows is checked again in
// ui/admin-pages/departments/model.ts, so an older or partial answer renders rather than breaks.

/** One person of a department. */
export interface DepartmentPerson {
  /** The user id, on whichever chat system the account is. */
  id: string;
  /** The user record's name, or the id when it has none. */
  name: string;
  /** Approved or an admin right now: only then does the department give them anything. */
  standing: boolean;
}

export interface Department {
  id: string;
  name: string;
  managers: DepartmentPerson[];
  members: DepartmentPerson[];
  /** Skill names always active for the department's people (read-only on this page for now). */
  activeSkills: string[];
  /** Skill names available to the department's people (read-only on this page for now). */
  availableSkills: string[];
  createdMs: number;
  updatedMs: number;
}

export interface DepartmentsList {
  ok?: boolean;
  /** By department name. */
  departments: Department[];
}

/** After a create, a rename or a change of people: the department as stored now. */
export interface DepartmentChange {
  ok?: boolean;
  department: Department;
}

export interface DepartmentDeleted {
  ok?: boolean;
  deleted: { id: string; name: string };
}

export type DepartmentRefusalCode = "invalid" | "duplicate" | "not-found" | "unknown-user";

export interface DepartmentRefusal {
  ok: false;
  error: string;
  code: DepartmentRefusalCode;
}
