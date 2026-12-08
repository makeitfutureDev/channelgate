// Activity → Calls built on the dashboard kit (ui/activity/pages/calls.ts), in a real Chromium under
// the shell's exact policy, for a Slack person with a linked Teams account, a Teams-only and a
// Google-Chat-only person, each signed in through the real link exchange, against the real call
// history routes, served from the checkout's own release (ui/activity/pages/calls.page.json):
//   - the page and every module come from /ui/<rev>/, with no policy violation; Calls is the
//     current page of the navigation; no served release file holds the session;
//   - the empty state; 30 calls, then "Load older calls" (a failed page keeps the list and says
//     so, the next try adds the 31st and hides the button);
//   - a call opens to its summary (text, never markup), a failed read offers "Retry summary", and
//     only a thread the person may open now is a link (the server's redirect), any other one is
//     shown as no longer accessible;
//   - a Teams and a Google Chat person's call into a thread of their own chat system is a link
//     that the server redirects to that chat system;
//   - a refused read (403) says the history is unavailable for now and Refresh tries again; an
//     ended session (401) stops the page; no sideways scroll on a phone, no page error.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { saveChannelMeta, setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { saveCallHistory } = await import("../src/gateway/voice/history.js");
const { recordPlatformThreadRequest } = await import("../src/gateway/platform-threads.js");
const { accountBinding } = await import("../src/web/activity-launch.ts");
const { forgetListMemberships } = await import("../src/gateway/dashboard-viewers.ts");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_LIST: Owner[] = ["slack", "teams", "gchat"];
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
// What a session of each owner is bound to (the call history's team column).
const BINDING: Record<Owner, string> = { slack: "T_WORK", teams: accountBinding("msteams"), gchat: accountBinding("googlechat") };
const NAV = ["Activity", "Calls", "Automations", "ROI", "Subscriptions", "Channels", "Settings"];
const EMPTY = "No calls recorded yet. Calls completed after this update will appear here.";
const SESSION_ENDED = "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.";
const UNAVAILABLE = "Call history is unavailable right now: your chat system may be briefly disconnected, or your access may have changed. Please try again in a moment.";

beforeEach(() => {
  for (const table of ["users", "activity_sessions", "voice_calls", "channels", "channel_meta", "platform_threads"]) {
    try { getDb().exec(`DELETE FROM ${table}`); } catch { /* a table this schema does not have */ }
  }
  forgetListMemberships();
});

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const scripts: string[] = [];
  page.on("request", (request: any) => { if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname); });
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  return { context, page, errors, csp, scripts, home: page.url(), path: new URL(page.url()).pathname };
}

const cards = (page: any) => page.locator(".call-history-card");
const status = (page: any, text: string) => page.getByRole("status").filter({ hasText: text }).waitFor();

function saveCalls(owner: Owner, total: number, thread: Record<string, unknown>) {
  const startedMs = Date.now();
  for (let i = 0; i < total; i++) saveCallHistory({ id: `${owner}-call-${i}`, ownerId: OWNER_IDS[owner], teamId: BINDING[owner],
    startedMs: startedMs + i, endedMs: startedMs + 65000, durationMs: 65000, costUSD: 0.0123, model: "gemini-3.8-live",
    summary: "Discussed a project.\n<script>globalThis.pwned=true</script>", reason: "the caller hung up",
    threads: [{ durationMs: 65000, ...thread }] });
}

test("Calls on the kit for every owner: served from /ui/<rev>/, the empty state, no session in any release file, and no violation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const release = f.store.current()!;
  const rev = release.revision;
  assert.ok(release.manifest.activity.pages.some(page => page.view === "calls"), "the release declares the page");
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const { context, page, errors, csp, scripts, home, path } = await signedIn(browser, f, owner);
    scripts.length = 0;
    const response = await page.goto(`${home}/calls`);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    await status(page, EMPTY);
    assert.ok(scripts.includes(`/ui/${rev}/activity/pages/calls.js`), `${owner}: the entry: ${scripts.join(", ")}`);
    assert.deepEqual(scripts.filter(name => !name.startsWith(`/ui/${rev}/`)), [], `${owner}: nothing from outside the release`);
    assert.equal(await page.title(), "Calls · ChannelGate");
    assert.deepEqual(await page.locator(".page-nav a").allTextContents(), NAV, `${owner}: the navigation`);
    assert.equal(await page.locator('.page-nav a[aria-current="page"]').textContent(), "Calls");
    assert.equal(await page.locator('.page-nav a[data-view="calls"]').getAttribute("href"), `${path}/calls`);
    assert.equal(await page.getByRole("button", { name: "Load older calls" }).isVisible(), false);
    assert.equal(await cards(page).count(), 0);

    // No served release file holds this session: not its id, its CSRF token or its base path.
    const boot = await page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));
    const sessionId = path.split("/").pop()!;
    for (const name of release.files.keys()) {
      const served = await page.evaluate(async (url: string) => { const answer = await fetch(url); return { status: answer.status, text: await answer.text() }; }, `/ui/${rev}/${name}`);
      assert.equal(served.status, 200, name);
      for (const secret of [sessionId, boot.csrf, boot.base]) assert.ok(!served.text.includes(secret), `${owner}: /ui/${rev}/${name} holds no session value`);
    }
    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("Calls renders, expands, retries and paginates safely: only an accessible thread is a link", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  const { context, page, errors, csp, home, path } = await signedIn(browser, f, "slack");
  await page.goto(`${home}/calls`);
  await status(page, EMPTY);
  // 31 calls into a Slack thread this fixture has no channel for: the server projects it inaccessible.
  saveCalls("slack", 31, { channelId: "C_WORK", channelName: "#project", threadTs: "100.000001", messageTs: "100.000002", title: "Planning <img src=x>" });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".call-history-card").length === 30);
  assert.equal(await page.locator("#calls-status").textContent(), "");
  const first = cards(page).first();
  assert.match(await first.locator("summary").textContent(), /1m 5s.*~\$0\.0123 voice.*1 thread/);

  let failedDetail = false;
  await page.route("**/api/calls/slack-call-30", async (route: any) => {
    if (!failedDetail) { failedDetail = true; await route.fulfill({ status: 503, body: "{}", contentType: "application/json" }); return; }
    // Render one accessible and one lost thread to prove only the accessible one is a link.
    const real = await (await route.fetch()).json();
    assert.deepEqual(real.threads.map((thread: any) => thread.accessible), [false]);
    real.threads = [{ ...real.threads[0], accessible: true }, { ...real.threads[0], channelName: "#lost", title: "Gone", accessible: false }];
    await route.fulfill({ status: 200, body: JSON.stringify(real), contentType: "application/json" });
  });
  await first.locator("summary").click();
  await first.getByText("Couldn’t load call history. Please try again.").waitFor();
  await first.getByRole("button", { name: "Retry summary" }).click();
  await first.getByRole("heading", { name: "Threads visited" }).waitFor();
  assert.equal(await first.getByRole("heading", { name: "Call summary" }).count(), 1);
  assert.match(await first.locator(".call-history-summary").textContent(), /<script>/);
  assert.match(await first.locator(".call-history-detail").textContent(), /Ended: the caller hung up/);
  assert.equal(await page.evaluate(() => (globalThis as any).pwned), undefined);
  const link = first.getByRole("link");
  assert.equal(await link.count(), 1, "a thread the caller can no longer open is not a link");
  assert.equal(await link.getAttribute("href"), `${path}/calls/slack-call-30/thread/0`);
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.match(await link.getAttribute("rel"), /noopener/);
  assert.match(await link.textContent(), /^#project — Planning <img src=x> · 100\.000001$/);
  assert.match(await first.locator(".call-history-thread-unavailable").textContent(), /#lost — Gone/);
  assert.match(await first.locator(".call-history-detail li").nth(1).textContent(), /no longer accessible · 1m 5s here$/);
  assert.equal(await first.locator("img").count(), 0);
  // Opened again, a loaded call is not read again: closed and opened, and only once the card's
  // toggle event (which the page reads it on) has fired, nothing was requested.
  let reads = 0;
  page.on("request", (request: any) => { if (request.url().endsWith("/api/calls/slack-call-30")) reads++; });
  const toggled = (open: boolean) => first.evaluate((el: HTMLDetailsElement, wanted: boolean) => {
    (globalThis as any).__toggled = new Promise<void>(resolve => {
      const seen = () => { if (el.open === wanted) { el.removeEventListener("toggle", seen); resolve(); } };
      el.addEventListener("toggle", seen);
    });
  }, open);
  await toggled(false);
  await first.locator("summary").click();
  await page.evaluate(() => (globalThis as any).__toggled);
  await toggled(true);
  await first.locator("summary").click();
  await page.evaluate(() => (globalThis as any).__toggled);
  // A read started by the toggle would already be on the wire: give its request event a moment.
  await page.waitForTimeout(250);
  await first.getByRole("heading", { name: "Threads visited" }).waitFor();
  assert.equal(reads, 0);

  // A failed older page keeps the list and says so; the next try adds the last call.
  let failOlder = true;
  await page.route("**/api/calls?before=*", async (route: any) => {
    if (failOlder) { failOlder = false; await route.fulfill({ status: 503, body: "{}", contentType: "application/json" }); }
    else await route.continue();
  });
  await page.getByRole("button", { name: "Load older calls" }).click();
  await status(page, "Couldn’t load call history");
  assert.equal(await cards(page).count(), 30);
  await page.getByRole("button", { name: "Load older calls" }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".call-history-card").length === 31);
  assert.equal(await page.getByRole("button", { name: "Load older calls" }).isVisible(), false);
  // An opened call stays open while the list grows.
  assert.equal(await first.evaluate((el: HTMLDetailsElement) => el.open), true);
  // Refresh starts over: 30 fresh, closed cards.
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".call-history-card").length === 30);
  assert.equal(await page.locator(".call-history-card[open]").count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
  await page.reload();
  await page.waitForFunction(() => globalThis.document.querySelectorAll(".call-history-card").length === 30);

  // A refused read (403: the server answers so while the session's chat system is briefly
  // disconnected, and when access ended) does not end the session: the page says the history is
  // unavailable for now, keeps what it shows, and Refresh tries again.
  await setUser(OWNERS.slack, { approved: false });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await status(page, UNAVAILABLE);
  assert.equal(await cards(page).count(), 30);
  assert.equal(await page.locator("#calls-refresh").isDisabled(), false);
  assert.equal(await page.locator("#calls-status a").count(), 0);
  await setUser(OWNERS.slack, { approved: true });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction(() => globalThis.document.getElementById("calls-status")!.textContent === "");
  assert.equal(await cards(page).count(), 30);

  // The session ends (401: its cookie is gone): the page stops, shows none of the calls and says
  // how to sign in again.
  await context.clearCookies();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.waitForFunction((text: string) => globalThis.document.getElementById("calls-status")!.textContent!.startsWith(text), SESSION_ENDED);
  assert.equal(await cards(page).count(), 0);
  assert.equal(await page.locator("#calls-refresh").isDisabled(), true);
  assert.equal(await page.locator("#calls-status a").getAttribute("href"), "/activity/login");
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
  await context.close();
});

test("a Teams and a Google Chat person's call into a thread of their own chat system is a link the server redirects there", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const CHANNELS: Record<"teams" | "gchat", string> = { teams: "teams:19:calls@thread.tacv2", gchat: "gchat:spaces/CALLSUI" };
  const HOSTS: Record<"teams" | "gchat", RegExp> = { teams: /^https:\/\/teams\.microsoft\.com\//, gchat: /^https:\/\/chat\.google\.com\// };
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  for (const owner of ["teams", "gchat"] as const) {
    const channelId = CHANNELS[owner];
    const entry = await upsertChannelEntry(channelId, { name: "calls-room", type: "channel", isDM: false, platform: owner === "teams" ? "msteams" : "googlechat" });
    await saveChannelMeta(entry.slug, { channelId, name: "calls-room", type: "channel", isDM: false, access: "approved" });
    assert.ok(recordPlatformThreadRequest({ channelId, slug: entry.slug, threadKey: "1700000000000", messageId: "1700000000000", userId: OWNER_IDS[owner], title: "Budget", opened: true, threaded: true }), owner);
    saveCalls(owner, 1, { channelId, channelName: "calls-room", threadTs: "1700000000000", title: "Budget" });

    const { context, page, errors, csp, home, path } = await signedIn(browser, f, owner);
    await page.goto(`${home}/calls`);
    const first = cards(page).first();
    await first.waitFor();
    await first.locator("summary").click();
    await first.getByRole("heading", { name: "Threads visited" }).waitFor();
    const link = first.getByRole("link");
    assert.equal(await link.count(), 1, `${owner}: the thread is a link`);
    assert.equal(await link.textContent(), "calls-room — Budget · 1700000000000");
    const href = await link.getAttribute("href");
    assert.equal(href, `${path}/calls/${owner}-call-0/thread/0`);
    // The link is the server's redirect, decided again on the click, to the thread's chat system.
    const opened = await context.request.get(new URL(href, home).href, { maxRedirects: 0 });
    assert.equal(opened.status(), 303, owner);
    assert.match(opened.headers().location, HOSTS[owner], owner);
    assert.deepEqual(await csp.violations(), [], owner);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});
