// Exercise the actual admin views and save endpoints against a disposable gateway: the real admin
// web app (its session, the X-CG-Request marker, the narrowed script-src) with the working tree's
// dashboard release, whose Skills page (ui/admin-pages/skills.ts) holds the organization grants.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { openSetting } from "./settings-navigation-helper.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
process.env.GATEWAY_SKILL_SOURCES = tempDir("cg-org-destinations-");

test("organization grants and variables have independent routes, drafts and saves", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const { getOrgAccessGrants, saveSettings } = await import("../src/config/settings.js");
  const { setUser } = await import("../src/config/store.js");
  const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
  const { createAdminSession } = await import("../src/web/auth.js");
  const { createWebApp } = await import("../src/web/app.js");
  const { overlaySource } = await import("./ui-browser-fixture.ts");
  await setUser("U_TEST", { name: "Grants user", approved: true });
  await setUser("U_ORG_ADMIN", { name: "Fixture administrator", isAdmin: true });
  saveSettings({ publicUrl: "", adminPassword: "disposable-org-destinations-fixture" });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name, value) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("U_ORG_ADMIN"));
  const app = createWebApp({ uiSource: overlaySource() });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${server.address().port}`;
  // The shell's script-src names this origin when it is the configured public address.
  saveSettings({ publicUrl: base });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const nav = (name) => page.locator(`.nav-item[data-view="${name}"]`).click();
  const created = await fetch(base + "/api/skills/catalog", {
    method: "POST", headers: { "Content-Type": "application/json", "X-CG-Request": "1", cookie },
    body: JSON.stringify({ publish: false, files: [{ path: "SKILL.md", content: "---\nname: alpha\ndescription: Grant test skill\n---\n\n# Alpha\n" }] }),
  });
  assert.equal(created.status, 201);
  const alpha = page.locator('#org-grants-editor input[value="alpha"]');
  const save = page.locator("#org-grants-save");
  await page.goto(base + "/skills#organization");
  await alpha.check();
  await nav("settings");
  await openSetting(page, "#set-keepalive");
  await page.locator("#set-keepalive").fill("17m");
  await nav("skills");
  await page.locator('.skills-tab[data-tab="organization"]').click();
  assert.equal(await alpha.isChecked(), true, "returning preserves the grants draft");
  const grantsSaved = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await save.click();
  const grantResponse = await grantsSaved;
  assert.equal(grantResponse.status(), 200);
  assert.deepEqual(Object.keys(grantResponse.request().postDataJSON()).sort(), ["accessGrants", "connectSlack", "settingsVersion"]);
  assert.deepEqual(getOrgAccessGrants().skills, ["alpha"]);
  // The detail action edits the same organization policy as the bulk editor.
  await page.locator('.skills-tab[data-tab="catalog"]').click();
  await page.locator('tr[data-slug="alpha"]').click();
  await page.locator('[data-action="org-revoke"]').click();
  await page.locator('[data-action="org-grant"]').waitFor();
  assert.deepEqual(getOrgAccessGrants().skills, []);
  await page.locator('[data-action="org-grant"]').click();
  await page.locator('[data-action="org-revoke"]').waitFor();
  assert.deepEqual(getOrgAccessGrants().skills, ["alpha"]);
  await nav("settings");
  await openSetting(page, "#set-keepalive");
  assert.equal(await page.locator("#set-keepalive").inputValue(), "17m");
  const settingsSaved = page.waitForResponse((r) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator("#save-settings").click();
  const response = await settingsSaved;
  assert.equal(response.status(), 200, "the local grant save advances the Settings draft's version");
  assert.equal(Object.hasOwn(response.request().postDataJSON(), "accessGrants"), false);
  await nav("skills");
  await page.locator('.skills-tab[data-tab="organization"]').click();
  await alpha.uncheck();
  saveSettings({ accessGrants: { skills: ["beta"] } });
  await save.click();
  await page.getByText("Grants changed elsewhere.", { exact: false }).waitFor();
  assert.deepEqual(getOrgAccessGrants().skills, ["beta"]);
  await page.locator("#org-grants-discard").click();
  await page.waitForFunction(() => globalThis.document.querySelector('#org-grants-editor input[value="beta"]')?.checked);
  await page.locator("#org-grant-tier").selectOption("user");
  await page.locator('#users tr[data-id="U_TEST"]').click();
  await page.locator(".ud-grant-tier").selectOption("organization");
  assert.equal(page.url(), base + "/skills#organization");
  // Variables is a page of the dashboard release (ui/admin-pages/variables.ts), which this static
  // shell does not serve: its save, reload and downgrade are in
  // test/admin-variables-and-api-docs-browser.test.ts.
  assert.deepEqual(errors, []);
});
