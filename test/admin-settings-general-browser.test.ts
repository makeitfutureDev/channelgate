// Admin → Settings as a page of the dashboard release (ui/admin-pages/settings.ts with its
// sections under ui/admin-pages/settings/), in a real Chromium on the real admin web app with the
// working tree's release, under the narrowed admin script-src:
//
//   - it opens from the nav and from its own address, mounted by the kit under the legacy view's
//     title, with every category in its order (the chat connections, integrations, agent and engine
//     license sections are covered by admin-settings-platforms-engines-browser.test.ts);
//   - the category rail and the search reach a field and focus it, and Escape leaves the category;
//   - one Save sends only what moved since the page was painted, with the version it was painted
//     from; a save after another writer is
//     refused, nothing is written, and the page repaints and names what changed elsewhere;
//   - a write-only token shows only its last four characters and is revealed only through the
//     shell's re-check (its identity read, then POST /api/secrets/reveal);
//   - the reminder reset applies to people on all three chat systems alike, after the shell's
//     confirmation; the daemon restart sends nothing when its confirmation is cancelled;
//   - the declared fields follow GET /api/settings/schema: a setting that counts only after a
//     restart says so beside its label, a range comes from the schema, and a save whose answer
//     lists restartNeeded names those settings on the Save bar with a link to Restart daemon;
//     against a daemon without the schema route the page still paints and saves;
//   - every request the page makes carries X-CG-Request (the admin marker) and the tab's revision,
//     reads and writes alike; an edited page holds a revoked release's reload behind the blocking
//     banner, and a refusal that is not the version check is only a message; no secret value is in the page or in a listing it reads; no inline
//     style attribute in the page's own sections; no page error and zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { RouteAnswer } from "./ui-browser-fixture.ts";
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
const { cspCollector, launchBrowser, overlaySource, steadyRoutes } = await import("./ui-browser-fixture.ts");
const { openSetting } = await import("./settings-navigation-helper.js");

const ADMIN = "USETGENADMIN";
const PASSWORD = "disposable-settings-general-fixture";
const TOKEN = "container-token-fixture-never-shown-4k2p";
// The page's category order (ui/admin-pages/settings.ts SECTION_ORDER); the page renders every one,
// and the inline-style check covers them all.
const SECTION_ORDER = ["connection", "messaging", "calls", "integrations", "appearance", "agent", "engine-licenses", "automation", "access", "admin-access", "license", "guide", "system"];
const OWN = SECTION_ORDER;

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
  // Every category once, in the page's order.
  const order = await page.locator("#settings-body > .setsec").evaluateAll((sections: HTMLElement[]) => sections.map((el) => el.dataset.sec));
  assert.deepEqual(order, SECTION_ORDER);
  const rail = await page.locator("#settings-nav [data-sec]").evaluateAll((items: HTMLElement[]) => items.map((el) => el.dataset.sec));
  assert.deepEqual(rail, SECTION_ORDER);
  assert.equal(await page.locator("#settings-legacy").count(), 0, "the shell holds no Settings section");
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

  // Edits in several sections, then one Save.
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
  const identity = await steadyRoutes(page, { "**/api/auth/me": (async (route: any) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), bootstrap: true } });
  }) as RouteAnswer });
  await openSetting(page, "#set-container-claude-token");
  const token = page.locator("#set-container-claude-token");
  await page.locator("#set-system .reveal-wrap:has(#set-container-claude-token) .reveal-btn").click();
  await page.locator("#confirm-password").fill(PASSWORD);
  await page.locator("#confirm-ok").click();
  await page.waitForFunction((value: string) => (globalThis.document.getElementById("set-container-claude-token") as HTMLInputElement | null)?.value === value, TOKEN);
  assert.deepEqual(revealed, ["/api/auth/me", "/api/secrets/reveal"]);
  identity["**/api/auth/me"] = null;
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

  await clean(f, [], ["/api/settings"]);
});

const GEMINI = "gemini-fixture-key-never-shown-8w4n";

test("declared fields follow the schema: the restart note, the declared range, and the Save bar names what waits for a restart", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  saveSettings({ scheduleMaxPerChannel: 20, scheduleMinIntervalMinutes: 60, geminiApiKey: GEMINI });
  t.after(() => saveSettings({ geminiApiKey: "" }));
  const f = await adminApp(t);
  const { page } = f;
  // This daemon declares no restart setting the page draws: the schema answer marks one, with a
  // narrower range, as a later daemon could.
  await page.route("**/api/settings/schema", async (route: any) => {
    const response = await route.fetch();
    const schema = await response.json();
    for (const field of schema.fields) {
      if (field.name === "scheduleMaxPerChannel") Object.assign(field, { applies: "restart", write: { ...field.write, max: 500 } });
    }
    await route.fulfill({ response, json: schema });
  });
  let restartAnswer = true;
  await page.route("**/api/settings", async (route: any) => {
    if (route.request().method() !== "PUT" || !restartAnswer) return route.continue();
    const response = await route.fetch();
    const answer = await response.json();
    await route.fulfill({ response, json: { ...answer, restartNeeded: ["scheduleMaxPerChannel", "skillsSyncIntervalMinutes"] } });
  });
  await page.goto(`${f.base}/settings`);
  await page.waitForFunction(() => (globalThis.document.getElementById("set-sched-max") as HTMLInputElement | null)?.value === "20");
  assert.ok(f.kit.some((request) => request.method === "GET" && request.path === "/api/settings/schema"), "the page read the schema");

  // The note sits beside that setting's label, and nowhere else.
  await page.locator("label:has(#set-sched-max) > span > .restart-note", { hasText: "Takes effect after a restart" }).waitFor({ state: "attached" });
  assert.equal(await page.locator("#settings-body .restart-note").count(), 1);
  // The search names the field by its label alone.
  await page.locator("#settings-search").fill("Max enabled schedules");
  const hit = page.locator("#settings-results button").filter({ hasText: /Max enabled schedules per channel/ }).first();
  assert.doesNotMatch(await hit.textContent() ?? "", /Takes effect/);
  await page.locator("#settings-search").press("Escape");
  assert.equal(await page.locator("#set-sched-max").getAttribute("max"), "500");
  assert.equal(await page.locator("#set-sched-max").getAttribute("min"), "1");
  // The secret's state from the schema's listing paths: its last four only, never an attribute.
  assert.equal(await page.locator("#gemini-api-key-state").textContent(), "set · ••••8w4n");
  assert.equal(await page.locator("#set-gemini-api-key").inputValue(), `${"•".repeat(8)}8w4n`);
  assert.equal(await page.locator("#set-gemini-api-key").getAttribute("value"), null);
  assert.equal(await page.locator("#settings-restart-needed").isHidden(), true);

  // A value past the declared range is saved at its end; the answer names what waits for a restart.
  await openSetting(page, "#set-sched-max");
  await page.locator("#set-sched-max").fill("900");
  const saved = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator("#save-settings").click();
  assert.equal((await saved).status(), 200);
  await page.locator("#settings-saved", { hasText: "✓ saved" }).waitFor();
  assert.deepEqual(putBody(f), { connectSlack: false, scheduleMaxPerChannel: 500, settingsVersion: putBody(f).settingsVersion });
  assert.equal((getSettings() as Record<string, unknown>).scheduleMaxPerChannel, 500);
  await page.locator("#settings-restart-needed").waitFor();
  assert.equal(await page.locator("#settings-restart-text").textContent(), "Waiting for a restart: Max enabled schedules per channel, skillsSyncIntervalMinutes.");
  // The link opens System › Restart daemon.
  await page.locator("#settings-restart-link").click();
  assert.equal(await page.locator("#settings-category").inputValue(), "system");
  assert.equal(await page.locator("#restart-daemon").evaluate((el: HTMLElement) => el === el.ownerDocument.activeElement), true);
  assert.equal(await page.locator("#set-system details.danger").evaluate((el: HTMLDetailsElement) => el.open), true);

  // The next save's answer names nothing: the line goes.
  restartAnswer = false;
  await openSetting(page, "#set-sched-min");
  await page.locator("#set-sched-min").fill("61");
  await page.locator("#save-settings").click();
  await page.locator("#settings-saved", { hasText: "✓ saved" }).waitFor();
  assert.deepEqual(Object.keys(putBody(f)).sort(), ["connectSlack", "scheduleMinIntervalMinutes", "settingsVersion"]);
  assert.equal(await page.locator("#settings-restart-needed").isHidden(), true);

  await clean(f, [GEMINI], ["/api/settings", "/api/settings/schema"]);
});

test("without the schema route the page paints and saves from its own declarations", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  saveSettings({ showMessageCost: true, scheduleMaxPerChannel: 20, scheduleMinIntervalMinutes: 60, noResponseReminderHours: 24, approvalLinks: "always", apnsBundleId: "", geminiApiKey: GEMINI });
  t.after(() => saveSettings({ geminiApiKey: "" }));
  const f = await adminApp(t);
  const { page } = f;
  // A daemon older than the schema route.
  await page.route("**/api/settings/schema", (route: any) => route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Not found" }) }));
  await page.goto(`${f.base}/settings`);
  await page.waitForFunction(() => (globalThis.document.getElementById("set-sched-max") as HTMLInputElement | null)?.value === "20");
  assert.equal(await page.locator("#settings-body .restart-note").count(), 0);
  assert.equal(await page.locator("#set-show-message-cost").isChecked(), true);
  assert.equal(await page.locator("#set-approval-links").inputValue(), "always");
  assert.equal(await page.locator("#set-nudge-hours").inputValue(), "24");
  assert.equal(await page.locator("#set-sched-min").getAttribute("min"), "1");
  assert.equal(await page.locator("#set-apns-bundle-id").inputValue(), "com.makeitfuture.channelgate");
  assert.equal(await page.locator("#gemini-api-key-state").textContent(), "set · ••••8w4n");
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "All changes saved");

  await openSetting(page, "#set-sched-min");
  await page.locator("#set-sched-min").fill("75");
  await openSetting(page, "#set-show-message-cost");
  await page.locator("#set-show-message-cost").uncheck();
  const saved = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator("#save-settings").click();
  assert.equal((await saved).status(), 200);
  await page.locator("#settings-saved", { hasText: "✓ saved" }).waitFor();
  assert.deepEqual(Object.keys(putBody(f)).sort(), ["connectSlack", "scheduleMinIntervalMinutes", "settingsVersion", "showMessageCost"]);
  const stored = getSettings() as Record<string, unknown>;
  assert.equal(stored.scheduleMinIntervalMinutes, 75);
  assert.equal(stored.showMessageCost, false);
  assert.equal(stored.geminiApiKey, GEMINI, "an untouched key is not sent");
  assert.equal(await page.locator("#settings-restart-needed").isHidden(), true);

  await clean(f, [GEMINI], ["/api/settings"]);
});
