// Settings → Licenses: the default badge, Make default on another license, and the hard-coded
// list under a license — against the real admin API and gateway state (no turns run).
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";
import { adminShell, openSetting } from "./settings-navigation-helper.js";

ensureTestEnv();

test("Settings → Licenses makes a license the default and lists where each is hard-coded", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const { upsertChannelEntry, defaultChannelMeta, saveChannelMeta } = await import("../src/config/store.js");
  const { saveSettings, getSettings, getEngine } = await import("../src/config/settings.js");
  const { createLicense } = await import("../src/config/engine-licenses.js");
  const { licenseLoginHome } = await import("../src/engines/license-state.js");
  saveSettings({ engineLicenses: [], engine: "codex", enginePool: "", engineEnabled: { claude: true, codex: true } });
  const record = createLicense({ kind: "codex-login", label: "Second seat", type: "business" });
  const claims = { exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-settings" } };
  mkdirSync(licenseLoginHome(record.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(record.id), "auth.json"), JSON.stringify({ tokens: { access_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`, refresh_token: "r", account_id: "lic-settings" } }), { mode: 0o600 });
  saveSettings({ engineEnabled: { ...getSettings().engineEnabled, [record.id]: true } });
  const entry = await upsertChannelEntry("C_DEF_SETTINGS", { name: "pinned-sales", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: "C_DEF_SETTINGS", name: entry.name, type: "channel", isDM: false }), engine: record.id });

  const app = express();
  app.use(express.json());
  app.get("/api/auth/me", (_req, res) => res.json({ bootstrap: false, linkRequired: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }));
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  app.use("/api", createAdminRouter({ slack: { getClient: () => null, snapshot: () => ({ status: "disconnected" }) } }));
  app.use(express.static(publicDir, { dotfiles: "allow" }));
  app.get("/settings", adminShell(app, publicDir));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1150, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/settings`);
  const row = (id) => page.locator(`#engine-enabled-box .lic-row[data-license="${id}"]`);
  await row(record.id).locator(".lic-make-default").waitFor();
  assert.equal(await row("codex").locator(".lic-default-badge").textContent(), "Default");
  const summary = row(record.id).locator(".lic-hardcoded summary");
  assert.equal(await summary.innerText(), "Hard-coded in 1 channel");
  await summary.click();
  assert.deepEqual(await row(record.id).locator(".lic-hardcoded li").allInnerTexts(), ["#pinned-sales"]);
  if (process.env.CG_SUBSCRIPTIONS_SCREENSHOT) await row(record.id).screenshot({ path: process.env.CG_SUBSCRIPTIONS_SCREENSHOT.replace(/(\.png)?$/, "-settings.png") });

  await row(record.id).locator(".lic-make-default").click();
  const dialog = page.locator(".confirm-dialog, dialog[open], [role=dialog]").filter({ hasText: "Make \"Second seat\" the default license?" }).first();
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Make default" }).click();
  await row(record.id).locator(".lic-default-badge").waitFor();
  assert.equal(getEngine(), record.id);
  await row("codex").locator(".lic-make-default").waitFor();
  assert.match(await page.locator("#engine-enabled-box").innerText(), /Second seat is now the default license/);
  assert.deepEqual(errors, []);
});

// Settings → Agent defaults: a save that changes the default license first counts the threads that
// would move (the preview route), asks, and the Save bar says what moved. Cancel saves nothing; a
// refusal blocks the save; a gateway without the preview still asks, without a count.
test("Settings form asks before a new default license moves threads, with the count, and reports the move", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const { upsertChannelEntry, defaultChannelMeta, saveChannelMeta } = await import("../src/config/store.js");
  const { saveSettings, getEngine } = await import("../src/config/settings.js");
  const { saveSession } = await import("../src/gateway/sessions.js");
  const { steadyRoutes } = await import("./ui-browser-fixture.ts");
  const PREVIEW = "**/api/engine-licenses/*/default-preview";
  saveSettings({ engineLicenses: [], engine: "codex", enginePool: "", engineEnabled: { claude: true, codex: true } });
  // One thread on the old default in a conversation that follows the default: the one that moves.
  const entry = await upsertChannelEntry("C_DEF_FORM", { name: "follows-default", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: "C_DEF_FORM", name: entry.name, type: "channel", isDM: false }), engine: "" });
  await saveSession(entry.slug, "7001.001", "session-7001", "codex");

  const app = express();
  app.use(express.json());
  app.get("/api/auth/me", (_req, res) => res.json({ bootstrap: false, linkRequired: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }));
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  app.use("/api", createAdminRouter({ slack: { getClient: () => null, snapshot: () => ({ status: "disconnected" }) } }));
  app.use(express.static(publicDir, { dotfiles: "allow" }));
  app.get("/settings", adminShell(app, publicDir));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1150, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const puts = [];
  page.on("request", (request) => { if (request.method() === "PUT" && request.url().endsWith("/api/settings")) puts.push(request.postDataJSON()); });
  // The preview route, kept for the whole test: each case below switches its answer.
  const answers = await steadyRoutes(page, { [PREVIEW]: null });
  await page.goto(`http://127.0.0.1:${server.address().port}/settings`);
  await openSetting(page, "#set-engine");
  await page.locator("#set-engine").selectOption("claude");
  const saved = page.locator("#settings-saved");
  const dirty = page.locator("#settings-dirty-msg");
  const title = page.locator("#confirm-title");
  const body = page.locator("#confirm-body");

  // The count from the gateway: one thread follows the default and moves.
  await page.locator("#save-settings").click();
  await title.filter({ hasText: "Change the default license?" }).waitFor();
  assert.match(await body.textContent(), /^1 thread that follows the default moves to .+ with its next message, with its history carried over\. Channels with their own license and pinned threads keep theirs\.$/);
  assert.equal(await page.locator("#confirm-ok").textContent(), "Change default");
  // Cancel: nothing is sent and the form stays edited.
  await page.locator("#confirm-cancel").click();
  await saved.filter({ hasText: "Not saved" }).waitFor();
  assert.equal(await dirty.textContent(), "Unsaved changes");
  assert.equal(puts.length, 0, "Cancel sends no PUT");
  assert.equal(getEngine(), "codex");

  // A refusal from the preview blocks the save without a question.
  answers[PREVIEW] = { json: { ok: true, engine: "claude", previous: "codex", threadsMoving: 0, conversationsFollowing: 1, refusal: "That license cannot be selected." } };
  await page.locator("#save-settings").click();
  await saved.filter({ hasText: "✗ That license cannot be selected." }).waitFor();
  assert.equal(await page.locator("#confirm-title").isVisible(), false, "no question for a refused license");
  assert.equal(puts.length, 0);

  // A gateway older than the preview (404) still asks, without a count.
  answers[PREVIEW] = { status: 404, json: { error: "Not found" } };
  await page.locator("#save-settings").click();
  await title.filter({ hasText: "Change the default license?" }).waitFor();
  assert.match(await body.textContent(), /^Threads that follow the default move to .+ with their next message/);
  await page.locator("#confirm-cancel").click();
  await saved.filter({ hasText: "Not saved" }).waitFor();
  assert.equal(puts.length, 0);
  answers[PREVIEW] = null;

  // Confirm: the save goes out (the same patch and version as before) and the Save bar names the move.
  await page.locator("#save-settings").click();
  await title.filter({ hasText: "Change the default license?" }).waitFor();
  assert.match(await body.textContent(), /^1 thread that follows/);
  await page.locator("#confirm-ok").click();
  await saved.filter({ hasText: "✓ saved · 1 thread moves on its next message" }).waitFor();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].engine, "claude");
  assert.ok(puts[0].settingsVersion, "the compare-and-swap version still travels");
  assert.equal(getEngine(), "claude");
  assert.equal(await dirty.textContent(), "All changes saved");
  if (process.env.CG_SUBSCRIPTIONS_SCREENSHOT) await page.screenshot({ path: process.env.CG_SUBSCRIPTIONS_SCREENSHOT.replace(/(\.png)?$/, "-settings-form.png") });
  assert.deepEqual(errors, []);
});

// The preview judges the STORED settings; the save checks the whole candidate. A license switched
// on in the same save that makes it the default is refused by the preview ("switched off") but
// accepted by the save: the question is asked (without a count) and the PUT goes out, as before.
// A second click on Save while the question is open asks nothing more.
test("Settings form: a license switched on and made the default in one save is asked about and saved", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const { saveSettings, getEngine, isEngineEnabled } = await import("../src/config/settings.js");
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: false } });

  const app = express();
  app.use(express.json());
  app.get("/api/auth/me", (_req, res) => res.json({ bootstrap: false, linkRequired: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }));
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  app.use("/api", createAdminRouter({ slack: { getClient: () => null, snapshot: () => ({ status: "disconnected" }) } }));
  app.use(express.static(publicDir, { dotfiles: "allow" }));
  app.get("/settings", adminShell(app, publicDir));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1150, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const puts = [], previews = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/api/settings")) puts.push(request.postDataJSON());
    if (request.url().endsWith("/default-preview")) previews.push(request.url());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/settings`);
  const toggle = page.locator('#engine-enabled-box .lic-row[data-license="codex"] input[type="checkbox"]');
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  await toggle.check();
  await openSetting(page, "#set-engine");
  await page.locator("#set-engine").selectOption("codex");

  const title = page.locator("#confirm-title");
  await page.locator("#save-settings").click();
  await title.filter({ hasText: "Change the default license?" }).waitFor();
  assert.match(await page.locator("#confirm-body").textContent(), /^Threads that follow the default move to .+ with their next message/, "asked without a count");
  // A second Save while the question is open: no second preview, no second question.
  await page.locator("#save-settings").dispatchEvent("click");
  await page.waitForTimeout(200);
  assert.equal(previews.length, 1);
  assert.equal(await title.filter({ hasText: "Change the default license?" }).count(), 1);
  await page.locator("#confirm-ok").click();
  await page.locator("#settings-saved").filter({ hasText: "✓ saved" }).waitFor();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].engine, "codex");
  assert.equal(puts[0].engineEnabled?.codex, true);
  assert.equal(getEngine(), "codex");
  assert.equal(isEngineEnabled("codex"), true);
  assert.deepEqual(errors, []);
});
