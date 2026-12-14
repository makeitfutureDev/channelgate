import { openActivityPageMenu, openActivityRowActions, selectActivityFilter } from "./activity-browser-controls.js";
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
// Slack answers the privacy check as the store says (src/slack/conversation-privacy.ts).
const { withStoredPrivacy } = await import("./fixtures/slack-stored-privacy.ts");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const { indexSlackThread, getSlackThread, setSlackThreadDone } = await import("../src/gateway/slack-threads.js");
const { recordActiveRun, clearActiveRun } = await import("../src/gateway/active-runs.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests, ACTIVITY_GRANT_TTL_MS, ACTIVITY_SESSION_TTL_MS } = await import("../src/web/activity.js");
// The server-rendered Activity page: it answers a release that lacks the release's own Activity
// page (ui/activity/pages/activity.ts, whose parity suite is activity-feed-parity-browser.test.ts).
const { releaseStore } = await import("./ui-browser-fixture.ts");
const legacyUi = releaseStore({ omit: ["activity"] });
const { serveUiRelease } = await import("../src/web/ui-assets.ts");

function serveBrandAssets(app) {
  app.use("/fonts", express.static(fileURLToPath(new URL("../public/fonts", import.meta.url))));
  app.get("/favicon.svg", (_req, res) => res.sendFile("favicon.svg", { root: fileURLToPath(new URL("../public", import.meta.url)) }));
  // The checkout's own dashboard release (without its Activity page), for the views it provides,
  // as the web app mounts it.
  app.use("/ui", serveUiRelease(legacyUi));
}

test("Activity hands off to native Slack without a new tab; Ctrl/⌘-click opens the browser alternative", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  const ownerId = "UACTIVITYAPP", channelId = "C_ACTIVITY_APP";
  await setUser(ownerId, { approved: true });
  await upsertChannelEntry(channelId, { name: "Activity app fixture", type: "channel" });
  const entry = await getChannelEntry(channelId);
  await saveChannelMeta(entry.slug, { access: "approved" });
  const root = { ts: "100.000001", user: ownerId, text: "App handoff fixture", reply_count: 1, latest_reply: "101.123456" };
  indexSlackThread({ channelId, slug: entry.slug, root, agentEngaged: true });
  const client = { conversations: { replies: async () => ({ messages: [root] }) },
    chat: { getPermalink: async () => ({ permalink: "https://example.slack.com/archives/C_ACTIVITY_APP/p101123456" }) } };
  let base;
  const app = express(); serveBrandAssets(app);
  let onHandoff;
  let onBrowser;
  app.use((req, res, next) => {
    res.on("finish", () => {
      if (!req.path.includes("/open/C_ACTIVITY_APP/")) return;
      if (req.query.browser === "1") onBrowser?.({ status: res.statusCode, location: res.getHeader("Location") });
      else onHandoff?.({ status: res.statusCode, location: res.getHeader("Location") });
    });
    next();
  });
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => withStoredPrivacy(client), getTeamId: () => "TAPP", getBaseUrl: () => base,
    snapshot: async () => ({ rows: [{ channel_id: channelId, thread_ts: root.ts, title: root.text,
      channelName: "App fixture", status: "idle", last_message_ms: Date.now() }], total: 1 }) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const context = await browser.newContext(), page = await context.newPage();
  page.setDefaultTimeout(5000);
  // No native handler exists in headless Chromium. Verify the actual HTTP/protocol handoff
  // and surviving dashboard, separately from the live installed-Slack acceptance gate.
  await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TAPP" }));
  const slack = page.getByRole("link", { name: "Open in Slack: " + root.text, exact: true });
  await slack.waitFor();
  const dashboard = page.url();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
    for (const link of [slack, page.getByRole("link", { name: root.text, exact: true })]) assert.equal(await link.getAttribute("target"), "_self");
    assert.equal(await page.locator("#threads tr a.open-link").count(), 1, "one icon button, no separate browser link");
  }
  // Ctrl/⌘-click is the browser alternative: a new tab on the HTTPS permalink, dashboard untouched.
  const browserOpen = new Promise((resolve) => { onBrowser = resolve; });
  const popup = context.waitForEvent("page");
  await slack.click({ modifiers: [process.platform === "darwin" ? "Meta" : "Control"] });
  await popup;
  const web = await browserOpen;
  assert.equal(web.status, 303);
  assert.equal(new URL(web.location).protocol, "https:");
  assert.equal(page.url(), dashboard);
  for (const extra of context.pages().filter((item) => item !== page)) await extra.close();
  // Exercise the native handoff last: a missing OS handler leaves a pending navigation.
  const response = new Promise((resolve) => { onHandoff = resolve; });
  await slack.click();
  const handoff = await response;
  assert.equal(handoff.status, 303);
  const target = new URL(handoff.location);
  assert.equal(target.protocol, "slack:");
  assert.equal(target.searchParams.get("team"), "TAPP");
  assert.equal(target.searchParams.get("message"), root.latest_reply);
  assert.equal(target.searchParams.get("thread_ts"), root.ts);
  assert.equal(context.pages().length, 1);
  assert.equal(page.url(), dashboard);

});

test("browser reopens the same launch within ten minutes and uses its session for twelve hours", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  await setUser("UACTIVITYBROWSER", { approved: true, isAdmin: false });
  let currentTime = Date.now(), base;
  const issuedAt = currentTime;
  const app = express();
  serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => ({}), getTeamId: () => "TFIXTURE", getBaseUrl: () => base,
    now: () => currentTime, pollMs: 25, snapshot: async () => ({ rows: [], total: 0 }), refreshKey: () => "fixture" }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const link = createActivityGrantUrl({ baseUrl: base, ownerId: "UACTIVITYBROWSER", teamId: "TFIXTURE", now: currentTime });
  await page.goto(link);
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const firstSession = page.url();
  assert.equal(await page.title(), "Activity · ChannelGate");
  await page.goto(link);
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  assert.notEqual(page.url(), firstSession);
  currentTime = issuedAt + ACTIVITY_GRANT_TTL_MS;
  await page.goto(link);
  await page.locator("#status").filter({ hasText: /expired or is unavailable/ }).waitFor();
  assert.doesNotMatch(await page.locator("#status").innerText(), /already used/);
  currentTime = issuedAt + ACTIVITY_SESSION_TTL_MS - 1;
  const stillValid = await page.goto(firstSession);
  assert.equal(stillValid.status(), 200);
  await page.locator("#connection-text").filter({ hasText: "Live updates" }).waitFor();
  currentTime = issuedAt + ACTIVITY_SESSION_TTL_MS;
  const expired = await page.reload();
  assert.equal(expired.status(), 401);
  assert.deepEqual(errors, []);
});

test("Activity group order works on desktop and mobile and persists for only its viewer", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  await setUser("UACTIVITYORDER", { approved: true, activityGroupOrder: null });
  await setUser("UACTIVITYORDEROTHER", { approved: true, activityGroupOrder: null });
  let base;
  const rows = ["idle", "working", "waiting", "error", "error", "done"].map((status, i) => ({
    channel_id: "C_ORDER", thread_ts: String(100 + i), title: status + i,
    channelName: "Activity fixture", status, dismissed_ms: status === "done" ? Date.now() : 0,
    last_message_ms: Date.now() - i * 1000,
  }));
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => ({}), getTeamId: () => "TORDER", getBaseUrl: () => base,
    snapshot: async () => ({ rows, total: rows.length }), refreshKey: () => "fixture" }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    await setUser("UACTIVITYORDER", { activityGroupOrder: null });
    const context = await browser.newContext({ viewport }), page = await context.newPage(), errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId: "UACTIVITYORDER", teamId: "TORDER" }));
    await page.locator("#result-count").filter({ hasText: "5 conversations" }).waitFor();
    const titles = () => page.locator(".thread-title").allTextContents();
    assert.deepEqual(await titles(), ["error3", "error4", "waiting2", "working1", "idle0"]);
    await page.getByRole("button", { name: "Group order" }).click();
    for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Move Idle up" }).click();
    assert.deepEqual(await page.locator(".order-label").allTextContents(), ["Idle", "Error", "Waiting", "Working"]);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.deepEqual(await titles(), ["error3", "error4", "waiting2", "working1", "idle0"]);
    await page.getByRole("button", { name: "Group order" }).click();
    await page.getByRole("button", { name: "Move Error down" }).click();
    await page.getByRole("button", { name: "Save order" }).click();
    await page.locator("#order-dialog").waitFor({ state: "hidden" });
    assert.deepEqual(await titles(), ["waiting2", "error3", "error4", "working1", "idle0"]);
    await page.reload(); await page.locator("#result-count").filter({ hasText: "5 conversations" }).waitFor();
    assert.deepEqual(await titles(), ["waiting2", "error3", "error4", "working1", "idle0"]);
    await page.getByRole("button", { name: "Group order" }).click();
    if (process.env.CG_ACTIVITY_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.CG_ACTIVITY_SCREENSHOT_DIR}/activity-order-${viewport.width}.png` });
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
    await page.getByRole("button", { name: "Reset to default" }).click();
    await page.getByRole("button", { name: "Save order" }).click();
    await page.locator("#order-dialog").waitFor({ state: "hidden" });
    assert.deepEqual(await titles(), ["error3", "error4", "waiting2", "working1", "idle0"]);
    await page.locator("#search").fill("error");
    assert.deepEqual(await titles(), ["error3", "error4"]);
    await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId: "UACTIVITYORDEROTHER", teamId: "TORDER" }));
    await page.locator("#result-count").filter({ hasText: "5 conversations" }).waitFor();
    assert.deepEqual(await titles(), ["error3", "error4", "waiting2", "working1", "idle0"]);
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("mobile Activity counts a stored Done as live work while it runs and restores it through durable worker events without reload", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  for (const table of ["slack_threads", "sessions", "channels", "channel_meta", "active_runs", "bg_jobs", "question_requests", "approval_requests", "followup_threads", "followup_done", "thread_overrides"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("UACTIVITYBROWSER", { approved: true, isAdmin: false });
  await upsertChannelEntry("C_ACTIVITY", { name: "Activity fixture", type: "channel" });
  const entry = await getChannelEntry("C_ACTIVITY");
  await saveChannelMeta(entry.slug, { access: "approved" });
  const root = { ts: "100.000001", user: "UACTIVITYBROWSER", text: "Resumed completed task" };
  indexSlackThread({ channelId: "C_ACTIVITY", slug: entry.slug, root, agentEngaged: true });
  setSlackThreadDone("C_ACTIVITY", root.ts, root.user, true);
  let base;
  const app = express();
  serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => withStoredPrivacy({}), getTeamId: () => "TFIXTURE", getBaseUrl: () => base,
    pollMs: 60_000, accessRefreshMs: 60_000 }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } }), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const NativeEventSource = globalThis.EventSource;
    globalThis.activityThreadEvents = 0;
    globalThis.EventSource = class extends NativeEventSource {
      constructor(...args) {
        super(...args);
        this.addEventListener("threads", () => { globalThis.activityThreadEvents++; });
      }
    };
  });
  await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId: root.user, teamId: "TFIXTURE" }));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  await page.locator("#connection-text").filter({ hasText: "Live updates" }).waitFor();
  await selectActivityFilter(page, "done");
  await page.locator("tbody tr .pill").filter({ hasText: "Done" }).waitFor();
  const sessionUrl = page.url();
  assert.equal(await page.evaluate(async () => {
    await globalThis.document.fonts.ready;
    return globalThis.document.fonts.check("13px Geist");
  }), true);
  const runtimeEvent = async (change) => {
    const before = await page.evaluate(() => globalThis.activityThreadEvents);
    change();
    await page.waitForFunction((previous) => globalThis.activityThreadEvents > previous, before);
  };
  for (const engine of ["claude", "codex"]) {
    const run = { channelId: "C_ACTIVITY", slug: entry.slug, threadKey: root.ts, engine, authorId: root.user };
    // Live work outranks a stored Done (a running thread is never Done): the row leaves the Done
    // view and counts as Working, then Waiting, and the stored Done returns when the work stops.
    await runtimeEvent(() => recordActiveRun("mobile-worker", run));
    await page.locator("#summary").filter({ hasText: "1 visible · 0 done · 0 later · 1 working · 0 waiting" }).waitFor();
    assert.equal(await page.locator("tbody tr .pill").count(), 0);
    if (engine === "claude" && process.env.CG_ACTIVITY_SCREENSHOT) {
      await page.screenshot({ path: process.env.CG_ACTIVITY_SCREENSHOT, fullPage: true });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: process.env.CG_ACTIVITY_SCREENSHOT.replace(/\.png$/, "-desktop.png"), fullPage: true });
      assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await runtimeEvent(() => recordActiveRun("mobile-worker", { ...run, awaitingChoice: true }));
    await page.locator("#summary").filter({ hasText: "1 visible · 0 done · 0 later · 0 working · 1 waiting" }).waitFor();
    assert.equal(await page.locator("tbody tr .pill").count(), 0);
    await runtimeEvent(() => clearActiveRun("mobile-worker"));
    await page.locator("#summary").filter({ hasText: "0 visible · 1 done · 0 later · 0 working · 0 waiting" }).waitFor();
    assert.equal(await page.locator("tbody tr .pill").innerText(), "Done");
    assert.equal(page.url(), sessionUrl);
  }
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
  assert.deepEqual(errors, []);
});


test("Activity Mark All Done confirms on desktop and mobile and completes owned threads outside the search", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  for (const table of ["slack_threads", "sessions", "channels", "channel_meta", "active_runs", "bg_jobs", "question_requests", "approval_requests", "followup_threads", "followup_done", "thread_overrides"]) getDb().exec(`DELETE FROM ${table}`);
  const ownerId = "U_ACTIVITY_BULK", otherId = "U_ACTIVITY_BULK_OTHER";
  await setUser(ownerId, { approved: true, isAdmin: false });
  await setUser(otherId, { approved: true, isAdmin: false });
  const roots = new Map(), owned = [];
  for (const channelId of ["C_ACTIVITY_BULK_A", "C_ACTIVITY_BULK_B"]) {
    await upsertChannelEntry(channelId, { name: channelId, type: "channel" });
    const entry = await getChannelEntry(channelId);
    await saveChannelMeta(entry.slug, { access: "approved" });
    for (let index = 0; index < 7; index++) {
      const root = { ts: `200.00000${index}`, user: ownerId, text: `${index === 0 ? "Visible" : "Hidden"} bulk fixture ${index}` };
      roots.set(`${channelId}:${root.ts}`, root); owned.push({ channelId, root });
      indexSlackThread({ channelId, slug: entry.slug, root, agentEngaged: true });
    }
    const root = { ts: "201.000001", user: otherId, text: "Other viewer fixture" };
    roots.set(`${channelId}:${root.ts}`, root);
    indexSlackThread({ channelId, slug: entry.slug, root, agentEngaged: true });
  }
  let base, releaseRead;
  const client = { conversations: { replies: async ({ channel, ts }) => {
    if (releaseRead) await releaseRead.promise;
    return { messages: [roots.get(`${channel}:${ts}`)].filter(Boolean) };
  } } };
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => withStoredPrivacy(client), getTeamId: () => "TBULK", getBaseUrl: () => base }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    for (const { channelId, root } of owned) setSlackThreadDone(channelId, root.ts, ownerId, false);
    const context = await browser.newContext({ viewport }), page = await context.newPage(), errors = [], mutations = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => { if (request.url().endsWith("/api/completion-all")) mutations.push(request); });
    await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TBULK" }));
    await page.locator("#result-count").filter({ hasText: "14 conversations" }).waitFor();
    await page.locator("#search").fill("Visible");
    await page.locator("#result-count").filter({ hasText: "2 conversations" }).waitFor();
    await page.locator("#mark-all-done").click();
    const dialog = page.getByRole("dialog", { name: "Mark all threads you started done?" });
    assert.match(await dialog.innerText(), /outside the current filter, search, or page/);
    assert.equal(await page.evaluate(() => globalThis.document.activeElement.id), "all-done-cancel");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.locator("#mark-all-done").click(); await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(mutations.length, 0);
    assert.equal(owned.some(({ channelId, root }) => getSlackThread(channelId, root.ts).done_ms > 0), false);
    await page.locator("#mark-all-done").click();
    let release; const promise = new Promise((resolve) => { release = resolve; }); releaseRead = { promise };
    const mutation = page.waitForRequest((request) => request.url().endsWith("/api/completion-all"));
    await page.locator("#all-done-confirm").evaluate((button) => { button.click(); button.click(); });
    await mutation;
    assert.equal(await page.locator("#all-done-confirm").isDisabled(), true);
    await page.keyboard.press("Escape"); assert.equal(await dialog.isVisible(), true);
    assert.equal(mutations.length, 1);
    if (process.env.CG_ACTIVITY_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.CG_ACTIVITY_SCREENSHOT_DIR}/activity-mark-all-done-${viewport.width}.png` });
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
    releaseRead = null; release();
    await page.locator("#notice").filter({ hasText: "Marked 14 threads done. 0 skipped. 0 failed." }).waitFor();
    await dialog.waitFor({ state: "hidden" });
    for (const { channelId, root } of owned) assert.ok(getSlackThread(channelId, root.ts).done_ms > 0);
    for (const channelId of ["C_ACTIVITY_BULK_A", "C_ACTIVITY_BULK_B"]) assert.equal(getSlackThread(channelId, "201.000001").done_ms, 0);
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("Activity viewers see only subscription quick bars and can navigate to full quota cards", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  await setUser("USUBSUSER", { approved: true, isAdmin: false });
  let base, reads = 0, currentTime = Date.now();
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => ({}), getTeamId: () => "TSUBS", getBaseUrl: () => base,
    now: () => currentTime, snapshot: async () => ({ rows: [], total: 0 }), refreshKey: () => "fixture",
    readSubscriptions: async () => {
      reads++;
      return { refreshAfterSeconds: 600, subscriptions: [
        { name: "Claude", account: { email: "claude@example.com", workspace: "Claude workspace" }, kind: "subscription", status: "ok", plan: "Max", windows: [{ label: "5-hour session", usedPercent: 0 }, { label: "Weekly · Fable", usedPercent: 63, resetsAt: new Date(Date.now() + 3600_000).toISOString() }] },
        { name: "Codex EU", account: { email: "eu@example.com", workspace: "EU workspace" }, kind: "subscription", status: "ok", plan: "Pro", windows: [{ label: "Weekly", usedPercent: 10 }], resetCredits: { available: 2, resets: [{ label: "Full reset", expiresAt: "2099-01-01T00:00:00Z" }] } },
        { name: "API fixture", kind: "api-key", status: "api-key", windows: [] },
        { name: "Missing fixture", kind: "none", status: "not-connected", windows: [] },
      ] };
    } }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId: "USUBSUSER", teamId: "TSUBS" }));
  await page.locator(".subscription-quick").nth(1).waitFor();
  assert.equal(await page.locator("h1").count(), 0);
  assert.equal(await page.locator(".subscription-quick").count(), 2);
  assert.match(await page.locator("#subscription-quick").innerText(), /63%/);
  assert.doesNotMatch(await page.locator("#subscription-quick").innerText(), /API fixture|Missing fixture/);
  const activityUrl = page.url();
  await openActivityPageMenu(page);
  await page.getByRole("link", { name: "Subscriptions", exact: true }).click();
  await page.locator(".subscription-card").nth(1).waitFor();
  assert.equal(page.url(), activityUrl + "/subscriptions");
  assert.equal(await page.title(), "Subscriptions · ChannelGate");
  assert.equal(await page.locator(".subscription-card").count(), 2);
  assert.match(await page.locator("#subscriptions-cards").innerText(), /Weekly · Fable/);
  assert.deepEqual(await page.locator(".subscription-account").allTextContents(), ["claude@example.comClaude workspace", "eu@example.comEU workspace"]);
  assert.match(await page.locator("#subscriptions-cards").innerText(), /Resets in/);
  assert.match(await page.locator("#subscriptions-cards").innerText(), /2 available/);
  assert.match(await page.locator("#subscriptions-cards").innerText(), /Full reset expires in/);
  const before = reads;
  await page.locator("#subscriptions-refresh").click();
  await page.waitForFunction(() => globalThis.document.getElementById("subscriptions-refresh").textContent === "Refresh");
  assert.equal(reads, before + 1);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
  }
  const detailScreenshot = process.env.CG_ACTIVITY_DETAIL_SCREENSHOT || (process.env.CG_ACTIVITY_SCREENSHOT_DIR && `${process.env.CG_ACTIVITY_SCREENSHOT_DIR}/subscriptions-detail-mobile.png`);
  if (detailScreenshot) await page.screenshot({ path: detailScreenshot, fullPage: true });
  await page.reload(); await page.locator(".subscription-card").nth(1).waitFor();
  await openActivityPageMenu(page);
  await page.getByRole("link", { name: "Activity", exact: true }).click();
  await page.locator(".subscription-quick").nth(1).waitFor();
  const quickScreenshot = process.env.CG_ACTIVITY_SUBSCRIPTIONS_SCREENSHOT || (process.env.CG_ACTIVITY_SCREENSHOT_DIR && `${process.env.CG_ACTIVITY_SCREENSHOT_DIR}/subscriptions-quick-mobile.png`);
  if (quickScreenshot) await page.screenshot({ path: quickScreenshot, fullPage: true });
  await openActivityPageMenu(page);
  await page.getByRole("link", { name: "Subscriptions", exact: true }).click();
  await page.locator(".subscription-card").nth(1).waitFor();
  currentTime += ACTIVITY_SESSION_TTL_MS;
  await page.locator("#subscriptions-refresh").click();
  await page.locator("#subscriptions-notice").filter({ hasText: /session has ended/ }).waitFor();
  assert.equal(await page.locator(".subscription-card").count(), 0);
  assert.equal(await page.locator("#subscriptions-refresh").isDisabled(), true);
  assert.deepEqual(errors, []);
});


test("Later controls work in a real browser at desktop and mobile widths", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  const ownerId = "U_LATER_BROWSER", channelId = "C_LATER_BROWSER";
  await setUser(ownerId, { approved: true });
  await upsertChannelEntry(channelId, { name: "Later browser fixture", type: "channel" });
  const entry = await getChannelEntry(channelId);
  await saveChannelMeta(entry.slug, { access: "approved" });
  const root = { ts: "100.000001", user: ownerId, text: "Postpone this conversation" };
  indexSlackThread({ channelId, slug: entry.slug, root, agentEngaged: true });
  const client = { auth: { test: async () => ({ user_id: "B_LATER" }) },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
    conversations: { replies: async () => ({ messages: [root] }) } };
  let base;
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => withStoredPrivacy(client), getTeamId: () => "T_LATER", getBaseUrl: () => base }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  for (const width of [320, 390, 700, 768, 1024, 1100, 1440, 1920]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    const page = await context.newPage(); page.setDefaultTimeout(5000);
    const errors = []; page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "T_LATER" }));
    await openActivityRowActions(page, "Postpone this conversation");
    await page.getByRole("button", { name: "Delay for later: Postpone this conversation", exact: true }).waitFor();
    const layout = await page.locator("#threads .actions").evaluate((cell) => {
      const bounds = cell.getBoundingClientRect();
      const controls = [...cell.querySelectorAll("a,button")].filter((item) => item.checkVisibility()).map((item) => {
        const r = item.getBoundingClientRect();
        return { text: item.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
      return { left: bounds.left, right: bounds.right, controls };
    });
    for (const control of layout.controls) {
      assert.ok(control.left >= layout.left - 1 && control.right <= layout.right + 1, `${width}: ${control.text} must stay inside its action cell`);
    }
    for (let i = 0; i < layout.controls.length; i++) for (let j = i + 1; j < layout.controls.length; j++) {
      const a = layout.controls[i], c = layout.controls[j];
      assert.ok(a.right <= c.left + 1 || c.right <= a.left + 1 || a.bottom <= c.top + 1 || c.bottom <= a.top + 1, `${width}: ${a.text} overlaps ${c.text}`);
    }
    assert.equal(await page.getByRole("button", { name: "Delay for later: Postpone this conversation", exact: true }).innerText(), "Later");
    // Desktop icon-only controls centre each icon. In the expanded strip the icon precedes its label.
    const icons = await page.locator("#threads .actions").evaluate((cell) => [...cell.querySelectorAll("a,button")].filter((item) => item.checkVisibility()).map((item) => {
      const icon = globalThis.getComputedStyle(item, "::before");
      return { label: item.getAttribute("aria-label"), width: item.clientWidth, height: item.clientHeight, size: parseFloat(icon.width),
        left: parseFloat(icon.left) + parseFloat(icon.marginLeft), top: parseFloat(icon.top) + parseFloat(icon.marginTop), position: icon.position };
    }));
    const expanded = await page.locator("#threads tr[data-more]").count() === 1;
    assert.equal(icons.length, expanded ? 7 : 6, "Open, Settings, Done, Later, Pin and Hide plus the narrow disclosure");
    for (const icon of icons) {
      assert.equal(icon.position, "absolute", icon.label);
      assert.ok(Math.abs(icon.left - (expanded ? 11 : (icon.width - icon.size) / 2)) <= 0.5 && Math.abs(icon.top - (icon.height - icon.size) / 2) <= 0.5,
        `${width}: ${icon.label} icon must align with its control (${JSON.stringify(icon)})`);
    }
    if (process.env.CG_LATER_LAYOUT_SCREENSHOT && [390, 768, 1440].includes(width)) {
      await page.screenshot({ path: process.env.CG_LATER_LAYOUT_SCREENSHOT.replace(".png", `-${width}.png`), fullPage: true });
    }
    await page.getByRole("button", { name: "Delay for later: Postpone this conversation", exact: true }).click();
    await page.waitForFunction(() => globalThis.document.querySelector('[data-filter="later"] span').textContent === "1");
    assert.equal(await page.locator("#threads tr").count(), 0);
    await selectActivityFilter(page, "later");
    await openActivityRowActions(page, "Postpone this conversation");
    await page.getByRole("button", { name: "Resume: Postpone this conversation", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
    await page.getByRole("button", { name: "Resume: Postpone this conversation", exact: true }).click();
    await page.waitForFunction(() => globalThis.document.querySelector('[data-filter="later"] span').textContent === "0");
    await selectActivityFilter(page, "active");
    await openActivityRowActions(page, "Postpone this conversation");
    await page.getByRole("button", { name: "Delay for later: Postpone this conversation", exact: true }).waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("Chromium reports the Activity dashboard and its sign-in page as one installable app", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  const ownerId = "UACTIVITYPWA";
  await setUser(ownerId, { approved: true });
  let base;
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => ({}), getTeamId: () => "TPWA", getBaseUrl: () => base,
    getBotIdentity: () => ({ handle: "xavier" }), snapshot: async () => ({ rows: [], total: 0 }) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  // A persistent profile: Chromium refuses to install from an off-the-record (incognito) context.
  const profile = await mkdtemp(join(tmpdir(), "cg-activity-pwa-"));
  const context = await chromium.launchPersistentContext(profile, { headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(async () => { await context.close(); await rm(profile, { recursive: true, force: true }); });
  const page = context.pages()[0] || await context.newPage();
  page.setDefaultTimeout(5000);
  const cdp = await context.newCDPSession(page);
  const installable = async () => {
    const { url, errors, data } = await cdp.send("Page.getAppManifest");
    const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
    return { url, errors, manifest: JSON.parse(data || "{}"), installabilityErrors };
  };
  // Signed out, the installed app starts on passkey sign-in.
  await page.goto(`${base}/activity/app`);
  assert.equal(new URL(page.url()).pathname, "/activity/login");
  let state = await installable();
  assert.equal(state.url, `${base}/activity/manifest.webmanifest?color=ff642f`);
  assert.deepEqual(state.errors, []);
  assert.deepEqual(state.installabilityErrors, []);
  // Signed in, every view links the SAME manifest id, so Chrome sees one app.
  await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TPWA" }));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const dashboard = page.url();
  for (const view of ["", "/subscriptions", "/settings"]) {
    await page.goto(dashboard + view);
    state = await installable();
    assert.equal(state.url, `${base}/activity/manifest.webmanifest?color=ff642f`);
    assert.deepEqual(state.installabilityErrors, [], view || "activity");
    assert.equal(state.manifest.id, "/activity/app");
    assert.equal(state.manifest.name, "xavier · Activity");
  }
  // The launcher resumes this browser's live session instead of asking to sign in again.
  await page.goto(`${base}/activity/app`);
  assert.equal(page.url(), dashboard);
});

test("Activity channel grouping persists and stays usable on desktop and mobile in both themes", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  await setUser("UACTIVITYCHANNEL", { approved: true, activityGroupBy: null, activityGroupByVersion: 0 });
  let base;
  const rows = [
    { channel_id: "C_BETA", thread_ts: "100", title: "Beta error", channelName: "Beta", status: "error", last_message_ms: 1000 },
    { channel_id: "C_ALPHA", thread_ts: "101", title: "Alpha idle", channelName: "Alpha", status: "idle", last_message_ms: 3000 },
    { channel_id: "C_ALPHA", thread_ts: "102", title: "Alpha error", channelName: "Alpha", status: "error", last_message_ms: 2000 },
  ];
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => ({}), getTeamId: () => "TCHANNEL", getBaseUrl: () => base,
    snapshot: async () => ({ rows, total: rows.length }), refreshKey: () => "fixture" }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  for (const width of [1440, 390]) for (const colorScheme of ["dark", "light"]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(5000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId: "UACTIVITYCHANNEL", teamId: "TCHANNEL" }));
    await page.locator("#result-count").filter({ hasText: "3 conversations" }).waitFor();
    assert.equal(await page.getByLabel("Group by", { exact: true }).inputValue(), "channel", "viewers without a saved preference default to Channel");
    await page.waitForFunction(() => globalThis.document.querySelector("#threads").dataset.groupBy === "channel" && !globalThis.document.querySelector("#group-by").disabled);
    assert.deepEqual(await page.locator(".thread-title").allTextContents(), ["Alpha error", "Alpha idle", "Beta error"]);
    assert.deepEqual(await page.locator("tr[data-group]").evaluateAll((trs) => trs.map((tr) => tr.dataset.group)), ["Alpha · 2", "Beta · 1"]);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
    await page.reload();
    await page.waitForFunction(() => globalThis.document.querySelector("#group-by").value === "channel");
    await page.getByRole("searchbox").fill("idle");
    await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads tr").length === 1);
    assert.equal(await page.locator("tr[data-group]").getAttribute("data-group"), "Alpha · 1");
    await page.getByRole("searchbox").fill("");
    await page.getByLabel("Group by", { exact: true }).selectOption("status");
    await page.waitForFunction(() => globalThis.document.querySelector("#threads").dataset.groupBy === "status" && !globalThis.document.querySelector("#group-by").disabled);
    assert.deepEqual(await page.locator(".thread-title").allTextContents(), ["Alpha error", "Beta error", "Alpha idle"]);
    await page.reload();
    await page.waitForFunction(() => globalThis.document.querySelector("#group-by").value === "status");
    assert.deepEqual(errors, []);
    await context.close();
    await setUser("UACTIVITYCHANNEL", { activityGroupBy: null });
  }
});

test("Activity pins persist in a matching top table and work on desktop/mobile in both themes", { skip: !process.env.CG_BROWSER_MODULE, timeout: 45_000 }, async (t) => {
  resetActivityStateForTests();
  const ownerId = "UPINFIXTURE", channelId = "CPINFIXTURE", otherId = "UOTHERPINFIXTURE";
  await setUser(ownerId, { approved: true, activityGroupBy: "status", activityPinnedThreads: [] });
  await setUser(otherId, { approved: true, activityPinnedThreads: [] });
  await upsertChannelEntry(channelId, { name: "Pinned browser fixture", type: "channel" });
  const entry = await getChannelEntry(channelId);
  await saveChannelMeta(entry.slug, { access: "approved" });
  const roots = [
    { ts: "200.000001", user: ownerId, text: "Pinned activity browser fixture with a long conversation title" },
    { ts: "200.000002", user: ownerId, text: "Second fixture conversation" },
    { ts: "200.000003", user: otherId, text: "Other viewer fixture" },
  ];
  for (const root of roots) indexSlackThread({ channelId, slug: entry.slug, root, agentEngaged: true });
  const client = { auth: { test: async () => ({ user_id: "BPINFIXTURE" }) },
    conversations: { replies: async ({ ts }) => ({ messages: roots.filter((root) => root.ts === ts) }) },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) } };
  let base;
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => withStoredPrivacy(client), getTeamId: () => "TPINFIXTURE", getBaseUrl: () => base, pollMs: 25 }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const context = await browser.newContext(), page = await context.newPage(), errors = [];
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TPINFIXTURE" }));
  const pin = page.getByRole("button", { name: "Pin: " + roots[0].text, exact: true });
  await pin.waitFor();
  assert.equal(await page.locator("#pinned-section").isVisible(), false);
  await pin.click();
  await page.locator("#pinned-threads tr").waitFor();
  assert.equal(await page.locator("#threads tr").count(), 1);
  assert.equal(await page.locator("#pinned-count").textContent(), "1");
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { globalThis.document.documentElement.dataset.theme = value; }, theme);
    for (const width of [1440, 768, 700, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true, `${theme}/${width}: no horizontal overflow`);
      const pinnedBox = await page.locator("#pinned-section").boundingBox(), tableBox = await page.locator("#table").boundingBox();
      assert.ok(pinnedBox.y + pinnedBox.height <= tableBox.y, "pins appear above the ordinary table");
      for (const button of await page.locator("#pinned-threads .actions button:visible").all()) {
        const box = await button.boundingBox();
        const cell = await page.locator("#pinned-threads .actions").boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width, `${theme}/${width}: controls fit`);
        assert.ok(box.x >= cell.x && box.x + box.width <= cell.x + cell.width, `${theme}/${width}: controls stay in their column`);
      }
      const cols = await page.locator("#pinned-threads tr, #threads tr").evaluateAll((rows) => rows.map((row) => [...row.children].map((cell) => Math.round(cell.getBoundingClientRect().x))));
      assert.deepEqual(cols[0], cols[1], "both tables use the same columns");
    }
  }
  await page.reload(); await page.locator("#pinned-threads tr").waitFor();
  const second = await context.newPage();
  await second.goto(createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TPINFIXTURE" }));
  await second.locator("#pinned-threads tr").waitFor();
  await second.close();
  await openActivityRowActions(page, roots[0].text);
  await page.getByRole("button", { name: "Delay for later: " + roots[0].text, exact: true }).click();
  await openActivityRowActions(page, roots[0].text);
  await page.getByRole("button", { name: "Resume: " + roots[0].text, exact: true }).waitFor();
  assert.equal(await page.locator("#pinned-threads tr").count(), 1);
  await page.getByRole("button", { name: "Mark done: " + roots[0].text, exact: true }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#pinned-threads tr").length === 0);
  await selectActivityFilter(page, "done");
  await page.getByRole("button", { name: "Reopen: " + roots[0].text, exact: true }).waitFor();
  assert.equal(await page.locator("#threads tr").count(), 1, "self-Done moves from pins to Completed");
  await page.getByRole("button", { name: "Reopen: " + roots[0].text, exact: true }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads tr").length === 0);
  await selectActivityFilter(page, "active");
  await page.locator("#pinned-threads tr").waitFor();
  assert.equal(await page.locator("#pinned-threads tr").count(), 1, "Reopen restores the saved pin preference");
  await selectActivityFilter(page, "active");
  await page.locator("#search").fill("Second");
  assert.equal(await page.locator("#pinned-section").isVisible(), false);
  await page.locator("#search").fill("");
  await page.locator("#group-by").selectOption("channel");
  assert.equal(await page.locator("#pinned-threads tr").count(), 1);
  const otherContext = await browser.newContext(), other = await otherContext.newPage();
  await other.goto(createActivityGrantUrl({ baseUrl: base, ownerId: otherId, teamId: "TPINFIXTURE" }));
  await other.locator("#threads tr").waitFor();
  assert.equal(await other.locator("#pinned-section").isVisible(), false);
  assert.equal(await other.locator("#threads tr").count(), 1);
  await otherContext.close();
  await page.getByRole("button", { name: "Mark done: " + roots[0].text, exact: true }).click();
  await page.waitForFunction(() => globalThis.document.getElementById("pinned-section").hidden);
  await selectActivityFilter(page, "done");
  await openActivityRowActions(page, roots[0].text);
  await page.getByRole("button", { name: "Unpin: " + roots[0].text, exact: true }).click();
  await openActivityRowActions(page, roots[0].text);
  await page.getByRole("button", { name: "Pin: " + roots[0].text, exact: true }).waitFor();
  assert.equal(await page.locator("#threads tr").count(), 1);
  assert.deepEqual(errors, []);
});

test("pinned conversations group by channel on desktop and mobile and follow search and grouping preferences", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  const ownerId = "UPINGROUPBROWSER";
  const fixtures = [
    { channelId: "CPINBETA", channelName: "Beta", ts: "300.000001", text: "Shared Beta task", pinned: true },
    { channelId: "CPINALPHA", channelName: "Alpha", ts: "300.000002", text: "Shared Alpha task", pinned: true },
    { channelId: "CPINALPHA", channelName: "Alpha", ts: "300.000003", text: "Another Alpha task", pinned: true },
    { channelId: "CPINALPHA", channelName: "Alpha", ts: "300.000004", text: "Regular Alpha task", pinned: false },
  ];
  await setUser(ownerId, { approved: true, activityGroupBy: "status", activityPinnedThreads: fixtures.filter((f) => f.pinned).map((f) => JSON.stringify([f.channelId, f.ts])) });
  for (const fixture of fixtures) {
    await upsertChannelEntry(fixture.channelId, { name: fixture.channelName, type: "channel" });
    const entry = await getChannelEntry(fixture.channelId);
    await saveChannelMeta(entry.slug, { access: "approved" });
    indexSlackThread({ channelId: fixture.channelId, slug: entry.slug, root: { ts: fixture.ts, text: fixture.text, user: ownerId }, agentEngaged: true });
  }
  let base;
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => withStoredPrivacy({}), getTeamId: () => "TPINGROUP", getBaseUrl: () => base }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  for (const width of [1440, 390]) for (const colorScheme of ["dark", "light"]) {
    await setUser(ownerId, { activityGroupBy: "status" });
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(5000); page.on("pageerror", (error) => errors.push(error.message));
    const groups = () => page.locator("#pinned-threads tr[data-group]").evaluateAll((trs) => trs.map((tr) => tr.dataset.group));
    await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TPINGROUP" }));
    await page.locator("#pinned-threads tr").first().waitFor();
    assert.deepEqual(await groups(), []);
    await page.getByLabel("Group by", { exact: true }).selectOption("channel");
    await page.waitForFunction(() => globalThis.document.querySelector("#pinned-threads").dataset.groupBy === "channel");
    assert.deepEqual(await groups(), ["Alpha · 2", "Beta · 1"]);
    assert.equal(await page.locator("#threads tr[data-group]").getAttribute("data-group"), "Alpha · 1");
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
    await page.reload();
    await page.waitForFunction(() => globalThis.document.querySelectorAll("#pinned-threads tr[data-group]").length === 2);
    assert.deepEqual(await groups(), ["Alpha · 2", "Beta · 1"]);
    await page.getByRole("searchbox").fill("Shared");
    assert.deepEqual(await groups(), ["Alpha · 1", "Beta · 1"]);
    await page.getByRole("searchbox").fill("Alpha");
    assert.deepEqual(await groups(), ["Alpha · 2"], "a single visible pinned channel retains its card heading");
    await page.getByRole("searchbox").fill("");
    await page.getByLabel("Group by", { exact: true }).selectOption("status");
    await page.waitForFunction(() => globalThis.document.querySelector("#pinned-threads").dataset.groupBy === "status");
    assert.deepEqual(await groups(), []);
    assert.equal(await page.locator("#pinned-threads tr").count(), 3);
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("Activity channel pins collect future open threads, retain empty channels and separate personal thread pins on desktop and mobile", { skip: !process.env.CG_BROWSER_MODULE, timeout: 30_000 }, async (t) => {
  resetActivityStateForTests();
  const ownerId = "UCHANNELPIN", otherId = "UCHANNELPINOTHER", channelId = "CCHANNELPIN", secondId = "CCHANNELPINOTHER";
  for (const userId of [ownerId, otherId]) await setUser(userId, { approved: true, activityPinnedThreads: [], activityPinnedChannels: [] });
  for (const id of [channelId, secondId]) {
    await upsertChannelEntry(id, { name: id === channelId ? "Pinned channel with a long name" : "Ordinary channel", type: "channel" });
    await saveChannelMeta((await getChannelEntry(id)).slug, { access: "approved" });
  }
  const entry = await getChannelEntry(channelId), other = await getChannelEntry(secondId);
  const roots = [
    { ts: "400.000001", user: ownerId, text: "Channel pin first conversation" },
    { ts: "400.000002", user: ownerId, text: "Channel pin later conversation" },
    { ts: "400.000003", user: ownerId, text: "Channel pin completed conversation" },
    { ts: "400.000004", user: otherId, text: "Another viewer conversation" },
  ];
  for (const root of roots) indexSlackThread({ channelId, slug: entry.slug, root, agentEngaged: true });
  indexSlackThread({ channelId: secondId, slug: other.slug, root: { ts: "500.000001", user: ownerId, text: "Ordinary channel task" }, agentEngaged: true });
  setSlackThreadDone(channelId, roots[2].ts, ownerId, true);
  const { setSlackThreadLater } = await import("../src/gateway/slack-threads.js");
  setSlackThreadLater(channelId, roots[1].ts, ownerId, true);
  const client = { conversations: { replies: async ({ ts }) => ({ messages: roots.filter((root) => root.ts === ts) }) },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) } };
  let base;
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => withStoredPrivacy(client), getTeamId: () => "TCHANNELPIN", getBaseUrl: () => base, pollMs: 25 }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const context = await browser.newContext(), page = await context.newPage(), errors = [];
  page.setDefaultTimeout(5000); page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId, teamId: "TCHANNELPIN" }));
  await page.getByRole("button", { name: "Pin channel: Pinned channel with a long name", exact: true }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#pinned-threads tr").length === 2);
  assert.equal(await page.locator("#threads tr").count(), 1);
  assert.equal(await page.locator("#pinned-channels").isVisible(), false, "full channel card replaces the duplicate chip");
  assert.equal(await page.locator("#pinned-threads").getAttribute("data-cards"), "");
  assert.match(await page.locator("#pinned-threads tr").first().getAttribute("data-group"), / · 2$/);
  assert.equal(await page.locator("#pinned-threads tr").last().getAttribute("data-group-end"), "");
  const pinnedTitles = () => page.locator("#pinned-threads .thread-title").allTextContents();
  await page.getByRole("button", { name: "Pin: " + roots[1].text, exact: true }).click();
  await page.getByRole("button", { name: "Unpin: " + roots[1].text, exact: true }).waitFor();
  assert.deepEqual(await pinnedTitles(), [roots[1].text, roots[0].text], "individual Later pin leads inherited Idle conversation");
  await page.reload();
  await page.getByRole("button", { name: "Unpin: " + roots[1].text, exact: true }).waitFor();
  assert.deepEqual(await pinnedTitles(), [roots[1].text, roots[0].text], "priority survives reload");
  await page.getByRole("button", { name: "Unpin: " + roots[1].text, exact: true }).click();
  await page.getByRole("button", { name: "Pin: " + roots[1].text, exact: true }).waitFor();
  assert.deepEqual(await pinnedTitles(), [roots[0].text, roots[1].text], "unpin restores the inherited order");
  await page.getByRole("button", { name: "Pin: " + roots[0].text, exact: true }).click();
  await page.getByRole("button", { name: "Unpin: " + roots[0].text, exact: true }).waitFor();
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { globalThis.document.documentElement.dataset.theme = value; }, theme);
    for (const width of [1440, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true, `${theme}/${width}: no page overflow`);
      assert.equal(await page.locator("#pinned-threads").getAttribute("data-cards"), "", "single pinned channel retains the card at every size");
      assert.equal(await page.locator("#pinned-channels").isVisible(), false);
      assert.equal(await page.locator("#pinned-threads tr[data-group]").count(), 1);
      assert.equal(await page.locator("#pinned-threads tr[data-group-end]").count(), 1);
      for (const button of await page.locator(".channel-pin").all()) {
        if (!await button.isVisible()) continue;
        const box = await button.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width, `${theme}/${width}: visible channel pin controls fit`);
      }
    }
  }
  await page.locator("#group-by").selectOption("channel");
  await selectActivityFilter(page, "done");
  assert.equal(await page.locator("#pinned-threads tr").count(), 0, "Completed excludes pinned open work");
  assert.equal(await page.locator("#threads tr").count(), 1, "completed channel work remains in the ordinary Completed view");
  await page.locator("#search").fill("no matches");
  assert.equal(await page.locator("#pinned-section").isVisible(), false);
  await page.locator("#search").fill("");
  await selectActivityFilter(page, "active");
  roots.push({ ts: "400.000005", user: ownerId, text: "Future pinned channel conversation" });
  indexSlackThread({ channelId, slug: entry.slug, root: roots.at(-1), agentEngaged: true });
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#pinned-threads tr").length === 3);
  await page.reload();
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#pinned-threads tr").length === 3);
  const otherContext = await browser.newContext(), otherPage = await otherContext.newPage();
  await otherPage.goto(createActivityGrantUrl({ baseUrl: base, ownerId: otherId, teamId: "TCHANNELPIN" }));
  await otherPage.locator("#threads tr").waitFor();
  assert.equal(await otherPage.locator("#pinned-section").isVisible(), false, "channel pins remain personal");
  await otherContext.close();
  for (const root of roots.filter((root) => root.user === ownerId)) setSlackThreadDone(channelId, root.ts, ownerId, true);
  await page.waitForFunction(() => globalThis.document.querySelector("#pinned-channels .pinned-channel-count")?.textContent === "No visible conversations");
  assert.equal(await page.locator("#pinned-threads tr").count(), 0, "self-Done leaves both explicit and inherited pins");
  await selectActivityFilter(page, "done");
  await page.getByRole("button", { name: "Reopen: " + roots[0].text, exact: true }).click();
  await page.getByRole("button", { name: "Reopen: " + roots[0].text, exact: true }).waitFor({ state: "hidden" });
  await selectActivityFilter(page, "active");
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#pinned-threads tr").length === 1);
  await openActivityRowActions(page, roots[0].text);
  assert.equal(await page.getByRole("button", { name: "Unpin: " + roots[0].text, exact: true }).count(), 1,
    "Reopen restores the saved explicit pin");
  await page.locator("#pinned-threads").getByRole("button", { name: "Unpin channel: Pinned channel with a long name", exact: true }).click();
  await page.waitForFunction(() => globalThis.document.getElementById("pinned-channels").hidden);
  assert.equal(await page.locator("#pinned-threads tr").count(), 1, "unpinning the channel preserves explicit thread pins");
  await openActivityRowActions(page, roots[0].text);
  await page.getByRole("button", { name: "Unpin: " + roots[0].text, exact: true }).click();
  await page.waitForFunction(() => globalThis.document.getElementById("pinned-section").hidden);
  assert.deepEqual(errors, []);
});

test("Activity header never wraps the theme switch while the subscription strip shows full names", { skip: !process.env.CG_BROWSER_MODULE, timeout: 45_000 }, async (t) => {
  resetActivityStateForTests();
  await setUser("UHEADERFIT", { approved: true, isAdmin: false });
  const meter = (name, email, used) => ({ name, account: { email, workspace: name }, kind: "subscription", status: "ok", plan: "Pro", windows: [{ label: "Weekly", usedPercent: used }] });
  let base;
  const app = express(); serveBrandAssets(app);
  app.use("/activity", createActivityRouter({ ui: legacyUi, getClient: () => ({}), getTeamId: () => "THEAD", getBaseUrl: () => base, voiceAvailable: () => true,
    snapshot: async () => ({ rows: [], total: 0 }), refreshKey: () => "fixture",
    readSubscriptions: async () => ({ refreshAfterSeconds: 600, subscriptions: [
      meter("Claude Code", "contact@example-company.com", 48), meter("Claude Code", "someone@example-company.com", 57),
      meter("Codex", "codex@example.com", 19), meter("Codex EU", "eu@example.com", 13), meter("Codex · Codex Arise", "arise@example.com", 15),
    ] }) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); server.closeAllConnections(); server.close(resolve); }));
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 2400, height: 900 } }), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(createActivityGrantUrl({ baseUrl: base, ownerId: "UHEADERFIT", teamId: "THEAD" }));
  await page.locator(".subscription-quick").nth(4).waitFor();
  await page.locator("#call-agent").waitFor();
  // Every control the header lays out, including the nav and theme switch inside the
  // display:contents menu wrapper, sits on the logo's row.
  const rows = () => page.evaluate(() => {
    const doc = globalThis.document, items = [".agent", "#subscription-quick", ".page-nav", "#call-agent", "#theme-toggle"].map((sel) => doc.querySelector(sel).getBoundingClientRect());
    const middle = (items[0].top + items[0].bottom) / 2;
    return { fit: doc.getElementById("subscription-quick").dataset.fit, oneRow: items.every((box) => box.top <= middle && box.bottom >= middle) };
  });
  const seen = new Set();
  for (let width = 2400; width >= 1240; width -= 40) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))));
    const state = await rows();
    seen.add(state.fit);
    assert.equal(state.oneRow, true, `${width}px (${state.fit}): the header controls share one row`);
  }
  assert.deepEqual([...seen].sort(), ["compact", "full"], "the sweep covers both the full and the compact strip");
  assert.deepEqual(errors, []);
});
