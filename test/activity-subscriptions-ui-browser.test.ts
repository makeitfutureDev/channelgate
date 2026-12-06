// Activity → Subscriptions served from the versioned dashboard release (ui/activity/pages/
// subscriptions.ts on the chrome and the shared view), in a real Chromium under the shell's exact
// policy, for a Slack person with a linked Teams account, a Teams-only and a Google-Chat-only
// person, each signed in through the real link exchange:
//   - the page and every module come from /ui/<rev>/, with no policy violation;
//   - the cards render; Make default is offered to an administrator only, asks with the number of
//     threads it moves, works with the CSRF token, and a write without it is refused;
//   - the navigation lists the release's pages; no served release file holds the session;
//   - a new release on the same running server reaches a new tab at once, while an open tab keeps
//     its own revision and offers a reload (on its next API call and on the stream's release
//     event); a release without the page falls back to the legacy page.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { saveChannelMeta, setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, workingTreeUi } = await import("./ui-browser-fixture.ts");
const { uiReleaseFiles } = await import("./ui-release-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
const NAV = ["Activity", "Calls", "Automations", "ROI", "Subscriptions", "Settings"];
const COPY = "Account-wide usage · refreshes every 10 minutes.";
const CHANGED_COPY = "Account-wide usage · refreshes every 10 minutes · second release.";

beforeEach(() => {
  for (const table of ["users", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

const subscriptions = async () => ({
  refreshAfterSeconds: 600,
  subscriptions: [
    { provider: "claude", harness: "claude", kind: "subscription", status: "ok", name: "Claude", plan: "Max", account: { email: "claude@example.com", workspace: "Claude workspace" },
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 63, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }], updatedAt: new Date().toISOString(), stale: false },
    { provider: "codex", harness: "codex", kind: "subscription", status: "ok", name: "Codex", plan: "Pro", account: { email: "codex@example.com" },
      windows: [{ id: "five", label: "5 hours", usedPercent: 92, resetsAt: null }], updatedAt: new Date().toISOString(), stale: false },
    { provider: "qwen", harness: "claude", kind: "api-key", status: "api-key", name: "Qwen", windows: [], message: "Billed per use." },
  ],
});

// A release source the test switches: the working tree's release, the same with the view's copy
// changed, and one without the Subscriptions page (a rollback to before this slice).
function switchableSource() {
  const tree = workingTreeUi();
  const manifest = JSON.parse(tree.get("release.json")!.toString("utf8"));
  const own: Record<string, Uint8Array> = {};
  for (const [name, bytes] of tree) if (name !== "release.json") own[name] = bytes;
  const view = tree.get("views/subscriptions.js")!.toString("utf8");
  assert.ok(view.includes(COPY), "the view's copy is in the built module");
  const build = ({ files = {}, pages = manifest.activity.pages }: { files?: Record<string, string>; pages?: unknown[] }) =>
    new Map(Object.entries(uiReleaseFiles({ files: { ...own, ...files }, activity: pages as any, admin: manifest.admin.pages, epoch: manifest.securityEpoch }))
      .map(([name, bytes]) => [name, Buffer.from(bytes)]));
  let anchor = 0, files = build({});
  return {
    current: () => ({ anchor: `test-${anchor}`, files }),
    previous: () => [],
    changed() { files = build({ files: { "views/subscriptions.js": view.replace(COPY, CHANGED_COPY) } }); anchor++; },
    withoutPage() { files = build({ pages: manifest.activity.pages.filter((page: any) => page.view !== "subscriptions") }); anchor++; },
  };
}

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  page.on("dialog", (dialog: any) => dialog.accept());
  const scripts: string[] = [];
  page.on("request", (request: any) => { if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname); });
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  return { context, page, errors, csp, scripts, home: page.url() };
}

// Routes installed before the page loads and kept for the whole test, answering as `answers` says
// at the time (null: the server answers). A test never removes a route while the page runs: in the
// full Chromium, a request the interception has paused when the page's last route is removed
// (page.unroute) can stay unsent for good. That is how the change's list read once never reached
// the server and Make default looked busy forever.
async function steadyRoutes(page: any, answers: Record<string, unknown | null>) {
  for (const pattern of Object.keys(answers)) {
    await page.route(pattern, (route: any) => (answers[pattern] ? route.fulfill(answers[pattern]) : route.continue()));
  }
}

const bootOf = (page: any) => page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));

test("Subscriptions is a release page for every owner: served from /ui/<rev>/, no violation, cards, admin-only Make default with CSRF, the release navigation, no session in any release file", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const source = switchableSource();
  const f = await activityApp(t, { source, options: { readSubscriptions: subscriptions } });
  const release = f.store.current()!;
  const rev = release.revision;
  assert.ok(release.manifest.activity.pages.some(page => page.view === "subscriptions"), "the release declares the page");
  // A conversation that follows the default with one thread on each harness: whichever license
  // Make default picks, one existing thread moves, and the question says so.
  const follows = await (upsertChannelEntry as (id: string, entry: Record<string, unknown>) => Promise<{ slug: string; name: string }>)("C_SUBS_FOLLOWS", { name: "subs-follows", type: "channel", isDM: false });
  await saveChannelMeta(follows.slug, { channelId: "C_SUBS_FOLLOWS", name: follows.name, type: "channel", isDM: false, template: "custom" });
  await (saveSession as (slug: string, thread: string, id: string, engine: string) => Promise<unknown>)(follows.slug, "8001.001", "session-8001", "claude");
  await (saveSession as (slug: string, thread: string, id: string, engine: string) => Promise<unknown>)(follows.slug, "8001.002", "session-8002", "codex");
  const browser = await launchBrowser(t);
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { context, page, errors, csp, scripts, home } = await signedIn(browser, f, owner);
    // Only what the Subscriptions page loads (the legacy home page the link lands on has its own).
    scripts.length = 0;
    const response = await page.goto(`${home}/subscriptions`);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    await page.locator(".subscription-card").nth(1).waitFor();
    // Every script of the page is the release's, of this revision.
    const own = [...scripts];
    assert.ok(own.includes(`/ui/${rev}/activity/pages/subscriptions.js`), `${owner}: the entry: ${own.join(", ")}`);
    assert.ok(own.includes(`/ui/${rev}/views/subscriptions.js`) && own.includes(`/ui/${rev}/activity/chrome.js`), owner);
    assert.deepEqual(own.filter(path => !path.startsWith(`/ui/${rev}/`)), [], `${owner}: nothing from outside the release`);
    assert.equal(await page.title(), "Subscriptions · ChannelGate");
    // The cards: subscription accounts only, grouped by harness, with their windows.
    assert.equal(await page.locator(".subscription-card").count(), 2);
    assert.deepEqual(await page.locator(".subscription-group-title").allTextContents(), ["Claude Code 1", "Codex 1"]);
    assert.match(await page.locator("#subscriptions-cards").innerText(), /Weekly[\s\S]*63%[\s\S]*Resets in/);
    assert.deepEqual(await page.locator(".subscription-account").allTextContents(), ["claude@example.comClaude workspace", "codex@example.com"]);
    assert.equal(await page.locator('.subscription-window.critical').count(), 1);
    assert.equal(await page.locator(".subscription-notes").count(), 0, "Activity lists subscription accounts only");
    // A member is never offered Make default.
    assert.equal(await page.locator(".subscription-make-default, .subscription-defaults").count(), 0, `${owner}: no Make default for a member`);
    // The chrome: the agent's name as text, the logo from the icon route, the release navigation.
    assert.equal(await page.locator(".agent-name").textContent(), "ChannelGate");
    assert.match(await page.locator("img.agent-mark").getAttribute("src"), /^\/activity\/icon\.svg\?color=[0-9a-f]{6}$/);
    assert.deepEqual(await page.locator(".page-nav a").allTextContents(), NAV, `${owner}: the navigation`);
    assert.equal(await page.locator('.page-nav a[aria-current="page"]').textContent(), "Subscriptions");
    const boot = await bootOf(page);
    assert.deepEqual(boot.pages.map((entry: any) => entry.label), NAV);
    assert.equal(await page.locator('.page-nav a[href$="/subscriptions"]').getAttribute("href"), `${new URL(home).pathname}/subscriptions`);
    await page.locator("#connection.live").waitFor();

    // No served release file holds this session: not its id, its CSRF token or its base path.
    const sessionId = new URL(home).pathname.split("/").pop()!;
    for (const name of release.files.keys()) {
      const served = await page.evaluate(async (url: string) => { const answer = await fetch(url); return { status: answer.status, text: await answer.text() }; }, `/ui/${rev}/${name}`);
      assert.equal(served.status, 200, name);
      for (const secret of [sessionId, boot.csrf, boot.base]) assert.ok(!served.text.includes(secret), `${owner}: /ui/${rev}/${name} holds no session value`);
    }

    // An administrator: Make default, through the page's own CSRF-carrying client.
    await setUser(OWNER_IDS[owner], { isAdmin: true });
    await page.reload();
    await page.locator(".subscription-defaults").nth(1).waitFor();
    assert.equal(await page.locator(".subscription-default-badge").count(), 1);
    const target = page.locator(".subscription-make-default");
    assert.equal(await target.count(), 1);
    const name = await target.getAttribute("data-license-name");
    // The question names how many existing threads move (counted by the preview first).
    const questions: string[] = [];
    const ask = (dialog: any) => { questions.push(dialog.message()); };
    page.on("dialog", ask);
    const [answer] = await Promise.all([
      page.waitForResponse((r: any) => /\/api\/subscriptions\/[a-z]+\/default$/.test(r.url()) && r.request().method() === "POST"),
      target.click(),
    ]);
    assert.equal(answer.status(), 200, `${owner}: Make default`);
    assert.equal(answer.request().headers()["x-cg-csrf"], boot.csrf);
    page.off("dialog", ask);
    assert.equal(questions.length, 1, `${owner}: one question`);
    assert.match(questions[0], new RegExp(`^Make "${name}" the default license\\?\\n\\n[\\s\\S]*1 existing thread that follows the default starts a fresh session on it with its next message`), `${owner}: the question names the count`);
    await page.waitForFunction((expected: string) => globalThis.document.querySelector(".subscriptions-default-notice")!.textContent!.startsWith(expected), `${name} is now the default license.`);
    await page.locator(`[data-license="${name === "Claude" ? "claude" : "codex"}"] .subscription-default-badge`).waitFor();

    // A write without the CSRF token is refused, whoever asks.
    const session = await f.signIn(owner);
    const refused = await f.post(session, "/api/subscriptions/claude/default", {}, { "X-CG-CSRF": "" });
    assert.equal(refused.status, 403, `${owner}: no CSRF token, no write`);
    await setUser(OWNER_IDS[owner], { isAdmin: false });

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("an administrator tells apart hard-coded conversations of one name on different chat systems, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  // One #general on each chat system, each keeping the Codex license.
  for (const [channelId, platform] of [["C_SUB_GENERAL", "slack"], ["teams:19:sub-general", "msteams"], ["gchat:spaces/sub-general", "googlechat"]]) {
    const entry = await upsertChannelEntry(channelId, { name: "general", type: "channel", isDM: false, platform });
    await saveChannelMeta(entry.slug, { channelId, name: "general", type: "channel", isDM: false, engine: "codex" });
  }
  const f = await activityApp(t, { source: switchableSource(), options: { readSubscriptions: subscriptions } });
  const browser = await launchBrowser(t);
  // A chat system the person uses is named by its label, one they have no account on by its id
  // (until the server declares names), and the person's only chat system is not named.
  const expected: Record<Owner, string[]> = {
    slack: ["#general Microsoft Teams", "#general Slack", "#general googlechat"],
    teams: ["#general", "#general googlechat", "#general slack"],
    gchat: ["#general", "#general msteams", "#general slack"],
  };
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    await setUser(OWNER_IDS[owner], { isAdmin: true });
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    await page.goto(`${home}/subscriptions`);
    const hardcoded = page.locator('[data-hardcoded="codex"]');
    await hardcoded.locator("summary").click();
    assert.equal(await hardcoded.locator("summary").textContent(), "Hard-coded in 3 channels");
    const lines = (await hardcoded.locator("li").allTextContents()).sort();
    assert.deepEqual(lines, expected[owner], `${owner}: the hard-coded conversations`);
    assert.equal(new Set(lines).size, 3, `${owner}: no two lines look alike`);
    assert.deepEqual(await csp.violations(), [], owner);
    assert.deepEqual(errors, [], owner);
    await setUser(OWNER_IDS[owner], { isAdmin: false });
    await context.close();
  }
});

test("Make default without a usable preview: a refusal is shown and nothing is asked, a failed count keeps the general question, a 403 re-reads the list (or ends the page)", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: switchableSource(), options: { readSubscriptions: subscriptions } });
  const browser = await launchBrowser(t);
  const owner: Owner = "slack";
  const PREVIEW = "**/api/subscriptions/*/default-preview", LIST = "**/api/subscriptions";
  await setUser(OWNER_IDS[owner], { isAdmin: true });
  const { context, page, errors, home } = await signedIn(browser, f, owner);
  const answers: Record<string, unknown | null> = { [PREVIEW]: null, [LIST]: null };
  await steadyRoutes(page, answers);
  const questions: string[] = [];
  page.on("dialog", (dialog: any) => { questions.push(dialog.message()); });
  const posts: string[] = [];
  page.on("request", (request: any) => { if (request.method() === "POST" && /\/api\/subscriptions\/[^/]+\/default$/.test(request.url())) posts.push(request.url()); });
  await page.goto(`${home}/subscriptions`);
  const target = page.locator(".subscription-make-default");
  await target.waitFor();
  const name = await target.getAttribute("data-license-name");
  const notice = page.locator(".subscriptions-default-notice");

  // The preview's refusal: said, nothing asked, nothing posted.
  answers[PREVIEW] = { json: { ok: true, threadsMoving: 0, conversationsFollowing: 0, refusal: "That license cannot be selected." } };
  await target.click();
  await page.waitForFunction((expected: string) => globalThis.document.querySelector(".subscriptions-default-notice")!.textContent === expected, `${name} could not be made the default: That license cannot be selected.`);
  assert.deepEqual(questions, []);
  assert.deepEqual(posts, []);

  // A preview that fails: the question without a count, as before the preview (signedIn's dialog
  // handler accepts it, so the change goes out).
  answers[PREVIEW] = { status: 500, json: { error: "boom" } };
  await Promise.all([
    page.waitForResponse((r: any) => /\/api\/subscriptions\/[a-z]+\/default$/.test(r.url()) && r.request().method() === "POST"),
    target.click(),
  ]);
  assert.equal(questions.length, 1);
  assert.match(questions[0], /Existing threads that are not pinned start a fresh session on it with their next message/);
  assert.doesNotMatch(questions[0], /\d+ existing thread/);
  answers[PREVIEW] = null;
  await page.waitForFunction((expected: string) => globalThis.document.querySelector(".subscriptions-default-notice")!.textContent!.startsWith(expected), `${name} is now the default license.`);

  // No longer an administrator: the preview's 403 is said, nothing is asked or posted, and the list
  // read again drops Make default while the page stays up.
  // The change has finished (its list read included) once Make default is no longer busy.
  await page.locator(".subscription-make-default:not([aria-busy])").waitFor();
  await setUser(OWNER_IDS[owner], { isAdmin: false });
  await page.locator(".subscription-make-default").click();
  await page.waitForFunction(() => !globalThis.document.querySelector(".subscription-make-default"));
  assert.match(await notice.textContent(), /could not be made the default: Only an organization administrator can change the default license\./);
  assert.equal(questions.length, 1, "no second question");
  assert.equal(posts.length, 1, "no second write");
  assert.equal(await page.locator(".subscription-card").count(), 2, "the page stays up");

  // Access ended altogether (answered here by the routes, so the live stream cannot end the page
  // first): the preview's 403 re-reads the list, whose 403 ends the page.
  await setUser(OWNER_IDS[owner], { isAdmin: true });
  await page.locator("#subscriptions-refresh").click();
  await page.locator(".subscription-make-default:not([aria-busy])").waitFor();
  const gone = { status: 403, json: { error: "Activity is unavailable. Open a new dashboard link from your chat with the agent." } };
  answers[PREVIEW] = gone;
  answers[LIST] = gone;
  await page.locator(".subscription-make-default").click();
  await page.locator("#subscriptions-notice.ended").waitFor();
  assert.equal(await page.locator(".subscription-card").count(), 0);
  assert.equal(questions.length, 1, "nothing asked once access ended");
  assert.equal(posts.length, 1);
  assert.deepEqual(errors, []);
  await context.close();
});

test("Make default is busy exactly while the change and its own list read run: it clears when that read answers late and when it fails", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: switchableSource(), options: { readSubscriptions: subscriptions } });
  const browser = await launchBrowser(t);
  const owner: Owner = "slack";
  await setUser(OWNER_IDS[owner], { isAdmin: true });
  const { context, page, errors, home } = await signedIn(browser, f, owner);
  // The list reads, held on demand by one route kept for the whole test (see steadyRoutes).
  let hold = false;
  const held: any[] = [];
  await page.route("**/api/subscriptions", (route: any) => { if (hold) held.push(route); else return route.continue(); });
  const nextHeld = async () => {
    for (const started = Date.now(); !held.length; await new Promise(resolve => setTimeout(resolve, 10))) {
      assert.ok(Date.now() - started < 10_000, "the change reads the list again");
    }
    hold = false;
    return held.shift();
  };
  await page.goto(`${home}/subscriptions`);
  const notice = page.locator(".subscriptions-default-notice");
  const refresh = page.locator("#subscriptions-refresh");

  // The change's list read answers late: Make default stays busy until it does, then the new
  // default shows and the other license's Make default is not busy.
  const first = page.locator(".subscription-make-default");
  await first.waitFor();
  const [engine, name] = [await first.getAttribute("data-engine"), await first.getAttribute("data-license-name")];
  hold = true;
  await first.click();
  const late = await nextHeld();
  await page.waitForFunction((expected: string) => globalThis.document.querySelector(".subscriptions-default-notice")!.textContent!.startsWith(expected), `${name} is now the default license.`);
  const clicked = page.locator(`.subscription-make-default[data-engine="${engine}"]`);
  assert.equal(await clicked.getAttribute("aria-busy"), "true", "busy while its list read runs");
  assert.equal(await clicked.isDisabled(), true);
  assert.equal(await refresh.textContent(), "Refreshing…");
  await late.continue();
  await page.locator(`[data-license="${engine}"] .subscription-default-badge`).waitFor();
  const other = page.locator(".subscription-make-default:not([aria-busy])");
  await other.waitFor();
  assert.notEqual(await other.getAttribute("data-engine"), engine);
  assert.equal(await page.locator(".subscription-make-default[aria-busy], .subscription-make-default:disabled").count(), 0);
  assert.equal(await refresh.textContent(), "Refresh");

  // The change's list read fails: the change itself went through, the page says it could not
  // refresh, and the Make default shown from the previous list is usable again at once.
  const [otherEngine, otherName] = [await other.getAttribute("data-engine"), await other.getAttribute("data-license-name")];
  hold = true;
  await other.click();
  const failing = await nextHeld();
  await page.waitForFunction((expected: string) => globalThis.document.querySelector(".subscriptions-default-notice")!.textContent!.startsWith(expected), `${otherName} is now the default license.`);
  await failing.fulfill({ status: 503, json: { error: "Activity is unavailable. Open a new dashboard link from your chat with the agent." } });
  await page.waitForFunction(() => globalThis.document.querySelector("#subscriptions-notice")!.textContent === "Couldn’t refresh. Showing previous usage; limits may have changed.");
  const stale = page.locator(`.subscription-make-default[data-engine="${otherEngine}"]:not([aria-busy])`);
  await stale.waitFor();
  assert.equal(await stale.isEnabled(), true, "usable again once its read failed");
  assert.equal(await refresh.isEnabled(), true);
  assert.match(await notice.textContent(), new RegExp(`^${otherName} is now the default license\\.`));
  // Refresh shows where the default went.
  await refresh.click();
  await page.locator(`[data-license="${otherEngine}"] .subscription-default-badge`).waitFor();
  await page.locator(`.subscription-make-default[data-engine="${engine}"]:not([aria-busy])`).waitFor();
  assert.equal(await page.locator("#subscriptions-notice").textContent(), "");
  assert.deepEqual(errors, []);
  await context.close();
});

test("a new release reaches a new tab on the same server while the open tab keeps its revision and offers a reload; without the page the legacy page serves", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const source = switchableSource();
  const f = await activityApp(t, { source, options: { readSubscriptions: subscriptions } });
  const server = f.base;
  const first = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  const old = await signedIn(browser, f, "slack");
  await old.page.goto(`${old.home}/subscriptions`);
  await old.page.locator(".subscription-card").nth(1).waitFor();
  await old.page.locator("#connection.live").waitFor();
  assert.equal(await old.page.locator(".subscriptions-copy").first().textContent(), COPY);
  await old.page.evaluate(() => { (globalThis as any).__loaded = "first"; });

  // A dashboard-only release: the served revision changes on the running server.
  source.changed();
  const second = f.store.current()!.revision;
  assert.notEqual(second, first);
  assert.equal(f.base, server, "the same server, never restarted");

  // The open tab learns it from its stream and offers a reload, without reloading by itself.
  await old.page.locator("#cg-reload-notice").waitFor();
  assert.equal(await old.page.evaluate(() => (globalThis as any).__loaded), "first");
  assert.equal(await old.page.locator(".subscriptions-copy").first().textContent(), COPY, "the open tab keeps its own revision");
  // It still loads its own, retained revision from the server: a module it has not loaded yet is
  // requested under that revision, and the view's file, fetched past every cache, is the first
  // release's.
  const requested: string[] = [];
  old.page.on("request", (request: any) => requested.push(new URL(request.url()).pathname));
  await old.page.evaluate(async (rev: string) => { await import(`/ui/${rev}/contracts/subscriptions.js`); }, first);
  assert.ok(requested.includes(`/ui/${first}/contracts/subscriptions.js`), `the retained revision is asked for: ${requested.join(", ")}`);
  const retained = await old.page.evaluate(async (rev: string) => {
    const answer = await fetch(`/ui/${rev}/views/subscriptions.js`, { cache: "no-store" });
    return { status: answer.status, text: await answer.text() };
  }, first);
  assert.equal(retained.status, 200, "the server still serves the retained revision");
  assert.ok(retained.text.includes(COPY) && !retained.text.includes(CHANGED_COPY), "the retained revision is the first release's");
  // Dismissed, the notice comes back on the tab's next API call (the answer names the new release).
  await old.page.locator("#cg-reload-notice .cg-release-dismiss").click();
  assert.equal(await old.page.locator("#cg-reload-notice").count(), 0);
  await Promise.all([
    old.page.waitForResponse((r: any) => r.url().endsWith("/api/subscriptions") && r.headers()["x-cg-ui"] === second),
    old.page.locator("#subscriptions-refresh").click(),
  ]);
  await old.page.locator("#cg-reload-notice").waitFor();
  assert.equal(await old.page.evaluate(() => (globalThis as any).__loaded), "first");

  // A new tab gets the new revision, and shows the change.
  const fresh = await signedIn(browser, f, "slack");
  fresh.scripts.length = 0;
  await fresh.page.goto(`${fresh.home}/subscriptions`);
  await fresh.page.locator(".subscription-card").nth(1).waitFor();
  assert.equal(await fresh.page.locator(".subscriptions-copy").first().textContent(), CHANGED_COPY);
  assert.ok(fresh.scripts.includes(`/ui/${second}/activity/pages/subscriptions.js`), fresh.scripts.join(", "));
  assert.equal((await bootOf(fresh.page)).ui, second);
  assert.deepEqual(await fresh.csp.violations(), []);
  assert.deepEqual([...old.errors, ...fresh.errors], []);

  // A rollback to a release without the page: the legacy page serves the view again.
  source.withoutPage();
  assert.equal(f.store.current()!.manifest.activity.pages.some(page => page.view === "subscriptions"), false);
  const legacy = await fresh.page.goto(`${fresh.home}/subscriptions`);
  assert.match(legacy.headers()["content-security-policy"], /'nonce-/, "the legacy page");
  await fresh.page.locator("#subscriptions-cards .subscription-card").nth(1).waitFor();
  assert.deepEqual(await fresh.page.locator(".page-nav a").allTextContents(), NAV);
  for (const tab of [old, fresh]) await tab.context.close();
});

test("the chrome's theme switch saves the choice and paints the window colors; an ended session stops the page with words for every chat system", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  const f = await activityApp(t, { source: switchableSource(), options: { readSubscriptions: subscriptions } });
  const browser = await launchBrowser(t);
  for (const owner of ["teams", "gchat"] as Owner[]) {
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`${home}/subscriptions`);
    await page.locator(".subscription-card").nth(1).waitFor();
    const colors = () => page.locator('meta[name="theme-color"]').evaluateAll((nodes: any[]) => nodes.map(node => node.content));
    const [saved] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/theme") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Switch to light theme" }).click(),
    ]);
    assert.equal(saved.status(), 200);
    assert.deepEqual(await saved.json(), { theme: "light" });
    assert.equal(await page.locator("#theme-toggle").getAttribute("data-theme"), "light");
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.dataset.theme), "light");
    assert.deepEqual(await colors(), ["#f6f7f4", "#f6f7f4"]);
    await page.reload();
    await page.locator(".subscription-card").nth(1).waitFor();
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.dataset.theme), "light", `${owner}: the choice is remembered`);
    // Back to what the system shows: the override is cleared.
    await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/theme") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Switch to dark theme" }).click(),
    ]);
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.dataset.theme ?? null), null);

    // Access ends: the stream (or the page's next call) says so; the page stops and says how to get
    // back in.
    await setUser(OWNER_IDS[owner], { approved: false });
    await page.waitForFunction(() => globalThis.document.getElementById("subscriptions-notice")!.textContent!.startsWith("Your session has ended"));
    assert.equal(await page.locator("#subscriptions-notice").textContent(),
      "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.");
    assert.equal(await page.locator("#connection-text").textContent(), "Session ended");
    assert.equal(await page.locator(".subscription-card").count(), 0, "nothing of the ended session stays on screen");
    assert.equal(await page.locator("#subscriptions-refresh").isDisabled(), true);
    assert.deepEqual(await csp.violations(), []);
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("the Make default question states the count, and with none moving it does not say threads move", async () => {
  const { makeDefaultQuestion } = await import("../ui/views/subscriptions.ts");
  assert.match(makeDefaultQuestion("Codex", 3), /^Make "Codex" the default license\?\n\nEvery channel and thread without a license of its own moves to it\. 3 existing threads that follow the default start a fresh session/);
  assert.match(makeDefaultQuestion("Codex", 1), /1 existing thread that follows the default starts a fresh session on it with its next message/);
  const none = makeDefaultQuestion("Codex", 0);
  assert.match(none, /Every channel without a license of its own follows it\. No existing thread moves; new threads that follow the default start on it\./);
  assert.doesNotMatch(none, /thread without a license of its own moves/);
  assert.match(makeDefaultQuestion("Codex", null), /Existing threads that are not pinned start a fresh session on it/);
});
