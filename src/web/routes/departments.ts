// Admin API for Admin → Departments: the organization's named groups of people, each person a
// manager or a member. Mounted by ./admin.js inside the admin router, so the admin session, the
// Origin guard and the X-CG-Request check already passed for every request; a signed-out caller
// gets the admin stack's 401 and a session that may not manage the gateway its 403.
//
//   GET    /api/departments                                 every department with its people
//   POST   /api/departments            { name }             add one (201)
//   PATCH  /api/departments/:id        { name }             rename it
//   DELETE /api/departments/:id                             delete it (its people stay users)
//   PUT    /api/departments/:id/people { managers, members } replace both lists
//   PUT    /api/departments/:id/skills { active, available } replace its skills (always active / available)
//
// The list carries `skillOptions`: every catalog skill a department can be given (enabled and
// nobody's personal skill), for the drawer's skills editor; an admin may choose any of them.
//
// A door to src/gateway/departments.ts, never a second implementation: every rule (names, who may
// be added, the size bound) and the audit rows are the logic's. A refusal answers the logic's own
// sentence with its code: 400 `invalid` / `unknown-user`, 403 `forbidden`, 404 `not-found`, 409 `duplicate`.
import { Router, type Request, type Response, type NextFunction } from "express";
import type { DepartmentChange, DepartmentDeleted, DepartmentRefusal, DepartmentSkillOption, DepartmentsList } from "../../../ui/contracts/departments.ts";
import {
  createDepartment, type DepartmentActor, DepartmentError, deleteDepartment, departmentSkillRows, listDepartments, renameDepartment, setDepartmentPeople,
  setDepartmentSkills,
} from "../../gateway/departments.ts";
import { adminSession } from "../auth.js";
import { adminActorOf } from "../admin-runtime-door.ts";

const STATUS: Record<DepartmentError["code"], number> = { invalid: 400, "unknown-user": 400, forbidden: 403, "not-found": 404, duplicate: 409 };

// Every catalog skill an admin may give a department (departments.ts departmentSkillRows with no
// department: what is choosable, nothing chosen yet).
const skillOptions = (): DepartmentSkillOption[] => departmentSkillRows({ activeSkills: [], availableSkills: [] }, { admin: true })
  .map((row) => ({ key: row.key, name: row.name, description: row.description }));

// Who acted, as the other admin routes name an admin: `admin:<account>`, and the chat user the
// account is linked to, when it is.
function whoActs(req: Request): DepartmentActor {
  const account = (adminSession(req) as { account?: { userId?: string | null } } | null)?.account;
  return { actor: adminActorOf(req), source: "admin-ui", ...(account?.userId ? { userId: account.userId } : {}) };
}

const body = (req: Request): Record<string, unknown> => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {});

export function createDepartmentsRouter() {
  const router = Router();
  router.use("/departments", (_req: Request, res: Response, next: NextFunction) => { res.set("Cache-Control", "no-store"); next(); });
  const fail = (res: Response, next: NextFunction, error: unknown) => {
    if (error instanceof DepartmentError) {
      const refusal: DepartmentRefusal = { ok: false, error: error.message, code: error.code };
      return void res.status(STATUS[error.code]).json(refusal);
    }
    next(error);
  };

  router.get("/departments", async (_req, res, next) => {
    try {
      const answer: DepartmentsList = { ok: true, departments: await listDepartments(), skillOptions: skillOptions() };
      res.json(answer);
    } catch (error) { fail(res, next, error); }
  });

  router.post("/departments", async (req, res, next) => {
    try {
      const answer: DepartmentChange = { ok: true, department: await createDepartment({ name: body(req).name }, whoActs(req)) };
      res.status(201).json(answer);
    } catch (error) { fail(res, next, error); }
  });

  router.patch("/departments/:id", async (req, res, next) => {
    try {
      const answer: DepartmentChange = { ok: true, department: await renameDepartment(req.params.id, body(req).name, whoActs(req)) };
      res.json(answer);
    } catch (error) { fail(res, next, error); }
  });

  router.delete("/departments/:id", async (req, res, next) => {
    try {
      const answer: DepartmentDeleted = { ok: true, deleted: await deleteDepartment(req.params.id, whoActs(req)) };
      res.json(answer);
    } catch (error) { fail(res, next, error); }
  });

  router.put("/departments/:id/people", async (req, res, next) => {
    try {
      const { managers, members } = body(req);
      const answer: DepartmentChange = { ok: true, department: await setDepartmentPeople(req.params.id, { managers, members }, whoActs(req)) };
      res.json(answer);
    } catch (error) { fail(res, next, error); }
  });

  // The admin session is the authority here (the admin stack proved it for this request); the
  // logic still audits who acted and refuses what cannot be stored.
  router.put("/departments/:id/skills", async (req, res, next) => {
    try {
      const { active, available } = body(req);
      const answer: DepartmentChange = { ok: true, department: await setDepartmentSkills(req.params.id, { active, available }, { ...whoActs(req), adminSession: true, via: "admin-ui" }) };
      res.json(answer);
    } catch (error) { fail(res, next, error); }
  });

  return router;
}
