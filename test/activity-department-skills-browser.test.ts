// Activity → Settings → Skills for a department's manager (ui/activity/settings/department-skills.ts
// over src/web/activity-departments.ts, mounted by src/web/activity.js), on the real Activity router
// with the working tree's release:
//   - the routes as mounted: the session's CSRF token on a save, the session again before the
//     write, 403 for a person who does not manage the department (a member included);
//   - in a real Chromium, a Slack person named as the department's manager under their linked
//     Teams account sees "Your skills" and one tab per department they manage above their own
//     skills, opens the department, gives one skill Always active and one Available on the cards
//     and saves; the stored lists follow;
//   - a member (on Teams) sees no tab and finds the department's skills in their own picker,
//     badged with the department (the always active one locked on); a person in no department
//     (on Google Chat) sees nothing of it;
//   - no page error and no policy violation.
// Needs a browser for the second test: CG_BROWSER_MODULE=<playwright index.mjs>. CG_SCREENSHOTS=<folder>
// saves screenshots.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const SHOTS = process.env.CG_SCREENSHOTS || "";
const catalog: any = await import("../src/gateway/skills/catalog.js");
const departments = await import("../src/gateway/departments.ts");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

const md = (name: string, description: string) => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n` });
catalog.putSkillRevision({ files: [md("Deploy Helper", "ships the app to production")], ownerKind: "local" });
catalog.putSkillRevision({ files: [md("Release Notes", "writes the changelog")], ownerKind: "local" });
catalog.putSkillRevision({ files: [md("Price Book", "how we quote")], ownerKind: "local" });

const ADMIN_BY = { actor: "admin:test", source: "admin-ui", adminSession: true };
// Set up after activityApp has written the owners (only approved people can be added).
async function department() {
  const existing = (await departments.listDepartments()).find((entry) => entry.name === "Sales Team");
  const id = existing?.id ?? (await departments.createDepartment({ name: "Sales Team" }, ADMIN_BY)).id;
  // The Slack person manages it under their linked Teams account; the Teams person is a member.
  await departments.setDepartmentPeople(id, { managers: [OWNERS.linked], members: [OWNERS.teams] }, ADMIN_BY);
  await departments.setDepartmentSkills(id, { active: [], available: [] }, ADMIN_BY);
  return id;
}

test("the routes as Activity mounts them: CSRF, the manager's standing, and refusals", async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const id = await department();
  const manager = await f.signIn("slack");
  const member = await f.signIn("teams");
  const outsider = await f.signIn("gchat");

  assert.deepEqual(await (await f.get(manager, "/api/departments")).json(), { departments: [{ id, name: "Sales Team" }] }, "managed through the linked account");
  for (const session of [member, outsider]) assert.deepEqual(await (await f.get(session, "/api/departments")).json(), { departments: [] });
  const view = await (await f.get(manager, `/api/departments/${id}/skills`)).json();
  assert.ok(view.skills.some((row: any) => row.key === "deploy-helper" && row.level === "off"));

  const unsigned = await f.post(manager, `/api/departments/${id}/skills`, { active: ["deploy-helper"] }, { "X-CG-CSRF": "wrong" });
  assert.equal(unsigned.status, 403);
  const foreign = await f.post(manager, `/api/departments/${id}/skills`, { active: ["deploy-helper"] }, { Origin: "http://evil.example" });
  assert.equal(foreign.status, 403);
  assert.deepEqual((await departments.getDepartment(id))!.activeSkills, [], "nothing was written");
  for (const session of [member, outsider]) {
    assert.equal((await f.get(session, `/api/departments/${id}/skills`)).status, 403);
    const refused = await f.post(session, `/api/departments/${id}/skills`, { active: ["deploy-helper"] });
    assert.deepEqual([refused.status, (await refused.json()).error], [403, "Only this department's managers or an organization admin can choose its skills."]);
  }
  const saved = await f.post(manager, `/api/departments/${id}/skills`, { active: ["deploy-helper"] });
  assert.equal(saved.status, 200);
  assert.deepEqual((await departments.getDepartment(id))!.activeSkills, ["deploy-helper"]);
  // The member's own view (the existing Skills route) shows it locked on, with the department.
  const mine = await (await f.get(member, "/api/skills/me")).json();
  const row = mine.skills.find((entry: any) => entry.key === "deploy-helper");
  assert.deepEqual([row.selected, row.locked, row.source, row.department], [true, true, "department", "Sales Team"]);
});

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: "slack" | "teams" | "gchat") {
  const context = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  page.on("dialog", (dialog: any) => dialog.accept());
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  return { context, page, errors, csp, home: page.url() };
}

test("a manager chooses a department's skills on the cards; a member finds them badged in their own; others see nothing", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const id = await department();
  const browser = await launchBrowser(t);

  // The manager.
  const manager = await signedIn(browser, f, "slack");
  const { page } = manager;
  await page.goto(`${manager.home}/settings#skills`);
  const tabs = page.locator("#dept-skills-switch .connections-tabs button");
  await tabs.first().waitFor();
  assert.deepEqual(await tabs.allTextContents(), ["Your skills", "Sales Team"]);
  assert.equal(await tabs.first().getAttribute("aria-pressed"), "true", "the person's own skills first");
  await page.locator("#skills-tools").waitFor();
  await tabs.nth(1).click();
  await page.locator("#dept-skills-info").getByText(/Skills for everyone in Sales Team/).waitFor();
  // Nothing given yet: the All view opens, every card Off.
  assert.equal(await page.locator('#dept-skills-tools button[aria-pressed="true"]').textContent(), "All (3)");
  const level = (key: string) => page.locator(`.dept-skill-card[data-key="dept-skill:${key}"] select`);
  assert.equal(await level("deploy-helper").inputValue(), "off");
  await level("deploy-helper").selectOption("active");
  await level("release-notes").selectOption("available");
  await page.locator("#dept-skills-savebar-text").getByText("1 to make always active · 1 to make available").waitFor();
  // The search narrows the cards.
  await page.locator("#dept-skills-search").fill("quote");
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".dept-skill-card:not([hidden])").length === 1);
  await page.locator("#dept-skills-search").fill("");
  const saved = page.waitForResponse((r: any) => r.url().endsWith(`/api/departments/${id}/skills`) && r.request().method() === "POST");
  await page.locator("#dept-skills-save").click();
  assert.equal((await saved).status(), 200);
  await page.locator("#dept-skills-status").getByText("Sales Team’s skills are saved. Its people get them on their next message.").waitFor();
  assert.equal(await page.locator("#dept-skills-savebar").isHidden(), true);
  const stored = (await departments.getDepartment(id))!;
  assert.deepEqual([stored.activeSkills, stored.availableSkills], [["deploy-helper"], ["release-notes"]]);
  await page.locator('#dept-skills-tools button', { hasText: "Given (2)" }).waitFor();
  assert.equal(await page.locator(".dept-skill-card .skills-badge.level-active").first().textContent(), "Always active");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/activity-department-skills-manager.png`, fullPage: true });
  // Back to the person's own skills.
  await tabs.first().click();
  await page.locator("#skills-tools").waitFor();
  assert.equal(await page.locator("#dept-skills-list").count(), 0);
  assert.deepEqual(manager.errors, []);
  assert.deepEqual(await manager.csp.violations(), []);

  // The member: no tab; the department's skills in their own picker, badged with it.
  const member = await signedIn(browser, f, "teams");
  await member.page.goto(`${member.home}/settings#skills`);
  await member.page.locator("#skills-tools").waitFor();
  assert.equal(await member.page.locator("#dept-skills-switch").count(), 0, "a person who manages nothing sees nothing new");
  const deploy = member.page.locator(".skill-card", { hasText: "deploy-helper" });
  await deploy.waitFor();
  assert.equal(await deploy.locator(".skills-badge").textContent(), "Always active · Sales Team");
  assert.equal(await deploy.locator("input").isChecked(), true);
  assert.equal(await deploy.locator("input").isDisabled(), true, "they cannot switch it off");
  await member.page.locator('#skills-tools button', { hasText: /^All/ }).click();
  const notes = member.page.locator(".skill-card", { hasText: "release-notes" });
  assert.equal(await notes.locator(".skills-badge").textContent(), "Available · Sales Team");
  assert.equal(await notes.locator("input").isDisabled(), false);
  await member.page.locator(".skills-info").getByText(/Skills marked Always active come from your department/).waitFor();
  if (SHOTS) await member.page.screenshot({ path: `${SHOTS}/activity-department-skills-member.png`, fullPage: true });
  assert.deepEqual(member.errors, []);
  assert.deepEqual(await member.csp.violations(), []);

  // Someone in no department: nothing of it.
  const outsider = await signedIn(browser, f, "gchat");
  await outsider.page.goto(`${outsider.home}/settings#skills`);
  await outsider.page.locator("#skills-tools").waitFor();
  assert.equal(await outsider.page.locator("#dept-skills-switch").count(), 0);
  assert.equal(await outsider.page.locator(".skills-badge", { hasText: "Sales Team" }).count(), 0);
  assert.deepEqual(outsider.errors, []);
});
