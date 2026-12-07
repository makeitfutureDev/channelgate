// Disposable admin shell, settings and Chromium.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import express from "express";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

// The API view, with the organization-wide token's card, is a page of the dashboard release
// (ui/admin-pages/api.ts), which this static shell does not serve: its mask, copy, reveal, stale
// revoke and environment token are in test/admin-variables-and-api-docs-browser.test.ts. What stays
// here is the shell's side: Settings never shows the token, the shell keeps no API view of its own,
// and the sidebar does not name the chat connection.
test("the admin shell keeps the organization token out of Settings and leaves the API view to the release", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const { saveSettings } = await import("../src/config/settings.js");
  delete process.env.CG_API_KEY;
  const app = express();
  app.use(express.json());
  app.get("/api/auth/me", (_req, res) => res.json({ bootstrap: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }));
  app.get("/api/skills", (_req, res) => res.json({ skills: [] }));
  app.get("/api/mcp/available", (_req, res) => res.json({ servers: [] }));
  app.get("/api/health", (_req, res) => res.json({ slack: { connected: true, user: "atlas-fixture" }, engines: {} }));
  let reveals = 0;
  app.post("/api/secrets/reveal", (_req, _res, next) => { reveals++; next(); });
  app.use("/api", createAdminRouter({ slack: { snapshot: () => ({ connected: true, user: "atlas-fixture" }) } }));
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url)), { dotfiles: "allow" }));
  app.get("/api-docs", (_req, res) => res.sendFile(fileURLToPath(new URL("../public/index.html", import.meta.url)), { dotfiles: "allow" }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  saveSettings({ apiKey: "mock-gateway-token-7129" });
  await page.goto(`http://127.0.0.1:${server.address().port}/api-docs`);
  await page.locator('.nav-item[data-view="api"][aria-current="page"]').waitFor();
  assert.equal(await page.locator("#view-api").count(), 0, "the shell carries no API view of its own");
  assert.equal(await page.locator("#api-legacy-token").count(), 0);
  await page.locator('.nav-item[data-view="schedules"]').click();
  await page.waitForFunction(() => globalThis.document.getElementById("view-schedules")?.classList.contains("active"));
  assert.doesNotMatch(await page.locator(".sidebar-foot").innerText(), /Slack|atlas-fixture/);
  assert.equal(await page.locator("#view-settings").getByText(/deprecated organization-wide key/i).count(), 0);
  assert.equal((await page.content()).includes("mock-gateway-token-7129"), false);
  assert.equal(reveals, 0);
  assert.deepEqual(pageErrors, []);
});
