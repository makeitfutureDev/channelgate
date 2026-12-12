// Admin → Departments as a page of the dashboard release (ui/admin-pages/departments.ts on
// ./departments/*, with the shared people picker ui/views/user-picker.ts), mounted by the admin
// shell (public/app.js departmentsHost) in a real Chromium on the real admin web app with the
// working tree's release, under the narrowed admin script-src:
//
//   - the page is in the nav right after Users and opens from its address; with no department it
//     says how to start; every request it makes carries X-CG-Request;
//   - adding a department opens its editor; an empty or taken name is refused in words, nothing
//     added; managers and members are chosen by searching the user directory, by pointer and by
//     keyboard, from people on every chat system alike (named with their chat system), and only
//     approved users and admins are offered;
//   - saved people show in the table (managers by name, the member count) and in the stored
//     record; someone chosen in both lists is saved as a manager; a person who loses approval is
//     flagged and stays;
//   - rename saves; the local search narrows by department and by person; the delete asks first,
//     naming the department and its people, and a cancel changes nothing;
//   - leaving the page and coming back keeps an open editor's unsaved input;
//   - the skills editor: a search over the catalog's skills (never a personal one), each with Off /
//     Available / Always active, saved with Save skills into the department's two lists; a skill
//     is listed first once chosen;
//   - no inline style attribute, no page error, zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>. CG_SCREENSHOTS=<folder> saves screenshots.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;

const { saveSettings }: Record<string, any> = await import("../src/config/settings.js");
const { setUser }: Record<string, any> = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp }: Record<string, any> = await import("../src/web/app.js");
const { getDb }: Record<string, any> = await import("../src/db/index.js");
const departments = await import("../src/gateway/departments.ts");
const catalog: Record<string, any> = await import("../src/gateway/skills/catalog.js");
const authoring: Record<string, any> = await import("../src/gateway/skills/authoring.js");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const SHOTS = process.env.CG_SCREENSHOTS || "";
const ADMIN = "U_DEPT_ADMIN";
const PASSWORD = "disposable-admin-departments-fixture";

// People on each chat system, approved the same way, plus one who is not approved.
const PEOPLE = [
  { id: "U_DEPT_ANA", name: "Ana Novak", extra: {} },
  { id: "U_DEPT_BO", name: "Bo Lindqvist", extra: {} },
  { id: "29:dept-teams-carla", name: "Carla Reyes", extra: { platform: "msteams" } },
  { id: "users/9988776655", name: "Dev Patel", extra: { platform: "googlechat" } },
  { id: "U_DEPT_EVE", name: "Eve Moreau", extra: {} },
  { id: "U_DEPT_FIN", name: "Finn O'Brien", extra: {} },
];
const PENDING = { id: "U_DEPT_PENDING", name: "Pending Person" };

const skillFiles = (name: string, description: string) => [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n---\nFollow ${name}.\n` }];
let skillsSeeded = false;

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: PASSWORD });
  if (!skillsSeeded) {
    skillsSeeded = true;
    catalog.putSkillRevision({ files: skillFiles("pricing-guide", "How we quote prices to customers"), ownerKind: "local" });
    catalog.putSkillRevision({ files: skillFiles("support-glossary", "The words support uses"), ownerKind: "local" });
    catalog.putSkillRevision({ files: skillFiles("release-notes", "Writes the changelog"), ownerKind: "local" });
    await authoring.createLocalSkill({ files: skillFiles("ana-private", "Somebody's own"), createdBy: "U_DEPT_ANA", personal: true, publish: false });
  }
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true, approved: true });
  for (const person of PEOPLE) await setUser(person.id, { name: person.name, approved: true, ...person.extra });
  await setUser(PENDING.id, { name: PENDING.name, approved: false });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  const app = createWebApp({ uiSource: overlaySource(), slack: { snapshot: () => ({ connected: false, status: "off" }), getClient: () => null } });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });
  const browser = await launchBrowser(t);
  const context = await browser.newContext({ viewport: { width: 1500, height: 960 } });
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  const kit: { method: string; path: string; request: string | undefined }[] = [];
  page.on("request", (request: any) => {
    const headers = request.headers();
    const url = new URL(request.url());
    if (headers["x-cg-ui-client"]) kit.push({ method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"] });
  });
  return { base, page, errors, violations, kit };
}

type Fixture = Awaited<ReturnType<typeof adminApp>>;

async function clean(f: Fixture) {
  assert.ok(f.kit.some((request) => request.path === "/api/departments"), "the page made its own requests");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const styled = await f.page.evaluate(() => [...globalThis.document.querySelectorAll("#view-departments [style]")]
    .map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))));
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
}

const stored = async (name: string) => (await departments.listDepartments()).find((entry) => entry.name === name);

test("the Departments page adds, staffs, renames, searches and deletes departments", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const f = await adminApp(t);
  const { page } = f;
  await page.goto(`${f.base}/departments`);
  await page.locator("#view-departments.active").waitFor();

  // In the nav right after Users; an empty list says how to start.
  const nav = await page.locator(".sidebar .nav .nav-item").evaluateAll((items: Element[]) => items.map((item) => (item as HTMLElement).dataset.view));
  assert.equal(nav[nav.indexOf("users") + 1], "departments");
  assert.equal(await page.locator('.nav-item[data-view="departments"]').getAttribute("href"), "/departments");
  await page.locator("#departments td.audit-empty").getByText("No departments yet. Add one, then choose its managers and members.").waitFor();

  // Add: an empty name is refused in words; a good one opens the new department's editor.
  await page.locator("#add-department-toggle").click();
  await page.locator("#add-department-name").fill("   ");
  await page.locator("#add-department").getByRole("button", { name: "Add" }).click();
  await page.locator("#add-department-error").getByText("Give the department a name.").waitFor();
  await page.locator("#add-department-name").fill("Customer Success");
  await page.locator("#add-department").getByRole("button", { name: "Add" }).click();
  const drawer = page.locator("#department-drawer");
  await drawer.locator(".dept-title").getByText("Customer Success", { exact: true }).waitFor();
  await page.locator("#departments-status").getByText("Added “Customer Success”. Choose its managers and members.").waitFor();
  assert.equal(await page.locator("#add-department").isHidden(), true);

  // A taken name, in another case: refused by the server in its words, nothing added.
  await page.locator("#add-department-toggle").click();
  await page.locator("#add-department-name").fill("customer success");
  await page.locator("#add-department-name").press("Enter");
  await page.locator("#add-department-error").getByText("There is already a department named “Customer Success”.").waitFor();
  assert.equal((await departments.listDepartments()).length, 1);
  await page.locator("#add-department-cancel").click();

  // Managers: by pointer, from another chat system, named with it. The unapproved person is never offered.
  const managers = drawer.locator(".dept-managers");
  const managerSearch = managers.getByRole("combobox");
  await managerSearch.fill("Carla");
  await managers.getByRole("option", { name: /Carla Reyes · Microsoft Teams/ }).click();
  await managers.getByRole("button", { name: /Remove Carla Reyes · Microsoft Teams/ }).waitFor();
  await managerSearch.fill("Pending");
  await managers.getByText("No matching users.").waitFor();
  assert.equal(await managers.getByRole("option").count(), 0, "an unapproved person is not offered");
  await managerSearch.fill("Ana");
  await managerSearch.press("Enter");
  await managers.getByRole("button", { name: /Remove Ana Novak/ }).waitFor();
  await page.locator("#department-drawer .dept-people-state").getByText("Unsaved changes").waitFor();

  // Members: by keyboard, Dev on Google Chat, Bo, and Ana again (saved as a manager only).
  const members = drawer.locator(".dept-members");
  const memberSearch = members.getByRole("combobox");
  for (const name of ["Dev", "Bo", "Ana"]) {
    await memberSearch.fill(name);
    await memberSearch.press("ArrowDown");
    await memberSearch.press("Enter");
  }
  await members.getByRole("button", { name: /Remove Dev Patel · Google Chat/ }).waitFor();
  // The result list opens over what follows (it never moves Save people away): close it first.
  await memberSearch.press("Escape");
  assert.equal(await members.getByRole("listbox").isHidden(), true);
  const saved = page.waitForResponse((r: any) => r.url().endsWith("/people") && r.request().method() === "PUT");
  await drawer.locator(".dept-save-people").click();
  assert.equal((await saved).status(), 200);
  await page.locator("#department-drawer .dept-people-state").getByText("✓ saved").waitFor();
  const success = (await stored("Customer Success"))!;
  assert.deepEqual(success.managers.map((person) => person.id).sort(), ["29:dept-teams-carla", "U_DEPT_ANA"]);
  assert.deepEqual(success.members.map((person) => person.id).sort(), ["U_DEPT_BO", "users/9988776655"], "Ana in both lists is a manager only");
  const row = page.locator(`#departments tr[data-id="${success.id}"]`);
  assert.equal(await row.locator(".dept-managers-cell").textContent(), "Ana Novak, Carla Reyes");
  assert.equal(await row.locator("td.dept-count").first().textContent(), "2");
  assert.equal(await row.getAttribute("class"), "sel");

  // A second department, its people chosen the same way; then rename it.
  await page.locator("#add-department-toggle").click();
  await page.locator("#add-department-name").fill("Field Ops");
  await page.locator("#add-department-name").press("Enter");
  await drawer.locator(".dept-title").getByText("Field Ops", { exact: true }).waitFor();
  await drawer.locator(".dept-managers").getByRole("combobox").fill("Eve");
  await drawer.locator(".dept-managers").getByRole("option", { name: /Eve Moreau/ }).click();
  for (const name of ["Finn", "Bo", "Carla"]) {
    await drawer.locator(".dept-members").getByRole("combobox").fill(name);
    await drawer.locator(".dept-members").getByRole("combobox").press("Enter");
  }
  await drawer.locator(".dept-members").getByRole("combobox").press("Escape");
  await drawer.locator(".dept-save-people").click();
  await page.locator("#department-drawer .dept-people-state").getByText("✓ saved").waitFor();
  await drawer.locator(".dept-name").fill("Field Operations");
  await drawer.locator(".dept-rename").click();
  await page.locator("#department-drawer .dept-rename-state").getByText("✓ renamed").waitFor();
  await drawer.locator(".dept-title").getByText("Field Operations", { exact: true }).waitFor();
  assert.ok(await stored("Field Operations"));
  // A rename onto a taken name: the server's words, nothing changed.
  await drawer.locator(".dept-name").fill("CUSTOMER SUCCESS");
  await drawer.locator(".dept-name").press("Enter");
  await page.locator("#department-drawer .dept-rename-state").getByText("✗ There is already a department named “Customer Success”.").waitFor();
  assert.ok(await stored("Field Operations"));
  await drawer.locator(".dept-name").fill("Field Operations");
  await drawer.locator(".ud-close").click();
  assert.equal(await drawer.isHidden(), true);

  // The table, both departments by name; the skills editor in the department's editor.
  assert.deepEqual(await page.locator("#departments tbody tr strong").allTextContents(), ["Customer Success", "Field Operations"]);
  await row.click();
  await drawer.locator(".dept-skills").getByText("Always active: none").waitFor();
  await drawer.locator(".dept-skills-empty").getByText(/The department gives no skill yet/).waitFor();
  assert.equal(await drawer.locator(".dept-save-skills").isDisabled(), true, "nothing to save yet");
  // A search finds a skill; a personal skill is never offered.
  await drawer.locator(".dept-skills-search").fill("ana-private");
  await drawer.locator(".dept-skills-empty").getByText("No skills match your search.").waitFor();
  await drawer.locator(".dept-skills-search").fill("pricing");
  await drawer.getByRole("combobox", { name: "pricing-guide: for the department" }).selectOption("active");
  await drawer.locator(".dept-skills-search").fill("");
  await drawer.locator(".dept-skills-all").check();
  await drawer.getByRole("combobox", { name: "support-glossary: for the department" }).selectOption("available");
  await drawer.locator(".dept-skills-state").getByText("Unsaved: 1 to make always active · 1 to make available").waitFor();
  const skillsSaved = page.waitForResponse((r: any) => r.url().endsWith("/skills") && r.request().method() === "PUT");
  await drawer.locator(".dept-save-skills").click();
  assert.equal((await skillsSaved).status(), 200);
  await drawer.locator(".dept-skills-state").getByText("✓ saved").waitFor();
  const skilled = (await stored("Customer Success"))!;
  assert.deepEqual([skilled.activeSkills, skilled.availableSkills], [["pricing-guide"], ["support-glossary"]]);
  await drawer.locator(".dept-skills").getByText("pricing-guide", { exact: false }).first().waitFor();
  // The chosen skills are listed first and alone until a search or "Show all skills".
  assert.deepEqual(await drawer.locator(".dept-skill-row").evaluateAll((rows: Element[]) => rows.map((r) => (r as HTMLElement).dataset.key)), ["pricing-guide", "support-glossary"]);
  assert.equal(await row.locator("td.dept-count").last().textContent(), "2");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/admin-departments.png`, fullPage: true });
  if (SHOTS) await drawer.screenshot({ path: `${SHOTS}/admin-department-skills-drawer.png` });

  // The search: by department name and by person.
  await page.locator("#departments-search").fill("finn");
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#departments tbody tr[data-id]").length === 1);
  assert.deepEqual(await page.locator("#departments tbody tr strong").allTextContents(), ["Field Operations"]);
  await page.locator("#departments-search").fill("nobody here");
  await page.locator("#departments td.audit-empty").getByText("No departments match “nobody here”.").waitFor();
  await page.locator("#departments-search-clear").click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#departments tbody tr[data-id]").length === 2);

  // A person who loses approval is flagged and stays; the next save still works.
  await setUser("U_DEPT_BO", { approved: false });
  await page.locator('.nav-item[data-view="users"]').click();
  await page.locator("#view-users.active").waitFor();
  await page.locator('.nav-item[data-view="departments"]').click();
  await page.locator("#view-departments.active").waitFor();
  await page.locator(`#departments tr[data-id="${success.id}"] .dept-lacking`).getByText("1 not approved").waitFor();
  await row.click();
  await drawer.locator(".dept-standing-note").getByText(/Not approved right now, so the department gives them nothing: Bo Lindqvist\./).waitFor();
  await drawer.locator(".dept-members").getByRole("combobox").fill("Eve");
  await drawer.locator(".dept-members").getByRole("combobox").press("Enter");
  await drawer.locator(".dept-members").getByRole("combobox").press("Escape");
  await drawer.locator(".dept-save-people").click();
  await page.locator("#department-drawer .dept-people-state").getByText("✓ saved").waitFor();
  assert.deepEqual((await stored("Customer Success"))!.members.map((person) => person.id).sort(), ["U_DEPT_BO", "U_DEPT_EVE", "users/9988776655"]);
  await setUser("U_DEPT_BO", { approved: true });

  // Leaving and coming back keeps an open editor's unsaved input.
  await drawer.locator(".dept-name").fill("Customer Success (draft)");
  await page.locator('.nav-item[data-view="users"]').click();
  await page.locator("#view-users.active").waitFor();
  await page.locator('.nav-item[data-view="departments"]').click();
  await page.locator("#view-departments.active").waitFor();
  assert.equal(await drawer.locator(".dept-name").inputValue(), "Customer Success (draft)");
  await drawer.locator(".dept-name").fill("Customer Success");

  // Delete asks first, naming the department and its people; a cancel changes nothing.
  const fieldOps = (await stored("Field Operations"))!;
  await page.locator(`#departments tr[data-id="${fieldOps.id}"]`).click();
  await drawer.locator(".dept-delete").click();
  // The shell's own confirmation dialog (public/admin-view.js), handed to the page by its host.
  const modal = page.locator("#confirm-modal");
  await page.locator("#confirm-title").getByText("Delete “Field Operations”?").waitFor();
  await page.locator("#confirm-body").getByText(/Its 1 manager and 3 members lose their place in it\./).waitFor();
  assert.equal(await page.locator("#confirm-ok").textContent(), "Delete department");
  assert.match(await page.locator("#confirm-ok").getAttribute("class") ?? "", /danger-btn/);
  await page.locator("#confirm-cancel").click();
  await modal.waitFor({ state: "hidden" });
  assert.ok(await stored("Field Operations"), "a cancelled delete changes nothing");
  await drawer.locator(".dept-delete").click();
  const deleted = page.waitForResponse((r: any) => r.url().endsWith(`/api/departments/${fieldOps.id}`) && r.request().method() === "DELETE");
  await page.locator("#confirm-ok").click();
  assert.equal((await deleted).status(), 200);
  await page.locator("#departments-status").getByText("Deleted “Field Operations”.").waitFor();
  assert.equal(await drawer.isHidden(), true);
  assert.deepEqual(await page.locator("#departments tbody tr strong").allTextContents(), ["Customer Success"]);
  assert.equal(await stored("Field Operations"), undefined);
  assert.equal(Number(getDb().prepare("SELECT COUNT(*) AS n FROM department_members WHERE department_id = ?").get(fieldOps.id).n), 0);

  // The narrow layout: the editor sits above the table and nothing overflows sideways.
  await page.setViewportSize({ width: 390, height: 900 });
  await row.click();
  assert.equal(await page.locator("#view-departments").evaluate((el: Element) => el.scrollWidth <= el.clientWidth + 1), true, "no horizontal overflow on a narrow screen");
  await clean(f);
});

test("a user directory that cannot be read leaves the list usable and says so", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const f = await adminApp(t);
  const existing = (await departments.listDepartments())[0] ?? await departments.createDepartment({ name: "Kept" }, { actor: "test", source: "test" });
  // Only the page's own read of the directory fails (the kit marks its requests); the shell's still works.
  await f.page.route("**/api/users", (route: any) => (route.request().headers()["x-cg-ui-client"]
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "directory unavailable" }) })
    : route.fallback()));
  await f.page.goto(`${f.base}/departments`);
  await f.page.locator(`#departments tr[data-id="${existing.id}"]`).click();
  const drawer = f.page.locator("#department-drawer");
  await drawer.locator(".dept-directory-error").getByText(/The user directory could not be read, so people cannot be chosen now: directory unavailable\./).waitFor();
  assert.equal(await drawer.locator(".dept-save-people").isDisabled(), true);
  // No people picker (its search box is the combobox input; the skills' level selects stay).
  assert.equal(await drawer.locator('input[role="combobox"]').count(), 0);
  assert.deepEqual(f.errors, []);
});
