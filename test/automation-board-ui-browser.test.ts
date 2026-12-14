// The Automations board and ROI page as ONE release view (ui/views/automation-board.ts) on both
// dashboards, in a real Chromium under each dashboard's own policy:
//   - Activity (ui/activity/pages/automations.ts and roi.ts), for a Slack person with a linked
//     Teams account, a Teams-only and a Google-Chat-only person, each signed in through the real
//     link exchange; the admin dashboard (public/app.js) under its narrowed script-src;
//   - the board, the run history, the day range kept on the person's record through the real
//     preferences route (a reload keeps it, the browser stores nothing);
//   - update, run, acknowledge and delete each carry the surface's own write marker (X-CG-CSRF on
//     Activity, X-CG-Request on the admin dashboard) and the tab's release;
//   - ROI: an administrator saves the default rate through the real route; a member whose
//     organization-wide write is refused (403) gets the read-only state;
//   - no policy violation and no page error anywhere.
// The board's and the ROI page's read answers and the four item writes are synthetic (route
// fixtures); the preferences and the organization-wide ROI writes reach the real server.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
const { getDb } = await import("../src/db/index.js");
const { getUser, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
const RUN_URL = "https://chat.example.com/threads/run-1";

beforeEach(() => {
  for (const table of ["users", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const roiOf = (configured = false) => ({ minutes: configured ? 15 : 0, rate: configured ? 60 : 0, effectiveRate: configured ? 60 : 0, usesDefaultRate: false, configured,
  counted: configured ? 4 : 0, hoursSaved: configured ? 1 : 0, valueUsd: configured ? 60 : 0, costUsd: 0.4, netUsd: configured ? 59.6 : null, multiple: configured ? 149 : null });
const totals = { items: 2, configured: 1, counted: 4, hoursSaved: 1, valueUsd: 60, costUsd: 0.4, unconfiguredCostUsd: 0.1, costKnown: true, netUsd: 59.6, multiple: 149 };
function item(id: string, extra: Record<string, unknown>) {
  return {
    id, channelId: "C_BOARD", platform: "slack", conversation: "#reports", personal: false, kind: "Task", trigger: "scheduled", title: id === "broken" ? "Inbox digest" : "Weekly report",
    instructions: "Summarize the inbox", successCriteria: "", recurrence: "Every day at 09:00",
    timing: { cron: "0 9 * * *", once: false, runAt: null, intervalDays: 0, loop: false }, nextRun: iso(3_600_000), enabled: true,
    delivery: "standard", deliveryWords: "New thread", posting: "", resultPolicy: "always", executionVisibility: "visible",
    notify: "channel", notifyUserId: "", failureNotify: true, hasMatchPrefix: false, deliveryThread: "", sudo: false,
    createdBy: "U_SOMEONE", createdByName: "Fixture person", mine: false,
    canEdit: true, canDelete: true, canRunNow: true, canAcknowledge: true, canEditRoi: true, engine: { engine: "claude", model: "" },
    health: "healthy", group: "healthy", attention: false, streak: 0, problem: null, openErrors: 0, acknowledgement: null,
    lastRun: { id: `${id}-run-1`, status: "succeeded", deliveryStatus: "delivered", startedAt: iso(-3_600_000), thread: "1700000000.000100" },
    strip: [{ at: iso(-3_600_000), run: "ok", delivery: "ok", status: "succeeded", deliveryStatus: "delivered", ack: false }],
    stats: { runs: 4, notDelivered: 0, costUsd: 0.4, successRate: 1, failed: 0 }, roi: roiOf(), month: { runs: 4, costUsd: 0.4 }, fix: [],
    ...extra,
  };
}
function board(days: number, adminConsole = false) {
  const broken = item("broken", {
    health: "broken", group: "failing", attention: true, streak: 2, openErrors: 1,
    problem: { key: "execution", label: "Run failed", message: "The mailbox login expired.", outcome: "execution", since: iso(-7_200_000) },
    fix: [{ title: "Renew the login", body: "Sign in to the mailbox again.", action: "run-now" }],
    lastRun: { id: "broken-run-1", status: "failed", deliveryStatus: "delivered", startedAt: iso(-3_600_000), thread: "1700000000.000200", url: RUN_URL, error: "login expired" },
    strip: [{ at: iso(-3_600_000), run: "fail", delivery: "ok", status: "failed", deliveryStatus: "delivered", ack: false }],
    stats: { runs: 2, notDelivered: 0, costUsd: 0.2, successRate: 0, failed: 2 },
  });
  const healthy = item("healthy", { roi: roiOf(true) });
  return {
    viewer: { isAdmin: adminConsole, adminConsole, userId: "" }, windowDays: days, generatedAt: new Date().toISOString(), teamId: "",
    kpis: { runs: 6, notDelivered: 0, costUsd: 0.6, successRate: 0.67, failed: 2 },
    totals: { days: 30, runs: 6, costUsd: 0.6, costSince: iso(-30 * 86_400_000), costLimited: false },
    roi: { ...totals, defaultRate: 0, since: iso(-days * 86_400_000), limited: false },
    counts: { broken: 1, degraded: 0, healthy: 1, paused: 0 }, attention: 1,
    conversations: [{ channelId: "C_BOARD", name: "#reports", count: 2, attention: 1 }],
    automations: [broken, healthy],
    people: { slack: [{ id: "U_SOMEONE", name: "Fixture person", isAdmin: false }, { id: "U_OTHER", name: "Other person", isAdmin: true }] },
  };
}
const runs = { runs: [
  { id: "broken-run-1", status: "failed", startedAt: iso(-3_600_000), durationMs: 42_000, costUsd: 0.1, deliveryStatus: "delivered", trigger: "schedule",
    error: "The mailbox login expired.", errorKind: "auth_failed", summary: "Stopped at sign-in", problem: { key: "execution" }, url: RUN_URL, events: [{ at: iso(-3_600_000), kind: "run_failed" }] },
  { id: "broken-run-0", status: "succeeded", startedAt: iso(-90_000_000), durationMs: 30_000, costUsd: 0.1, deliveryStatus: "delivered", trigger: "schedule", summary: "Five emails summarized" },
] };
function roi(days: number, isAdmin: boolean, adminConsole = false) {
  const section = (items: unknown[]) => ({ items, totals });
  return {
    viewer: { isAdmin, adminConsole, userId: "" }, windowDays: days, since: iso(-days * 86_400_000), limited: false, defaultRate: 0,
    totals: { items: 3, configured: 1, hoursSaved: 1, valueUsd: 60, costUsd: 2, netUsd: 58, multiple: 29, cost: { scope: isAdmin ? "all" : "accessible", attributedUsd: 0.6, unpricedRuns: 0 } },
    automations: section([{ id: "healthy", channelId: "C_BOARD", title: "Weekly report", conversation: "#reports", kind: "Task", enabled: true, canEditRoi: true, roi: roiOf(true) }]),
    api: section([]),
    // Offered to everyone, as a stale answer could: the server decides who may write.
    skills: section([{ id: "inbox-triage", title: "Inbox triage", kind: "Skill", people: 2, channels: 1, canEditRoi: true, roi: { ...roiOf(), costUsd: null } }]),
  };
}

interface Seen { action: string; headers: Record<string, string>; body: unknown }

// The synthetic reads and item writes of one dashboard (`base` is its API prefix), recording what
// the page sent.
async function fixtures(page: any, base: string, opts: { admin: () => boolean; adminConsole?: boolean }) {
  const seen: Seen[] = [];
  const boardDays: number[] = [];
  const escaped = base.replace(/[/]/g, "\\/");
  await page.route(new RegExp(`${escaped}/board\\?days=\\d+$`), (route: any) => {
    const days = Number(new URL(route.request().url()).searchParams.get("days"));
    boardDays.push(days);
    return route.fulfill({ json: board(days, opts.adminConsole) });
  });
  // The menu badge asks the same board for its count: the fixture answers what its board says.
  await page.route(new RegExp(`${escaped}/attention$`), (route: any) => route.fulfill({ json: { attention: 1 } }));
  await page.route(new RegExp(`${escaped}/roi\\?days=\\d+$`), (route: any) => route.fulfill({ json: roi(Number(new URL(route.request().url()).searchParams.get("days")), opts.admin(), opts.adminConsole) }));
  await page.route(new RegExp(`${escaped}/C_BOARD/[a-z]+/runs$`), (route: any) => route.fulfill({ json: runs }));
  await page.route(new RegExp(`${escaped}/C_BOARD/[a-z]+/(update|run|acknowledge|delete)$`), (route: any) => {
    const request = route.request();
    const action = /\/([a-z]+)$/.exec(new URL(request.url()).pathname)![1];
    seen.push({ action, headers: request.headers(), body: request.postDataJSON() });
    return route.fulfill({ json: action === "acknowledge" ? { acknowledged: 1 } : action === "run" ? { started: true } : { ok: true, enabled: false } });
  });
  return { seen, boardDays };
}

// Update, run, acknowledge and delete from the board, in that order.
async function writeEveryWay(page: any) {
  await page.locator(".ab-card", { hasText: "Inbox digest" }).click();
  await page.locator(".ab-detail-title h2", { hasText: "Inbox digest" }).waitFor();
  // Run history.
  await page.getByRole("tab", { name: /Runs/ }).click();
  await page.locator(".ab-run").nth(1).waitFor();
  assert.match(await page.locator(".ab-runs").innerText(), /Failed[\s\S]*Succeeded/);
  await page.locator(".ab-run-head").first().click();
  assert.match(await page.locator(".ab-run-body").innerText(), /auth failed: The mailbox login expired\.[\s\S]*Stopped at sign-in/);
  assert.equal(await page.locator(`.ab-run-body a.ab-open[href="${RUN_URL}"]`).count(), 1, "a run links to its stored thread");
  // Update: pause it.
  await page.getByRole("switch", { name: "Pause Inbox digest" }).click();
  await page.locator(".ab-toast", { hasText: "is paused" }).waitFor();
  // Run now, through the confirmation dialog.
  await page.locator(".ab-detail-actions").getByRole("button", { name: "Run now" }).click();
  const dialog = page.locator("dialog.ab-modal[open]");
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Run now" }).click();
  await page.locator(".ab-toast", { hasText: "Started." }).waitFor();
  // Acknowledge.
  await page.getByRole("tab", { name: "Overview" }).click();
  await page.locator(".ab-issue").getByRole("button", { name: "Acknowledge error" }).click();
  await page.locator(".ab-toast", { hasText: "is marked as handled" }).waitFor();
  // Delete, through the menu and the confirmation.
  await page.locator(".ab-detail-actions summary").click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.locator("dialog.ab-modal[open]").getByRole("button", { name: "Delete" }).click();
  await page.locator(".ab-toast", { hasText: "Deleted" }).waitFor();
}

test("Activity: the board and ROI for every owner — the range kept on the record, run history, writes with the session's CSRF token, admin and member ROI, no violation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const rev = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    let admin = false;
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    const scripts: string[] = [];
    page.on("request", (request: any) => { if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname); });
    const csp = await cspCollector(page);
    await page.goto(await f.link(owner));
    await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
    const home = page.url();
    const sessionPath = new URL(home).pathname;
    const { seen, boardDays } = await fixtures(page, `${sessionPath}/api/automations`, { admin: () => admin });

    // The board, from the release, under its policy.
    scripts.length = 0;
    const response = await page.goto(`${home}/automations`);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    await page.locator(".ab-card").first().waitFor();
    assert.ok(scripts.includes(`/ui/${rev}/activity/pages/automations.js`) && scripts.includes(`/ui/${rev}/views/automation-board.js`), `${owner}: ${scripts.join(", ")}`);
    assert.deepEqual(scripts.filter(path => !path.startsWith(`/ui/${rev}/`)), [], `${owner}: nothing from outside the release`);
    assert.equal(await page.title(), "Automations · ChannelGate");
    // Needs attention first; Everything shows both.
    assert.equal(await page.locator(".ab-card").count(), 1);
    await page.locator(".ab-view", { hasText: "Everything" }).click();
    assert.equal(await page.locator(".ab-card").count(), 2);
    // The menu item carries the attention badge: the board's own count, one broken automation.
    const currentItem = page.locator('.page-nav a[aria-current="page"]');
    await currentItem.locator(".nav-attention:not([hidden])").waitFor({ state: "attached" });
    assert.equal(await currentItem.locator(".nav-attention").textContent(), "1", `${owner}: the badge equals the board's needs-attention count`);
    assert.equal(await currentItem.textContent(), "Automations1");
    assert.match(await page.locator(".ab-headline").innerText(), /1 automation needs you/);
    assert.equal(await page.locator(".ab-seg .is-active").textContent(), "7d", `${owner}: the default range`);
    assert.equal(boardDays.at(-1), 7);
    // The broken card links to its run's stored thread; the healthy one opens its conversation
    // through the session's own redirect.
    assert.equal(await page.locator(`.ab-card a.ab-open[href="${RUN_URL}"]`).count(), 1);
    assert.equal(await page.locator(".ab-card", { hasText: "Weekly report" }).locator("a.ab-open").getAttribute("href"), `${sessionPath}/open-channel/C_BOARD`);
    assert.equal(await page.locator(".ab-roi-band a").getAttribute("href"), `${sessionPath}/roi`);

    // The range: saved on the person's record through the real route, kept across a reload.
    const boot = await page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));
    const [saved] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/automations/preferences") && r.request().method() === "POST"),
      page.locator(".ab-seg").getByRole("button", { name: "30d" }).click(),
    ]);
    assert.equal(saved.status(), 200, `${owner}: the range is saved`);
    assert.equal(saved.request().headers()["x-cg-csrf"], boot.csrf);
    assert.deepEqual(saved.request().postDataJSON(), { days: 30 });
    assert.equal((await getUser(OWNER_IDS[owner]))?.automationBoardDays, 30);
    await page.reload();
    await page.locator(".ab-card").first().waitFor();
    assert.equal(await page.locator(".ab-seg .is-active").textContent(), "30d", `${owner}: a reload keeps the range`);
    assert.equal(boardDays.at(-1), 30);
    assert.equal(await page.evaluate(() => globalThis.localStorage.length + globalThis.sessionStorage.length), 0, `${owner}: the browser stores nothing`);

    // Run history and every item write, each with the session's CSRF token and the tab's release.
    const ownBoot = await page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));
    await writeEveryWay(page);
    assert.deepEqual(seen.map(entry => entry.action), ["update", "run", "acknowledge", "delete"], owner);
    for (const entry of seen) {
      assert.equal(entry.headers["x-cg-csrf"], ownBoot.csrf, `${owner}: ${entry.action} carries the CSRF token`);
      assert.equal(entry.headers["x-cg-ui-client"], ownBoot.ui, `${owner}: ${entry.action} names the release`);
      assert.equal(entry.headers["x-cg-request"], undefined);
    }
    assert.deepEqual(seen[0].body, { enabled: false });

    // ROI as a member: the organization-wide write is refused by the real server, and the page
    // turns read-only.
    await page.goto(`${home}/roi`);
    await page.locator(".ab-roi-table").first().waitFor();
    assert.equal(await page.title(), "ROI · ChannelGate");
    assert.equal(await page.locator(".ab-roi-default").count(), 0, "a member has no default-rate form");
    assert.equal(await page.locator(".ab-roi-rate").textContent(), "No default rate set");
    await page.getByRole("button", { name: "Set ROI values of Inbox triage" }).click();
    await page.getByLabel("Minutes saved per use").fill("10");
    const [denied] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/automations/roi/skill")),
      page.locator(".ab-roi-edit").getByRole("button", { name: "Save" }).click(),
    ]);
    assert.equal(denied.status(), 403, `${owner}: a member may not set a skill's values`);
    await page.locator(".ab-roi-readonly").waitFor();
    assert.equal(await page.locator(".ab-roi-readonly").textContent(), "Only an organization admin can change these values.");
    assert.equal(await page.locator(".ab-roi-act button").count(), 0, `${owner}: no ROI edit stays offered`);
    assert.equal(await page.locator("#connection-text").count(), 0);
    assert.equal(await page.locator(".ab-ended").count(), 0, "a refused write never ends the session");
    // The ROI range, kept on the record too.
    await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/automations/preferences") && r.status() === 200),
      page.locator(".ab-seg").getByRole("button", { name: "90d" }).click(),
    ]);
    await page.reload();
    await page.locator(".ab-roi-table").first().waitFor();
    assert.equal(await page.locator(".ab-seg .is-active").textContent(), "90d");

    // ROI as an administrator: the default rate is saved by the real server.
    admin = true;
    await setUser(OWNER_IDS[owner], { isAdmin: true });
    await page.reload();
    await page.locator(".ab-roi-default").waitFor();
    await page.getByLabel("Default hourly rate in US dollars").fill("80");
    const [rate] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/automations/roi/default")),
      page.locator(".ab-roi-default").getByRole("button", { name: "Save" }).click(),
    ]);
    assert.equal(rate.status(), 200, `${owner}: an administrator sets the default rate`);
    assert.equal(rate.request().headers()["x-cg-csrf"], ownBoot.csrf);
    await page.locator(".ab-toast", { hasText: "Default hourly rate saved." }).waitFor();
    assert.equal(await page.locator(".ab-roi-readonly").count(), 0);
    await setUser(OWNER_IDS[owner], { isAdmin: false });

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("the admin dashboard mounts the same view from the release: the range on the linked user, writes with the admin marker, ROI, no violation under the narrowed policy", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: "disposable-automation-board-fixture", apiKey: "" });
  await setUser("UBOARDADMIN", { name: "Fixture administrator", isAdmin: true, approved: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("UBOARDADMIN"));
  const source = overlaySource();
  const app = createWebApp({ uiSource: source });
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
  const scripts: string[] = [];
  page.on("request", (request: any) => { if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname); });
  const csp = await cspCollector(page);
  const { seen, boardDays } = await fixtures(page, "/api/automation-board", { admin: () => true, adminConsole: true });

  const response = await page.goto(`${base}/automations`);
  const policy = response.headers()["content-security-policy"];
  const block = await page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-ui-release")!.textContent!));
  assert.ok(block.rev, "the shell names a release");
  const scriptSrc = /script-src ([^;]*)/.exec(policy)![1].split(" ");
  assert.ok(scriptSrc.includes(`${base}/ui/${block.rev}/`) && !scriptSrc.includes("'self'"), "the narrowed admin script-src");
  await page.locator("#ab-root .ab-card").first().waitFor();
  assert.ok(scripts.includes(`/ui/${block.rev}/views/automation-board.js`), scripts.join(", "));
  assert.ok(!scripts.includes("/automation-board.js"), "the legacy component is not loaded");
  assert.equal(await page.evaluate(() => [...globalThis.document.querySelectorAll('link[rel="stylesheet"]')].some((link: any) => /\/views\/automation-board\.css$/.test(link.href))), true, "the view's stylesheet from the release");
  assert.match(await page.locator("#ab-root .ab-eyebrow").first().innerText(), /all conversations/i);
  await page.locator("#ab-root .ab-view", { hasText: "Everything" }).click();
  assert.equal(await page.locator("#ab-root .ab-card").count(), 2);
  assert.equal(await page.locator("#ab-root .ab-seg .is-active").textContent(), "7d");
  assert.equal(await page.locator("#ab-root a.ab-open").count(), 1, "only the stored run link: the admin dashboard has no conversation redirect");

  // The range, on the administrator's linked chat user, kept across a reload.
  const [saved] = await Promise.all([
    page.waitForResponse((r: any) => r.url().endsWith("/api/automation-board/preferences") && r.request().method() === "PUT"),
    page.locator("#ab-root .ab-seg").getByRole("button", { name: "24h" }).click(),
  ]);
  assert.equal(saved.status(), 200);
  assert.equal(saved.request().headers()["x-cg-request"], "1");
  assert.equal((await getUser("UBOARDADMIN"))?.automationBoardDays, 1);
  await page.reload();
  await page.locator("#ab-root .ab-card").first().waitFor();
  assert.equal(await page.locator("#ab-root .ab-seg .is-active").textContent(), "24h");
  assert.equal(boardDays.at(-1), 1);
  assert.equal(await page.evaluate(() => globalThis.localStorage.length + globalThis.sessionStorage.length), 0, "the browser stores nothing");

  // Every item write with the admin marker and the tab's release, never a CSRF token.
  await writeEveryWay(page);
  assert.deepEqual(seen.map(entry => entry.action), ["update", "run", "acknowledge", "delete"]);
  for (const entry of seen) {
    assert.equal(entry.headers["x-cg-request"], "1", `${entry.action} carries the admin marker`);
    assert.equal(entry.headers["x-cg-ui-client"], block.rev, `${entry.action} names the release`);
    assert.equal(entry.headers["x-cg-csrf"], undefined);
  }
  // The admin console's settings form offers Host access.
  await page.goto(`${base}/automations#automation=${encodeURIComponent("C_BOARD/healthy")}`);
  await page.getByRole("tab", { name: "Settings" }).click();
  assert.equal(await page.getByLabel(/Host access/).count(), 1);
  // Delivery reads as three dropdowns side by side, the start is a dropdown (no "Silent start"
  // checkbox), and the form is as wide as the card above it (QA AUT-NOTIFY-SETTINGS-01).
  await page.setViewportSize({ width: 1440, height: 900 });
  const form = page.locator("#ab-root form.ab-form");
  const control = (label: string) => form.locator("label.ab-field", { has: page.locator(`span:text-is("${label}")`) }).locator("select");
  const box = async (label: string) => (await control(label).boundingBox())!;
  const [where, start, who] = [await box("Where the result goes"), await box("Announce the start"), await box("Who gets pinged")];
  assert.ok(where.y === start.y && start.y === who.y && where.x < start.x && start.x < who.x, "three dropdowns on one row");
  assert.equal(await form.getByText(/Silent start/).count(), 0);
  assert.equal(await form.locator("h4", { hasText: "Notifications" }).count(), 0, "a task has one Delivery section");
  assert.deepEqual(await control("Announce the start").locator("option").evaluateAll((options: any[]) => options.map(o => o.value)), ["visible", "silent"]);
  const widths = await page.evaluate(() => {
    const width = (selector: string) => Math.round(globalThis.document.querySelector(selector)!.getBoundingClientRect().width);
    return { form: width("#ab-root form.ab-form"), tabs: width("#ab-root .ab-tabs") };
  });
  assert.equal(widths.form, widths.tabs, "the form is as wide as the card it belongs to");
  // The owner is a people dropdown beside the name; an admin's change is sent as `owner` (QA AUT-OWNER-01).
  const ownerSelect = control("Owner");
  assert.equal(await ownerSelect.isEnabled(), true, "an organization admin changes the owner");
  assert.equal(await ownerSelect.inputValue(), "U_SOMEONE");
  assert.deepEqual(await ownerSelect.locator("option").allTextContents(), ["Choose the owner", "Fixture person (owner)", "Other person"]);
  const nameBox = (await form.locator("label.ab-field", { has: page.locator('span:text-is("Name")') }).boundingBox())!;
  const ownerBox = (await form.locator("label.ab-field", { has: page.locator('span:text-is("Owner")') }).boundingBox())!;
  assert.ok(nameBox.y === ownerBox.y && nameBox.x < ownerBox.x, "Name and Owner on one row");
  await ownerSelect.selectOption("U_OTHER");
  await Promise.all([page.waitForResponse((r: any) => /\/update$/.test(new URL(r.url()).pathname)), form.getByRole("button", { name: "Save changes" }).click()]);
  assert.equal(seen.at(-1)!.action, "update");
  assert.equal((seen.at(-1)!.body as { owner?: string }).owner, "U_OTHER");

  // ROI: the default rate through the real admin route.
  await page.goto(`${base}/roi`);
  await page.locator("#roi-root .ab-roi-default").waitFor();
  await page.getByLabel("Default hourly rate in US dollars").fill("75");
  const [rate] = await Promise.all([
    page.waitForResponse((r: any) => r.url().endsWith("/api/automation-board/roi/default")),
    page.locator(".ab-roi-default").getByRole("button", { name: "Save" }).click(),
  ]);
  assert.equal(rate.status(), 200);
  assert.equal(rate.request().headers()["x-cg-request"], "1");
  await page.locator(".ab-toast", { hasText: "Default hourly rate saved." }).waitFor();

  assert.deepEqual(await csp.violations(), [], "no violation under the narrowed admin policy");
  assert.deepEqual(csp.console, []);
  assert.deepEqual(errors, []);
  await context.close();
});

test("Activity: a confirmation dialog survives a repaint, and a refused write of one automation's ROI stays that form's error", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  await page.goto(await f.link("teams"));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const home = page.url();
  const sessionPath = new URL(home).pathname;
  const { seen } = await fixtures(page, `${sessionPath}/api/automations`, { admin: () => false });
  // The run history answers only when the test lets it, so it lands while the dialog is open.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/api\/automations\/C_BOARD\/broken\/runs$/, async (route: any) => { await held; await route.fulfill({ json: runs }); });
  // One automation's own ROI write, refused as a stale `canEditRoi` would be.
  await page.route(/\/api\/automations\/C_BOARD\/healthy\/roi$/, (route: any) => route.fulfill({ status: 403, json: { error: "forbidden" } }));

  await page.goto(`${home}/automations`);
  await page.locator(".ab-card", { hasText: "Inbox digest" }).click();
  await page.locator(".ab-detail-title h2", { hasText: "Inbox digest" }).waitFor();
  await page.locator(".ab-detail-actions").getByRole("button", { name: "Run now" }).click();
  const dialog = page.locator("dialog.ab-modal[open]");
  await dialog.waitFor();
  await Promise.all([page.waitForResponse((r: any) => /\/C_BOARD\/broken\/runs$/.test(r.url())), release()]);
  await page.waitForTimeout(200);
  assert.equal(await dialog.count(), 1, "the run history arriving does not drop the open dialog");
  await dialog.getByRole("button", { name: "Run now" }).click();
  await page.locator(".ab-toast", { hasText: "Started." }).waitFor();
  assert.deepEqual(seen.map(entry => entry.action), ["run"], "the confirmed run is sent");
  await page.getByRole("tab", { name: /Runs/ }).click();
  await page.locator(".ab-run").nth(1).waitFor();

  await page.goto(`${home}/roi`);
  await page.locator(".ab-roi-table").first().waitFor();
  await page.getByRole("button", { name: "Edit ROI values of Weekly report" }).click();
  await page.getByLabel("Minutes saved per successful run").fill("20");
  const [denied] = await Promise.all([
    page.waitForResponse((r: any) => /\/C_BOARD\/healthy\/roi$/.test(r.url())),
    page.locator(".ab-roi-edit").getByRole("button", { name: "Save" }).click(),
  ]);
  assert.equal(denied.status(), 403);
  await page.locator(".ab-roi-edit .ab-form-error:not([hidden])").waitFor();
  assert.equal(await page.locator(".ab-roi-readonly").count(), 0, "one automation's refusal does not turn the page read-only");
  assert.equal(await page.getByRole("button", { name: "Set ROI values of Inbox triage" }).count(), 1, "other items stay editable");

  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(csp.console, []);
  assert.deepEqual(errors, []);
  await context.close();
});

// A phone-width board: a card that needs attention leads with its primary action as a full-width
// button on a row of its own; Acknowledge, the switch and the menu sit on the next row. Both
// themes, since each paints the same layout.
test("Activity at 390 px: a blocked card's primary action is a full-width button on its own row, in both themes", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  for (const colorScheme of ["dark", "light"] as const) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.goto(await f.link("slack"));
    await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
    const home = page.url();
    const sessionPath = new URL(home).pathname;
    await fixtures(page, `${sessionPath}/api/automations`, { admin: () => false });
    const blocked = item("blocked", {
      title: "Contract follow-up", health: "broken", group: "failing", attention: true, streak: 1, openErrors: 1,
      problem: { key: "blocked", label: "Blocked", message: "The run stopped at a question nobody answered.", outcome: "execution", code: "blocked", since: iso(-3_600_000) },
      fix: [{ title: "Edit the instructions", body: "Say what to do when it is unsure.", action: "edit" }],
    });
    await page.route(new RegExp(`${sessionPath.replace(/[/]/g, "\\/")}/api/automations/board\\?days=\\d+$`), (route: any) =>
      route.fulfill({ json: { ...board(7), automations: [blocked], counts: { broken: 1, degraded: 0, healthy: 0, paused: 0 }, attention: 1,
        conversations: [{ channelId: "C_BOARD", name: "#reports", count: 1, attention: 1 }] } }));

    await page.goto(`${home}/automations`);
    const card = page.locator(".ab-card", { hasText: "Contract follow-up" });
    await card.waitFor();
    const actions = card.locator(".ab-card-actions");
    const primary = actions.locator(".ab-primary");
    assert.equal(await primary.count(), 1, `${colorScheme}: the card has a primary action`);
    const box = await actions.boundingBox();
    const main = await primary.boundingBox();
    const others = await Promise.all([actions.getByRole("button", { name: "Acknowledge" }), actions.getByRole("switch"), actions.locator(".ab-menu")]
      .map(async locator => { await locator.waitFor(); return locator.boundingBox(); }));
    assert.ok(box && main, `${colorScheme}: the actions are drawn`);
    assert.ok(Math.abs(main.width - box.width) < 1, `${colorScheme}: the primary action is as wide as its row (${main.width} of ${box.width} px)`);
    for (const other of others) {
      assert.ok(other, `${colorScheme}: every secondary control is drawn`);
      assert.ok(other.y >= main.y + main.height, `${colorScheme}: a secondary control sits below the primary action, not beside it`);
    }
    assert.ok(box.x + box.width <= 390, `${colorScheme}: the row fits the screen`);
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("Activity: a schedule whose conversation the bot was removed from is read only, says why and how to fix it, and opens nothing of the conversation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  await page.goto(await f.link("slack"));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const home = page.url();
  const sessionPath = new URL(home).pathname;
  const { seen } = await fixtures(page, `${sessionPath}/api/automations`, { admin: () => false });
  // The server's held row (automations-view.js heldItem): the viewer's own, every right off.
  const held = item("held", {
    title: "Standup digest", createdBy: "U_ME", createdByName: "Me", mine: true, agentAbsent: true,
    canEdit: false, canDelete: false, canRunNow: false, canAcknowledge: false, canEditRoi: false,
    health: "broken", group: "not-delivered", attention: true,
    problem: { key: "undeliverable", label: "Bot removed / channel archived", outcome: "delivery", since: iso(-3_600_000), code: "",
      message: "The gateway can no longer post in this conversation: the bot was removed or the channel was archived. Runs that finish are not posted." },
    fix: [{ title: "Add @ChannelGate back to the conversation", body: "Anyone in the conversation can do it.", copy: "/invite @ChannelGate" },
      { title: "Run it again", body: "Runs the automation now.", action: "run-now" }],
    // A stored run link, as an older server could still send it: the page must not draw it.
    lastRun: { id: "held-run-1", status: "succeeded", deliveryStatus: "failed", startedAt: iso(-3_600_000), thread: null, summary: "", error: "", url: RUN_URL },
    strip: [{ at: iso(-3_600_000), run: "ok", delivery: "fail", status: "succeeded", deliveryStatus: "failed", ack: false }],
  });
  await page.route(new RegExp(`${sessionPath.replace(/[/]/g, "\\/")}/api/automations/board\\?days=\\d+$`), (route: any) =>
    route.fulfill({ json: { ...board(7), botName: "ChannelGate", automations: [held], counts: { broken: 1, degraded: 0, healthy: 0, paused: 0 }, attention: 1,
      conversations: [{ channelId: "C_BOARD", name: "#reports", count: 1, attention: 1 }] } }));
  const asked: string[] = [];
  page.on("request", (request: any) => { if (/\/api\/automations\/C_BOARD\//.test(request.url())) asked.push(request.url()); });

  await page.goto(`${home}/automations`);
  const card = page.locator('section.ab-group[aria-label="Not delivered"] .ab-card', { hasText: "Standup digest" });
  await card.waitFor();
  assert.match(await card.innerText(), /Bot not in the conversation/);
  const toggle = page.getByRole("switch", { name: "Pause Standup digest" });
  assert.equal(await toggle.isDisabled(), true);
  assert.equal(await toggle.getAttribute("title"), "Add the bot back to the conversation first");
  // No link of any kind on a held card: not to its last run, not to the conversation (a 404 there).
  assert.equal(await card.locator("a").count(), 0, "a held card links nowhere");
  await card.locator(".ab-menu summary").click();
  assert.deepEqual(await card.locator(".ab-menu-list [role=menuitem]").allInnerTexts().then((t: string[]) => t.map((x) => x.trim())), ["View settings", "Runs"]);
  await card.locator(".ab-menu summary").click();

  await card.click();
  await page.locator(".ab-detail-title h2", { hasText: "Standup digest" }).waitFor();
  const issue = page.locator(".ab-issue");
  assert.match(await issue.innerText(), /The bot is no longer in this conversation[\s\S]*\/invite @ChannelGate/);
  assert.equal(await issue.locator(".ab-copy code", { hasText: "/invite @ChannelGate" }).count(), 1, "the invite step is copyable");
  const again = issue.getByRole("button", { name: "Run now (runs the agent again)" });
  assert.equal(await again.isDisabled(), true);
  assert.equal(await again.getAttribute("title"), "Add the bot back to the conversation first");
  assert.equal(await page.locator(".ab-detail-actions").getByRole("button", { name: "Run now" }).count(), 0);
  assert.doesNotMatch(await issue.innerText(), /runs with their accounts/);

  await page.getByRole("tab", { name: /Runs/ }).click();
  await page.getByText("Its runs open again once the bot is back in this conversation.").waitFor();
  await page.getByRole("tab", { name: /Settings/ }).click();
  assert.equal(await page.getByRole("button", { name: "Save changes" }).isDisabled(), true);
  assert.match(await page.locator(".ab-note").first().innerText(), /The bot is no longer in this conversation/);

  assert.deepEqual(asked, [], "nothing of the conversation is asked for");
  assert.deepEqual(seen, []);
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(csp.console, []);
  assert.deepEqual(errors, []);
  await context.close();
});
