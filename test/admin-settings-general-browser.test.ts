// Admin → Settings as a page of the dashboard release (ui/admin-pages/settings.ts with its
// sections under ui/admin-pages/settings/), in a real Chromium on the real admin web app with the
// working tree's release, under the narrowed admin script-src:
//
//   - it opens from the nav and from its own address, mounted by the kit under the legacy view's
//     title, with every category in its order: the page's own (messages, calls, appearance,
//     automation, access, admin access, license, system) and the admin shell's (connections,
//     integrations, agent, engine licenses) placed among them;
//   - the category rail and the search reach a field and focus it, and Escape leaves the category;
//   - one Save sends only what moved since the page was painted, with the version it was painted
//     from, from the page's own sections and the shell's alike; a save after another writer is
//     refused, nothing is written, and the page repaints and names what changed elsewhere;
//   - a write-only token shows only its last four characters and is revealed only through the
//     shell's re-check (its identity read, then POST /api/secrets/reveal);
//   - the reminder reset applies to people on all three chat systems alike, after the shell's
//     confirmation; the daemon restart sends nothing when its confirmation is cancelled;
//   - every request the page makes carries X-CG-Request (the admin marker) and the tab's revision,
//     reads and writes alike; an edited page holds a revoked release's reload behind the blocking
//     banner, and a refusal that is not the version check is only a message; no secret value is in the page or in a listing it reads; no inline
//     style attribute in the page's own sections; no page error and zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
testLicenseEnv();
const { getSettings, saveSettings } = await import("../src/config/settings.js");
const { getUsers, setUser } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");
const { openSetting } = await import("./settings-navigation-helper.js");

const ADMIN = "USETGENADMIN";
const PASSWORD = "disposable-settings-general-fixture";
const TOKEN = "container-token-fixture-never-shown-4k2p";
// Sections the page renders itself: the inline-style check covers these (the shell's own sections
// keep their legacy markup until part 2 moves them).
// The page's category order (ui/admin-pages/settings.ts SECTION_ORDER).
const SECTION_ORDER = ["connection", "messaging", "calls", "integrations", "appearance", "agent", "engine-licenses", "automation", "access", "admin-access", "license", "system"];
const OWN = ["messaging", "calls", "appearance", "automation", "access", "admin-access", "license", "system"];

// The same three people, one on each chat system.
const PEOPLE = [
  { id: "U_SET_ANA", name: "Ana Member", platform: "slack" },
  { id: "29:set-bo", name: "Bo Member", platform: "msteams" },
  { id: "set-cy@example.com", name: "Cy Member", platform: "googlechat" },
];

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: PASSWORD, apiKey: "" });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  // The app is plain JavaScript: its inferred option types are narrower than what it accepts.
  const createApp = createWebApp as (options: Record<string, unknown>) => ReturnType<typeof createWebApp>;
  const app = createApp({ uiSource: overlaySource(), slack: { snapshot: () => ({ connected: false, status: "disconnected" }), getClient: () => null } });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  // The shell's script-src names this origin when it is the configured public address.
  saveSettings({ publicUrl: base });
  const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  // Every request a release page makes names the revision it runs (X-CG-UI-Client).
  const kit: { method: string; path: string; request: string | undefined; body: string | null }[] = [];
  page.on("request", (request: any) => {
    const headers = request.headers();
    const url = new URL(request.url());
    if (headers["x-cg-ui-client"]) kit.push({ method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"], body: request.postData() });
  });
  return { base, get, page, errors, violations, kit };
}

type Fixture = Awaited<ReturnType<typeof adminApp>>;

// The page's own checks after each scenario.
async function clean(f: Fixture, secrets: readonly string[], listings: readonly string[]) {
  assert.ok(f.kit.length > 0, "the page made its own requests");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const html = await f.page.content();
  for (const secret of secrets) assert.ok(!html.includes(secret), "no secret value is in the page");
  for (const path of listings) {
    const answer = await f.get(path);
    for (const secret of secrets) assert.ok(!answer.includes(secret), `nor in ${path}`);
  }
  const styled = await f.page.evaluate((own: string[]) => [
    ...globalThis.document.querySelectorAll("#settings-bar [style], #settings-bar[style]"),
    ...own.flatMap((sec) => [...globalThis.document.querySelectorAll(`#set-${sec}[style], #set-${sec} [style]`)]),
  ].map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))), OWN);
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
}

const putBody = (f: Fixture, index = -1) => {
  const puts = f.kit.filter((request) => request.method === "PUT" && request.path === "/api/settings");
  return JSON.parse(puts.at(index)!.body!);
};

test("Settings is a release page: navigation, search, one diff save and the version check", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  saveSettings({ showMessageCost: true, scheduleMaxPerChannel: 20, scheduleMinIntervalMinutes: 60, noResponseReminderHours: 24, defaultChannelAccess: "approved", trustProxy: "", containerClaudeOauthToken: TOKEN });
  const f = await adminApp(t);
  const { page } = f;

  await page.goto(`${f.base}/overview`);
  const item = page.locator('.nav-item[data-view="settings"]');
  assert.equal(await item.getAttribute("href"), "/settings");
  await item.click();
  await page.locator("#settings-body > .setsec[data-sec=\"system\"]").waitFor({ state: "attached" });
  await page.waitForFunction(() => (globalThis.document.getElementById("set-sched-max") as HTMLInputElement | null)?.value === "20");
  assert.equal(new URL(page.url()).pathname, "/settings");
  assert.equal(await page.title(), "Settings — ChannelGate");
  // Every category once, in the page's order, the shell's own among them.
  const order = await page.locator("#settings-body > .setsec").evaluateAll((sections: HTMLElement[]) => sections.map((el) => el.dataset.sec));
  assert.deepEqual(order, SECTION_ORDER);
  const rail = await page.locator("#settings-nav [data-sec]").evaluateAll((items: HTMLElement[]) => items.map((el) => el.dataset.sec));
  assert.deepEqual(rail, SECTION_ORDER);
  assert.equal(await page.locator("#settings-legacy").count(), 1);
  assert.equal(await page.locator("#settings-legacy > *").count(), 0, "the shell's sections moved into the page");
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "All changes saved");

  // The write-only token: its last four characters only, never an attribute.
  const token = page.locator("#set-container-claude-token");
  assert.equal(await token.inputValue(), `${"•".repeat(8)}4k2p`);
  assert.equal(await token.getAttribute("value"), null);

  // The search reaches a field in another category and focuses it.
  const search = page.locator("#settings-search");
  await search.fill("public URL");
  await page.locator("#settings-results button").filter({ hasText: /externally-reachable/i }).first().click();
  assert.equal(await page.locator("#settings-category").inputValue(), "system");
  assert.equal(await page.locator("#set-public-url").evaluate((el: HTMLElement) => el === el.ownerDocument.activeElement), true);
  assert.equal(await search.inputValue(), "");
  await search.fill("unmatched-settings-fixture-5520");
  await page.locator("#settings-no-results").waitFor();
  await search.press("Escape");
  assert.equal(await page.locator("#settings-category").inputValue(), "system");

  // Edits in the page's sections and in one the shell still renders, then one Save.
  await openSetting(page, "#set-show-message-cost");
  await page.locator("#set-show-message-cost").uncheck();
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "Unsaved changes");
  await openSetting(page, "#set-sched-max");
  await page.locator("#set-sched-max").fill("44");
  await openSetting(page, "#set-channel-access");
  await page.locator("#set-channel-access").selectOption("admins");
  await openSetting(page, "#set-trust-proxy");
  await page.locator("#set-trust-proxy").selectOption("cloudflare");
  const versionBefore = JSON.parse(await f.get("/api/settings")).settingsVersion;
  const saved = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator("#save-settings").click();
  assert.equal((await saved).status(), 200);
  await page.locator("#settings-saved", { hasText: "✓ saved" }).waitFor();
  const body = putBody(f);
  assert.deepEqual(Object.keys(body).sort(), ["connectSlack", "defaultChannelAccess", "scheduleMaxPerChannel", "settingsVersion", "showMessageCost", "trustProxy"]);
  assert.equal(body.settingsVersion, versionBefore);
  assert.equal(body.connectSlack, false);
  const stored = getSettings() as Record<string, unknown>;
  assert.equal(stored.showMessageCost, false);
  assert.equal(stored.scheduleMaxPerChannel, 44);
  assert.equal(stored.defaultChannelAccess, "admins");
  assert.equal(stored.trustProxy, "cloudflare");
  assert.equal(stored.containerClaudeOauthToken, TOKEN, "an untouched token is not sent");
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "All changes saved");

  // Another writer moves a setting while the page sits open: the next save is refused, writes
  // nothing, and the page repaints from the refusal and names what moved.
  saveSettings({ noResponseReminderHours: 7 });
  await openSetting(page, "#set-sched-min");
  await page.locator("#set-sched-min").fill("90");
  const refused = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator("#save-settings").click();
  assert.equal((await refused).status(), 409);
  await page.locator("#settings-saved", { hasText: "Changed elsewhere: noResponseReminderHours." }).waitFor();
  assert.deepEqual(Object.keys(putBody(f)).sort(), ["connectSlack", "scheduleMinIntervalMinutes", "settingsVersion"]);
  assert.equal((getSettings() as Record<string, unknown>).scheduleMinIntervalMinutes, 60, "a refused save writes nothing");
  assert.equal(await page.locator("#set-nudge-hours").inputValue(), "7");
  assert.equal(await page.locator("#set-sched-min").inputValue(), "60");

  // Leaving and coming back keeps the mounted page and its state.
  await page.locator('.nav-item[data-view="users"]').click();
  await page.waitForFunction(() => globalThis.document.getElementById("view-users")?.classList.contains("active"));
  await page.goBack();
  await page.locator("#set-sched-max").waitFor();
  assert.equal(await page.locator("#set-sched-max").inputValue(), "44");

  await clean(f, [TOKEN], ["/api/settings"]);
});

test("Settings actions: the token reveal re-checks the sign-in, reminders reset across chat systems, restart can be cancelled", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  for (const person of PEOPLE) await setUser(person.id, { name: person.name, approved: true, platform: person.platform, nudges: true });
  saveSettings({ defaultNudges: false, containerClaudeOauthToken: TOKEN });
  const f = await adminApp(t);
  const { page } = f;
  await page.goto(`${f.base}/settings`);
  await page.waitForFunction(() => (globalThis.document.getElementById("set-container-claude-token") as HTMLInputElement | null)?.value.endsWith("4k2p"));
  assert.equal(await page.title(), "Settings — ChannelGate");

  // The reveal goes through the shell's re-check: its identity read, then the reveal route. This
  // fixture signs in with the admin password and no passkey, so the shell asks for the password.
  const revealed: string[] = [];
  page.on("request", (request: any) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/secrets/reveal" || path === "/api/auth/me") revealed.push(path);
  });
  await page.route("**/api/auth/me", async (route: any) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), bootstrap: true } });
  });
  await openSetting(page, "#set-container-claude-token");
  const token = page.locator("#set-container-claude-token");
  await page.locator("#set-system .reveal-wrap:has(#set-container-claude-token) .reveal-btn").click();
  await page.locator("#confirm-password").fill(PASSWORD);
  await page.locator("#confirm-ok").click();
  await page.waitForFunction((value: string) => (globalThis.document.getElementById("set-container-claude-token") as HTMLInputElement | null)?.value === value, TOKEN);
  assert.deepEqual(revealed, ["/api/auth/me", "/api/secrets/reveal"]);
  await page.unroute("**/api/auth/me");
  assert.ok(!(await page.content()).includes(TOKEN), "a revealed value is a property, never markup");
  await page.locator("#set-system .reveal-wrap:has(#set-container-claude-token) .reveal-btn").click();
  assert.equal(await token.inputValue(), `con${"•".repeat(12)}4k2p`);
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "All changes saved", "a reveal is not an edit");

  // The reminder reset: the shell's confirmation, then every person on every chat system alike.
  await openSetting(page, "#reset-nudges");
  await page.locator("#reset-nudges").click();
  await page.locator("#confirm-title", { hasText: "Turn no-response reminders OFF for every user?" }).waitFor();
  await page.locator("#confirm-ok").click();
  await page.locator("#confirm-title", { hasText: "Reminders applied" }).waitFor();
  await page.locator("#confirm-ok").click();
  const users = await getUsers() as Record<string, { nudges?: boolean }>;
  for (const person of PEOPLE) assert.equal(users[person.id]?.nudges, false, `${person.platform} person reset`);
  assert.ok(f.kit.some((request) => request.method === "POST" && request.path === "/api/users/reset-nudges"));

  // The restart asks first; cancelling sends nothing.
  await openSetting(page, "#restart-daemon");
  await page.locator("#restart-daemon").click();
  await page.locator("#confirm-title", { hasText: "Restart the daemon?" }).waitFor();
  await page.locator("#confirm-cancel").click();
  assert.equal(f.kit.some((request) => request.path.startsWith("/api/daemon/restart")), false);

  await clean(f, [TOKEN], ["/api/settings", "/api/users"]);
});

test("an edited Settings page is held against a revoked release: the banner shows, the edit stays, and the refusal is a message", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  saveSettings({ scheduleMaxPerChannel: 20 });
  const f = await adminApp(t);
  const { page } = f;
  await page.goto(`${f.base}/settings`);
  await page.waitForFunction(() => (globalThis.document.getElementById("set-sched-max") as HTMLInputElement | null)?.value === "20");
  await page.evaluate(() => { (globalThis as any).__sameTab = true; });
  await openSetting(page, "#set-sched-max");
  await page.locator("#set-sched-max").fill("31");
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "Unsaved changes");

  // The release this tab runs is revoked: the Save is refused with ui_reload_required.
  await page.route("**/api/settings", (route: any) => (route.request().method() === "PUT"
    ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Reload the page.", code: "ui_reload_required" }) })
    : route.continue()));
  await page.locator("#save-settings").click();
  await page.locator("#cg-reload-banner").waitFor();
  await page.locator("#settings-saved", { hasText: "✗ Reload the page." }).waitFor();
  assert.equal(await page.evaluate(() => (globalThis as any).__sameTab), true, "the edited tab is not reloaded");
  assert.equal(await page.locator("#set-sched-max").inputValue(), "31", "the edit is kept");
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "Unsaved changes", "the page is not repainted from the refusal");
  assert.equal((getSettings() as Record<string, unknown>).scheduleMaxPerChannel, 20, "nothing was written");
  await page.unroute("**/api/settings");

  await clean(f, [], ["/api/settings"]);
});
