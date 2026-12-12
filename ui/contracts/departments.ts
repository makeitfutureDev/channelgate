// What Admin → Departments reads and writes (type-only): the organization's departments, each with
// its managers and members (src/web/routes/departments.ts over src/gateway/departments.ts).
//
//   GET    /api/departments                                 DepartmentsList
//   POST   /api/departments            { name }             DepartmentChange (201)
//   PATCH  /api/departments/:id        { name }             DepartmentChange
//   DELETE /api/departments/:id                             DepartmentDeleted
//   PUT    /api/departments/:id/people { managers, members } DepartmentChange
//   PUT    /api/departments/:id/skills { active, available } DepartmentChange
//
// A refusal is a DepartmentRefusal: 400 `invalid` (a name or a list that cannot be stored, or a skill
// that cannot be given to a department), 403 `forbidden` (not a manager of it or an admin), 404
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
  /** Skill names always active for the department's people, in every run they start. */
  activeSkills: string[];
  /** Skill names available to the department's people, to switch on for themselves (never one of `activeSkills`). */
  availableSkills: string[];
  createdMs: number;
  updatedMs: number;
}

/** A catalog skill a department can be given. */
export interface DepartmentSkillOption {
  /** The skill's slug, as the department's lists store it. */
  key: string;
  name: string;
  description: string;
}

export interface DepartmentsList {
  ok?: boolean;
  /** By department name. */
  departments: Department[];
  /** Every catalog skill an admin can give a department (enabled, nobody's personal skill). */
  skillOptions?: DepartmentSkillOption[];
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

export type DepartmentRefusalCode = "invalid" | "duplicate" | "not-found" | "unknown-user" | "forbidden";

/** Where one skill stands in one department. */
export type DepartmentSkillLevel = "off" | "available" | "active";

/** One row of a department's skills editor on the Activity page. */
export interface DepartmentSkillRow {
  key: string;
  name: string;
  description: string;
  level: DepartmentSkillLevel;
  /** Chosen for the department but no longer a skill it can load: it can only be switched off. */
  unavailable: boolean;
}

/**
 * Activity → Settings → Skills, for a department's manager (src/web/activity-departments.ts):
 *
 *   GET  /activity/<session>/api/departments                 DepartmentsManaged
 *   GET  /activity/<session>/api/departments/:id/skills      DepartmentSkillsView
 *   POST /activity/<session>/api/departments/:id/skills { active, available }  DepartmentSkillsSaved
 */
export interface DepartmentsManaged {
  /** The departments the signed-in person manages right now, by name ([] for anyone else). */
  departments: { id: string; name: string }[];
}

export interface DepartmentSkillsView {
  department: { id: string; name: string };
  /** Every skill the person can choose for it, and every skill it already has. */
  skills: DepartmentSkillRow[];
}

export interface DepartmentSkillsSaved {
  department: { id: string; name: string };
  notice: string;
}

export interface DepartmentRefusal {
  ok: false;
  error: string;
  code: DepartmentRefusalCode;
}
