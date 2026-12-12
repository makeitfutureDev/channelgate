// Admin → Departments' API (src/web/routes/departments.ts), a door to src/gateway/departments.ts:
//   - GET lists every department with its managers and members by name; POST adds one (201),
//     PATCH renames, PUT …/people replaces both lists, DELETE removes one; every answer is no-store;
//   - refusals carry the logic's sentence and code: 400 invalid / unknown-user, 404 not-found,
//     409 duplicate, and nothing changes;
//   - each write leaves one audit row naming the admin (`admin:<account>` and the linked user id)
//     with `source: "admin-ui"`;
//   - a signed-out caller, an unlinked session and a demoted admin's session get exactly the
//     answer every other admin route gives them, and change nothing;
//   - a request without the dashboard's X-CG-Request marker is refused like any admin write;
//   - PUT …/skills makes a department's skills exactly the two lists (an admin may choose any
//     enabled catalog skill nobody owns, hidden ones included), audited `department_skills_changed`
//     with `via: "admin-ui"`; the listing carries the catalog's `skillOptions`.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
process.env.CG_BIND_HOST = "127.0.0.1";

const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { createAdminAccount, ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { readEvents } = await import("../src/util/logger.js");
const { listDepartments, getDepartment } = await import("../src/gateway/departments.ts");
const catalog: any = await import("../src/gateway/skills/catalog.js");
const authoring: any = await import("../src/gateway/skills/authoring.js");

const ADMIN = "UDEPTROUTESADMIN";
saveSettings({ adminPassword: "departments-routes-test-password", publicUrl: "" });
await setUser(ADMIN, { name: "Departments admin", isAdmin: true });
await setUser("U_DR_ANN", { name: "Ann", approved: true });
await setUser("U_DR_BEN", { name: "Ben", approved: true });
await setUser("29:dr-teams", { name: "Cleo", approved: true, platform: "msteams" });
await setUser("U_DR_PENDING", { name: "Pending", approved: false });

const sessionCookie = (account: unknown) => {
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, account);
  return cookie;
};
const adminCookie = sessionCookie(ensureUserAdminAccount(ADMIN));

const app = createWebApp({ slack: { snapshot: () => ({ connected: false }), getClient: () => null } } as never);
const server: Server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

async function call(method: string, route: string, { cookie = adminCookie, body, marker = true }: { cookie?: string; body?: unknown; marker?: boolean } = {}) {
  const headers: Record<string, string> = marker ? { "X-CG-Request": "1" } : {};
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${base}${route}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text, cache: response.headers.get("cache-control") };
}
const departmentEvents = () => readEvents({ limit: 200 }).filter((event: any) => String(event.event).startsWith("department_"));

test("an admin adds, lists, renames, staffs and deletes a department, each write audited", async () => {
  const seen = departmentEvents().length;
  const created = await call("POST", "/api/departments", { body: { name: "  Field ops " } });
  assert.equal(created.status, 201);
  assert.equal(created.cache, "no-store");
  const id = created.json.department.id;
  assert.match(id, /^dep-[0-9a-f]{12}$/);
  assert.deepEqual([created.json.ok, created.json.department.name, created.json.department.managers, created.json.department.members], [true, "Field ops", [], []]);

  const people = await call("PUT", `/api/departments/${id}/people`, { body: { managers: ["U_DR_ANN"], members: ["U_DR_BEN", "29:dr-teams", "U_DR_ANN"] } });
  assert.equal(people.status, 200);
  assert.deepEqual(people.json.department.managers, [{ id: "U_DR_ANN", name: "Ann", standing: true }]);
  assert.deepEqual(people.json.department.members.map((person: any) => person.name), ["Ben", "Cleo"]);

  const renamed = await call("PATCH", `/api/departments/${id}`, { body: { name: "Field operations" } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.department.name, "Field operations");

  const listed = await call("GET", "/api/departments");
  assert.equal(listed.status, 200);
  assert.equal(listed.cache, "no-store");
  const entry = listed.json.departments.find((department: any) => department.id === id);
  assert.deepEqual([entry.name, entry.managers.length, entry.members.length, entry.activeSkills, entry.availableSkills], ["Field operations", 1, 2, [], []]);

  const deleted = await call("DELETE", `/api/departments/${id}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.json, { ok: true, deleted: { id, name: "Field operations" } });
  assert.ok(!(await listDepartments()).some((department) => department.id === id));

  const rows = departmentEvents().slice(0, departmentEvents().length - seen).reverse();
  assert.deepEqual(rows.map((row: any) => row.event), ["department_created", "department_people_changed", "department_renamed", "department_deleted"]);
  for (const row of rows as any[]) {
    assert.equal(row.department, id);
    assert.match(row.actor, /^admin:/);
    assert.equal(row.author, row.actor);
    assert.equal(row.userId, ADMIN);
    assert.equal(row.source, "admin-ui");
  }
  assert.deepEqual((rows[1] as any).membersAdded.sort(), ["29:dr-teams", "U_DR_BEN"]);
});

test("refusals answer the logic's words and code, and change nothing", async () => {
  const kept = await call("POST", "/api/departments", { body: { name: "Kept" } });
  const id = kept.json.department.id;
  await call("PUT", `/api/departments/${id}/people`, { body: { managers: ["U_DR_ANN"], members: [] } });
  const before = JSON.stringify(await listDepartments());
  const seen = departmentEvents().length;
  const cases: [string, string, unknown, number, string][] = [
    ["POST", "/api/departments", { name: "" }, 400, "invalid"],
    ["POST", "/api/departments", {}, 400, "invalid"],
    ["POST", "/api/departments", { name: "x".repeat(81) }, 400, "invalid"],
    ["POST", "/api/departments", { name: "two\nlines" }, 400, "invalid"],
    ["POST", "/api/departments", { name: "KEPT" }, 409, "duplicate"],
    ["PATCH", `/api/departments/${id}`, { name: "  " }, 400, "invalid"],
    ["PATCH", "/api/departments/dep-ffffffffffff", { name: "Other" }, 404, "not-found"],
    ["PATCH", "/api/departments/not-an-id", { name: "Other" }, 404, "not-found"],
    ["DELETE", "/api/departments/dep-ffffffffffff", undefined, 404, "not-found"],
    ["PUT", "/api/departments/dep-ffffffffffff/people", { managers: [], members: ["U_DR_BEN"] }, 404, "not-found"],
    ["PUT", `/api/departments/${id}/people`, { managers: "U_DR_ANN", members: [] }, 400, "invalid"],
    ["PUT", `/api/departments/${id}/people`, { managers: ["U_DR_ANN"], members: [7] }, 400, "invalid"],
    ["PUT", `/api/departments/${id}/people`, { managers: ["U_DR_ANN"], members: ["U_DR_PENDING"] }, 400, "unknown-user"],
    ["PUT", `/api/departments/${id}/people`, { managers: ["U_DR_ANN"], members: ["U_DR_NOBODY"] }, 400, "unknown-user"],
    ["PUT", `/api/departments/${id}/people`, { members: Array.from({ length: 501 }, (_, index) => `U_${index}`) }, 400, "invalid"],
  ];
  for (const [method, route, body, status, code] of cases) {
    const answer = await call(method, route, { body });
    assert.equal(answer.status, status, `${method} ${route} ${String(JSON.stringify(body)).slice(0, 60)}`);
    assert.equal(answer.json.ok, false);
    assert.equal(answer.json.code, code);
    assert.equal(typeof answer.json.error, "string");
    assert.ok(answer.json.error.length > 10, "a sentence a person can act on");
  }
  assert.match((await call("PUT", `/api/departments/${id}/people`, { body: { members: ["U_DR_PENDING"] } })).json.error, /U_DR_PENDING/);
  assert.equal(JSON.stringify(await listDepartments()), before, "nothing changed");
  assert.equal(departmentEvents().length, seen, "no audit row for a refusal");
});

test("signed-out, unlinked and demoted callers get every admin route's own refusal and change nothing", async () => {
  const before = JSON.stringify(await listDepartments());
  const [first] = await listDepartments();
  const routes = [["GET", "/api/departments"], ["POST", "/api/departments"], ["PATCH", `/api/departments/${first.id}`],
    ["DELETE", `/api/departments/${first.id}`], ["PUT", `/api/departments/${first.id}/people`], ["PUT", `/api/departments/${first.id}/skills`]] as const;
  const body = (method: string) => (method === "GET" || method === "DELETE" ? undefined : { name: "Hijacked", managers: [], members: [] });
  const reference = async (method: string, cookie: string) =>
    call(method === "GET" ? "GET" : "PUT", method === "GET" ? "/api/users" : "/api/users/someone", { cookie, body: method === "GET" ? undefined : {} });

  const unlinked = sessionCookie(createAdminAccount("departments-unlinked", "Unlinked"));
  const MEMBER = "UDEPTROUTESMEMBER";
  await setUser(MEMBER, { name: "Departments member", isAdmin: true });
  const demoted = sessionCookie(ensureUserAdminAccount(MEMBER));
  await setUser(MEMBER, { name: "Departments member", isAdmin: false, approved: true });

  for (const [label, cookie] of [["signed out", ""], ["unlinked", unlinked], ["demoted", demoted]] as const) {
    const ref = await reference("GET", cookie);
    assert.ok(ref.status === 401 || ref.status === 403, `${label}: /api/users refuses (${ref.status})`);
    for (const [method, route] of routes) {
      const refRoute = await reference(method, cookie);
      const answer = await call(method, route, { cookie, body: body(method) });
      assert.deepEqual([answer.status, answer.text], [refRoute.status, refRoute.text], `${label} ${method} ${route}`);
    }
  }
  // Without the dashboard's request marker a write is refused before it reaches the route.
  const unmarked = await call("POST", "/api/departments", { body: { name: "Unmarked" }, marker: false });
  assert.ok(unmarked.status >= 400, `unmarked write refused (${unmarked.status})`);
  assert.equal(JSON.stringify(await listDepartments()), before);
});

test("an admin gives a department its skills: any enabled catalog skill nobody owns, audited, and the listing offers them", async () => {
  const md = (name: string) => [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Routes fixture ${name}.\n---\nFollow ${name}.\n` }];
  catalog.putSkillRevision({ files: md("dr-style"), ownerKind: "local" });
  catalog.putSkillRevision({ files: md("dr-hidden"), ownerKind: "local" });
  catalog.setSkillDiscoverable("dr-hidden", false);
  await authoring.createLocalSkill({ files: md("dr-own"), createdBy: ADMIN, personal: true, publish: false });
  const id = (await call("POST", "/api/departments", { body: { name: "Skilled" } })).json.department.id;

  const listed = await call("GET", "/api/departments");
  const keys = listed.json.skillOptions.map((option: any) => option.key);
  assert.ok(keys.includes("dr-style") && keys.includes("dr-hidden"), "an admin may give a hidden skill");
  assert.equal(keys.includes("dr-own"), false, "never a personal skill");
  assert.deepEqual(listed.json.skillOptions.find((option: any) => option.key === "dr-style"), { key: "dr-style", name: "dr-style", description: "Routes fixture dr-style." });

  const seen = departmentEvents().length;
  const saved = await call("PUT", `/api/departments/${id}/skills`, { body: { active: ["DR-Style"], available: ["dr-hidden"] } });
  assert.equal(saved.status, 200);
  assert.deepEqual([saved.json.ok, saved.json.department.activeSkills, saved.json.department.availableSkills], [true, ["dr-style"], ["dr-hidden"]]);
  const [row]: any[] = departmentEvents();
  assert.equal(departmentEvents().length, seen + 1);
  assert.deepEqual([row.event, row.department, row.activeAdded, row.availableAdded, row.source, row.via, row.userId], ["department_skills_changed", id, ["dr-style"], ["dr-hidden"], "admin-ui", "admin-ui", ADMIN]);

  const before = JSON.stringify(await getDepartment(id));
  for (const [route, body, status, code] of [
    [`/api/departments/${id}/skills`, { active: ["dr-own"] }, 400, "invalid"],
    [`/api/departments/${id}/skills`, { available: ["no-such-skill"] }, 400, "invalid"],
    [`/api/departments/${id}/skills`, { active: "dr-style" }, 400, "invalid"],
    ["/api/departments/dep-ffffffffffff/skills", { active: [] }, 404, "not-found"],
  ] as const) {
    const answer = await call("PUT", route, { body });
    assert.deepEqual([answer.status, answer.json.ok, answer.json.code], [status, false, code], `${route} ${JSON.stringify(body)}`);
  }
  assert.match((await call("PUT", `/api/departments/${id}/skills`, { body: { active: ["dr-own"] } })).json.error, /is a personal skill and cannot be given to a department/);
  assert.equal(JSON.stringify(await getDepartment(id)), before, "a refusal changes nothing");
  assert.equal(departmentEvents().length, seen + 1);
  await call("DELETE", `/api/departments/${id}`);
});
