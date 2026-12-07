// Admin → Skills as a page of the dashboard release (ui/admin-pages/skills.ts on ./skills/*,
// ui/views/skill-assignment-picker.ts and ui/views/plugin-summary.ts), mounted by the admin shell
// (public/app.js) in a real Chromium on the real admin web app with the working tree's release,
// under the narrowed admin script-src. The legacy view's browser assertions are carried over
// (test/skills-search-browser.test.js, skills-source-browser.test.js,
// skills-folder-issues-browser.test.js, and the Skills halves of
// organization-destinations-browser.test.js and skill-assignment-browser.test.js):
//
//   - the page is in the nav, opens from its own address and its tab's address, and every request
//     it makes carries X-CG-Request (the admin marker) and the tab's revision, reads and writes;
//   - search boxes take typing in order and search only on Enter, the Search button or Escape;
//     source cards open their own skills, governance switches persist, the catalog filters (source,
//     Skill file status) ask the server, a folder without SKILL.md is listed without governance;
//   - a skill's detail grants it in a conversation; conversations on Slack, Microsoft Teams and
//     Google Chat are offered and named the same way (grant, usage);
//   - a template's name and description drafts survive the picker's add and remove, Save posts the
//     chosen skills, and the picker and the page fit a narrow screen;
//   - organization grants: the shell's editor in the page, the grant tier navigation;
//   - secrets: a source token, the publishing token and the webhook secret are typed into password
//     fields that are emptied after saving and never reach the page or an answer it reads; a new
//     MCP access token is shown once and is gone when its tab is left;
//   - no inline style attribute (only CSS custom properties), no page error, zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
// Host-folder imports read only this fixture: one folder whose SKILL.md is nested (missing at the top).
const HOST_SKILLS = tempDir("cg-admin-skills-host-");
await mkdir(path.join(HOST_SKILLS, "synced", "nested"), { recursive: true });
await writeFile(path.join(HOST_SKILLS, "synced", "nested", "SKILL.md"), "# Nested\n");
process.env.GATEWAY_SKILL_SOURCES = HOST_SKILLS;

const { getOrgAccessGrants, saveSettings }: Record<string, any> = await import("../src/config/settings.js");
const { defaultChannelMeta, getChannelMeta, saveChannelMeta, setUser, upsertChannelEntry }: Record<string, any> = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { addSource, getSkill, getTemplate, upsertTemplate }: Record<string, any> = await import("../src/gateway/skills/catalog.js");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const ADMIN = "U_SKILLS_ADMIN";
const RUN_KEY = "cg-run-key-never-shown-skills-5d1e";
// Secrets typed into the page: none may come back in the page or in an answer it reads.
const SOURCE_TOKEN = "cgs_source-token-never-shown-41c7";
const PUBLISH_TOKEN = "github_pat_publish-token-never-shown-9b2a";
const WEBHOOK_SECRET = "webhook-secret-never-shown-e83f";
const SECRETS = [RUN_KEY, SOURCE_TOKEN, PUBLISH_TOKEN, WEBHOOK_SECRET];

const CONVERSATIONS = [
  { id: "C_SKILLS_GENERAL", name: "skills-general", platform: "slack" },
  { id: "teams:19:skills@thread.tacv2", name: "skills-teams-room", platform: "msteams" },
  { id: "gchat:spaces/AAAASKILLS", name: "skills-chat-space", platform: "googlechat" },
];

const caret = (page: any, id: string) => page.evaluate((elementId: string) => {
  const el = globalThis.document.getElementById(elementId) as HTMLInputElement;
  return { value: el.value, start: el.selectionStart, focused: globalThis.document.activeElement === el };
}, id);

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: "disposable-admin-skills-fixture", apiKey: RUN_KEY });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  const app = createWebApp({ uiSource: overlaySource() });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });
  const call = async (method: string, url: string, body?: unknown) => {
    const response = await fetch(`${base}${url}`, { method, headers: { cookie, "X-CG-Request": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, json: await response.json() as any };
  };
  const browser = await launchBrowser(t);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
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
    if (headers["x-cg-ui-client"]) kit.push({ method: request.method(), path: new URL(request.url()).pathname + new URL(request.url()).search, request: headers["x-cg-request"] });
  });
  page.on("response", async (response: any) => {
    if (!new URL(response.url()).pathname.startsWith("/api/")) return;
    try { answers.push(await response.text()); } catch { /* a redirect or an aborted read has no body */ }
  });
  return { base, call, page, errors, violations, kit, answers };
}

// The page's own checks after each scenario: the admin marker on every request it made, no
// secret in the page or in an answer it read, no inline style attribute, no error and no CSP
// violation.
// The kit's own reload gate, asked through the page's release (the module instance the page runs).
async function idle(page: any): Promise<boolean> {
  return page.evaluate(async () => {
    const entry = globalThis.performance.getEntriesByType("resource").map(e => e.name).find(name => /\/ui\/[^/]+\/kit\/release\.js$/.test(new URL(name).pathname));
    if (!entry) throw new Error("the page did not load the kit's release module");
    const release = await import(entry);
    return release.isIdle() as boolean;
  });
}

async function clean(f: Awaited<ReturnType<typeof adminApp>>) {
  assert.ok(f.kit.some((request) => request.path.startsWith("/api/skills/")), "the page made its own requests");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const html = await f.page.content();
  for (const secret of SECRETS) {
    assert.ok(!html.includes(secret), "no secret in the page");
    assert.ok(!f.answers.some((answer) => answer.includes(secret)), "nor in an answer the page read");
  }
  const styled = await f.page.evaluate(() => [...globalThis.document.querySelectorAll("#view-skills [style]")]
    .map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))));
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
}

async function folderSource(f: Awaited<ReturnType<typeof adminApp>>, label: string, slugs: string[]): Promise<number> {
  const dir = tempDir("cg-admin-skills-source-");
  for (const slug of slugs) {
    await mkdir(path.join(dir, slug));
    await writeFile(path.join(dir, slug, "SKILL.md"), `---\nname: ${slug}\ndescription: ${slug} admin skills browser fixture.\ncategory: Development\n---\n\n# ${slug}\n`);
  }
  const created = await f.call("POST", "/api/skills/sources", { kind: "folder", url: dir, label, mode: "auto" });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  return created.json.source.id;
}

test("Skills is a release page: search, sources and governance, filters, missing SKILL.md, grants across chat systems", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await adminApp(t);
  const { page } = f;
  const alphaId = await folderSource(f, "Alpha source", ["alpha-one", "alpha-two", "alpha-disabled"]);
  const betaId = await folderSource(f, "Beta source", ["beta-three"]);
  assert.equal((await f.call("POST", "/api/skills/catalog/alpha-disabled/governance", { enabled: false })).status, 200);
  await setUser("U_SKILLS_FOLDER", { name: "Folder User", skills: ["synced"] });
  for (const conversation of CONVERSATIONS) {
    const entry = await upsertChannelEntry(conversation.id, { name: conversation.name, type: "channel", isDM: false, platform: conversation.platform });
    await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: conversation.id, name: conversation.name, type: "channel", isDM: false, platform: conversation.platform }), skills: [] });
  }
  const catalogReads = () => f.kit.filter((request) => request.path.startsWith("/api/skills/catalog?")).length;

  await page.goto(`${f.base}/skills#sources`);
  await page.locator("#view-skills.active .skills-source-card").first().waitFor();
  assert.equal(await page.locator('.nav-item[data-view="skills"]').textContent().then((text: string) => text.trim()), "Skills");
  assert.equal(await page.locator('.skills-tab[data-tab="sources"]').getAttribute("aria-selected"), "true", "the address names the tab");
  assert.equal(await page.locator(".skills-source-card").count(), 2);
  assert.equal(await page.locator('#view-skills input[type="password"]').count(), 0, "the source list has no token controls");

  // ── a source's skills: the local search, its governance switches ──────────────────────────
  await page.getByRole("button", { name: /Alpha source/ }).click();
  await page.getByRole("switch", { name: "Enabled: alpha-disabled", exact: true }).waitFor();
  assert.equal(await page.locator(".skills-source-table tbody tr").count(), 3);
  assert.equal(await page.getByText("beta-three", { exact: true }).count(), 0, "only this source's skills");
  await page.locator("#source-skills-q").click();
  await page.locator("#source-skills-q").pressSequentially("two", { delay: 30 });
  assert.deepEqual(await caret(page, "source-skills-q"), { value: "two", start: 3, focused: true }, "characters land in order, caret after them");
  assert.equal(await page.locator(".skills-source-table tbody tr").count(), 3, "typing alone does not filter");
  await page.locator("#source-skills-q").press("Enter");
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".skills-source-table tbody tr").length === 1);
  assert.deepEqual(await caret(page, "source-skills-q"), { value: "two", start: 3, focused: true }, "the committed search keeps caret and focus");
  await page.locator("#source-skills-q").press("Escape");
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".skills-source-table tbody tr").length === 3);
  const change = async (name: string, key: string, slug: string, checked: boolean) => {
    const response = page.waitForResponse((r: any) => r.url().endsWith(`/catalog/${slug}/governance`) && r.request().method() === "POST");
    await page.getByRole("switch", { name, exact: true }).setChecked(checked);
    assert.equal((await response).status(), 200);
    await page.waitForFunction(() => globalThis.document.querySelector("#view-skills .skills-ok")?.textContent === "Skill governance updated.");
    assert.equal(key === "enabled" ? !getSkill(slug).deleted : getSkill(slug)[key], checked);
  };
  await change("Enabled: alpha-disabled", "enabled", "alpha-disabled", true);
  await change("Discoverable organization-wide: alpha-one", "discoverable", "alpha-one", false);
  await page.getByRole("switch", { name: "Mandatory: alpha-one", exact: true }).check();
  await page.waitForFunction(() => (globalThis.document.querySelector('[data-action="skill-discoverable"][data-slug="alpha-one"]') as HTMLInputElement | null)?.disabled);
  assert.equal(getSkill("alpha-one").discoverable, true, "mandatory also makes a skill discoverable");
  await page.reload();
  await page.locator('.skills-tab[data-tab="sources"]').click();
  await page.getByRole("button", { name: /Alpha source/ }).click();
  await page.getByRole("switch", { name: "Enabled: alpha-disabled", exact: true }).waitFor();
  assert.equal(await page.getByRole("switch", { name: "Enabled: alpha-disabled", exact: true }).isChecked(), true);
  assert.equal(await page.getByRole("switch", { name: "Mandatory: alpha-one", exact: true }).isChecked(), true);

  // ── the catalog: the server-side search, the source and Skill file status filters ─────────
  await page.locator('.skills-tab[data-tab="catalog"]').click();
  await page.locator("#skills-q").waitFor();
  assert.equal(page.url(), `${f.base}/skills#catalog`, "a tab is an address");
  const rows = '#view-skills .skills-table tbody tr[data-slug]:not([data-key^="issue:"])';
  assert.equal(await page.locator(rows).count(), 4);
  const issue = page.locator('#view-skills .skills-table tr[data-slug="synced"]');
  assert.match(await issue.textContent(), /Missing SKILL.md/);
  assert.match(await issue.textContent(), /Folder User/);
  assert.equal(await issue.locator("input,button").count(), 0, "a folder without SKILL.md offers no governance");
  const before = catalogReads();
  await page.locator("#skills-q").click();
  await page.locator("#skills-q").pressSequentially("beta", { delay: 30 });
  assert.deepEqual(await caret(page, "skills-q"), { value: "beta", start: 4, focused: true });
  assert.equal(catalogReads(), before, "no request while the reader types");
  await page.locator('[data-action="search"][data-search="skills-q"]').click();
  await page.waitForFunction((selector: string) => globalThis.document.querySelectorAll(selector).length === 1, rows);
  assert.ok(catalogReads() > before, "Search asks the server");
  assert.equal(await page.locator('#view-skills .skills-table tbody tr[data-slug="beta-three"]').count(), 1);
  await page.locator("#skills-q").press("Escape");
  await page.waitForFunction((selector: string) => globalThis.document.querySelectorAll(selector).length === 4, rows);
  assert.equal(await page.inputValue("#skills-q"), "");
  await page.getByRole("combobox", { name: "Source", exact: true }).selectOption(String(betaId));
  await page.waitForFunction(() => { const body = globalThis.document.querySelector("#view-skills .skills-table tbody")?.textContent ?? ""; return body.includes("beta-three") && !body.includes("alpha-one"); });
  await page.getByRole("combobox", { name: "Source", exact: true }).selectOption("");
  await page.waitForFunction((selector: string) => globalThis.document.querySelectorAll(selector).length === 4, rows);
  await page.getByRole("combobox", { name: "Skill file status", exact: true }).selectOption("1");
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#view-skills .skills-table tr[data-slug]").length === 1);
  assert.equal(await issue.count(), 1);
  await page.getByRole("combobox", { name: "Skill file status", exact: true }).selectOption("0");
  await page.waitForFunction(() => !globalThis.document.querySelector('#view-skills .skills-table tr[data-slug="synced"]'));
  await page.getByRole("combobox", { name: "Skill file status", exact: true }).selectOption("all");

  // ── a skill's detail: granting it in a conversation on each chat system ───────────────────
  await page.locator('#view-skills tr[data-slug="alpha-two"]').click();
  const grantSelect = page.locator("#grant-channel");
  await grantSelect.waitFor();
  const offered = await grantSelect.locator("option").allTextContents();
  for (const conversation of CONVERSATIONS) assert.ok(offered.some((text: string) => text.includes(conversation.name)), `${conversation.platform} conversation is offered by its name`);
  for (const conversation of CONVERSATIONS) {
    const slug = await grantSelect.locator("option", { hasText: conversation.name }).getAttribute("value");
    await grantSelect.selectOption(slug);
    const granted = page.waitForResponse((r: any) => r.url().endsWith(`/api/skills/profile/${encodeURIComponent(slug)}/grant`) && r.request().method() === "POST");
    await page.locator('#view-skills [data-action="grant"]').click();
    assert.equal((await granted).status(), 200);
    await page.getByText(`Granted alpha-two in ${conversation.name}`, { exact: false }).waitFor();
    assert.deepEqual((await getChannelMeta(slug)).skills, ["alpha-two"], `${conversation.platform} conversation holds the grant`);
  }
  // Usage names every conversation the same way.
  await page.locator('.skills-tab[data-tab="usage"]').click();
  const usageChannels = await page.locator("#usage-channel option").allTextContents();
  for (const conversation of CONVERSATIONS) assert.ok(usageChannels.includes(conversation.name), `${conversation.platform} conversation in the usage filter`);
  await page.locator("#usage-channel").selectOption({ label: CONVERSATIONS[1].name });
  const usage = page.waitForResponse((r: any) => r.url().includes("/api/skills/usage?channel="));
  await page.locator('#view-skills [data-action="load-usage"]').click();
  assert.equal((await usage).status(), 200);
  await page.getByText("Granted but never fired", { exact: false }).waitFor();
  assert.match(await page.locator("#view-skills").textContent(), /alpha-two/);

  // A narrow screen fits the source cards.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.skills-tab[data-tab="sources"]').click();
  await page.getByRole("button", { name: "← All sources" }).click();
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true, "source cards fit narrow screens");
  assert.ok(alphaId > 0);
  await clean(f);
});

test("Skills keeps secrets out of the page: source token, publishing token, webhook secret; an MCP token is shown once", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await adminApp(t);
  const { page } = f;
  const peer = addSource({ kind: "gateway", label: "Peer fixture", url: "https://peer.example.invalid", mode: "review", enabled: false });
  const writes = () => f.kit.filter((request) => request.method !== "GET");

  // ── a source's access token ───────────────────────────────────────────────────────────────
  await page.goto(`${f.base}/skills#sources`);
  await page.getByRole("button", { name: /Peer fixture/ }).click();
  await page.locator(".skills-source-settings summary").click();
  const sourceSecret = page.locator(`#source-secret-${peer.id}`);
  assert.equal(await sourceSecret.getAttribute("type"), "password");
  await sourceSecret.fill(SOURCE_TOKEN);
  const savedToken = page.waitForResponse((r: any) => r.url().endsWith(`/api/skills/sources/${peer.id}`) && r.request().method() === "PUT");
  await page.locator(`[data-action="save-source-secret"][data-id="${peer.id}"]`).click();
  const tokenAnswer = await savedToken;
  assert.equal(tokenAnswer.status(), 200);
  assert.equal(tokenAnswer.request().postDataJSON().secret, SOURCE_TOKEN, "the token is sent once, in the write");
  await page.getByText("Source token saved.", { exact: true }).waitFor();
  assert.equal(await sourceSecret.inputValue(), "", "the field is emptied");
  assert.equal(await sourceSecret.getAttribute("value"), null, "and never held in an attribute");
  // The page learns only that a token is saved (the reload after the write).
  await page.locator(`[data-action="clear-source-secret"][data-id="${peer.id}"]`).waitFor();
  assert.match(await sourceSecret.getAttribute("placeholder"), /Token saved/);

  // ── publishing to Git and the webhook ─────────────────────────────────────────────────────
  await page.locator('.skills-tab[data-tab="sync"]').click();
  await page.locator("#pub-token").fill(PUBLISH_TOKEN);
  await page.locator("#pub-subpath").fill("team-skills");
  const published = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator('#view-skills [data-action="save-publish"]').click();
  const publishAnswer = await published;
  assert.equal(publishAnswer.status(), 200);
  assert.equal(publishAnswer.request().postDataJSON().skillsPublishGithubToken, PUBLISH_TOKEN);
  assert.equal(publishAnswer.request().postDataJSON().skillsPublishSubpath, "team-skills");
  await page.getByText("GitHub token — set", { exact: false }).waitFor();
  assert.equal(await page.locator("#pub-token").inputValue(), "");
  await page.locator("#hook-secret").fill(WEBHOOK_SECRET);
  await page.locator('#view-skills [data-action="save-webhook"]').click();
  await page.getByText("Webhook secret — set", { exact: false }).waitFor();
  assert.equal(await page.locator("#hook-secret").inputValue(), "");
  // An empty secret is refused in words, without a request.
  const writesBefore = writes().length;
  await page.locator('#view-skills [data-action="save-webhook"]').click();
  await page.getByText("Enter a secret first.", { exact: true }).waitFor();
  assert.equal(writes().length, writesBefore);
  // The catalog settings save the two numbers.
  await page.locator("#skills-warn").fill("7000");
  const settingsSaved = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator('#view-skills [data-action="save-settings"]').click();
  assert.deepEqual((await settingsSaved).request().postDataJSON(), { skillsSyncIntervalMinutes: 60, skillsContextWarnTokens: 7000 });

  // ── an MCP access token: shown once ───────────────────────────────────────────────────────
  await page.locator('.skills-tab[data-tab="mcp"]').click();
  // A person's own token is minted from chat with the credential tool (0.7.3).
  assert.match(await page.locator("#view-skills").textContent(), /tokens are minted by each person from chat \(add_credential with type skill_token\)/);
  await page.locator("#tok-name").fill("Laptop fixture");
  await page.locator("#tok-scope-propose").check();
  const minted = page.waitForResponse((r: any) => r.url().endsWith("/api/skills/tokens") && r.request().method() === "POST");
  await page.locator('#view-skills [data-action="create-token"]').click();
  const mintedAnswer = await minted;
  assert.deepEqual(mintedAnswer.request().postDataJSON(), { name: "Laptop fixture", scopes: ["read", "propose"] });
  const token = (await mintedAnswer.json()).token as string;
  assert.ok(token.length > 10);
  assert.equal(await page.locator("#skills-new-token").textContent(), token, "the new token is shown");
  assert.match(await page.locator("#view-skills").textContent(), /copy it now, it will not be shown again/);
  const overview = await f.call("GET", "/api/skills/overview");
  assert.ok(!JSON.stringify(overview.json).includes(token), "the token listing carries no value");
  assert.ok(overview.json.tokens.some((t: any) => t.name === "Laptop fixture"));
  // Refresh reads everything again and keeps the token on its tab, as the server's page did.
  const refreshed = page.waitForResponse((r: any) => r.url().endsWith("/api/skills/overview") && r.request().method() === "GET");
  await page.locator("#skills-refresh").click();
  await refreshed;
  await page.getByText("Laptop fixture", { exact: false }).first().waitFor();
  assert.equal(await page.locator("#skills-new-token").textContent(), token, "Refresh keeps the new token");
  await page.locator('.skills-tab[data-tab="catalog"]').click();
  await page.locator('.skills-tab[data-tab="mcp"]').click();
  await page.getByText("Laptop fixture", { exact: false }).first().waitFor();
  assert.equal(await page.locator("#skills-new-token").count(), 0, "leaving the tab drops the token");
  assert.ok(!(await page.content()).includes(token), "the value is gone from the page");
  // Revoke, then delete.
  await page.locator('#view-skills [data-action="revoke-token"]').first().click();
  await page.getByText("Token revoked.", { exact: true }).waitFor();
  await page.locator('#view-skills [data-action="delete-token"]').first().click();
  await page.getByText("Token deleted.", { exact: true }).waitFor();

  // The secrets reached the server, never the page.
  const settings = await f.call("GET", "/api/settings");
  assert.equal(settings.json.hasSkillsPublishGithubToken ?? true, true);
  for (const answer of [settings, overview, await f.call("GET", "/api/skills/sources")]) {
    for (const secret of SECRETS) assert.ok(!JSON.stringify(answer.json).includes(secret), "listings carry has-flags only");
  }
  await clean(f);
});

test("Skills templates and organization grants: drafts survive the picker, Save posts the skills, the shell's grants editor", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await adminApp(t);
  const { page } = f;
  const first = await folderSource(f, "Picker alpha source", ["picker-template", "picker-shared"]);
  const second = await folderSource(f, "Picker beta source", ["picker-available", "picker-other"]);
  upsertTemplate({ slug: "picker-development", name: "Picker Development", skills: ["picker-template", "picker-shared"] });

  // ── templates ─────────────────────────────────────────────────────────────────────────────
  await page.goto(`${f.base}/skills#templates`);
  await page.locator("#skills-summary .stat").first().waitFor();
  await page.locator("#template-select").selectOption("picker-development");
  const picker = page.locator("#template-skills-picker");
  await picker.locator("[data-picker-active]").waitFor();
  // A pick alone is an unsaved change: the tab is not idle for a reload.
  assert.equal(await idle(page), true, "an opened template with no change is idle");
  await picker.getByRole("button", { name: "Remove picker-shared", exact: true }).click();
  assert.equal(await idle(page), false, "a picked skill keeps the tab from reloading");
  await picker.getByRole("button", { name: "Add picker-shared", exact: true }).click();
  await page.locator("#tpl-name").fill("Updated picker development");
  await page.locator("#tpl-desc").fill("Draft description survives skill actions.");
  await picker.locator("[data-picker-source]").selectOption(`source:${second}`);
  await picker.locator("[data-picker-query]").fill("available");
  assert.equal(await picker.locator("[data-picker-available] [data-skill]").count(), 1);
  await picker.getByRole("button", { name: "Add picker-available", exact: true }).click();
  assert.equal(await page.evaluate(() => (globalThis.document.activeElement as HTMLElement | null)?.getAttribute("aria-label")), "Remove picker-available", "the keyboard follows the skill");
  await picker.locator("[data-picker-query]").fill("");
  await picker.locator("[data-picker-source]").selectOption(`source:${first}`);
  await picker.getByRole("button", { name: "Remove picker-template", exact: true }).click();
  assert.equal(await page.locator("#tpl-name").inputValue(), "Updated picker development");
  assert.equal(await page.locator("#tpl-desc").inputValue(), "Draft description survives skill actions.");
  const templateSaved = page.waitForResponse((r: any) => r.url().endsWith("/api/skills/templates") && r.request().method() === "POST");
  await page.locator('[data-action="save-template"]').click();
  assert.equal((await templateSaved).status(), 200);
  assert.deepEqual(getTemplate("picker-development").skills.sort(), ["picker-available", "picker-shared"]);
  await page.reload();
  await page.locator("#skills-summary .stat").first().waitFor();
  await page.locator("#template-select").selectOption("picker-development");
  await picker.locator("[data-picker-active]").waitFor();
  assert.equal(await page.locator("#tpl-name").inputValue(), "Updated picker development");
  assert.equal(await page.locator("#tpl-desc").inputValue(), "Draft description survives skill actions.");
  assert.equal(await picker.locator("[data-picker-active] [data-skill]").count(), 2);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await picker.evaluate((el: Element) => el.scrollWidth <= el.clientWidth), true, "the template picker does not overflow");
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true, "the page fits a narrow screen");
  await page.setViewportSize({ width: 1440, height: 1000 });

  // ── organization grants: the shell's editor, saved with the Settings version ─────────────
  const alpha = page.locator('#org-grants-editor input[value="picker-other"]');
  await page.locator('.skills-tab[data-tab="organization"]').click();
  assert.equal(page.url(), `${f.base}/skills#organization`);
  assert.equal(await idle(page), true, "the organization grants with no change are idle");
  await alpha.check();
  assert.equal(await idle(page), false, "an unsaved grant keeps the tab from reloading");
  const grantsSaved = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator("#org-grants-save").click();
  const grantAnswer = await grantsSaved;
  assert.equal(grantAnswer.status(), 200);
  assert.deepEqual(Object.keys(grantAnswer.request().postDataJSON()).sort(), ["accessGrants", "connectSlack", "settingsVersion"]);
  assert.ok(getOrgAccessGrants().skills.includes("picker-other"));
  await page.locator("#org-grants-status", { hasText: "Grants saved" }).waitFor();
  assert.equal(await idle(page), true, "saved grants are idle again");
  // The detail's organization action edits the same policy.
  await page.locator('.skills-tab[data-tab="catalog"]').click();
  await page.locator('#view-skills tr[data-slug="picker-other"]').click();
  await page.locator('#view-skills [data-action="org-revoke"]').click();
  await page.locator('#view-skills [data-action="org-grant"]').waitFor();
  assert.ok(!getOrgAccessGrants().skills.includes("picker-other"));
  // The grant tier opens the other tiers' editors.
  await page.locator('.skills-tab[data-tab="organization"]').click();
  await page.locator("#org-grant-tier").selectOption("user");
  await page.locator("#view-users.active").waitFor();
  await page.goto(`${f.base}/skills#organization`);
  await page.locator("#org-grants-editor input").first().waitFor();
  assert.equal(await page.locator("#skills-organization").isVisible(), true);
  assert.equal(await page.locator("#skills-body").isHidden(), true);
  await clean(f);
});
