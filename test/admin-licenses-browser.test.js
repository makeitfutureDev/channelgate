// Settings → Licenses → Make default (public/admin-licenses.js): the third door to the default
// license asks with the count the gateway previews (GET …/default-preview), in the Subscriptions
// page's own words, like the Settings Save and the Subscriptions page. A refusal (the preview's
// reason, or a 403) is shown and nothing is posted; an older gateway without the preview (404) still
// asks, without a count; Cancel posts nothing; a second click while asking is ignored. Against the
// real admin API and gateway state (no turns run).
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import path from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";
import { adminShell } from "./settings-navigation-helper.js";

ensureTestEnv();

// Plain Node (no browser): the shell takes the question, the result line and the preview path from
// the dashboard release, never a copy, and the question splits into the shell dialog's title and
// body at its blank line.
test("Settings → Licenses Make default takes its question and preview path from the release", async () => {
  const source = readFileSync(new URL("../public/admin-licenses.js", import.meta.url), "utf8");
  assert.match(source, /import\("cg-ui\/views\/subscriptions\.js"\)/);
  assert.match(source, /import\("cg-ui\/admin-pages\/subscriptions\.js"\)/);
  assert.doesNotMatch(source, /start a fresh session on it/, "no copy of the question's wording");
  assert.doesNotMatch(source, /default-preview`/, "no copy of the preview path");
  const view = await import("../ui/views/subscriptions.ts");
  const adminPage = await import("../ui/admin-pages/subscriptions.ts");
  assert.equal(adminPage.defaultPreviewPath("codex-lic-0000abcd"), "/api/engine-licenses/codex-lic-0000abcd/default-preview");
  for (const count of [null, 0, 1, 3]) {
    const [title, ...rest] = view.makeDefaultQuestion("Second seat", count).split("\n\n");
    assert.equal(title, 'Make "Second seat" the default license?');
    assert.equal(rest.length, 1, "one title and one body");
  }
  assert.match(view.makeDefaultQuestion("Second seat", 3), /3 existing threads that follow the default start a fresh session/);
  assert.equal(view.makeDefaultDone("Second seat", 1), "Second seat is now the default license. 1 existing thread moves to it on the next message.");
});

test("Settings → Licenses Make default states the previewed thread count and handles refusals", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const { upsertChannelEntry, defaultChannelMeta, saveChannelMeta } = await import("../src/config/store.js");
  const { saveSettings, getSettings, getEngine } = await import("../src/config/settings.js");
  const { createLicense } = await import("../src/config/engine-licenses.js");
  const { licenseLoginHome } = await import("../src/engines/license-state.js");
  const { saveSession } = await import("../src/gateway/sessions.js");
  saveSettings({ engineLicenses: [], engine: "codex", enginePool: "", engineEnabled: { claude: true, codex: true } });
  // A second, signed-in Codex license that may be the default.
  const record = createLicense({ kind: "codex-login", label: "Second seat", type: "business" });
  const claims = { exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "lic-door" } };
  mkdirSync(licenseLoginHome(record.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(record.id), "auth.json"), JSON.stringify({ tokens: { access_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`, refresh_token: "r", account_id: "lic-door" } }), { mode: 0o600 });
  saveSettings({ engineEnabled: { ...getSettings().engineEnabled, [record.id]: true } });
  // One thread on the current default in a conversation that follows the default: the one that moves.
  const entry = await upsertChannelEntry("C_DEF_DOOR", { name: "follows-default", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: "C_DEF_DOOR", name: entry.name, type: "channel", isDM: false }), engine: "" });
  await saveSession(entry.slug, "7101.001", "session-7101", "codex");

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
  const posts = [], previews = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/make-default")) posts.push(request.url());
    if (request.url().endsWith("/default-preview")) previews.push(request.url());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/settings`);
  const row = (id) => page.locator(`#engine-enabled-box .lic-row[data-license="${id}"]`);
  const makeDefault = row(record.id).locator(".lic-make-default");
  const notice = page.locator('#engine-enabled-box .lic-group[data-harness="codex"] .lic-notice');
  const title = page.locator("#confirm-title");
  const body = page.locator("#confirm-body");
  const modal = page.locator("#confirm-modal");
  await makeDefault.waitFor();

  // The gateway's count: one thread follows the default and moves.
  await makeDefault.click();
  await title.filter({ hasText: 'Make "Second seat" the default license?' }).waitFor();
  assert.equal(await body.textContent(), "Every channel and thread without a license of its own moves to it. 1 existing thread that follows the default starts a fresh session on it with its next message, with the thread's history carried over. Hard-coded channels and pinned threads keep their license.");
  assert.equal(await page.locator("#confirm-ok").textContent(), "Make default");
  assert.equal(previews.length, 1);
  assert.ok(previews[0].endsWith(`/api/engine-licenses/${record.id}/default-preview`));
  // A second click while the question is open asks nothing more.
  await makeDefault.dispatchEvent("click");
  await page.waitForTimeout(200);
  assert.equal(previews.length, 1, "no second preview");
  // Cancel: nothing is posted and the default stays.
  await page.locator("#confirm-cancel").click();
  await modal.waitFor({ state: "hidden" });
  await page.waitForTimeout(100);
  assert.equal(posts.length, 0, "Cancel posts nothing");
  assert.equal(getEngine(), "codex");

  // A refusal from the preview is shown, without a question, and nothing is posted.
  await page.route("**/api/engine-licenses/*/default-preview", (route) => route.fulfill({ json: { ok: true, engine: record.id, previous: "codex", threadsMoving: 0, conversationsFollowing: 1, refusal: "That license cannot be selected." } }));
  await makeDefault.click();
  await notice.filter({ hasText: "Second seat could not be made the default: That license cannot be selected." }).waitFor();
  assert.equal(await modal.isVisible(), false, "no question for a refused license");
  assert.equal(posts.length, 0);
  await page.unroute("**/api/engine-licenses/*/default-preview");

  // A 403 is a refusal too: shown, no question, nothing posted, and the list read again.
  await page.route("**/api/engine-licenses/*/default-preview", (route) => route.fulfill({ status: 403, json: { error: "Administrators only." } }));
  await makeDefault.click();
  await notice.filter({ hasText: "Second seat could not be made the default: Administrators only." }).waitFor();
  assert.equal(await modal.isVisible(), false);
  assert.equal(posts.length, 0);
  await page.unroute("**/api/engine-licenses/*/default-preview");

  // A gateway older than the preview (404) still asks, in general terms.
  await page.route("**/api/engine-licenses/*/default-preview", (route) => route.fulfill({ status: 404, json: { error: "Not found" } }));
  await makeDefault.click();
  await title.filter({ hasText: 'Make "Second seat" the default license?' }).waitFor();
  assert.match(await body.textContent(), /^Every channel and thread without a license of its own moves to it\. Existing threads that are not pinned start a fresh session on it with their next message/);
  await page.locator("#confirm-cancel").click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(posts.length, 0);
  await page.unroute("**/api/engine-licenses/*/default-preview");

  // Confirm: the license becomes the default and the line under the group names the thread moving.
  await makeDefault.click();
  await title.filter({ hasText: 'Make "Second seat" the default license?' }).waitFor();
  assert.match(await body.textContent(), /1 existing thread that follows the default starts a fresh session/);
  await page.locator("#confirm-ok").click();
  await row(record.id).locator(".lic-default-badge").waitFor();
  assert.equal(posts.length, 1);
  assert.equal(getEngine(), record.id);
  assert.match(await page.locator("#engine-enabled-box").innerText(), /Second seat is now the default license\. 1 existing thread moves to it on the next message\./);
  await row("codex").locator(".lic-make-default").waitFor();
  assert.deepEqual(errors, []);
});
