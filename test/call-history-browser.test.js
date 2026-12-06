import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { gatewayRoot } = await import("../src/config/paths.js");
const { callsFiles, callsReleaseSession, pinDashboardAnchor, useDashboardSource } = await import("../src/web/dashboard-release.ts");
const { setUser } = await import("../src/config/store.js");
const { saveCallHistory } = await import("../src/gateway/voice/history.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await import("../src/web/activity.js");

test("Calls page renders, expands, retries and paginates safely in Chromium", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  // The dashboards are served from commits: a private checkout of this commit's public/ folder,
  // served from its first commit, with the next release as a commit the test pins.
  const checkout = fileURLToPath(new URL("..", import.meta.url));
  const repo = mkdtempSync(path.join(tmpdir(), "cg-calls-release-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  execFileSync("tar", ["-x", "-C", repo], { input: execFileSync("git", ["archive", "--format=tar", "HEAD", "public"], { cwd: checkout, maxBuffer: 64 * 1024 * 1024 }) });
  // This is the server-rendered Calls page and home page: they answer a release that lacks the
  // release's Calls and Activity pages (ui/activity/pages/calls.ts and activity.ts, tested in
  // activity-calls-ui-browser.test.ts and activity-feed-parity-browser.test.ts).
  const uiManifestFile = path.join(repo, "public/ui/release.json");
  const uiManifest = JSON.parse(readFileSync(uiManifestFile, "utf8"));
  uiManifest.activity.pages = uiManifest.activity.pages.filter((entry) => entry.view !== "calls" && entry.view !== "activity");
  writeFileSync(uiManifestFile, JSON.stringify(uiManifest, null, 2) + "\n");
  const commit = () => { git("add", "-A"); git("commit", "-qm", "release"); return git("rev-parse", "HEAD"); };
  const boot = commit();
  t.after(useDashboardSource({ repo, boot }));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  resetActivityStateForTests(); getDb().exec("DELETE FROM voice_calls");
  await setUser("U_HISTORY", { approved: true });
  let base;
  const app = express();
  app.use("/fonts", express.static(fileURLToPath(new URL("../public/fonts", import.meta.url))));
  app.use("/activity", createActivityRouter({ getClient: () => ({}), getTeamId: () => "T_HISTORY", getBaseUrl: () => base, voiceAvailable: () => false }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage(); page.setDefaultTimeout(5000);
  const problems = []; page.on("pageerror", (error) => problems.push(error.message));
  const grant = createActivityGrantUrl({ baseUrl: base, ownerId: "U_HISTORY", teamId: "T_HISTORY" });
  const response = await context.request.post(base + "/activity/exchange", { headers: { Origin: base }, data: { token: new URL(grant).hash.slice(1) } });
  assert.equal(response.status(), 200);
  const { url } = await response.json();
  const shell = await page.goto(base + url + "/calls");
  assert.match(shell.headers()["content-security-policy"], /script-src 'nonce-[^']+';/);
  const bundlePath = await page.locator('script[src^="/activity/assets/calls/"]').getAttribute("src");
  assert.match(bundlePath, /^\/activity\/assets\/calls\/[0-9a-f]{64}\.js$/);
  const bundle = await context.request.get(base + bundlePath);
  assert.match(bundle.headers()["cache-control"], /immutable/);
  assert.equal((await bundle.text()).includes(url), false);
  assert.equal((await context.request.get(base + "/activity/assets/calls/missing.js")).status(), 404);
  await page.getByRole("status").filter({ hasText: "No calls recorded yet" }).waitFor();
  // A second navigation picks up an atomically activated view. Keep the first tab
  // and its signed-in session for the pagination and retry checks that follow.
  const readSource = (name) => readFileSync(path.join(repo, callsFiles[name]), "utf8");
  const main = await context.newPage();
  await main.goto(base + url);
  const design = tab => tab.locator("html").evaluate(el => globalThis.getComputedStyle(el).getPropertyValue("--layout-test").trim());
  const release = (file, value) => writeFileSync(path.join(repo, file), value);
  // The common layout ships in the versioned release, so its manifest carries the new hash.
  const layoutFile = "public/ui/activity/layout.css", manifestFile = "public/ui/release.json";
  const layout = readFileSync(path.join(repo, layoutFile), "utf8"), next = layout + "\n:root{--layout-test:second}";
  const manifest = JSON.parse(readFileSync(path.join(repo, manifestFile), "utf8"));
  manifest.files["activity/layout.css"] = createHash("sha256").update(next).digest("hex");
  release(layoutFile, next);
  release(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
  release(callsFiles.html, readSource("html").replace("<h1>Calls</h1>", "<h1>Updated calls</h1>"));
  release(callsFiles.css, readSource("css") + "\n#calls-status { color: rgb(30, 70, 110); }");
  release(callsFiles.ts, readSource("ts") + '\ndocument.documentElement.dataset.release = "second";');
  pinDashboardAnchor(gatewayRoot(), callsReleaseSession, commit());
  t.after(() => rmSync(path.join(gatewayRoot(), "activity-calls-release.json"), { force: true }));
  const updated = await context.newPage();
  await updated.goto(base + url + "/calls");
  await updated.getByRole("heading", { name: "Updated calls" }).waitFor();
  assert.equal(await updated.locator("html").getAttribute("data-release"), "second");
  assert.equal(await updated.locator("#calls-status").evaluate(el => globalThis.getComputedStyle(el).color), "rgb(30, 70, 110)");
  assert.equal(await design(updated), "second");
  assert.equal(await design(main), "");
  await main.reload();
  assert.equal(await design(main), "second");
  const secondPath = await updated.locator('script[src^="/activity/assets/calls/"]').getAttribute("src");
  assert.notEqual(bundlePath, secondPath);
  assert.equal((await context.request.get(base + bundlePath)).status(), 200);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "No calls recorded yet" }).waitFor();
  pinDashboardAnchor(gatewayRoot(), callsReleaseSession, boot);
  await updated.reload();
  await updated.getByRole("heading", { name: "Calls", exact: true }).waitFor();
  assert.equal(await updated.locator('script[src^="/activity/assets/calls/"]').getAttribute("src"), bundlePath);
  assert.equal((await context.request.get(base + secondPath)).status(), 200);
  assert.equal(await design(updated), "");
  await main.reload();
  assert.equal(await design(main), "");
  await main.close();
  await updated.close();
  const startedMs = Date.now();
  for (let i = 0; i < 31; i++) saveCallHistory({ id: "browser-" + i, ownerId: "U_HISTORY", teamId: "T_HISTORY",
    startedMs: startedMs + i, endedMs: startedMs + 65000, durationMs: 65000, costUSD: 0.0123, model: "gemini-3.8-live",
    summary: "Discussed a project.\n<script>globalThis.pwned=true</script>", reason: "the caller hung up",
    threads: [{ channelId: "C_WORK", channelName: "#project", threadTs: "100.000001", messageTs: "100.000002", title: "Planning <img src=x>", durationMs: 65000 }] });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".call-history-card").length === 30);
  const first = page.locator(".call-history-card").first();
  assert.match(await first.locator("summary").textContent(), /1m 5s.*~\$0\.0123 voice.*1 thread/);
  let failedDetail = false;
  await page.route("**/api/calls/browser-30", async (route) => {
    if (!failedDetail) { failedDetail = true; await route.fulfill({ status: 503, body: "{}", contentType: "application/json" }); return; }
    // This fixture has no Slack channel, so the server projects the thread as inaccessible.
    // Render one accessible and one lost thread to prove only the accessible one is a link.
    const real = await (await route.fetch()).json();
    assert.deepEqual(real.threads.map(thread => thread.accessible), [false]);
    real.threads = [{ ...real.threads[0], accessible: true }, { ...real.threads[0], channelName: "#lost", title: "Gone", accessible: false }];
    await route.fulfill({ status: 200, body: JSON.stringify(real), contentType: "application/json" });
  });
  await first.locator("summary").click();
  await first.getByRole("button", { name: "Retry summary" }).click();
  await first.getByRole("heading", { name: "Threads visited" }).waitFor();
  assert.match(await first.locator(".call-history-summary").textContent(), /<script>/);
  assert.equal(await page.evaluate(() => globalThis.pwned), undefined);
  const link = first.getByRole("link");
  assert.equal(await link.count(), 1, "a thread the caller can no longer open is not a link");
  assert.equal(await link.getAttribute("href"), url + "/calls/browser-30/thread/0");
  assert.match(await first.locator(".call-history-thread-unavailable").textContent(), /#lost — Gone/);
  assert.match(await first.locator(".call-history-detail li").nth(1).textContent(), /no longer accessible/);
  assert.equal(await first.locator("img").count(), 0);
  let failOlder = true;
  await page.route("**/api/calls?before=*", async (route) => {
    if (failOlder) { failOlder = false; await route.fulfill({ status: 503, body: "{}", contentType: "application/json" }); }
    else await route.continue();
  });
  await page.getByRole("button", { name: "Load older calls" }).click();
  await page.getByRole("status").filter({ hasText: "Couldn’t load call history" }).waitFor();
  assert.equal(await page.locator(".call-history-card").count(), 30);
  await page.getByRole("button", { name: "Load older calls" }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".call-history-card").length === 31);
  assert.equal(await page.getByRole("button", { name: "Load older calls" }).isVisible(), false);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
  await page.reload();
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".call-history-card").length === 30);
  assert.deepEqual(problems, []);
});
