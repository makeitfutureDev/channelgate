// Admin → Settings → Chat operating manual (ui/admin-pages/settings/guide.ts over
// src/web/routes/gateway-guide.ts), in a real Chromium on the real admin web app with the working
// tree's release, under the narrowed admin script-src:
//
//   - the section sits in Administration between License & usage and Gateway & runtime; it lists
//     every admin-saved page with its state chip (Older than shipped, Current, New page), the
//     chat system label of a platform page, its saved date, and the stale count in its heading;
//   - Compare opens a dialog with the diff against the shipped page, and a second tab with what the
//     shipped page changed since when the page's base is known;
//   - the list is read on mount and again each time the page is shown;
//   - Keep mine and Reset to shipped ask first (Cancel changes nothing), then answer with the fresh
//     list; resetting every page says every page is the shipped default;
//   - none of it marks the page edited or sends PUT /api/settings, and the global Save afterwards
//     sends only the field that was edited;
//   - every request carries X-CG-Request; no inline style attribute in the section; no page error
//     and zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
testLicenseEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const guide = await import("../src/gateway/guide.js");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const ADMIN = "USETGUIDEADMIN";
const PASSWORD = "disposable-settings-guide-fixture";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const shipped = (rel: string) => readFileSync(path.join(guide.defaultGuideDir(), rel), "utf8");

// Three admin-saved pages: one older than the shipped page (with its base copy), one current (a
// platform page) and one with no shipped counterpart.
function plant() {
  const dir = guide.overrideGuideDir();
  const write = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  };
  const older = "# Reminders\n\nAn older shipped page.\n";
  write("references/reminders.md", `${older}An admin line.\n`);
  write(".base/references/reminders.md", older);
  write("platforms/msteams/platform.md", `${shipped("platforms/msteams/platform.md")}\nOne admin line.\n`);
  write("references/house-rules.md", "# House rules\n\nOur own page.\n");
  const at = "2026-11-03T10:00:00.000Z";
  write(".base.json", JSON.stringify({ version: 1, files: {
    "references/reminders.md": { sha256: sha256(older), at, source: "recorded" },
    "platforms/msteams/platform.md": { sha256: sha256(shipped("platforms/msteams/platform.md")), at, source: "recorded" },
  } }));
}

test("Settings → Chat operating manual: states, compare, keep and reset outside the settings form", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: PASSWORD, apiKey: "", scheduleMaxPerChannel: 20 });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  plant();
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  const createApp = createWebApp as (options: Record<string, unknown>) => ReturnType<typeof createWebApp>;
  const app = createApp({ uiSource: overlaySource(), slack: { snapshot: () => ({ connected: false, status: "disconnected" }), getClient: () => null } });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  const kit: { method: string; path: string; request: string | undefined; body: string | null }[] = [];
  page.on("request", (request: any) => {
    const headers = request.headers();
    const url = new URL(request.url());
    if (headers["x-cg-ui-client"]) kit.push({ method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"], body: request.postData() });
  });
  const puts = () => kit.filter((request) => request.method === "PUT" && request.path === "/api/settings");
  const row = (file: string) => page.locator(`#guide-pages .guide-row[data-file="${file}"]`);

  await page.goto(`${base}/settings#set-guide`);
  await row("references/reminders.md").waitFor();
  await page.waitForFunction(() => (globalThis.document.getElementById("set-sched-max") as HTMLInputElement | null)?.value === "20");

  // In Administration, between License & usage and Gateway & runtime, on the rail too.
  const order = await page.locator("#settings-body > .setsec").evaluateAll((sections: HTMLElement[]) => sections.map((el) => el.dataset.sec));
  assert.deepEqual(order.slice(order.indexOf("license"), order.indexOf("license") + 3), ["license", "guide", "system"]);
  assert.equal(await page.locator("#set-guide").getAttribute("data-group"), "Administration");
  assert.equal((await page.locator('#settings-nav a[data-sec="guide"]').textContent())?.trim(), "Chat operating manual");

  // States, labels, dates and the count.
  assert.equal(await page.locator("#guide-summary").textContent(), "1 saved page is older than the shipped manual.");
  assert.equal(await page.locator("#guide-stale-count").textContent(), " · 1 older than shipped");
  assert.equal(await row("references/reminders.md").locator(".guide-chip").textContent(), "Older than shipped");
  assert.match(await row("references/reminders.md").locator("small").textContent() ?? "", /^Saved \d{4}-\d\d-\d\d · shipped page changed \d{4}-\d\d-\d\d$/);
  assert.equal(await row("platforms/msteams/platform.md").locator(".guide-chip").textContent(), "Current");
  assert.equal(await row("platforms/msteams/platform.md").locator(".guide-platform").textContent(), " · Microsoft Teams");
  assert.equal(await row("references/house-rules.md").locator(".guide-chip").textContent(), "New page");
  // A current page has nothing to keep; an added page nothing to compare or keep.
  assert.equal(await row("platforms/msteams/platform.md").locator('[data-action="keep"]').count(), 0);
  assert.equal(await row("references/house-rules.md").locator('[data-action="compare"], [data-action="keep"]').count(), 0);

  // Compare: the diff against the shipped page, then what shipped changed since.
  await row("references/reminders.md").locator('[data-action="compare"]').click();
  const dialog = page.locator("dialog#guide-compare");
  await dialog.waitFor();
  await dialog.locator(".guide-diff .diff-del", { hasText: "-An admin line." }).waitFor();
  assert.equal(await dialog.locator('[role="tab"][aria-selected="true"]').textContent(), "Saved page → shipped page");
  await dialog.locator('[role="tab"]', { hasText: "What shipped changed since" }).click();
  await dialog.locator(".guide-diff .diff-head", { hasText: "the shipped version the saved page is based on" }).waitFor();
  assert.equal(await dialog.locator(".guide-diff", { hasText: "An admin line." }).count(), 0);
  await dialog.locator("button", { hasText: "Close" }).click();
  await dialog.waitFor({ state: "detached" });
  // A platform page whose base is today's shipped page compares too.
  await row("platforms/msteams/platform.md").locator('[data-action="compare"]').click();
  await page.locator("dialog#guide-compare .guide-diff .diff-del", { hasText: "-One admin line." }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator("dialog#guide-compare").waitFor({ state: "detached" });

  // Keep mine: cancelled first (nothing sent), then confirmed.
  await row("references/reminders.md").locator('[data-action="keep"]').click();
  await page.locator("#confirm-title", { hasText: "Keep your saved page?" }).waitFor();
  await page.locator("#confirm-cancel").click();
  assert.ok(!kit.some((request) => request.path === "/api/gateway-guide/keep"), "a cancelled keep sends nothing");
  await row("references/reminders.md").locator('[data-action="keep"]').click();
  await page.locator("#confirm-title", { hasText: "Keep your saved page?" }).waitFor();
  await page.locator("#confirm-ok").click();
  await row("references/reminders.md").locator(".guide-chip", { hasText: "Current" }).waitFor();
  assert.equal(await page.locator("#guide-msg").textContent(), "✓ Kept “references/reminders.md”, marked reviewed.");
  assert.equal(await page.locator("#guide-stale-count").isHidden(), true);
  assert.equal(await page.locator("#guide-summary").textContent(), "3 saved pages; none is older than the shipped manual.");

  // Planted again: the list is read again each time the page is shown.
  plant();
  await page.locator('.nav-item[data-view="variables"]').click();
  await page.locator('.nav-item[data-view="settings"]').click();
  await row("references/reminders.md").locator(".guide-chip", { hasText: "Older than shipped" }).waitFor();
  await page.locator("#settings-nav a[data-sec=\"guide\"]").click();

  // Reset to shipped: cancelled first, then confirmed; the saved page is deleted.
  await row("references/reminders.md").locator('[data-action="reset"]').click();
  await page.locator("#confirm-title", { hasText: "Reset to the shipped page?" }).waitFor();
  await page.locator("#confirm-cancel").click();
  assert.ok(existsSync(path.join(guide.overrideGuideDir(), "references/reminders.md")));
  await row("references/reminders.md").locator('[data-action="reset"]').click();
  await page.locator("#confirm-title", { hasText: "Reset to the shipped page?" }).waitFor();
  await page.locator("#confirm-ok").click();
  await row("references/reminders.md").waitFor({ state: "detached" });
  assert.ok(!existsSync(path.join(guide.overrideGuideDir(), "references/reminders.md")));
  for (const file of ["platforms/msteams/platform.md", "references/house-rules.md"]) {
    await row(file).locator('[data-action="reset"]').click();
    await page.locator("#confirm-ok").click();
    await row(file).waitFor({ state: "detached" });
  }
  assert.equal(await page.locator("#guide-summary").textContent(), "Every page is the shipped default.");
  const posts = kit.filter((request) => request.method === "POST" && request.path.startsWith("/api/gateway-guide/"));
  assert.deepEqual(posts.map((request) => [request.path, JSON.parse(request.body!).file]), [
    ["/api/gateway-guide/keep", "references/reminders.md"],
    ["/api/gateway-guide/reset", "references/reminders.md"],
    ["/api/gateway-guide/reset", "platforms/msteams/platform.md"],
    ["/api/gateway-guide/reset", "references/house-rules.md"],
  ]);

  // None of it was an edit of the settings form; the global Save still sends only its own field.
  assert.equal(await page.locator("#settings-dirty-msg").textContent(), "All changes saved");
  assert.deepEqual(puts(), []);
  await page.locator("#settings-nav a[data-sec=\"automation\"]").click();
  await page.locator("#set-sched-max").fill("21");
  const saved = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
  await page.locator("#save-settings").click();
  await saved;
  // The form's one change, beside the version and the shell's own request fields (connectSlack).
  const { settingsVersion: _version, connectSlack: _connect, ...body } = JSON.parse(puts().at(-1)!.body!);
  assert.deepEqual(body, { scheduleMaxPerChannel: 21 });

  for (const request of kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const styled = await page.evaluate(() => [...globalThis.document.querySelectorAll("#set-guide[style], #set-guide [style]")]
    .map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))));
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await violations.violations(), [], "no CSP violation");
  assert.deepEqual(violations.console, []);
  assert.deepEqual(errors, []);
});
