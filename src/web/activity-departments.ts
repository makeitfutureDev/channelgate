// The Activity page's door to the skills of the departments a person manages (Activity → Settings
// → Skills). Mounted by activity.js at
//
//   GET  /:id/api/departments                    the departments the signed-in person manages
//   GET  /:id/api/departments/:departmentId/skills   one of them: every skill they can choose, with its level
//   POST /:id/api/departments/:departmentId/skills   { active, available } → the department's new skills
//
// This file decides nothing about who may change what. It supplies the door's facts: who is acting
// (the signed-in session's account; nothing in a request names one), the page's admission (the
// session, proved before anything is read and again, from nothing, right before a write, with the
// session's CSRF token on the write), and where the change came from for the audit row. The rule —
// a current manager of that department (under this account or a linked one) or an organization
// admin — is src/gateway/departments.ts's, checked there live right before it writes; a read is
// refused with the same rule (departmentSkillsAuthority). A person who manages nothing gets an
// empty list and nothing else.
import { Router, type Request, type RequestHandler, type Response } from "express";
import type { DepartmentSkillsSaved, DepartmentSkillsView, DepartmentsManaged } from "../../ui/contracts/departments.ts";
import {
  DepartmentError, departmentSkillRows, departmentSkillsAuthority, getDepartment, managedDepartments, setDepartmentSkills,
} from "../gateway/departments.ts";

type Session = { ownerId: string };

/** What the Activity router hands over: its own session checks. */
export interface ActivityDepartmentsPage {
  /** The signed-in session of this request; throws `{ status }`. */
  context(req: Request): Promise<{ session: Session; client: unknown }>;
  /** A write names the page's origin and the session's own token. */
  csrfOk(req: Request, session: Session): boolean;
  unavailable(res: Response, status?: number): unknown;
}

const NOT_YOURS = "Only this department's managers or an organization admin can choose its skills.";
const NO_SUCH_DEPARTMENT = "There is no such department. It may have been deleted; reload the page.";
const statusOf = (error: unknown): number => {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 401 || status === 403 ? status : 503;
};
const by = (session: Session) => ({ actor: session.ownerId, source: "activity", userId: session.ownerId, via: "activity_skills" });

export function activityDepartments(page: ActivityDepartmentsPage): RequestHandler {
  const router = Router({ mergeParams: true });
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  router.get("/", async (req, res) => {
    try {
      const { session } = await page.context(req);
      const managed = await managedDepartments(session.ownerId);
      await page.context(req);
      const answer: DepartmentsManaged = { departments: managed.map((entry) => ({ id: entry.id, name: entry.name })) };
      return res.json(answer);
    } catch (error) { return page.unavailable(res, statusOf(error)); }
  });

  router.get("/:departmentId/skills", async (req, res) => {
    try {
      const { session } = await page.context(req);
      const id = String(req.params.departmentId || "");
      const authority = await departmentSkillsAuthority(id, by(session));
      // Authority before existence: anyone else gets the same answer for a real department and an
      // unknown id; an organization admin learns it is gone.
      if (!authority) return res.status(403).json({ error: NOT_YOURS });
      const department = await getDepartment(id);
      if (!department) return res.status(404).json({ error: NO_SUCH_DEPARTMENT });
      await page.context(req);
      const answer: DepartmentSkillsView = {
        department: { id: department.id, name: department.name },
        skills: departmentSkillRows(department, { admin: authority.admin, userId: session.ownerId }),
      };
      return res.json(answer);
    } catch (error) { return page.unavailable(res, statusOf(error)); }
  });

  router.post("/:departmentId/skills", async (req, res) => {
    let session: Session;
    try {
      ({ session } = await page.context(req));
      if (!page.csrfOk(req, session)) return page.unavailable(res, 403);
    } catch (error) { return page.unavailable(res, statusOf(error)); }
    try {
      const id = String(req.params.departmentId || "");
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
      // The session again, from nothing, right before the write; the logic re-checks the standing.
      const current = await page.context(req);
      if (current.session !== session) return page.unavailable(res, 401);
      const department = await setDepartmentSkills(id, { active: body.active, available: body.available }, by(session));
      const answer: DepartmentSkillsSaved = {
        department: { id: department.id, name: department.name },
        notice: `${department.name}’s skills are saved. Its people get them on their next message.`,
      };
      return res.json(answer);
    } catch (error) {
      if (error instanceof DepartmentError) {
        const status = error.code === "forbidden" ? 403 : error.code === "not-found" ? 404 : 400;
        return res.status(status).json({ error: error.message });
      }
      return page.unavailable(res, statusOf(error));
    }
  });

  return router;
}
