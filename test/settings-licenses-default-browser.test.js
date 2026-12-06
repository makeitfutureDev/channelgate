// Settings → Licenses: the default badge, Make default on another license, and the hard-coded
// list under a license — against the real admin API and gateway state (no turns run).
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";
import { adminShell } from "./settings-navigation-helper.js";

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
