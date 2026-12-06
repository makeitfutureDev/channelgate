import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { cspCollector, overlaySource } = await import("./ui-browser-fixture.ts");

// The page is the served release's (ui/admin-pages/subscriptions.ts on the shared view), read from
// this checkout's public/ui; the shell's script-src is narrowed to the configured public address.
const serve = async (t) => {
  const app = createWebApp({ uiSource: overlaySource() });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${server.address().port}`;
  saveSettings({ publicUrl: base });
  return base;
};

// Real app/router/assets and synthetic provider replies: no live provider or login changes.
test("subscription page supports direct entry, refresh, history and a narrow viewport", { skip: !process.env.CG_BROWSER_MODULE, timeout: 45_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: "disposable-subscriptions-fixture", apiKey: "" });
  await setUser("USUBSADMIN", { name: "Fixture administrator", isAdmin: true });
  let cookie;
  createAdminSession({ headers: {} }, { setHeader: (_name, value) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("USUBSADMIN"));
  const base = await serve(t);
  const denied = await fetch(`${base}/api/subscriptions`);
  assert.equal(denied.status, 401);
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const csp = await cspCollector(page);
  let reads = 0;
  await page.route("**/api/subscriptions", (route) => {
    reads += 1;
    return route.fulfill({ json: { refreshAfterSeconds: 600, subscriptions: [
      { provider: "claude", name: "Claude", account: { email: "claude@example.com", workspace: "Claude workspace" }, plan: "Max", status: "ok", windows: [{ label: "Current session (5 hours)", usedPercent: 42, resetsAt: new Date(Date.now() + 3600_000).toISOString() }], updatedAt: new Date().toISOString() },
      { provider: "codex", name: "Codex", account: { email: "codex@example.com", workspace: "Codex workspace" }, plan: "Pro", status: "ok", windows: [{ label: "Weekly", usedPercent: 91, resetsAt: new Date(Date.now() + 86400_000).toISOString() }], updatedAt: new Date().toISOString() },
      { provider: "codex-eu", name: "Codex EU", account: { email: "eu@example.com", workspace: "EU workspace" }, plan: "Pro Lite", status: "ok", windows: [{ label: "EU weekly", usedPercent: 24, resetsAt: new Date(Date.now() + 86400_000).toISOString() }] },
      { provider: "claude-lic-00000001", name: "Claude · Second seat", account: {}, kind: "none", plan: "", status: "not-connected", windows: [], message: "No subscription login is available." },
      { provider: "codex-channel", name: "Codex (channel account)", kind: "unsupported", status: "unsupported", windows: [], message: "Each channel signs in with its own account." },
      { provider: "codex-api-00000001", name: "Codex · Azure", kind: "api-key", status: "api-key", windows: [], message: "Billed per use by its provider." },
    ] } });
  });
  await page.goto(`${base}/subscriptions`);
  await page.locator(".subscription-card").nth(1).waitFor();
  assert.equal(await page.title(), "Subscriptions — ChannelGate");
  assert.equal(await page.locator(".subscription-card").count(), 4, "a card per license that can have a quota, connected or not");
  // Licenses with no account-wide quota are one line each under the cards, never an empty card.
  assert.deepEqual(await page.locator(".subscription-notes li strong").allTextContents(), ["Codex (channel account)", "Codex · Azure"]);
  assert.match(await page.locator(".subscription-notes").innerText(), /Each channel signs in with its own account/);
  assert.equal(await page.locator(".subscription-plan").evaluateAll((els) => els.every((el) => globalThis.getComputedStyle(el).whiteSpace === "nowrap")), true, "a status badge never wraps");
  assert.equal(await page.locator('progress[aria-label="Weekly usage"]').getAttribute("value"), "91");
  assert.match(await page.locator("#subscriptions-cards").innerText(), /42%/);
  assert.deepEqual(await page.locator(".subscription-account").allTextContents(), ["claude@example.comClaude workspace", "codex@example.comCodex workspace", "eu@example.comEU workspace"]);
  await page.locator("#subscriptions-refresh").click();
  await page.waitForFunction(() => globalThis.document.querySelector("#subscriptions-refresh").textContent === "Refresh");
  assert.equal(reads, 2);
  await page.locator('[data-view="dashboard"]').click();
  await page.goBack();
  await page.locator(".subscription-card").nth(1).waitFor();
  assert.match(page.url(), /\/subscriptions$/);
  await page.reload();
  await page.locator(".subscription-card").nth(1).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
  assert.equal(await page.locator("progress").count(), 3);
  assert.equal(await page.locator('progress[aria-label="EU weekly usage"]').getAttribute("value"), "24");
  assert.match(await page.locator("#subscriptions-cards").innerText(), /Codex EU/);
  assert.match(await page.locator("#subscriptions-cards").innerText(), /Not connected/);
  assert.doesNotMatch(await page.locator("#subscriptions-cards").innerText(), /Not supported/);
  if (process.env.CG_SUBSCRIPTIONS_SCREENSHOT) await page.screenshot({ path: process.env.CG_SUBSCRIPTIONS_SCREENSHOT, fullPage: true });
  assert.deepEqual(errors, []);
  assert.deepEqual(await csp.violations(), [], "no CSP violation");
  assert.deepEqual(csp.console, []);
});

// Admin actions on a card: Renew, and Sign in again by a pasted Claude code or a Codex device
// code. Every request is a synthetic reply; nothing reaches a provider or a real login.
test("an administrator renews a login and signs Claude and Codex in again from their cards", { skip: !process.env.CG_BROWSER_MODULE, timeout: 45_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: "disposable-subscriptions-fixture", apiKey: "" });
  await setUser("USUBSADMIN2", { name: "Fixture administrator", isAdmin: true });
  let cookie;
  createAdminSession({ headers: {} }, { setHeader: (_name, value) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("USUBSADMIN2"));
  const base = await serve(t);
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const csp = await cspCollector(page);
  const authorize = "https://claude.com/cai/oauth/authorize?code=true&state=fixture";
  let claudePhase = "idle", codexPhase = "idle", reads = 0;
  const submitted = [];
  const card = (provider, name, status, signIn) => ({ provider, name, account: {}, kind: "subscription", plan: "Max 20x", status, windows: [], message: "", signIn });
  await page.route("**/api/subscriptions", (route) => { reads += 1; return route.fulfill({ json: { refreshAfterSeconds: 600, subscriptions: [
    card("claude-lic-0000aaaa", "Claude Code · Contact", "expired", { flow: "claude-code", command: "CLAUDE_CONFIG_DIR='/x' claude auth login", note: "Signs this license in.", renewable: true }),
    card("codex-lic-0000bbbb", "Codex · contact eu", "expired", { flow: "codex-device", command: "codex login --device-auth", note: "Signs this license in with ChatGPT.", renewable: true }),
  ] } }); });
  await page.route("**/api/subscriptions/claude-lic-0000aaaa/renew", (route) => route.fulfill({ json: { renewed: false, message: "Could not renew this login. Its session has probably ended — sign in again." } }));
  await page.route("**/api/subscriptions/claude-lic-0000aaaa/login", (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      const body = request.postDataJSON();
      if (body.code) { submitted.push(body.code); claudePhase = "complete"; return route.fulfill({ json: { flow: "claude-code", phase: "complete", authenticated: true } }); }
      claudePhase = "pending";
    }
    return route.fulfill({ json: claudePhase === "pending" ? { flow: "claude-code", phase: "pending", url: authorize, awaitingCode: true } : { flow: "claude-code", phase: claudePhase, authenticated: claudePhase === "complete" } });
  });
  await page.route("**/api/subscriptions/codex-lic-0000bbbb/login", (route) => {
    const request = route.request();
    if (request.method() === "POST") codexPhase = "pending";
    if (request.method() === "DELETE") { codexPhase = "idle"; return route.fulfill({ json: { cancelled: true } }); }
    return route.fulfill({ json: codexPhase === "pending" ? { flow: "codex-device", phase: "pending", url: "https://auth.openai.com/codex/device", code: "ABCD-EFGH" } : { flow: "codex-device", phase: "idle" } });
  });
  await page.goto(`${base}/subscriptions`);
  const claudeCard = page.locator('.subscription-card[data-license="claude-lic-0000aaaa"]');
  const codexCard = page.locator('.subscription-card[data-license="codex-lic-0000bbbb"]');
  await claudeCard.locator(".subscription-actions").waitFor();
  await claudeCard.getByRole("button", { name: "Renew" }).click();
  await claudeCard.getByText(/session has probably ended — sign in again/).waitFor();

  await claudeCard.getByRole("button", { name: "Sign in again" }).click();
  const link = claudeCard.getByRole("link", { name: "Open Claude sign-in" });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), authorize);
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
  assert.match(await claudeCard.locator(".subscription-signin details").innerText(), /terminal on the gateway host/);
  if (process.env.CG_SUBSCRIPTIONS_SCREENSHOT) await page.screenshot({ path: process.env.CG_SUBSCRIPTIONS_SCREENSHOT.replace(/(\.png)?$/, "-claude-code.png") });
  // A periodic refresh repaints the cards; the open sign-in survives it.
  const before = reads;
  await page.locator("#subscriptions-refresh").click();
  await page.waitForFunction((count) => globalThis.document.querySelector("#subscriptions-refresh").textContent === "Refresh", before);
  assert.ok(reads > before);
  await claudeCard.getByRole("textbox", { name: "Claude sign-in code" }).fill("abcdefgh12345#fixture");
  await claudeCard.getByRole("button", { name: "Finish sign-in" }).click();
  await claudeCard.getByText(/Signed in\. Reading the account's usage/).waitFor();
  assert.deepEqual(submitted, ["abcdefgh12345#fixture"]);
  assert.equal(await claudeCard.locator(".subscription-signin[data-engine]").count(), 0, "the sign-in panel closed");

  await codexCard.getByRole("button", { name: "Sign in again" }).click();
  await codexCard.locator(".signin-code").waitFor();
  assert.equal(await codexCard.locator(".signin-code").innerText(), "ABCD-EFGH");
  assert.equal(await codexCard.getByRole("link", { name: "Open ChatGPT sign-in" }).getAttribute("href"), "https://auth.openai.com/codex/device");
  await codexCard.getByRole("button", { name: "Cancel" }).click();
  await codexCard.locator(".subscription-signin[data-engine]").waitFor({ state: "detached" });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
  if (process.env.CG_SUBSCRIPTIONS_SCREENSHOT) await page.screenshot({ path: process.env.CG_SUBSCRIPTIONS_SCREENSHOT.replace(/(\.png)?$/, "-signin.png"), fullPage: true });
  assert.deepEqual(errors, []);
  assert.deepEqual(await csp.violations(), [], "no CSP violation");
  assert.deepEqual(csp.console, []);
});

// Make default and the hard-coded disclosure on a card. Synthetic replies only.
test("an administrator makes a license the default and sees where each license is hard-coded", { skip: !process.env.CG_BROWSER_MODULE, timeout: 45_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: "disposable-subscriptions-fixture", apiKey: "" });
  await setUser("USUBSADMIN3", { name: "Fixture administrator", isAdmin: true });
  let cookie;
  createAdminSession({ headers: {} }, { setHeader: (_name, value) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("USUBSADMIN3"));
  const base = await serve(t);
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  const errors = [], dialogs = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const csp = await cspCollector(page);
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.accept(); });
  let defaultId = "claude";
  const made = [];
  const facts = (id, extra = {}) => ({ isDefault: id === defaultId, canBeDefault: true, why: "", channels: [], threads: 0, threadChannels: [], ...extra });
  await page.route("**/api/subscriptions", (route) => route.fulfill({ json: { refreshAfterSeconds: 600, subscriptions: [
    { provider: "claude", harness: "claude", name: "Claude Code · tsocaci", account: { email: "a@example.com" }, kind: "subscription", plan: "Max 20x", status: "ok", windows: [{ label: "Weekly · all models", usedPercent: 54 }], signIn: null, defaults: facts("claude") },
    { provider: "claude-lic-0000cccc", harness: "claude", name: "Claude Code · Contact", account: { email: "b@example.com" }, kind: "subscription", plan: "Max 20x", status: "ok", windows: [{ label: "Weekly · all models", usedPercent: 10 }], signIn: null,
      defaults: facts("claude-lic-0000cccc", { channels: [{ channelId: "C1", name: "sales", isDM: false, platform: "slack" }, { channelId: "C2", name: "ops", isDM: false, platform: "msteams" }], threads: 3, threadChannels: [{ channelId: "C3", name: "dev", isDM: false, platform: "slack", threads: 3 }] }) },
  ] } }));
  // Make default counts the threads it would move first, and the question says how many.
  const previewed = [];
  await page.route("**/api/engine-licenses/*/default-preview", (route) => {
    previewed.push(decodeURIComponent(route.request().url().split("/engine-licenses/")[1].split("/")[0]));
    return route.fulfill({ json: { ok: true, engine: previewed.at(-1), previous: "claude", threadsMoving: 4, conversationsFollowing: 2 } });
  });
  await page.route("**/api/engine-licenses/*/make-default", (route) => {
    const id = decodeURIComponent(route.request().url().split("/engine-licenses/")[1].split("/")[0]);
    made.push(id); defaultId = id;
    return route.fulfill({ json: { ok: true, engine: id, previous: "claude", threadsMoving: 4 } });
  });
  await page.goto(`${base}/subscriptions`);
  const own = page.locator('.subscription-card[data-license="claude"]');
  const contact = page.locator('.subscription-card[data-license="claude-lic-0000cccc"]');
  await contact.locator(".subscription-defaults").waitFor();
  assert.equal(await own.locator(".subscription-default-badge").innerText(), "Default license");
  assert.match(await own.locator(".subscription-hardcoded-none").innerText(), /Not hard-coded/);
  const summary = contact.locator(".subscription-hardcoded summary");
  assert.equal(await summary.innerText(), "Hard-coded in 2 channels · 3 pinned threads");
  await summary.click();
  assert.deepEqual(await contact.locator(".subscription-hardcoded li").allInnerTexts(), ["#sales", "#ops Teams", "#dev — 3 pinned threads"]);
  if (process.env.CG_SUBSCRIPTIONS_SCREENSHOT) await page.screenshot({ path: process.env.CG_SUBSCRIPTIONS_SCREENSHOT.replace(/(\.png)?$/, "-defaults.png") });
  await contact.getByRole("button", { name: "Make default" }).click();
  await page.locator(".subscriptions-default-notice", { hasText: "is now the default license" }).waitFor();
  assert.deepEqual(made, ["claude-lic-0000cccc"]);
  assert.deepEqual(previewed, ["claude-lic-0000cccc"], "the preview is asked before the question");
  assert.match(dialogs[0], /Make "Claude Code · Contact" the default license\?[\s\S]*4 existing threads that follow the default start a fresh session on it with their next message[\s\S]*Hard-coded channels and pinned threads keep their license/);
  assert.match(await page.locator(".subscriptions-default-notice").innerText(), /4 existing threads move to it on the next message/);
  await contact.locator(".subscription-default-badge").waitFor();
  assert.equal(await own.getByRole("button", { name: "Make default" }).count(), 1, "the previous default can be made the default again");
  assert.equal(await contact.locator(".subscription-hardcoded").evaluate((el) => el.open), true, "an open list stays open across the repaint");
  assert.deepEqual(errors, []);
  assert.deepEqual(await csp.violations(), [], "no CSP violation");
  assert.deepEqual(csp.console, []);
});
