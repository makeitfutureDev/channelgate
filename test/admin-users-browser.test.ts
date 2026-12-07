// Admin → Users as a page of the dashboard release (ui/admin-pages/users.ts on ./users/*, with the
// drawer's editors as shared views: ui/views/secret-editor.ts, custom-mcp-editor.ts,
// email-account-editor.ts, composio-inventory.ts, dashboard-access.ts, user-picker.ts and
// token-field.ts), mounted by the admin shell (public/app.js usersHost) in a real Chromium on the
// real admin web app with the working tree's release, under the narrowed admin script-src. The
// legacy view's browser assertions are carried over (test/user-skills-browser.test.js,
// user-auto-approval-browser.test.js, which now only report a skip, and the Users half of
// ai-testing-picker-browser.test.js):
//
//   - the page is in the nav and opens from its address; every request it makes, reads and writes,
//     the /api/auth/* reads of dashboard access included, carries X-CG-Request;
//   - the search is the server's: typing is debounced into one ?q= read, Escape and × clear it;
//   - people on Slack, Microsoft Teams and Google Chat are listed, opened and edited the same way;
//     a person's other chat accounts are linked by searching, by pointer and by keyboard;
//   - skill counts count only grants that load, flag another person's personal skill, survive an
//     edit and a reload; the editor fits desktop and narrow screens; reply mentions persist;
//   - auto-approval by company domain saves, previews, approves, respects a manual revocation and
//     refuses a wildcard domain; Add user adds and opens the person;
//   - secrets: a typed Composio token and a personal variable value never reach the page or an
//     answer it reads (a stored token is a mask with its last four characters); a stored token is
//     revealed only through the shell's re-check, into the field's value and never into markup;
//   - leaving the page and coming back keeps an open editor's unsaved input;
//   - a revoked approval says which restricted conversations no longer name the person, and
//     signing out a person's dashboard sessions asks first;
//   - no inline style attribute, no page error, zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { RouteAnswer } from "./ui-browser-fixture.ts";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
// Host-folder skills come from an empty fixture folder only.
process.env.GATEWAY_SKILL_SOURCES = tempDir("cg-admin-users-host-");

const { saveSettings }: Record<string, any> = await import("../src/config/settings.js");
const { getUser, getUsers, setUser }: Record<string, any> = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp }: Record<string, any> = await import("../src/web/app.js");
const { saveChannelMeta, upsertChannelEntry }: Record<string, any> = await import("../src/config/store.js");
const { putSkillRevision }: Record<string, any> = await import("../src/gateway/skills/catalog.js");
const { cspCollector, launchBrowser, overlaySource, steadyRoutes } = await import("./ui-browser-fixture.ts");

const ADMIN = "U_USERS_ADMIN";
const PASSWORD = "disposable-admin-users-fixture";
const RUN_KEY = "cg-run-key-never-shown-users-7a42";
const COMPOSIO_TOKEN = "ck_users-composio-token-never-shown-3f9d";
const VARIABLE_VALUE = "users-variable-value-never-shown-c51e";
const SECRETS = [RUN_KEY, COMPOSIO_TOKEN, VARIABLE_VALUE];

// One person per chat system, approved the same way.
const PEOPLE = [
  { id: "U_USERS_SLACK", name: "Slack Person", platform: "", label: "" },
  { id: "29:users-teams-account", name: "Teams Person", platform: "msteams", label: "Microsoft Teams" },
  { id: "users.chat@example.test", name: "Chat Person", platform: "googlechat", label: "Google Chat" },
];

const skill = (slug: string, createdBy = ADMIN, visibility = "org") => putSkillRevision({
  files: [{ path: "SKILL.md", content: `---\nname: ${slug}\ndescription: ${slug} users browser fixture.\n---\n\n# ${slug}\n` }],
  ownerKind: "local", createdBy, visibility,
});
for (const slug of ["alpha", "beta", "shared-skill", ...Array.from({ length: 30 }, (_, i) => `long-skill-name-for-layout-check-${i}`)]) skill(slug);
skill("theirs-private", "U_AUTHOR", "personal");
skill("own-private", "U_FOREIGN_GRANT", "personal");

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: PASSWORD, apiKey: RUN_KEY });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true, approved: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  // A chat connection that answers an email lookup, for the auto-approval preview.
  const slack = {
    snapshot: () => ({ connected: false, status: "off" }),
    getClient: () => ({ users: { info: async ({ user }: { user: string }) => ({ user: { id: user, profile: { email: "member@example.com" } } }) } }),
  };
  const app = createWebApp({ uiSource: overlaySource(), slack });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });
  const browser = await launchBrowser(t);
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  const kit: { method: string; path: string; request: string | undefined }[] = [];
  const answers: string[] = [];
  page.on("request", (request: any) => {
    const headers = request.headers();
    const url = new URL(request.url());
    if (headers["x-cg-ui-client"]) kit.push({ method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"] });
  });
  page.on("response", async (response: any) => {
    if (!new URL(response.url()).pathname.startsWith("/api/")) return;
    try { answers.push(await response.text()); } catch { /* a redirect or an aborted read has no body */ }
  });
  return { base, page, errors, violations, kit, answers };
}

type Fixture = Awaited<ReturnType<typeof adminApp>>;

async function open(f: Fixture, id?: string) {
  await f.page.goto(`${f.base}/users`);
  await f.page.locator("#view-users.active").waitFor();
  if (id) await f.page.locator(`#users tr[data-id="${id}"]`).waitFor();
}

// The page's own checks after each scenario: the admin marker on every request it made, no secret
// in the page or in an answer it read, no inline style attribute, no error and no CSP violation.
async function clean(f: Fixture) {
  assert.ok(f.kit.some((request) => request.path.startsWith("/api/users")), "the page made its own requests");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const html = await f.page.content();
  for (const secret of SECRETS) {
    assert.ok(!html.includes(secret), "no secret in the page");
    assert.ok(!f.answers.some((answer) => answer.includes(secret)), "nor in an answer the page read");
  }
  const styled = await f.page.evaluate(() => [...globalThis.document.querySelectorAll("#view-users [style]")]
    .map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))));
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
}

test("the Users page lists, searches and edits people on every chat system alike", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  for (const person of PEOPLE) await setUser(person.id, { name: person.name, approved: true, ...(person.platform ? { platform: person.platform } : {}) });
  const f = await adminApp(t);
  await open(f, PEOPLE[0].id);
  assert.equal(await f.page.locator('.nav-item[data-view="users"]').textContent().then((text: string | null) => text?.trim()), "Users");
  assert.ok(f.kit.some((request) => request.method === "GET" && request.path === "/api/users"), "the directory is the page's own read");

  // Each chat system's person: the same row, the same role chip, the same editor.
  for (const person of PEOPLE) {
    const row = f.page.locator(`#users tr[data-id="${person.id}"]`);
    assert.equal(await row.locator("td").first().textContent(), person.name);
    assert.equal(await row.locator("td.mono").textContent(), person.id);
    assert.equal(await row.locator(".rolechip").textContent(), "Approved");
    await row.click();
    const drawer = f.page.locator("#user-drawer");
    await drawer.locator(".ud-name-title").getByText(person.name, { exact: true }).waitFor();
    assert.equal(await row.getAttribute("class"), "sel");
    for (const part of [".ud-approved", ".ud-admin", ".ud-nudges", ".ud-reply-mentions", ".ud-grants", ".ud-composio", ".ud-custom-mcps-row", ".ud-email-accounts-row", ".ud-secrets-row"]) {
      assert.equal(await drawer.locator(part).count(), 1, `${person.name}: ${part}`);
    }
    // Dashboard access reads the /api/auth/* routes as they are.
    await drawer.locator('[data-dashboard="status"]').getByText("Only gateway admin users can sign in", { exact: false }).waitFor();
  }
  assert.ok(f.kit.some((request) => request.path === `/api/auth/users/${encodeURIComponent(PEOPLE[2].id)}`), "dashboard access is read through the page's client");

  // The search is the server's: one read for a burst of typing; Escape and × clear it.
  const before = f.kit.filter((request) => request.path.startsWith("/api/users?q=")).length;
  await f.page.locator("#users-search").pressSequentially("Teams", { delay: 30 });
  await f.page.waitForFunction(() => globalThis.document.querySelectorAll("#users tbody tr[data-id]").length === 1);
  const searches = f.kit.filter((request) => request.path.startsWith("/api/users?q="));
  assert.deepEqual(searches.slice(before).map((request) => request.path), ["/api/users?q=Teams"], "typing is debounced into one search");
  assert.equal(await f.page.locator('#users tr[data-id="29:users-teams-account"]').count(), 1);
  assert.equal(await f.page.locator("#users-search-clear").isVisible(), true);
  // The open drawer belonged to a person filtered out: it closes.
  assert.equal(await f.page.locator("#user-drawer").isHidden(), true);
  await f.page.locator("#users-search").press("Escape");
  await f.page.locator(`#users tr[data-id="${PEOPLE[0].id}"]`).waitFor();
  assert.equal(await f.page.locator("#users-search-clear").isHidden(), true);
  await f.page.locator("#users-search").fill("nobody-matches-this");
  await f.page.locator("#users td.audit-empty").getByText("No users match “nobody-matches-this”.").waitFor();
  await f.page.locator("#users-search-clear").click();
  await f.page.locator(`#users tr[data-id="${PEOPLE[0].id}"]`).waitFor();

  // A person's other chat accounts: searched, chosen by pointer and by keyboard, named with their
  // chat system, saved, and removed again.
  await f.page.locator(`#users tr[data-id="${PEOPLE[0].id}"]`).click();
  const activity = f.page.locator("#user-drawer .ud-activity-identities");
  const activitySearch = activity.getByRole("combobox");
  assert.equal(await activity.getByRole("listbox").isVisible(), false);
  await activitySearch.fill(PEOPLE[2].id);
  await activity.getByRole("option", { name: /Chat Person · Google Chat/ }).click();
  await activity.getByRole("button", { name: /Remove Chat Person · Google Chat/ }).waitFor();
  await activitySearch.fill("Teams Person");
  await activitySearch.press("Enter");
  await activity.getByRole("button", { name: /Remove Teams Person · Microsoft Teams/ }).waitFor();
  const saveActivity = async () => {
    const saved = f.page.waitForResponse((r: any) => r.url().endsWith(`/users/${PEOPLE[0].id}/activity-identities`) && r.request().method() === "PUT");
    await f.page.locator(".ud-save-activity").click();
    assert.equal((await saved).status(), 200);
    await f.page.locator(".ud-activity-saved").getByText("✓ saved").waitFor();
  };
  await saveActivity();
  assert.equal((await getUser(PEOPLE[0].id)).activityIdentities.length, 2);
  for (const width of [1440, 390]) {
    await f.page.setViewportSize({ width, height: 1000 });
    assert.equal(await activity.evaluate((el: Element) => el.scrollWidth <= el.clientWidth), true, "the account picker has no horizontal overflow");
  }
  await activity.getByRole("button", { name: /Remove Chat Person/ }).click();
  // Removing a chip reopens the search's results; Escape closes them before saving.
  await activity.getByRole("option", { name: /Chat Person · Google Chat/ }).waitFor();
  await activitySearch.press("Escape");
  assert.equal(await activity.getByRole("listbox").isVisible(), false);
  await saveActivity();
  assert.deepEqual((await getUser(PEOPLE[0].id)).activityIdentities, [PEOPLE[1].id]);
  await clean(f);
});

test("user skill counts survive edits and the editor fits desktop and narrow screens", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  await setUser("U_EMPTY", { name: "Empty User", skills: [] });
  await setUser("U_SKILLS", { name: "Skills User", approved: true, skills: ["alpha", "offline-skill"], replyMentions: true });
  const f = await adminApp(t);
  await open(f, "U_SKILLS");
  const row = f.page.locator('#users tr[data-id="U_SKILLS"]');
  assert.equal(await f.page.locator('#users tr[data-id="U_EMPTY"] .user-skills-count').textContent(), "0");
  assert.equal(await row.locator(".user-skills-count").textContent(), "2");
  await row.click();
  const drawer = f.page.locator("#user-drawer");
  assert.equal(await drawer.locator(".ud-reply-mentions").isChecked(), true);
  await drawer.locator(".ud-reply-mentions").uncheck();
  assert.ok((await drawer.boundingBox()).width >= 600, "the desktop editor is substantially wider");
  assert.equal(await drawer.locator(".grant-skills input:checked").count(), 2, "an offline saved grant stays counted");
  await drawer.locator(".grant-skills-filter").fill("beta");
  await drawer.locator('.grant-skills input[value="beta"]').check();
  await drawer.locator(".ud-save").click();
  await f.page.waitForFunction(() => globalThis.document.querySelector('#users tr[data-id="U_SKILLS"] .user-skills-count')?.textContent === "3");
  await drawer.locator(".ud-saved").getByText("✓ saved").waitFor();
  assert.deepEqual((await getUsers()).U_SKILLS.skills.sort(), ["alpha", "beta", "offline-skill"]);
  assert.equal((await getUsers()).U_SKILLS.replyMentions, false);
  await f.page.reload();
  await row.waitFor();
  assert.equal(await row.locator(".user-skills-count").textContent(), "3");
  await row.click();
  assert.equal(await drawer.locator(".ud-reply-mentions").isChecked(), false, "the saved preference survives a reload");
  for (const width of [1100, 390]) {
    await f.page.setViewportSize({ width, height: 1000 });
    const panel = await drawer.boundingBox();
    const table = await f.page.locator("#users").boundingBox();
    assert.ok(panel.y < table.y, "the narrow editor precedes the table");
    assert.ok(panel.x >= 0 && panel.x + panel.width <= width, "the editor fits the viewport");
    assert.equal(await drawer.evaluate((el: Element) => el.scrollWidth <= el.clientWidth), true, "the editor has no horizontal overflow");
    await drawer.locator(".ud-save").scrollIntoViewIfNeeded();
    assert.equal(await drawer.locator(".ud-save").isVisible(), true);
  }
  await drawer.locator(".ud-close").click();
  assert.equal(await drawer.isHidden(), true);
  assert.equal(await row.getAttribute("class"), "", "the row is no longer selected");
  await clean(f);
});

test("another person's personal skill is never offered and a stored grant is unticked on save", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  await setUser("U_FOREIGN_GRANT", { name: "Foreign Grant User", approved: true, skills: ["shared-skill", "theirs-private"] });
  const f = await adminApp(t);
  await open(f, "U_FOREIGN_GRANT");
  const row = f.page.locator('#users tr[data-id="U_FOREIGN_GRANT"]');
  assert.match(await row.locator(".user-skills-count").textContent(), /^1 ⚠$/, "only the loadable grant is counted, with a warning");
  await row.click();
  const drawer = f.page.locator("#user-drawer");
  const foreign = drawer.locator('.grant-skills input[value="theirs-private"]');
  assert.equal(await foreign.isChecked(), false, "a stored foreign grant is listed unchecked");
  assert.match(await foreign.locator("xpath=..").textContent(), /another person's personal skill — not loaded; removed on save/);
  assert.equal(await drawer.locator('.grant-skills input[value="own-private"]').count(), 1, "the person's own personal skill is offered");
  assert.equal(await drawer.locator('.grant-skills input[value="shared-skill"]').isChecked(), true);
  await drawer.locator(".ud-save").click();
  await f.page.waitForFunction(() => globalThis.document.querySelector('#users tr[data-id="U_FOREIGN_GRANT"] .user-skills-count')?.textContent === "1");
  assert.deepEqual((await getUsers()).U_FOREIGN_GRANT.skills, ["shared-skill"], "saving removes the foreign grant");
  await clean(f);
});

test("company domain policy persists, previews safely and respects manual revocation", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  await setUser("UBROWSER1", { name: "Company member" });
  const f = await adminApp(t);
  const { page } = f;
  await open(f, "UBROWSER1");
  await page.locator("#user-auto-approval summary").click();
  await page.locator("#user-auto-approval-enabled").check();
  await page.locator("#user-auto-approval-domains").fill("EXAMPLE.COM");
  await page.getByRole("button", { name: "Save auto-approval", exact: true }).click();
  await page.getByText("Saved. Applies on the next message.", { exact: false }).waitFor();
  await page.reload();
  await page.locator('#users tr[data-id="UBROWSER1"]').waitFor();
  await page.locator("#user-auto-approval summary").click();
  assert.equal(await page.locator("#user-auto-approval-enabled").isChecked(), true);
  assert.equal(await page.locator("#user-auto-approval-domains").inputValue(), "example.com");
  await page.locator("#user-auto-approval-preview").click();
  await page.getByText("1 eligible users.", { exact: false }).waitFor();
  assert.equal((await getUser("UBROWSER1")).approved, false);
  await page.locator("#user-auto-approval-apply").click();
  await page.getByText("1 users approved after rechecking", { exact: false }).waitFor();
  assert.equal((await getUser("UBROWSER1")).approved, true);
  assert.equal((await getUser("UBROWSER1")).isAdmin, false);
  await page.waitForFunction(() => globalThis.document.querySelector('#users tr[data-id="UBROWSER1"]')?.textContent?.includes("Approved"));
  await page.locator('#users tr[data-id="UBROWSER1"]').click();
  await page.locator(".ud-approved").uncheck();
  await page.locator(".ud-save").click();
  await page.waitForFunction(() => globalThis.document.querySelector('#users tr[data-id="UBROWSER1"]')?.textContent?.includes("No access"));
  await page.locator("#user-auto-approval-preview").click();
  await page.getByText("0 eligible users.", { exact: false }).waitFor();
  assert.equal((await getUser("UBROWSER1")).autoApprovalBlocked, true);
  await page.locator("#user-auto-approval-domains").fill("*.example.com");
  await page.getByRole("button", { name: "Save auto-approval", exact: true }).click();
  await page.getByText("Enter exact email domains", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator("#user-auto-approval").evaluate((el: Element) => el.scrollWidth <= el.clientWidth), true);
  await clean(f);
});

test("Add user opens the new person; a typed Composio token and variable value never come back", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const f = await adminApp(t);
  const { page } = f;
  await open(f);
  await page.locator("#users table").waitFor();
  await page.locator("#add-user-toggle").click();
  await page.locator("#add-user-id").fill("U_USERS_ADDED");
  await page.locator('#add-user button[type="submit"]').click();
  await page.locator("#add-user").waitFor({ state: "hidden" });
  const drawer = page.locator("#user-drawer");
  await drawer.locator(".ud-id").getByText("U_USERS_ADDED", { exact: true }).waitFor();
  assert.equal(await page.locator('#users tr[data-id="U_USERS_ADDED"]').getAttribute("class"), "sel");
  assert.equal(await drawer.locator(".ud-composio-state").textContent(), "no token set");

  // The Composio token: a password field, saved with the profile, shown again only as a mask.
  assert.equal(await drawer.locator("input.ud-composio").getAttribute("type"), "password");
  await drawer.locator("input.ud-composio").fill(COMPOSIO_TOKEN);
  await drawer.locator(".ud-composio-label").fill("added person");
  await drawer.locator(".ud-save").click();
  await drawer.locator(".ud-saved").getByText("✓ saved").waitFor();
  assert.equal((await getUser("U_USERS_ADDED")).composioToken, COMPOSIO_TOKEN);
  assert.equal(await drawer.locator("input.ud-composio").inputValue(), `••••••••${COMPOSIO_TOKEN.slice(-4)}`);
  assert.equal(await drawer.locator(".ud-composio-label").inputValue(), "added person");
  assert.equal(await page.locator('#users tr[data-id="U_USERS_ADDED"] .tokdots em').getAttribute("class"), "set");

  // A personal variable: typed into a password field, emptied after saving, listed by name only.
  const secrets = drawer.locator(".ud-secrets");
  await secrets.locator(".secret-name").fill("USERS_FIXTURE_TOKEN");
  assert.equal(await secrets.locator(".secret-value").getAttribute("type"), "password");
  await secrets.locator(".secret-value").fill(VARIABLE_VALUE);
  await secrets.locator(".secret-save").click();
  await secrets.locator(".vars-table").getByText("USERS_FIXTURE_TOKEN").waitFor();
  assert.equal(await secrets.locator(".secret-value").inputValue(), "");
  assert.equal(await drawer.locator(".secret-state").textContent(), "1 set");
  // The other personal editors render their empty states.
  await drawer.locator(".ud-custom-mcps").getByText("No personal MCP servers.").waitFor();
  await drawer.locator(".ud-email-accounts").getByText("No personal email accounts.").waitFor();
  await clean(f);
});

test("coming back to Users keeps the open editor's unsaved input", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  await setUser("U_USERS_REVISIT", { name: "Revisit Person", approved: true, nudges: false });
  const f = await adminApp(t);
  const { page } = f;
  await open(f, "U_USERS_REVISIT");
  await page.locator('#users tr[data-id="U_USERS_REVISIT"]').click();
  const drawer = page.locator("#user-drawer");
  await drawer.locator(".ud-name").fill("Unsaved new name");
  await drawer.locator(".ud-admin").check();
  await drawer.locator(".ud-composio-label").fill("unsaved label");
  const reads = () => f.kit.filter((request) => request.method === "GET" && request.path === "/api/users").length;
  const before = reads();
  await page.locator('.nav-item[data-view="schedules"]').click();
  await page.locator("#view-schedules.active").waitFor();
  // Changed elsewhere meanwhile: the table shows it after the visit's fresh read.
  await setUser("U_USERS_REVISIT", { nudges: true });
  await page.locator('.nav-item[data-view="users"]').click();
  await page.locator("#view-users.active").waitFor();
  const row = page.locator('#users tr[data-id="U_USERS_REVISIT"]');
  await row.locator("td").nth(4).getByText("On", { exact: true }).waitFor();
  assert.equal(await row.getAttribute("class"), "sel", "the edited person stays selected");
  assert.ok(reads() > before, "the directory is read again on the visit");
  assert.equal(await drawer.locator(".ud-name").inputValue(), "Unsaved new name", "the typed name is still there");
  assert.equal(await drawer.locator(".ud-admin").isChecked(), true);
  assert.equal(await drawer.locator(".ud-composio-label").inputValue(), "unsaved label");
  // The kept editor still saves.
  await drawer.locator(".ud-save").click();
  await drawer.locator(".ud-saved").getByText("✓ saved").waitFor();
  const saved = await getUser("U_USERS_REVISIT");
  assert.equal(saved.name, "Unsaved new name");
  assert.equal(saved.isAdmin, true);
  assert.equal(saved.composioTokenLabel, "unsaved label");
  assert.equal(saved.nudges, false, "the kept editor's reminder setting is what it showed when opened");
  await clean(f);
});

test("a revoked approval names the conversations it left; a stored token is revealed only through the re-check; signing out sessions asks first", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const STORED = "ck_users-stored-token-revealed-only-8d27";
  await setUser("U_USERS_NAMED", { name: "Named Person", approved: true, composioToken: STORED });
  const entry = await upsertChannelEntry("C_USERS_RESTRICTED", { name: "restricted-room", type: "channel", isDM: false, platform: "slack" });
  await saveChannelMeta(entry.slug, { channelId: "C_USERS_RESTRICTED", access: "none", allowedUsers: ["U_USERS_NAMED"] });
  await setUser("U_USERS_OTHER_ADMIN", { name: "Other Admin", approved: true, isAdmin: true });
  ensureUserAdminAccount("U_USERS_OTHER_ADMIN");
  const f = await adminApp(t);
  const { page } = f;
  await open(f, "U_USERS_NAMED");
  assert.ok(!f.answers.some((answer) => answer.includes(STORED)), "the listing carries no stored token");
  await page.locator('#users tr[data-id="U_USERS_NAMED"]').click();
  const drawer = page.locator("#user-drawer");
  const token = drawer.locator("input.ud-composio");
  assert.equal(await token.inputValue(), `••••••••${STORED.slice(-4)}`);

  // Reveal: the shell checks the sign-in, asks this password-only fixture for the password once,
  // and the reveal route verifies it; the value lands in the field's value, never in markup.
  const checks: string[] = [];
  page.on("request", (request: any) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/secrets/reveal" || path === "/api/auth/me") checks.push(path);
  });
  const identity = await steadyRoutes(page, { "**/api/auth/me": (async (route: any) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), bootstrap: true } });
  }) as RouteAnswer });
  await drawer.locator(".ud-composio + .reveal-btn").click();
  await page.locator("#confirm-password").fill(PASSWORD);
  await page.locator("#confirm-ok").click();
  await page.waitForFunction((value: string) => (globalThis.document.querySelector("#user-drawer input.ud-composio") as HTMLInputElement | null)?.value === value, STORED);
  identity["**/api/auth/me"] = null;
  assert.deepEqual(checks.slice(0, 2), ["/api/auth/me", "/api/secrets/reveal"], "the shell checks the sign-in before revealing");
  assert.equal(await token.getAttribute("value"), null, "the value is never an attribute");
  assert.ok(!(await page.content()).includes(STORED), "a revealed value is a property, never markup");
  await drawer.locator(".ud-composio + .reveal-btn").click();
  assert.equal(await token.inputValue(), `ck_${"•".repeat(12)}${STORED.slice(-4)}`);

  // Revoking the approval takes the person off the restricted conversation's named members and
  // the editor says so after Save.
  await drawer.locator(".ud-approved").uncheck();
  await drawer.locator(".ud-save").click();
  await drawer.locator(".ud-saved").getByText("✓ saved. No longer a user, so removed from the named members of 1 conversation: restricted-room.").waitFor();
  assert.equal((await getUser("U_USERS_NAMED")).approved, false);
  assert.equal((await getUser("U_USERS_NAMED")).composioToken, STORED, "an untouched token is not rewritten");

  // Dashboard access: signing out another admin's sessions asks first; Cancel sends nothing.
  await page.locator('#users tr[data-id="U_USERS_OTHER_ADMIN"]').click();
  const revoke = drawer.locator('[data-dashboard="revoke"]');
  await revoke.waitFor();
  const revokes = () => f.kit.filter((request) => request.method === "POST" && request.path.endsWith("/revoke-sessions")).length;
  await revoke.click();
  await page.locator("#confirm-title").getByText("Sign out dashboard sessions?").waitFor();
  await page.locator("#confirm-cancel").click();
  assert.equal(revokes(), 0, "a cancelled sign-out sends nothing");
  await revoke.click();
  await page.locator("#confirm-ok").click();
  await drawer.locator('[data-dashboard="message"]').getByText("Dashboard sessions signed out.").waitFor();
  assert.equal(revokes(), 1);
  assert.ok(f.kit.some((request) => request.path === `/api/auth/users/U_USERS_OTHER_ADMIN/revoke-sessions`), "the sign-out goes through the page's client");
  await clean(f);
});
