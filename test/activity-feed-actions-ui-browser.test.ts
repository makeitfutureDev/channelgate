// The Activity feed's actions from the versioned dashboard release (ui/activity/feed/pins, comments,
// completion, dialogs, paging), mounted with the feed table on an in-memory harness page (there is
// no page entry yet), in a real Chromium under the release's exact policy, for a Slack person with
// a linked Microsoft Teams account, a Teams-only and a Google-Chat-only person, each signed in
// through the real link exchange, over the real routes and stores (the Slack index included):
//   - a thread and a conversation are pinned and unpinned, a comment is saved, a thread is hidden
//     and shown, delayed and resumed, marked done and reopened, each stored on the server;
//   - a conversation card's Close all names the server's count and closes exactly those threads;
//   - Mark All Done says what completion leaves on the person's own chat systems (✅ only where a
//     chat system declares a reaction mark: the Teams-only person sees no ✅ claim) and closes every
//     open thread the person started;
//   - Load more widens the window; Load older threads finds older Slack threads for the Slack person
//     and has nothing to load for a person without a Slack account;
//   - another person's thread never appears, and nothing violates the page's policy;
//   - a held change stays shown over a snapshot, a refused one (500, or 409 still running) is put
//     back and said, a comment being typed survives a save in flight, a failed save and a snapshot
//     that redraws its field, and history the server could not read is said.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string): Promise<Record<string, any>> => import(name);
const { getDb } = await load("../src/db/index.js");
const { getUser, saveChannelMeta, getChannelEntry, upsertChannelEntry } = await load("../src/config/store.js");
const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { indexSlackThread } = await load("../src/gateway/slack-threads.js");
const { saveSession } = await load("../src/gateway/sessions.js");
// The Slack person's threads come from the real Slack index (the fixture's default lists none).
const { activityThreadSnapshot } = await load("../src/slack/home-threads.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";

const SLACK_A = "CACTA1", SLACK_B = "CACTB1", SLACK_C = "CACTC1";
const TEAMS_A = "teams:19:acts-a@thread.tacv2", TEAMS_B = "teams:19:acts-b@thread.tacv2", TEAMS_C = "teams:19:acts-c@thread.tacv2";
const SPACE_A = "gchat:spaces/ACTSA", SPACE_B = "gchat:spaces/ACTSB", SPACE_C = "gchat:spaces/ACTSC";
const STRANGER = { slack: "U_STRANGER", teams: "29:stranger", gchat: "stranger@example.com" };

// Each person's two conversations (Alpha, Bravo and Charlie in the first; Delta and Echo in the
// second, which Close all closes) and the third one Load more needs.
const SPEC: Record<Owner, { prefix: string; primary: string; second: string; bulk: string }> = {
  slack: { prefix: "S", primary: SLACK_A, second: SLACK_B, bulk: SLACK_C },
  teams: { prefix: "T", primary: TEAMS_A, second: TEAMS_B, bulk: TEAMS_C },
  gchat: { prefix: "G", primary: SPACE_A, second: SPACE_B, bulk: SPACE_C },
};
// What completion leaves on the person's chat systems, from their declared facts.
const MARK_COPY: Record<Owner, string> = {
  slack: "Slack threads get ✅ on their main messages; Microsoft Teams completion is saved in Activity.",
  teams: "Microsoft Teams completion is saved in Activity.",
  gchat: "Google Chat completion is saved in Activity.",
};

// The harness page: the Activity chrome and the feed with every action part. Test-only: part of the
// in-memory release the test serves, never of the shipped one.
const HARNESS = `import { activitySurface } from "../../kit/page.js";
import { mountChrome } from "../chrome.js";
import { mountFeedTable } from "../feed/table.js";
import { completionPart, rowChanges } from "../feed/completion.js";
import { pinsPart } from "../feed/pins.js";
import { commentsPart } from "../feed/comments.js";
import { pagingPart } from "../feed/paging.js";
const surface = activitySurface();
const chrome = mountChrome(document.getElementById("cg-app"), surface, { connection: false });
const root = document.createElement("div");
root.id = "activity-view";
chrome.main.append(root);
const changes = rowChanges();
const feed = mountFeedTable(root, { api: surface.api, feed: surface.boot.feed, onEnded: () => chrome.end(), parts: [
  completionPart(changes, { platforms: surface.boot.platforms }), pinsPart(changes),
  commentsPart({ max: surface.boot.feed.columns.commentMax }), pagingPart(),
] });
chrome.onEnd(() => feed.end());
globalThis.__feed = feed;
`;
const harnessSource = () => overlaySource({
  files: { "activity/pages/feed-actions-harness.js": HARNESS },
  activity: [{ view: "feed-actions-harness", label: "Feed actions harness", order: 91, paths: ["feed-actions-harness"], entry: "activity/pages/feed-actions-harness.js",
    styles: ["kit/kit.css", "activity/chrome.css", "activity/feed/table.css", "activity/feed/dialogs.css"] }],
});

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "sessions", "followup_done", "platform_thread_messages", "platform_thread_participants", "platform_threads",
    "slack_thread_participants", "slack_threads", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

// The Slack client: the threads' roots (who started each), membership and reactions.
function slackClient() {
  const roots = new Map<string, Record<string, string>>();
  const client = {
    auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    conversations: {
      members: async () => ({ members: [OWNERS.slack] }),
      replies: async ({ channel, ts }: { channel: string; ts: string }) => ({ messages: [roots.get(`${channel}:${ts}`)].filter(Boolean) }),
    },
    reactions: {
      add: async () => ({ ok: true }), remove: async () => ({ ok: true }),
      get: async ({ channel, timestamp }: { channel: string; timestamp: string }) => ({ message: roots.get(`${channel}:${timestamp}`) ?? {} }),
    },
    chat: { getPermalink: async ({ channel, message_ts }: { channel: string; message_ts: string }) => ({ permalink: `https://example.slack.com/archives/${channel}/p${message_ts.replace(".", "")}` }) },
  };
  return { client, roots };
}

let slackTs = 200_000;
// A conversation per id, and a thread in it started by `userId` (indexed as the Slack index or the
// other chat systems' thread records do it).
async function conversations(names: Record<string, string>) {
  for (const [id, name] of Object.entries(names)) {
    await upsertChannelEntry(id, { name, type: "channel" });
    await saveChannelMeta((await getChannelEntry(id)).slug, { access: "approved" });
  }
}
async function thread(roots: Map<string, Record<string, string>>, channelId: string, userId: string, title: string, at = Date.now()) {
  const slug = (await getChannelEntry(channelId)).slug;
  if (/^C/.test(channelId)) {
    const root = { ts: `${slackTs++}.000001`, user: userId, text: title };
    roots.set(`${channelId}:${root.ts}`, root);
    assert.ok(indexSlackThread({ channelId, slug, root, agentEngaged: true }));
    return;
  }
  const key = channelId.startsWith("gchat:") ? `${channelId.slice(6)}/threads/${slackTs++}` : String(1_700_000_000_000 + slackTs++);
  assert.ok(recordPlatformThreadRequest({ channelId, slug, threadKey: key, messageId: key, userId, title, opened: true, threaded: true, at }));
}

async function fixtures(roots: Map<string, Record<string, string>>) {
  await conversations({ [SLACK_A]: "actions", [SLACK_B]: "second", [TEAMS_A]: "Desk A", [TEAMS_B]: "Desk B", [SPACE_A]: "plans", [SPACE_B]: "reviews" });
  const owners: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { prefix, primary, second } = SPEC[owner];
    for (const name of ["Alpha", "Bravo", "Charlie"]) await thread(roots, primary, owners[owner], `${prefix} ${name}`);
    for (const name of ["Delta", "Echo"]) await thread(roots, second, owners[owner], `${prefix} ${name}`);
    // Another person's thread in the same conversation.
    await thread(roots, primary, STRANGER[owner], `X stranger ${prefix}`);
  }
  // The Slack person's linked Teams account started one too.
  await thread(roots, TEAMS_A, OWNERS.linked, "L Foxtrot");
}

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  let harness = false;
  page.on("response", (answer: any) => { if (harness && answer.status() >= 400 && !new URL(answer.url()).pathname.startsWith("/fonts/")) errors.push(`${answer.status()} ${new URL(answer.url()).pathname}`); });
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const home = page.url();
  harness = true;
  const response = await page.goto(`${home}/feed-actions-harness`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()["content-security-policy"], /script-src [^;]*\/ui\/[0-9a-f]{64}\/;/, `${owner}: the release's policy`);
  await page.waitForFunction(() => /conversation/.test(globalThis.document.getElementById("result-count")?.textContent ?? "") && globalThis.document.getElementById("summary")?.textContent !== "Loading activity…");
  return { ctx, page, errors, csp };
}

const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
async function serverRows(f: any, owner: Owner) {
  const response = await f.get(await f.signIn(owner), "/api/threads");
  assert.equal(response.status, 200);
  return (await response.json()).rows as any[];
}
const titles = (page: any) => page.$$eval("#threads .thread-title, #pinned-threads .thread-title", (nodes: Element[]) => nodes.map(node => node.textContent).sort());
const filter = (page: any, id: string) => page.locator(`#filters button[data-filter="${id}"]`).click();
const button = (page: any, name: string) => page.getByRole("button", { name, exact: true });
const posted = (page: any, path: string) => page.waitForResponse((r: any) => r.url().endsWith(path) && r.request().method() === "POST");
// Clicks and waits for the route's answer, which must be a 200.
async function act(page: any, path: string, click: () => Promise<unknown>) {
  const [answer] = await Promise.all([posted(page, path), click()]);
  assert.equal(answer.status(), 200, `${path} answers 200`);
  return answer;
}
const shows = (page: any, title: string) => page.locator("#threads .thread-title, #pinned-threads .thread-title", { hasText: title }).first().waitFor();
const gone = (page: any, title: string) => page.waitForFunction((wanted: string) =>
  ![...globalThis.document.querySelectorAll("#threads .thread-title, #pinned-threads .thread-title")].some(node => node.textContent === wanted), title);

test("pins, comments, hide, later, done, Close all and Mark All Done work for every owner, over the real routes", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  const { client, roots } = slackClient();
  await fixtures(roots);
  const f = await activityApp(t, { source: harnessSource(), options: { getClient: () => client, snapshot: activityThreadSnapshot } });
  const browser = await launchBrowser(t);
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { prefix, second } = SPEC[owner];
    const name = (word: string) => `${prefix} ${word}`;
    const before = await serverRows(f, owner);
    const own = before.filter(row => !row.title.startsWith("X "));
    assert.deepEqual(before.map(row => row.title).filter(title => title.startsWith("X ")), [], `${owner}: another person's thread is not theirs`);
    const keyOf = (title: string) => { const row = before.find(item => item.title === title); return JSON.stringify([row.channelId, row.threadTs]); };
    const secondName = before.find(row => row.channelId === second).channelName;
    const { ctx, page, errors, csp } = await signedIn(browser, f, owner);
    assert.deepEqual(await titles(page), own.map(row => row.title).sort(), `${owner}: their own threads`);

    // A thread: pinned (it leads in the Pinned section), then unpinned.
    await act(page, "/api/pin", () => button(page, `Pin: ${name("Alpha")}`).click());
    await page.locator("#pinned-threads .thread-title", { hasText: name("Alpha") }).waitFor();
    assert.deepEqual((await getUser(OWNER_IDS[owner])).activityPinnedThreads, [keyOf(name("Alpha"))]);
    assert.equal(await button(page, `Unpin: ${name("Alpha")}`).getAttribute("aria-pressed"), "true");
    await act(page, "/api/pin", () => button(page, `Unpin: ${name("Alpha")}`).click());
    await page.locator("#pinned-section").waitFor({ state: "hidden" });
    assert.deepEqual((await getUser(OWNER_IDS[owner])).activityPinnedThreads, []);

    // A conversation: pinned beside its name (its threads join the Pinned section), then unpinned.
    await act(page, "/api/channel-pin", () => page.locator("#threads tr", { hasText: name("Delta") }).getByRole("button", { name: `Pin channel: ${secondName}`, exact: true }).click());
    await page.locator("#pinned-threads .thread-title", { hasText: name("Echo") }).waitFor();
    assert.deepEqual((await getUser(OWNER_IDS[owner])).activityPinnedChannels, [second]);
    // Its threads show as its card, so its compact card stays hidden until the rows are by status.
    assert.equal(await page.locator("#pinned-channels").isHidden(), true);
    await act(page, "/api/group-by", () => page.locator("#group-by").selectOption("status"));
    const card = page.locator(`#pinned-channels .pinned-channel[data-channel-id="${second}"]`);
    await card.waitFor();
    assert.equal(await card.locator(".pinned-channel-count").textContent(), "2 visible");
    await act(page, "/api/group-by", () => page.locator("#group-by").selectOption("channel"));
    await page.locator("#pinned-channels").waitFor({ state: "hidden" });
    await act(page, "/api/channel-pin", () => page.locator("#pinned-threads tr", { hasText: name("Delta") }).getByRole("button", { name: `Unpin channel: ${secondName}`, exact: true }).click());
    await page.locator("#pinned-section").waitFor({ state: "hidden" });
    assert.deepEqual((await getUser(OWNER_IDS[owner])).activityPinnedChannels, []);

    // A comment: Enter saves it (spaces collapsed), it is the person's own, and search finds it.
    const field = page.getByRole("textbox", { name: `Comment on: ${name("Bravo")}` });
    await field.fill("  needs   review ");
    const [commented] = await Promise.all([posted(page, "/api/comment"), field.press("Enter")]);
    assert.equal(commented.status(), 200);
    assert.deepEqual(commented.request().postDataJSON().comment, "needs review");
    await page.waitForFunction(() => !globalThis.document.querySelector(".comment-input[data-state]"));
    assert.equal(await field.inputValue(), "needs review");
    assert.equal((await getUser(OWNER_IDS[owner])).activityComments[keyOf(name("Bravo"))], "needs review");
    await page.locator("#search").fill("NEEDS REVIEW");
    await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads .thread-title").length === 1);
    assert.deepEqual(await titles(page), [name("Bravo")]);
    await page.locator("#search").fill("");
    // Escape puts the saved comment back.
    await field.fill("draft");
    await field.press("Escape");
    assert.equal(await field.inputValue(), "needs review");

    // Hide, then Show from Hidden.
    await act(page, "/api/hide", () => button(page, `Hide: ${name("Bravo")}`).click());
    await gone(page, name("Bravo"));
    await filter(page, "hidden");
    await act(page, "/api/hide", () => button(page, `Show: ${name("Bravo")}`).click());
    await gone(page, name("Bravo"));
    await filter(page, "active");
    await shows(page, name("Bravo"));

    // Later, then Resume from Later.
    await act(page, "/api/later", () => button(page, `Delay for later: ${name("Charlie")}`).click());
    await gone(page, name("Charlie"));
    await filter(page, "later");
    await act(page, "/api/later", () => button(page, `Resume: ${name("Charlie")}`).click());
    await gone(page, name("Charlie"));
    await filter(page, "active");
    await shows(page, name("Charlie"));

    // Done, then Reopen from Completed.
    await act(page, "/api/completion", () => button(page, `Mark done: ${name("Alpha")}`).click());
    await gone(page, name("Alpha"));
    assert.equal((await serverRows(f, owner)).find(row => row.title === name("Alpha")).status, "done");
    await filter(page, "done");
    await act(page, "/api/completion", () => button(page, `Reopen: ${name("Alpha")}`).click());
    await gone(page, name("Alpha"));
    await filter(page, "active");
    await shows(page, name("Alpha"));
    assert.notEqual((await serverRows(f, owner)).find(row => row.title === name("Alpha")).status, "done");

    // Close all on the second conversation's card: the server's count, then exactly those threads.
    const [counted] = await Promise.all([posted(page, "/api/completion-channel"), button(page, `Close all threads in ${secondName}`).click()]);
    assert.deepEqual(await counted.json(), { count: 2 });
    await page.locator("#channel-done-dialog[open]").waitFor();
    await page.locator("#channel-done-title", { hasText: `Close 2 threads in ${secondName}?` }).waitFor();
    await act(page, "/api/completion-channel", () => page.locator("#channel-done-confirm").click());
    await page.locator("#channel-done-dialog").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#notice").textContent(), `Closed 2 threads in ${secondName}. 0 skipped. 0 failed.`);
    await gone(page, name("Delta"));
    await gone(page, name("Echo"));
    const closed = (await serverRows(f, owner)).filter(row => row.channelId === second);
    assert.deepEqual(closed.map(row => [row.status, row.dismissed]), [["done", true], ["done", true]]);

    // Mark All Done: the words follow the person's chat systems, then every open thread closes.
    await page.locator("#mark-all-done").click();
    await page.locator("#all-done-dialog[open]").waitFor();
    const description = await page.locator("#all-done-description").textContent();
    assert.ok(description.includes(MARK_COPY[owner]), `${owner}: ${description}`);
    if (owner !== "slack") assert.ok(!(await page.locator("#all-done-dialog").textContent()).includes("✅"), `${owner}: no ✅ claim`);
    const open = (await serverRows(f, owner)).filter(row => !(row.status === "done" && row.dismissed));
    const result = await (await act(page, "/api/completion-all", () => page.locator("#all-done-confirm").click())).json();
    assert.equal(result.marked, open.length, `${owner}: every open thread`);
    await page.locator("#all-done-dialog").waitFor({ state: "hidden" });
    // (The other chat systems' already closed threads count as skipped.)
    assert.equal(await page.locator("#notice").textContent(), `Marked ${open.length} threads done. ${result.skipped} skipped. 0 failed.`);
    await page.locator("#empty-title", { hasText: "You’re all caught up" }).waitFor();
    assert.ok((await serverRows(f, owner)).every(row => row.status === "done" && row.dismissed), `${owner}: every thread is done`);

    // Another person's thread never showed, in any filter.
    for (const id of ["active", "done", "open", "hidden", "later"]) {
      await filter(page, id);
      assert.ok((await titles(page)).every((title: string) => !title.startsWith("X ")), `${owner}: ${id}`);
    }
    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], owner);
    assert.deepEqual(errors, [], owner);
    await ctx.close();
  }
});

test("Load more widens the window and Load older threads finds older Slack threads, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  const { client, roots } = slackClient();
  await fixtures(roots);
  await conversations({ [SLACK_C]: "bulk", [TEAMS_C]: "Desk C", [SPACE_C]: "bulk space" });
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    for (let index = 0; index < 101; index++) await thread(roots, SPEC[owner].bulk, OWNER_IDS[owner], `${SPEC[owner].prefix} bulk ${index}`, Date.now() - 60_000 - index * 1000);
  }
  // An older Slack thread the gateway took part in, not yet in the index: history finds it.
  const archived = "90.000001";
  roots.set(`${SLACK_A}:${archived}`, { ts: archived, user: OWNERS.slack, text: "S Archived plan" });
  await saveSession((await getChannelEntry(SLACK_A)).slug, archived, "session-archived");
  const f = await activityApp(t, { source: harnessSource(), options: { getClient: () => client, snapshot: activityThreadSnapshot } });
  const browser = await launchBrowser(t);
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { ctx, page, errors, csp } = await signedIn(browser, f, owner);
    const count = () => page.locator("#result-count").textContent();
    const first = await count();
    // Load more: the window of the open threads widens to all of them.
    assert.equal(await page.locator("#load-more").isVisible(), true, `${owner}: more than the window`);
    const [more] = await Promise.all([posted(page, "/api/threads/more"), page.locator("#load-more").click()]);
    assert.equal(more.status(), 200);
    assert.deepEqual(more.request().postDataJSON(), { group: "open" });
    const all = (await more.json()).counts.active;
    await page.waitForFunction((wanted: string) => globalThis.document.getElementById("result-count")!.textContent === wanted, `${all} conversations`);
    assert.notEqual(first, `${all} conversations`, `${owner}: more rows than before`);
    await page.locator("#load-more").waitFor({ state: "hidden" });
    assert.ok((await titles(page)).every((title: string) => !title.startsWith("X ")), `${owner}: no other person's thread`);

    // Older history: the Slack person's older thread appears; without a Slack account there is none.
    const [history] = await Promise.all([posted(page, "/api/history"), page.locator("#load-history").click()]);
    assert.equal(history.status(), 200);
    const answer = (await history.json()).history;
    assert.deepEqual(answer, owner === "slack" ? { scanned: 1, moreHistory: false, unavailable: false } : { scanned: 0, moreHistory: false, unavailable: false }, owner);
    await page.locator("#load-history", { hasText: "History loaded" }).waitFor();
    assert.equal(await page.locator("#load-history").isDisabled(), true);
    assert.equal(await page.locator("#notice").textContent(), "All available tracked history has been loaded.");
    if (owner === "slack") await shows(page, "S Archived plan");
    else assert.ok(!(await titles(page)).includes("S Archived plan"), `${owner}: not theirs`);

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(errors, [], owner);
    await ctx.close();
  }
});

// A route held until the test releases it, then answered with `status` and `body`. Once released
// it lets the next requests through, and stays installed (see steadyRoutes in ui-browser-fixture.ts:
// a route is never removed while the page runs).
async function hold(page: any, path: string, status: number, body: unknown) {
  let release!: () => void, released = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const matches = (url: URL) => url.pathname.endsWith(path);
  const seen = new Promise<void>(resolve => {
    void page.route(matches, async (route: any) => {
      if (released) return route.fallback();
      resolve();
      await gate;
      await route.fulfill({ status, contentType: "application/json; charset=utf-8", body: JSON.stringify(body) });
    });
  });
  return { seen, release: async () => { release(); await page.waitForResponse((r: any) => r.url().endsWith(path)); released = true; } };
}
// A snapshot from the server, accepted by the feed (a re-render of every row).
const snapshot = (page: any) => page.evaluate(() => (globalThis as any).__feed.refresh());
// A snapshot in which one row's comment was changed elsewhere (another tab), so its field is redrawn.
// (The patch leaves a field whose own attributes did not change alone; this one's title changes.)
const changedElsewhere = (page: any, title: string, comment: string) => page.evaluate(async ({ title, comment }: { title: string; comment: string }) => {
  const feed = (globalThis as any).__feed;
  const data = await feed.api.get("/api/threads");
  for (const row of data.rows) if (row.title === title) row.comment = comment;
  if (!feed.accept(data)) throw new Error("not accepted");
}, { title, comment });

test("refused, still-running and failed changes are put back and said, and a field being typed in is never overwritten", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const { client, roots } = slackClient();
  await fixtures(roots);
  const f = await activityApp(t, { source: harnessSource(), options: { getClient: () => client, snapshot: activityThreadSnapshot } });
  const browser = await launchBrowser(t);
  const { ctx, page, errors, csp } = await signedIn(browser, f, "teams");
  const notice = () => page.locator("#notice").textContent();

  // Hide, held: the row leaves at once and stays gone over a snapshot that still lists it; refused,
  // it comes back with the message.
  const hide = await hold(page, "/api/hide", 500, { error: "nope" });
  await button(page, "Hide: T Bravo").click();
  await hide.seen;
  await gone(page, "T Bravo");
  await snapshot(page);
  assert.ok(!(await titles(page)).includes("T Bravo"), "the pending change wins over the snapshot");
  await hide.release();
  await shows(page, "T Bravo");
  await page.waitForFunction(() => globalThis.document.getElementById("notice")?.textContent === "That change couldn’t be saved. Please try again.");
  assert.equal((await serverRows(f, "teams")).find(row => row.title === "T Bravo").hidden, false);

  // Done, refused because the conversation is still running.
  const done = await hold(page, "/api/completion", 409, { error: "still running" });
  await button(page, "Mark done: T Alpha").click();
  await done.seen;
  await gone(page, "T Alpha");
  await done.release();
  await shows(page, "T Alpha");
  assert.equal(await notice(), "This conversation is still running. Mark it done after it stops.");
  assert.equal(await button(page, "Mark done: T Alpha").isEnabled(), true);

  // A comment: while it saves, and after it failed, what the person types survives every re-render.
  const field = page.getByRole("textbox", { name: "Comment on: T Charlie" });
  const comment = await hold(page, "/api/comment", 500, { error: "nope" });
  await field.fill("first edit");
  await field.press("Enter");
  await comment.seen;
  assert.equal(await field.getAttribute("data-state"), "saving");
  await field.click();
  await field.press("End");
  await field.pressSequentially(" more");
  await changedElsewhere(page, "T Charlie", "from another tab");
  await page.locator('.comment-input[title="from another tab"]').waitFor();
  assert.equal(await field.inputValue(), "first edit more", "typing while it saves survives a re-render");
  await comment.release();
  await page.waitForFunction(() => globalThis.document.querySelector(".comment-input[data-state=error]"));
  assert.equal(await notice(), "That comment couldn’t be saved. Edit it to try again.");
  await field.pressSequentially(", fixed");
  await changedElsewhere(page, "T Charlie", "from a third tab");
  await page.locator('.comment-input[title="from a third tab"]').waitFor();
  assert.equal(await field.inputValue(), "first edit more, fixed", "typing after a failure survives a re-render");
  // Saved for real, it is the person's comment.
  await act(page, "/api/comment", () => field.press("Enter"));
  await page.waitForFunction(() => !globalThis.document.querySelector(".comment-input[data-state]"));
  assert.equal(await field.inputValue(), "first edit more, fixed");
  assert.equal(Object.values((await getUser(OWNERS.teams)).activityComments ?? {})[0], "first edit more, fixed");

  // Older history the server could not read: said, and the button stays available.
  await page.route((url: URL) => url.pathname.endsWith("/api/history"), (route: any) =>
    route.fulfill({ status: 200, contentType: "application/json; charset=utf-8", body: JSON.stringify({ history: { scanned: 0, moreHistory: true, unavailable: true } }) }));
  await page.locator("#load-history").click();
  await page.waitForFunction(() => globalThis.document.getElementById("notice")?.textContent === "Some older threads couldn’t be loaded. Please try again later.");
  // The page says the failure first and puts the button's label back right after: wait for both.
  await page.waitForFunction(() => globalThis.document.getElementById("load-history")?.textContent === "Load older threads", undefined, { timeout: 5000 }).catch(() => {});
  assert.equal(await page.locator("#load-history").textContent(), "Load older threads");
  assert.equal(await page.locator("#load-history").isEnabled(), true);

  // The only failed answers are the ones the test made.
  assert.deepEqual(errors.map(error => error.replace(/\/activity\/[^/]+/, "")), ["500 /api/hide", "409 /api/completion", "500 /api/comment"]);
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(csp.console, []);
  await ctx.close();
});
