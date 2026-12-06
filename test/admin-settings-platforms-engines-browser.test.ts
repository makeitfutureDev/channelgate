// Admin → Settings part 2 as sections of the dashboard release's Settings page
// (ui/admin-pages/settings/{connections,doctor,integrations,agent,engines}.ts), in a real Chromium on
// the real admin web app with the working tree's release, under the narrowed admin script-src:
//
//   - Chat connections: one card per chat system the admin shell declares (Slack, Google Chat,
//     Microsoft Teams), each closed, with the same parts (title, hint, state badge, connection
//     banner, buttons); the banners follow the live connection state, Reconnect / Connect /
//     Disconnect are requests of their own that repaint the banner (a refused connect says why),
//     and the Google Chat setup guide comes from the shell;
//   - the Teams doctor runs the checks, shows the server's text as text, approves an installer only
//     after the confirmation through the Users API, and reconciles subscriptions;
//   - one Save sends only what moved, from every part-2 section alike: a chat system's fields (a
//     nested meeting-transcript field included), the Drive sync and Composio policy fields, the
//     failover mode and a new model shortcut, a provider license's typed API key and a license
//     switch of the shell's license manager; "Sync all now" refuses while the page holds edits;
//   - write-only values (chat tokens and secrets, a service-account key, a provider key, the
//     Composio SDK key, the Perplexity token) are never in the page or in the settings answer;
//   - a chat connection's token shows its stored state from the settings schema's declaration of
//     its PUT field (GET /api/settings/schema; the shell declares no has/last4/reveal paths), the eye
//     reveals it by that name through the shell's re-check, and clear sends the declared flag;
//   - every request the page makes carries X-CG-Request (the admin marker), its own and the shell's
//     license manager's alike; no inline style attribute in the page's sections; no page error and
//     zero CSP violations.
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

const ADMIN = "USETPEADMIN";
const PASSWORD = "disposable-settings-platforms-fixture";
const SECRETS = {
  bot: "xoxb-fixture-bot-token-never-shown-7a1b",
  app: "xapp-fixture-app-token-never-shown-8c2d",
  sign: "fixture-signing-secret-never-shown-9e3f",
  teams: "fixture-teams-client-secret-never-shown-4g5h",
  driveKey: "-----BEGIN PRIVATE KEY-----fixture-drive-key-never-shown",
  provider: "fixture-provider-api-key-typed-in-the-page-6j7k",
  perplexity: "fixture-perplexity-session-token-typed-8m9n",
  adminUser: "xoxp-fixture-admin-user-token-never-shown-2p3q",
};
const ORGANIZER = "00000000-0000-4000-8000-000000000001";
const PART_TWO = ["connection", "integrations", "agent", "engine-licenses"];
// One installer of the app the doctor reports, on Microsoft Teams.
const INSTALLER = { id: "29:doctor-installer", name: "Dee Installer" };

type Connection = { status: string; connected: boolean; detail?: string; user?: string; team?: string };
// A chat transport that connects and disconnects on request.
function transport(connected: Connection) {
  let state: Connection = { status: "disconnected", connected: false };
  return {
    snapshot: () => state,
    connect: async () => (state = connected),
    disconnect: async () => (state = { status: "disconnected", connected: false }),
  };
}

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: PASSWORD, apiKey: "" });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  const slack = transport({ status: "connected", connected: true, user: "gatebot", team: "Fixture workspace" });
  const transports = {
    msteams: transport({ status: "connected", connected: true, detail: "fixture bot" }),
    googlechat: transport({ status: "connected", connected: true, detail: "pulling" }),
  };
  // The app is plain JavaScript: its inferred option types are narrower than what it accepts.
  const createApp = createWebApp as (options: Record<string, unknown>) => ReturnType<typeof createWebApp>;
  const app = createApp({ uiSource: overlaySource(), slack: { ...slack, getClient: () => null }, transports });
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
  // Every API request of the page: the release's (X-CG-UI-Client) and the shell's alike.
  const requests: { method: string; path: string; request: string | undefined; kit: boolean; body: string | null }[] = [];
  page.on("request", (request: any) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return;
    const headers = request.headers();
    requests.push({ method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"], kit: Boolean(headers["x-cg-ui-client"]), body: request.postData() });
  });
  return { base, get, page, errors, violations, requests };
}

type Fixture = Awaited<ReturnType<typeof adminApp>>;

async function clean(f: Fixture, secrets: readonly string[], listings: readonly string[]) {
  assert.ok(f.requests.some((request) => request.kit), "the page made its own requests");
  for (const request of f.requests) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const html = await f.page.content();
  for (const secret of secrets) assert.ok(!html.includes(secret), "no secret value is in the page");
  for (const path of listings) {
    const answer = await f.get(path);
    for (const secret of secrets) assert.ok(!answer.includes(secret), `nor in ${path}`);
  }
  const styled = await f.page.evaluate((own: string[]) => own.flatMap((sec) => [...globalThis.document.querySelectorAll(`#set-${sec}[style], #set-${sec} [style]`)])
    .map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))), PART_TWO);
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
}

const putBody = (f: Fixture, index = -1) => {
  const puts = f.requests.filter((request) => request.method === "PUT" && request.path === "/api/settings");
  return JSON.parse(puts.at(index)!.body!);
};

test("chat connections: three cards alike, live banners, connect and disconnect, and the Teams doctor", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  saveSettings({ slackBotToken: SECRETS.bot, slackAppToken: SECRETS.app, slackSigningSecret: SECRETS.sign, teamsAppId: "11111111-2222-4333-8444-555555555555", teamsAppPassword: SECRETS.teams, googleChatServiceAccountJson: "" });
  await setUser(INSTALLER.id, { name: INSTALLER.name, platform: "msteams" });
  const f = await adminApp(t);
  const { page } = f;
  await page.goto(`${f.base}/settings#set-connection`);
  await page.locator("#set-connection").waitFor();
  await page.waitForFunction(() => globalThis.document.getElementById("state-bot")?.textContent === "set · ••••7a1b");

  // Three closed cards with the same parts, in the shell's order.
  const cards = await page.locator("#set-connection > details.setcard").evaluateAll((elements: HTMLDetailsElement[]) => elements.map((card) => ({
    open: card.open,
    title: card.querySelector(":scope > summary > h4")?.textContent,
    hint: Boolean(card.querySelector(":scope > summary > .setcard-hint")?.textContent),
    badge: card.querySelector(":scope > summary > .setcard-state")?.textContent,
    banner: card.querySelector(":scope > .status-banner")?.id,
    buttons: card.querySelectorAll(".row-actions > button, .tok-foot > button:not(.clear-tok[id^=clear])").length > 0,
  })));
  assert.deepEqual(cards, [
    { open: false, title: "Slack", hint: true, badge: "Not connected", banner: "slack-status", buttons: true },
    { open: false, title: "Google Chat (Beta)", hint: true, badge: "Not connected", banner: "gchat-status", buttons: true },
    { open: false, title: "Microsoft Teams (Beta)", hint: true, badge: "Not connected", banner: "teams-status", buttons: true },
  ]);
  assert.equal(await page.locator("#slack-status").textContent(), "○ Not connected — enter tokens below and save.");
  assert.equal(await page.locator("#teams-status").textContent(), "○ Not connected — fill in the credentials below, save, then Connect.");
  assert.equal(await page.locator("#gchat-status").textContent(), "○ Not connected — fill in the credentials below, save, then Connect.");
  // The write-only values: their state only, never the value.
  assert.equal(await page.locator("#state-teams-secret").textContent(), "set · ••••4g5h");
  assert.equal(await page.locator("#state-sign").textContent(), "set");
  assert.equal(await page.locator("#state-gchat-key").textContent(), "not set");
  assert.equal(await page.locator("#set-bot").inputValue(), `${"•".repeat(8)}7a1b`);
  // The shell's Google Chat guide and the endpoints the answer names.
  assert.equal(await page.locator("#set-connection #gchat-setup-guide .gchat-guide-step").count(), 11);
  assert.equal(await page.locator("#gchat-endpoint").textContent(), `${f.base}/api/googlechat/events`);
  assert.equal(await page.locator("#teams-endpoint").textContent(), `${f.base}/api/teams/messages`);
  assert.equal(await page.locator("#teams-create-command").textContent(), `teams app create --name "ChannelGate" --endpoint "${f.base}/api/teams/messages"`);

  // Reconnect is its own request: the banner and the Save bar say what happened.
  await openSetting(page, "#reconnect-slack");
  await page.locator("#reconnect-slack").click();
  await page.locator("#slack-status", { hasText: "● Connected as @gatebot in Fixture workspace" }).waitFor();
  assert.equal(await page.locator("#settings-saved").textContent(), "✓ reconnected");
  assert.equal(await page.locator("#set-connection details:has(#slack-status) .setcard-state").textContent(), "Connected");
  await page.locator("#disconnect-slack").click();
  await page.locator("#slack-status", { hasText: "○ Not connected" }).waitFor();

  // Teams connects; Google Chat without a key is refused and says why in its banner.
  await openSetting(page, "#teams-connect");
  await page.locator("#teams-connect").click();
  await page.locator("#teams-status", { hasText: "● Connected — fixture bot" }).waitFor();
  await page.locator("#teams-disconnect").click();
  await page.locator("#teams-status", { hasText: "○ Not connected" }).waitFor();
  await openSetting(page, "#gchat-connect");
  await page.locator("#gchat-connect").click();
  await page.locator("#gchat-status.bad").waitFor();
  assert.match(await page.locator("#gchat-status").textContent() ?? "", /^● \S/, "the refusal's reason");
  assert.doesNotMatch(await page.locator("#gchat-status").textContent() ?? "", /unknown/);
  assert.equal(await page.locator("#set-connection details:has(#gchat-status) .setcard-state").textContent(), "Connection error");
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "All changes saved", "a connection request is not an edit");

  // The Teams doctor: the report is text, an installer is approved only after the confirmation.
  let approved = false;
  const doctor = await steadyRoutes(page, { "**/api/teams/doctor": ((route: any) => route.fulfill({ json: {
    at: new Date().toISOString(),
    checks: [
      { id: "config", status: "ok", title: "Credentials saved", detail: "<b>not markup</b>" },
      { id: "graph", status: "fail", title: "Graph permission", detail: "Missing consent.", remedy: "Grant ChatMessage.Read.Chat." },
    ],
    installers: [{ userId: INSTALLER.id, name: INSTALLER.name, scope: "personal", at: new Date().toISOString(), approved, admin: false }],
  } })) as RouteAnswer });
  await openSetting(page, "#teams-doctor-run");
  await page.locator("#teams-doctor-run").click();
  await page.locator("#teams-doctor-result .teams-doctor-report").waitFor();
  assert.equal(await page.locator("#teams-doctor-result > .teams-doctor-report > .status-banner").textContent(), "● 1 check(s) need fixing.");
  assert.equal(await page.locator("#teams-doctor-result .teams-doctor-check").first().locator(".desc").textContent(), "<b>not markup</b>");
  assert.equal(await page.locator("#teams-doctor-result b").count(), 0, "server text is never markup");
  assert.equal(await page.locator("#teams-doctor-result .teams-doctor-remedy").textContent(), "Remedy: Grant ChatMessage.Read.Chat.");
  const approve = page.locator("#teams-doctor-result .teams-doctor-installers button", { hasText: "Approve" });
  await approve.click();
  await page.locator("#confirm-title", { hasText: `Approve ${INSTALLER.name}?` }).waitFor();
  await page.locator("#confirm-cancel").click();
  assert.notEqual(((await getUsers()) as Record<string, { approved?: boolean }>)[INSTALLER.id]?.approved, true, "cancelled: nobody approved");
  approved = true;
  await approve.click();
  await page.locator("#confirm-ok").click();
  await page.locator("#teams-doctor-result", { hasText: "Every recorded installer is already approved." }).waitFor();
  assert.equal(((await getUsers()) as Record<string, { approved?: boolean }>)[INSTALLER.id]?.approved, true);
  assert.ok(f.requests.some((request) => request.method === "PUT" && request.path === `/api/users/${encodeURIComponent(INSTALLER.id)}` && request.kit));
  doctor["**/api/teams/doctor"] = null;
  await page.locator("#teams-doctor-reconcile").click();
  await page.locator("#teams-doctor-result > .status-banner", { hasText: /Reconciled|●/ }).waitFor();

  await clean(f, [SECRETS.bot, SECRETS.app, SECRETS.sign, SECRETS.teams], ["/api/settings"]);
});

test("one Save sends only what moved in the chat, integration, agent and engine license sections", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  saveSettings({
    googleChatSubscription: "projects/p/subscriptions/one",
    teamsMeetingTranscripts: { enabled: true, organizers: [ORGANIZER], destination: "", subjectFilter: "", prompt: "", maxChars: 60000 },
    driveSyncEnabled: true, driveSyncIntervalMinutes: 15,
    driveSyncKeyJson: JSON.stringify({ type: "service_account", client_email: "drive@fixture.iam.gserviceaccount.com", private_key: SECRETS.driveKey }),
    engineFallback: true, engineFallbackMode: "auto", modelShortcuts: {},
  });
  const f = await adminApp(t);
  const { page } = f;
  await page.goto(`${f.base}/settings`);
  await page.waitForFunction(() => (globalThis.document.getElementById("set-gchat-sub") as HTMLInputElement | null)?.value === "projects/p/subscriptions/one");
  await page.locator("#engine-enabled-box .lic-group, #engine-enabled-box [class^=lic]").first().waitFor();
  assert.equal(await page.locator("#drivesync-key-state").textContent(), "· key set · share folders with drive@fixture.iam.gserviceaccount.com");
  // Provider and terminal-login license cards sit among the section's cards, before the help.
  const engineCards = await page.locator("#set-engine-licenses > .setcard").evaluateAll((cards: HTMLElement[]) => cards.map((card) => card.dataset.engineId ?? card.querySelector("h4")?.textContent));
  assert.equal(engineCards[0], "Licenses the gateway may use");
  assert.equal(engineCards.at(-1), "What each kind needs");
  const provider = String(engineCards.find((id: unknown) => /^qwen/.test(String(id))) ?? "");
  assert.ok(provider, "a provider license card");

  // Edits across the four sections.
  await openSetting(page, "#set-gchat-sub");
  await page.locator("#set-gchat-sub").fill("projects/p/subscriptions/two");
  await openSetting(page, "#set-teams-meeting-max");
  await page.locator("#set-teams-meeting-max").fill("90000");
  await openSetting(page, "#set-drivesync-interval");
  await page.locator("#set-drivesync-interval").fill("30");
  // Sync all now runs on saved settings only.
  await page.locator("#drivesync-sync-all").click();
  assert.equal(await page.locator("#drivesync-sync-all-result").textContent(), "Save your changes first — Sync all now uses the saved settings.");
  await openSetting(page, "#set-perplexity-research-enabled");
  await page.locator("#set-perplexity-research-enabled").check();
  await page.locator("#set-perplexity-session-token").fill(SECRETS.perplexity);
  await openSetting(page, "#set-engine-fallback-mode");
  await page.locator("#set-engine-fallback-mode").selectOption("ask");
  await openSetting(page, "#add-model-shortcut");
  await page.locator("#add-model-shortcut").click();
  await page.locator("#model-shortcuts-editor .model-shortcut-row .shortcut-name").last().fill("swift");
  const card = page.locator(`#set-engine-licenses .setcard[data-engine-id="${provider}"]`);
  await openSetting(page, card.locator('[data-role="api-key"]'));
  await card.locator('[data-role="api-key"]').fill(SECRETS.provider);
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "Unsaved changes");

  const saved = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator("#save-settings").click();
  assert.equal((await saved).status(), 200);
  await page.locator("#settings-saved", { hasText: "✓ saved" }).waitFor();
  const body = putBody(f);
  const providerKey = Object.keys(body).find((key) => /ApiKey$/.test(key) && body[key] === SECRETS.provider);
  assert.ok(providerKey, "the typed provider key is sent under its own field");
  assert.deepEqual(Object.keys(body).filter((key) => key !== providerKey).sort(), [
    "connectSlack", "driveSyncIntervalMinutes", "engineFallbackMode", "googleChatSubscription", "modelShortcuts",
    "perplexityResearchEnabled", "perplexitySessionToken", "settingsVersion", "teamsMeetingTranscripts",
  ]);
  assert.equal(body.teamsMeetingTranscripts.maxChars, 90000);
  assert.deepEqual(body.teamsMeetingTranscripts.organizers, [ORGANIZER]);
  assert.equal(Object.keys(body.modelShortcuts).join(), "swift");
  const stored = getSettings() as Record<string, any>;
  assert.equal(stored.googleChatSubscription, "projects/p/subscriptions/two");
  assert.equal(stored.driveSyncIntervalMinutes, 30);
  assert.equal(stored.engineFallbackMode, "ask");
  assert.ok(stored.modelShortcuts?.swift, "the shortcut is stored");
  assert.equal(stored.teamsMeetingTranscripts?.maxChars, 90000);
  assert.equal(stored.driveSyncKeyJson.includes(SECRETS.driveKey), true, "an untouched key is kept");
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "All changes saved");
  // A typed write-only value is gone from the page once saved.
  assert.equal(await card.locator('[data-role="api-key"]').inputValue(), `${"•".repeat(8)}${SECRETS.provider.slice(-4)}`);
  // A write-only token: its stored state only, no last four, no reveal.
  assert.equal(await page.locator("#set-perplexity-session-token").inputValue(), "•".repeat(8));
  assert.equal(await page.locator("#perplexity-session-state").textContent(), "configured");
  assert.equal(await page.locator("#set-integrations .reveal-wrap:has(#set-composio-sdk-key)").count(), 1);

  // A license switch of the shell's license manager is saved with the page's Save.
  const toggle = page.locator(`#engine-enabled-box .lic-row[data-license="${provider}"] .engine-toggle input[type=checkbox]`);
  await openSetting(page, toggle);
  const wasOn = await toggle.isChecked();
  await toggle.click();
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "Unsaved changes");
  await page.locator("#save-settings").click();
  await page.locator("#settings-dirty-msg", { hasText: "All changes saved" }).waitFor();
  const switched = putBody(f);
  assert.deepEqual(Object.keys(switched).sort(), ["connectSlack", "engineEnabled", "settingsVersion"]);
  assert.equal(switched.engineEnabled[provider], !wasOn);
  assert.notEqual((getSettings() as Record<string, any>).engineEnabled?.[provider] !== false, wasOn);

  await clean(f, [SECRETS.driveKey, SECRETS.provider, SECRETS.perplexity], ["/api/settings"]);
});

test("chat connection tokens: state, reveal and clear come from the settings schema", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  saveSettings({ slackBotToken: SECRETS.bot, slackAppToken: SECRETS.app, slackSigningSecret: SECRETS.sign, slackAdminUserToken: SECRETS.adminUser, teamsAppPassword: SECRETS.teams });
  const f = await adminApp(t);
  const { page } = f;
  await page.goto(`${f.base}/settings#set-connection`);
  await page.waitForFunction(() => globalThis.document.getElementById("state-teams-secret")?.textContent === "set · ••••4g5h");
  assert.ok(f.requests.some((request) => request.method === "GET" && request.path === "/api/settings/schema" && request.kit), "the page read the schema");

  // Each card's write-only fields: the stored state, from the has/last-four paths the schema names.
  const states = await page.evaluate(() => Object.fromEntries(["bot", "app", "sign", "admin-user", "teams-secret", "gchat-key"]
    .map((id) => [id, globalThis.document.getElementById(`state-${id}`)?.textContent])));
  assert.deepEqual(states, {
    bot: "set · ••••7a1b", app: "set · ••••8c2d", sign: "set", "admin-user": "set · ••••2p3q", "teams-secret": "set · ••••4g5h", "gchat-key": "not set",
  });
  assert.equal(await page.locator("#set-admin-user").inputValue(), `${"•".repeat(8)}2p3q`);

  // The eye: the reveal route asked for the field by its PUT name, after the shell's re-check: its
  // identity read, then the reveal route. This fixture signs in with the admin password and no
  // passkey, so the shell asks for the password.
  const identity = await steadyRoutes(page, { "**/api/auth/me": (async (route: any) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), bootstrap: true } });
  }) as RouteAnswer });
  const reveals: { field: string; scope: string }[] = [];
  page.on("request", (request: any) => {
    if (new URL(request.url()).pathname === "/api/secrets/reveal") reveals.push(JSON.parse(request.postData() ?? "{}"));
  });
  await openSetting(page, "#set-teams-secret");
  // Headless Chromium reports this field's box as empty until it is painted on screen (also before
  // this change), so the eye gets the click event directly.
  await page.locator("#set-connection .reveal-wrap:has(#set-teams-secret) .reveal-btn").dispatchEvent("click");
  await page.locator("#confirm-password").fill(PASSWORD);
  await page.locator("#confirm-ok").click();
  await page.waitForFunction((value: string) => (globalThis.document.getElementById("set-teams-secret") as HTMLInputElement | null)?.value === value, SECRETS.teams);
  await openSetting(page, "#set-bot");
  await page.locator("#set-connection .reveal-wrap:has(#set-bot) .reveal-btn").click();
  await page.waitForFunction((value: string) => (globalThis.document.getElementById("set-bot") as HTMLInputElement | null)?.value === value, SECRETS.bot);
  assert.deepEqual(reveals.map(({ scope, field }) => [scope, field]), [["settings", "teamsAppPassword"], ["settings", "slackBotToken"]]);
  assert.ok(reveals.every((body) => !JSON.stringify(body).includes(SECRETS.bot)));
  identity["**/api/auth/me"] = null;
  assert.ok(!(await page.content()).includes(SECRETS.bot), "a revealed value is a property, never markup");
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "All changes saved", "a reveal is not an edit");

  // Clear sends the schema's flag for each card, and nothing else.
  await openSetting(page, "#clear-admin-user");
  await page.locator("#clear-admin-user").click();
  await openSetting(page, "#clear-teams-secret");
  await page.locator("#clear-teams-secret").click();
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "Unsaved changes");
  await page.locator("#save-settings").click();
  await page.locator("#settings-dirty-msg", { hasText: "All changes saved" }).waitFor();
  const body = putBody(f);
  assert.deepEqual(Object.keys(body).sort(), ["clearSlackAdminUserToken", "clearTeamsAppPassword", "connectSlack", "settingsVersion"]);
  assert.equal(body.clearSlackAdminUserToken, true);
  assert.equal(body.clearTeamsAppPassword, true);
  const stored = getSettings() as Record<string, any>;
  assert.ok(!stored.slackAdminUserToken && !stored.teamsAppPassword, "both cleared");
  assert.equal(stored.slackBotToken, SECRETS.bot, "an untouched token is kept");
  assert.equal(await page.locator("#state-admin-user").textContent(), "not set");
  assert.equal(await page.locator("#state-teams-secret").textContent(), "not set");

  // The paths are the schema's: a schema naming other paths moves the state line with it.
  await page.route("**/api/settings/schema", async (route: any) => {
    const response = await route.fetch();
    const schema = await response.json();
    for (const field of schema.fields) if (field.name === "slackBotToken") field.listing = { has: "tokens.hasAppToken", last4: "tokens.appTokenLast4" };
    await route.fulfill({ response, json: schema });
  });
  await page.reload();
  await page.waitForFunction(() => globalThis.document.getElementById("state-teams-secret")?.textContent === "not set");
  assert.equal(await page.locator("#state-bot").textContent(), "set · ••••8c2d");

  await clean(f, [SECRETS.bot, SECRETS.app, SECRETS.sign, SECRETS.adminUser, SECRETS.teams], ["/api/settings", "/api/settings/schema"]);
});
