// The Activity feed's table from the versioned dashboard release (ui/activity/feed/*), mounted on an
// in-memory harness page (there is no page entry yet), in a real Chromium under the release's exact
// policy, for a Slack person with a linked Microsoft Teams account, a Teams-only and a Google-Chat-
// only person, each signed in through the real link exchange, with rows on all three chat systems:
//   - filters and search show exactly the rows the server's statuses say;
//   - Group by and the group order are saved to the person's account (the server's validators
//     accept them) and come back on a reload;
//   - the Columns dialog moves and hides columns, a header drag moves one and an edge drag resizes
//     one, each saved; a touch screen keeps its own layout;
//   - a conversation with a link (Slack, Google Chat, a Teams channel whose team is known) links its
//     cell and its card heading to this session's /open-channel redirect, a Ctrl/⌘-click asks for
//     the browser where the chat system has an app (?browser=1), and one without a link is plain
//     text;
//   - no element says "Slack" except through the row's declared facts, and nothing violates the
//     page's policy.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string): Promise<Record<string, any>> => import(name);
const { getDb } = await load("../src/db/index.js");
const { getUser, saveChannelMeta, getChannelEntry, upsertChannelEntry } = await load("../src/config/store.js");
const { recordPlatformThreadMessage, recordPlatformThreadOutcome, recordPlatformThreadRequest, setPlatformThreadLater } = await load("../src/gateway/platform-threads.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };

const SLACK = "CFEED1";
const TEAMS_RAW = "19:feed-known@thread.tacv2", TEAMS_KNOWN = `teams:${TEAMS_RAW}`, TEAMS_PLAIN = "teams:19:feed-plain@thread.tacv2";
const SPACE = "gchat:spaces/FEEDA";
const TENANT = "tenant-feed", GROUP = "8f3c2a1e-4b5d-4c6e-9f70-1a2b3c4d5e70";

// The harness page: the Activity chrome and the feed table, on this session's API. Test-only: it is
// part of the in-memory release the test serves, never of the shipped one.
const HARNESS = `import { activitySurface } from "../../kit/page.js";
import { mountChrome } from "../chrome.js";
import { mountFeedTable } from "../feed/table.js";
const surface = activitySurface();
const chrome = mountChrome(document.getElementById("cg-app"), surface, { connection: false });
const root = document.createElement("div");
root.id = "activity-view";
chrome.main.append(root);
const feed = mountFeedTable(root, { api: surface.api, feed: surface.boot.feed, onEnded: () => chrome.end() });
chrome.onEnd(() => feed.end());
globalThis.__feed = feed;
`;
const harnessSource = () => overlaySource({
  files: { "activity/pages/feed-harness.js": HARNESS },
  activity: [{ view: "feed-harness", label: "Feed harness", order: 90, paths: ["feed-harness"], entry: "activity/pages/feed-harness.js",
    styles: ["kit/kit.css", "activity/chrome.css", "activity/feed/table.css"] }],
});

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

const now = Date.now();
// The last message a person sent the agent in one Slack thread; the others have none recorded.
const LAST_MESSAGE = "also roll back the <b>cache</b> change and tell me which tenants were affected before the nightly export runs again";
// The Slack person's own threads, one per status (the Slack index is the router's snapshot reader).
const SLACK_ROWS = [
  { thread_ts: "100.000001", title: "Deploy waits for approval", status: "waiting" },
  { thread_ts: "100.000002", title: "Migration running", status: "working", working_since_ms: now - 75_000, last_user_text: LAST_MESSAGE },
  { thread_ts: "100.000003", title: "Build broke", status: "error" },
  { thread_ts: "100.000004", title: "Quiet idea", status: "idle" },
  { thread_ts: "100.000005", title: "Someday cleanup", status: "later" },
  { thread_ts: "100.000006", title: "Shipped release", status: "done", dismissed_ms: now - 1000, done_ms: now - 1000 },
  { thread_ts: "100.000007", title: "Noise thread", status: "idle", hidden_ms: now - 1000 },
];
const slackSnapshot = async () => ({
  rows: SLACK_ROWS.map((row, index) => ({ channel_id: SLACK, channelName: "#feed", starter_id: OWNERS.slack, last_message_ms: now - index * 60_000, ...row })),
  total: SLACK_ROWS.length,
});

// Teams: a channel whose team and tenant a person's message named (it has a link), and one only the
// gateway posted in (no link). Google Chat: a space (always linked). Each person gets an idle, an
// error and a later thread.
async function fixtures() {
  await upsertChannelEntry(SLACK, { name: "feed", type: "channel" });
  await upsertChannelEntry(TEAMS_KNOWN, { name: "Finance desk", type: "channel" });
  await upsertChannelEntry(TEAMS_PLAIN, { name: "Ops room", type: "channel" });
  await upsertChannelEntry(SPACE, { name: "launch", type: "channel" });
  for (const id of [SLACK, TEAMS_KNOWN, TEAMS_PLAIN, SPACE]) await saveChannelMeta((await getChannelEntry(id)).slug, { access: "approved" });
  const slug = async (id: string) => (await getChannelEntry(id)).slug;
  const thread = async (channelId: string, key: string, userId: string, title: string, at: number) =>
    assert.ok(recordPlatformThreadRequest({ channelId, slug: await slug(channelId), threadKey: key, messageId: key, userId, title, opened: true, threaded: true, at }));
  for (const [index, owner] of [OWNERS.teams, OWNERS.linked].entries()) {
    const base = 1_700_000_000_000 + index * 10_000;
    await thread(TEAMS_KNOWN, `${base}`, owner, `Budget review ${index}`, now - 5_000);
    await thread(TEAMS_PLAIN, `${base + 1}`, owner, `Incident notes ${index}`, now - 6_000);
    await thread(TEAMS_PLAIN, `${base + 2}`, owner, `Old plan ${index}`, now - 7_000);
    assert.ok(recordPlatformThreadOutcome(TEAMS_PLAIN, `${base + 1}`, { status: "error" }));
    assert.ok(setPlatformThreadLater(TEAMS_PLAIN, `${base + 2}`, owner, true));
  }
  assert.ok(recordPlatformThreadMessage({ slug: await slug(TEAMS_KNOWN), threadKey: "1700000000500", message: {
    platform: "msteams", conversationId: TEAMS_KNOWN, rawConversationId: TEAMS_RAW, userId: OWNERS.teams, messageId: "1700000000500",
    threadKey: "1700000000500", kind: "channel", trigger: "message", text: "Forecast", raw: { tenantId: TENANT, teamId: GROUP, activity: { timestamp: new Date().toISOString() } } } }));
  await thread(SPACE, "spaces/FEEDA/threads/T1", OWNERS.gchat, "Launch plan", now - 5_000);
  await thread(SPACE, "spaces/FEEDA/threads/T2", OWNERS.gchat, "Copy review", now - 6_000);
  await thread(SPACE, "spaces/FEEDA/threads/T3", OWNERS.gchat, "Retro", now - 7_000);
  assert.ok(recordPlatformThreadOutcome(SPACE, "spaces/FEEDA/threads/T2", { status: "error" }));
  assert.ok(setPlatformThreadLater(SPACE, "spaces/FEEDA/threads/T3", OWNERS.gchat, true));
}

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner, context: Record<string, unknown> = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...context });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  // Only what the harness page itself does (the legacy home page the link lands on has its own).
  let harness = false;
  // (The harness app serves no fonts.)
  page.on("response", (answer: any) => { if (harness && answer.status() >= 400 && !new URL(answer.url()).pathname.startsWith("/fonts/")) errors.push(`${answer.status()} ${new URL(answer.url()).pathname}`); });
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const home = page.url();
  harness = true;
  const response = await page.goto(`${home}/feed-harness`);
  assert.equal(response.status(), 200);
  assert.match(response.headers()["content-security-policy"], /script-src [^;]*\/ui\/[0-9a-f]{64}\/;/, `${owner}: the release's policy`);
  await page.waitForFunction(() => /conversation/.test(globalThis.document.getElementById("result-count")?.textContent ?? "") && globalThis.document.getElementById("summary")?.textContent !== "Loading activity…");
  return { ctx, page, errors, csp, home, path: new URL(home).pathname };
}

// The server's own rows for the person (the truth the page must show).
async function serverRows(f: any, owner: Owner) {
  const session = await f.signIn(owner);
  const response = await f.get(session, "/api/threads");
  assert.equal(response.status, 200);
  return (await response.json()).rows as any[];
}
const shownBy: Record<string, (row: any) => boolean> = {
  active: row => !row.hidden && row.status !== "later" && !(row.status === "done" && row.dismissed),
  error: row => !row.hidden && row.status === "error",
  later: row => !row.hidden && row.status === "later",
  done: row => !row.hidden && row.status === "done",
  open: row => !row.hidden && row.status !== "done",
  hidden: row => Boolean(row.hidden),
};
const titles = (page: any) => page.$$eval("#threads .thread-title, #pinned-threads .thread-title", (nodes: Element[]) => nodes.map(node => node.textContent).sort());
const headings = (page: any) => page.$$eval("#threads tr[data-group]", (rows: HTMLElement[]) => rows.map(row => row.dataset.group));
const headers = (page: any) => page.$$eval("#table thead th:not([hidden])", (cells: HTMLElement[]) => cells.map(cell => cell.dataset.col));
const rowFor = (page: any, title: string) => page.locator("#threads tr", { has: page.locator(".thread-title", { hasText: title }) });

test("filters, search, Group by and the group order work and are saved for every owner, on rows from all three chat systems", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  await fixtures();
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const browser = await launchBrowser(t);
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const rows = await serverRows(f, owner);
    const platforms = new Set(rows.map(row => row.platform));
    assert.deepEqual([...platforms].sort(), { slack: ["msteams", "slack"], teams: ["msteams"], gchat: ["googlechat"] }[owner], `${owner}: the fixture's chat systems`);
    const { ctx, page, errors, csp } = await signedIn(browser, f, owner);

    // Filters: each tab shows exactly the rows the server's statuses put there, and counts them.
    for (const filter of ["active", "error", "later", "done", "open", "hidden"]) {
      await page.locator(`#filters button[data-filter="${filter}"]`).click();
      const expected = rows.filter(shownBy[filter]).map(row => row.title).sort();
      await page.waitForFunction((count: number) => globalThis.document.getElementById("result-count")!.textContent === `${count} ${count === 1 ? "conversation" : "conversations"}`, expected.length);
      assert.deepEqual(await titles(page), expected, `${owner}: the ${filter} filter`);
      assert.equal(await page.locator(`#filters button[data-filter="${filter}"]`).getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator(`#filters button[data-filter="${filter}"] span:not(.filter-dot)`).textContent(), String(expected.length), `${owner}: the ${filter} count`);
      if (!expected.length) assert.equal(await page.locator("#empty").isVisible(), true);
    }
    // A narrow screen picks the filter from a menu, with the same counts.
    await page.setViewportSize({ width: 640, height: 900 });
    await page.locator("#filter-select").selectOption("error");
    assert.equal(await page.locator('#filters button[data-filter="error"]').getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('#filter-select option[value="error"]').textContent(), `Error · ${rows.filter(shownBy.error).length}`);
    assert.deepEqual(await titles(page), rows.filter(shownBy.error).map(row => row.title).sort());
    await page.locator("#filter-select").selectOption("active");
    await page.setViewportSize({ width: 1440, height: 900 });

    // Search: by title, by conversation name (case aside), and nothing.
    const active = rows.filter(shownBy.active);
    const searched = (query: string) => active.filter(row => `${row.title} ${row.channelName} ${row.comment}`.toLowerCase().includes(query.toLowerCase())).map(row => row.title).sort();
    assert.ok(searched(active[0].title).length < active.length, `${owner}: a title narrows the list`);
    for (const query of [active[0].title, active[0].channelName.split(" ")[0].toUpperCase()]) {
      await page.locator("#search").fill(query);
      await page.waitForFunction((count: number) => globalThis.document.querySelectorAll("#threads .thread-title").length === count, searched(query).length);
      assert.deepEqual(await titles(page), searched(query), `${owner}: searching ${query}`);
    }
    await page.locator("#search").fill("zz no such conversation");
    await page.locator("#empty-title", { hasText: "No matching conversations" }).waitFor();
    assert.equal(await page.locator("#table").isHidden(), true);
    await page.locator("#search").fill("");
    await page.waitForFunction((count: number) => globalThis.document.querySelectorAll("#threads .thread-title").length === count, active.length);

    // Group by: conversation cards by default; Status is saved to the person's account.
    assert.equal(await page.locator("#group-by").inputValue(), "channel");
    assert.equal(await page.locator("#threads").getAttribute("data-cards"), "");
    const [grouped] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/group-by") && r.request().method() === "POST"),
      page.locator("#group-by").selectOption("status"),
    ]);
    assert.equal(grouped.status(), 200, `${owner}: the server accepts the grouping`);
    assert.equal((await getUser(OWNER_IDS[owner])).activityGroupBy, "status");
    const statusLabel: Record<string, string> = { error: "Error", waiting: "Waiting", working: "Working", idle: "Idle", later: "Later", done: "Done" };
    const groupsIn = (order: string[]) => order.filter(status => active.some(row => row.status === status))
      .map(status => `${statusLabel[status]} · ${active.filter(row => row.status === status).length}`);
    await page.waitForFunction(() => globalThis.document.getElementById("threads")!.dataset.groupBy === "status");
    assert.deepEqual(await headings(page), groupsIn(["error", "waiting", "working", "idle"]), `${owner}: the default group order`);

    // The group order dialog: Error moves below Waiting and Working, and is saved.
    await page.locator("#group-order").click();
    await page.locator("#order-dialog[open]").waitFor();
    assert.deepEqual(await page.locator("#order-list .order-label").allTextContents(), ["Error", "Waiting", "Working", "Idle"]);
    await page.getByRole("button", { name: "Move Error down" }).click();
    await page.getByRole("button", { name: "Move Error down" }).click();
    assert.deepEqual(await page.locator("#order-list .order-label").allTextContents(), ["Waiting", "Working", "Error", "Idle"]);
    assert.equal(await page.evaluate(() => (globalThis.document.activeElement as HTMLElement)?.getAttribute("aria-label")), "Move Error down", "the focus follows the moved group");
    const [ordered] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/group-order")),
      page.locator("#order-save").click(),
    ]);
    assert.equal(ordered.status(), 200, `${owner}: the server accepts the order`);
    await page.locator("#order-dialog").waitFor({ state: "hidden" });
    assert.deepEqual((await getUser(OWNER_IDS[owner])).activityGroupOrder, ["waiting", "working", "error", "idle"]);
    assert.deepEqual(await headings(page), groupsIn(["waiting", "working", "error", "idle"]));

    // Both come back from the server on a reload.
    await page.reload();
    await page.waitForFunction(() => globalThis.document.getElementById("threads")?.dataset.groupBy === "status" && globalThis.document.querySelectorAll("#threads tr").length > 0);
    assert.deepEqual(await headings(page), groupsIn(["waiting", "working", "error", "idle"]), `${owner}: kept`);
    // Completed can show no groups, kept in the page only.
    await page.locator('#filters button[data-filter="done"]').click();
    if (rows.some(shownBy.done)) {
      await page.locator("#group-by").selectOption("none");
      await page.waitForFunction(() => globalThis.document.getElementById("threads")!.dataset.groupBy === "none");
      assert.deepEqual(await headings(page), []);
      assert.equal((await getUser(OWNER_IDS[owner])).activityGroupBy, "status", "None is never saved");
    }

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], owner);
    assert.deepEqual(errors, [], owner);
    await ctx.close();
  }
});

test("columns move, hide and resize and are saved per device, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  await fixtures();
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const browser = await launchBrowser(t);
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { ctx, page, errors, csp } = await signedIn(browser, f, owner);
    const ids = ["conversation", "message", "comment", "channel", "status", "last", "actions"];
    assert.deepEqual(await headers(page), ids);
    const aligned = () => page.evaluate(() => {
      const ths = [...globalThis.document.querySelectorAll("#table thead th:not([hidden])")];
      const tds = [...globalThis.document.querySelectorAll("#threads tr:first-child td:not([hidden])")];
      return ths.length === tds.length && ths.every((th, index) => Math.abs(th.getBoundingClientRect().left - tds[index].getBoundingClientRect().left) < 1.5);
    });
    assert.equal(await aligned(), true, `${owner}: every header over its column`);

    // The Columns dialog: Status moves left of Channel, Comment is hidden, saved for computers.
    await page.locator("#columns-quick").click();
    await page.locator("#columns-dialog[open]").waitFor();
    assert.equal(await page.locator("#columns-device").textContent(), "This layout is for computers. Phones and tablets keep their own.");
    await page.getByRole("button", { name: "Move Status left" }).click();
    await page.getByRole("button", { name: "Hide the Comment column" }).click();
    assert.equal(await page.getByRole("button", { name: "Show the Comment column" }).textContent(), "Hidden");
    const [saved] = await Promise.all([page.waitForResponse((r: any) => r.url().endsWith("/api/columns")), page.locator("#columns-save").click()]);
    assert.equal(saved.status(), 200, `${owner}: the server accepts the layout`);
    assert.equal(saved.request().postDataJSON().device, "desktop");
    await page.locator("#columns-dialog").waitFor({ state: "hidden" });
    const order = ["conversation", "message", "comment", "status", "channel", "last", "actions"];
    assert.deepEqual((await getUser(OWNER_IDS[owner])).activityColumns, { order, widths: {}, hidden: ["comment"] });
    assert.deepEqual(await headers(page), order.filter(id => id !== "comment"));
    assert.equal(await page.locator("#threads tr:first-child td.comment-cell").isHidden(), true);
    assert.equal(await aligned(), true);

    // An edge drag resizes the Conversation column.
    const before = (await page.locator('#table th[data-col="conversation"]').boundingBox()).width;
    const handle = await page.locator('#table th[data-col="conversation"] .col-resize').boundingBox();
    const [resized] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/columns")),
      (async () => {
        await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
        await page.mouse.down();
        await page.mouse.move(handle.x + handle.width / 2 - 60, handle.y + handle.height / 2, { steps: 6 });
        await page.mouse.move(handle.x + handle.width / 2 - 120, handle.y + handle.height / 2, { steps: 6 });
        await page.mouse.up();
      })(),
    ]);
    assert.equal(resized.status(), 200);
    const after = (await page.locator('#table th[data-col="conversation"]').boundingBox()).width;
    assert.ok(Math.abs(before - 120 - after) < 3, `${owner}: resized from ${before} to ${after}`);
    assert.equal((await getUser(OWNER_IDS[owner])).activityColumns.widths.conversation, Math.round(after));
    assert.equal(await aligned(), true, "rows follow a resized header");

    // A header drag moves Last before Conversation.
    const target = await page.locator('#table th[data-col="conversation"]').boundingBox();
    const [moved] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/columns")),
      page.locator('#table th[data-col="last"] .col-label').dragTo(page.locator('#table th[data-col="conversation"]'), { targetPosition: { x: 4, y: target.height / 2 } }),
    ]);
    assert.equal(moved.status(), 200);
    const dragged = ["last", "conversation", "message", "comment", "status", "channel", "actions"];
    assert.deepEqual((await getUser(OWNER_IDS[owner])).activityColumns.order, dragged);
    assert.deepEqual(await headers(page), dragged.filter(id => id !== "comment"));
    assert.deepEqual(await page.$$eval("#threads tr:first-child td:not([hidden])", (cells: HTMLElement[]) => cells.map(cell => cell.className)),
      ["time-cell", "thread-cell", "message-cell", "status-cell", "channel-cell", "actions"]);

    // The keyboard: → widens the focused edge, saved once the keys stop.
    await page.locator('#table th[data-col="conversation"] .col-resize').focus();
    const [keyed] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/columns")),
      (async () => { await page.keyboard.press("ArrowRight"); await page.keyboard.press("Shift+ArrowRight"); })(),
    ]);
    assert.equal(keyed.status(), 200);
    assert.equal((await getUser(OWNER_IDS[owner])).activityColumns.widths.conversation, Math.round(after) + 16 + 64);

    // A reload restores the layout from the server.
    await page.reload();
    await page.waitForFunction(() => globalThis.document.querySelector("#table thead th")?.getAttribute("data-col") === "last");
    assert.deepEqual(await headers(page), dragged.filter(id => id !== "comment"));
    assert.ok(Math.abs((await page.locator('#table th[data-col="conversation"]').boundingBox()).width - (Math.round(after) + 80)) < 2);

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(errors, [], owner);
    await ctx.close();
  }

  // A touch screen: no header drag, its own layout, saved apart from the computer's.
  const desktop = (await getUser(OWNERS.teams)).activityColumns;
  const { ctx, page, errors, csp } = await signedIn(browser, f, "teams", { viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true });
  assert.equal(await page.locator('#table th[data-col="status"]').getAttribute("draggable"), "false");
  assert.equal(await page.locator('#table th[data-col="status"]').getAttribute("title"), "Use Columns to move or hide columns");
  // It starts from the computer's order and hidden columns, at the default widths.
  assert.deepEqual(await headers(page), desktop.order.filter((id: string) => !desktop.hidden.includes(id)));
  await page.locator("#columns-button").tap();
  await page.locator("#columns-dialog[open]").waitFor();
  assert.equal(await page.locator("#columns-device").textContent(), "This layout is for phones and tablets. Your computer keeps its own.");
  await page.getByRole("button", { name: "Reset order and widths" }).tap();
  await page.getByRole("button", { name: "Hide the Last column" }).tap();
  const [saved] = await Promise.all([page.waitForResponse((r: any) => r.url().endsWith("/api/columns")), page.locator("#columns-save").tap()]);
  assert.equal(saved.status(), 200);
  assert.equal(saved.request().postDataJSON().device, "touch");
  const user = await getUser(OWNERS.teams);
  assert.deepEqual(user.activityColumnsTouch, { order: ["conversation", "message", "comment", "channel", "status", "last", "actions"], widths: {}, hidden: ["last"] });
  assert.deepEqual(user.activityColumns, desktop, "the computer's layout is untouched");
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("conversation links: the cell and the card heading open this session's redirect, Ctrl/⌘-click asks for the browser where there is an app, plain text without a link; the chat system is named only by its facts", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  await fixtures();
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const browser = await launchBrowser(t);
  // A name that already ends with its chat system's name does not repeat it in the link's label.
  const linked: Record<Owner, { name: string; label: string; channelId: string; title: string; app: boolean }[]> = {
    slack: [{ name: "#feed", label: "Open #feed in Slack", channelId: SLACK, title: "Deploy waits for approval", app: true },
      { name: "Finance desk · Microsoft Teams", label: "Open Finance desk · Microsoft Teams", channelId: TEAMS_KNOWN, title: "Budget review 1", app: false }],
    teams: [{ name: "Finance desk · Microsoft Teams", label: "Open Finance desk · Microsoft Teams", channelId: TEAMS_KNOWN, title: "Budget review 0", app: false }],
    gchat: [{ name: "launch · Google Chat", label: "Open launch · Google Chat", channelId: SPACE, title: "Launch plan", app: false }],
  };
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const rows = await serverRows(f, owner);
    const { ctx, page, errors, csp, path } = await signedIn(browser, f, owner);
    await page.evaluate(() => { (globalThis as any).__opened = []; globalThis.open = ((url: string) => { (globalThis as any).__opened.push(url); return null; }) as typeof open; });

    for (const { name, label, channelId, title, app } of linked[owner]) {
      const href = `${path}/open-channel/${encodeURIComponent(channelId)}`;
      const row = rowFor(page, title);
      const cell = row.locator(".channel-cell a.channel-link");
      assert.equal(await cell.getAttribute("href"), href, `${owner}: ${name}'s cell`);
      assert.equal(await cell.textContent(), name);
      const server = rows.find(item => item.title === title)!;
      assert.equal(await cell.getAttribute("aria-label"), label);
      // The card heading of that conversation links to the same redirect.
      const heading = page.locator(`#threads a.group-open[href="${href}"]`);
      assert.equal(await heading.count(), 1, `${owner}: ${name}'s heading`);
      // The row's own open link: the declared words, and this session's thread redirect.
      const open = row.locator("a.open-link");
      assert.equal(await open.textContent(), server.openLabel);
      assert.equal(await open.getAttribute("title"), server.openTitle);
      const own = (url: string) => url.replace(/^\/activity\/[^/]+/, path);
      assert.equal(await open.getAttribute("href"), own(server.url));
      if (app) {
        // In place (the app), and Ctrl/⌘-click asks the same redirect for the web client.
        for (const link of [cell, heading, open]) assert.equal(await link.getAttribute("target"), "_self");
        await cell.click({ modifiers: ["ControlOrMeta"] });
        await open.click({ modifiers: ["ControlOrMeta"] });
        assert.deepEqual(await page.evaluate(() => (globalThis as any).__opened), [`${href}?browser=1`, `${own(server.url)}?browser=1`]);
        const web = await f.get(await f.signIn(owner), `/open-channel/${encodeURIComponent(channelId)}?browser=1`);
        assert.equal(web.status, 303);
        assert.equal(web.headers.get("location"), `https://app.slack.com/client/T_WORK/${channelId}`);
        await page.evaluate(() => { (globalThis as any).__opened = []; });
      } else {
        // A web-only chat system: a new tab, and no browser alternative.
        for (const link of [cell, heading, open]) {
          assert.equal(await link.getAttribute("target"), "_blank");
          assert.equal(await link.getAttribute("data-action"), null);
          assert.match(await link.getAttribute("rel"), /noopener/);
        }
        assert.ok(!(await cell.getAttribute("title"))!.includes("Ctrl"), `${owner}: no browser alternative is offered`);
      }
    }

    // A Teams conversation whose team the gateway does not know has no link: its name is text.
    if (owner !== "gchat") {
      const index = owner === "slack" ? 1 : 0;
      const row = rowFor(page, `Incident notes ${index}`);
      await page.locator('#filters button[data-filter="error"]').click();
      assert.equal(await row.locator(".channel-cell a").count(), 0, `${owner}: no link`);
      assert.equal(await row.locator(".channel-cell .channel-name").textContent(), "Ops room · Microsoft Teams");
      assert.equal(await page.locator("#threads a.group-open").filter({ hasText: "Ops room" }).count(), 0, "no heading link either");
      assert.match(await row.getAttribute("data-group") ?? "", /^Ops room · Microsoft Teams · 1$/);
      await page.locator('#filters button[data-filter="active"]').click();
    }

    // "Slack" appears only where a row's declared facts put it: its open link's words and the
    // conversation link that names its chat system.
    const mentions: { tag: string; className: string; where: string; value: string }[] = await page.evaluate(() => {
      const out: { tag: string; className: string; where: string; value: string }[] = [];
      for (const element of [globalThis.document.documentElement, ...globalThis.document.querySelectorAll("*")]) {
        if (element.localName === "script") continue;
        for (const attribute of [...element.attributes]) if (attribute.value.includes("Slack")) out.push({ tag: element.localName, className: element.getAttribute("class") ?? "", where: attribute.name, value: attribute.value });
        for (const node of [...element.childNodes]) if (node.nodeType === 3 && node.nodeValue!.includes("Slack")) out.push({ tag: element.localName, className: element.getAttribute("class") ?? "", where: "text", value: node.nodeValue! });
      }
      return out;
    });
    if (owner === "slack") {
      assert.ok(mentions.length > 0);
      for (const mention of mentions) {
        assert.ok(mention.tag === "a" && /\b(open-link|channel-link)\b/.test(mention.className), `${owner}: ${JSON.stringify(mention)}`);
        assert.match(mention.value, /^(Open in Slack(: .+| · Ctrl\/⌘-click opens it in the browser)?|Open #feed in Slack( · Ctrl\/⌘-click opens it in the browser)?)$/, JSON.stringify(mention));
      }
    } else {
      assert.deepEqual(mentions, [], `${owner}: no chat system the person does not use is named`);
    }

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(errors, [], owner);
    await ctx.close();
  }
});

test("an ended session empties the feed and stops it, in words for every chat system", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  await fixtures();
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const browser = await launchBrowser(t);
  const { setUser } = await load("../src/config/store.js");
  const { ctx, page, errors, csp } = await signedIn(browser, f, "gchat");
  await setUser(OWNERS.gchat, { approved: false });
  await page.evaluate(() => (globalThis as any).__feed.refresh());
  await page.locator("#notice", { hasText: "Your session has ended" }).waitFor();
  assert.equal(await page.locator("#notice").textContent(), "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.");
  assert.equal(await page.locator("#threads tr").count(), 0, "nothing of the ended session stays on screen");
  assert.equal(await page.locator("#search").isDisabled(), true);
  assert.equal(await page.locator("#group-order").isDisabled(), true);
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors.filter(error => !/^40[13] /.test(error)), []);
  await ctx.close();
});

test("a pinned conversation leads in the Pinned section, whatever the status filter, as a card of its own conversation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  await fixtures();
  const { setUser } = await load("../src/config/store.js");
  await setUser(OWNERS.slack, { activityPinnedThreads: [JSON.stringify([SLACK, "100.000004"])] });
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const browser = await launchBrowser(t);
  const { ctx, page, errors, csp, path } = await signedIn(browser, f, "slack");
  const pinned = () => page.$$eval("#pinned-threads .thread-title", (nodes: Element[]) => nodes.map(node => node.textContent));
  assert.equal(await page.locator("#pinned-section").isVisible(), true);
  assert.deepEqual(await pinned(), ["Quiet idea"]);
  assert.equal(await page.locator("#pinned-count").textContent(), "1");
  assert.equal(await page.locator("#pinned-threads tr").first().getAttribute("data-group"), "#feed · 1");
  assert.equal(await page.locator("#pinned-threads a.group-open").getAttribute("href"), `${path}/open-channel/${SLACK}`);
  assert.equal(await page.locator('#threads .thread-title', { hasText: "Quiet idea" }).count(), 0, "listed once");
  // Another status's filter still shows it; Completed and Hidden do not.
  await page.locator('#filters button[data-filter="error"]').click();
  assert.deepEqual(await pinned(), ["Quiet idea"]);
  await page.locator('#filters button[data-filter="done"]').click();
  await page.locator("#pinned-section").waitFor({ state: "hidden" });
  // By status the pinned rows are one list, without headings.
  await page.locator('#filters button[data-filter="active"]').click();
  await page.locator("#group-by").selectOption("status");
  await page.waitForFunction(() => globalThis.document.getElementById("pinned-threads")!.dataset.groupBy === "status");
  assert.equal(await page.locator("#pinned-threads tr[data-group]").count(), 0);
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("a working row's long status label and its clock stay inside the status cell, cut with an ellipsis and whole in the tooltip, at every width", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  await fixtures();
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const browser = await launchBrowser(t);
  const { ctx, page, errors, csp } = await signedIn(browser, f, "slack");
  // The server's own answer, with the longest label a working thread shows (QA: "Working · Slack
  // (yours)" and its clock were drawn over the Last time at 1440 px).
  const label = "Direct message (yours) · 2 queued";
  await page.route((url: URL) => url.pathname.endsWith("/api/threads"), async (route: any) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const row of json.rows) if (row.status === "working") row.turnState = { active: { origin: "dm_request", mine: true }, queued: [], label, detail: "1. Chat\n2. Chat" };
    await route.fulfill({ response, json });
  });
  await page.evaluate(() => (globalThis as any).__feed.refresh());
  const pill = rowFor(page, "Migration running").locator(".pill");
  assert.equal(await pill.locator(".pill-label").textContent(), `Working · ${label}`);
  assert.match(await pill.getAttribute("title"), new RegExp(`^Working · ${label.replace(/[()]/g, "\\$&")}\\nRunning for \\d`), "the whole label is the tooltip");
  // Each row's pill within its cell and clear of every other cell of the row.
  const boxes = () => page.$$eval("#threads tr, #pinned-threads tr", (rows: HTMLElement[]) => rows.filter(row => row.querySelector(".pill")).map(row => {
    const cell = row.querySelector<HTMLElement>(".status-cell")!, pill = cell.querySelector<HTMLElement>(".pill")!, text = pill.querySelector<HTMLElement>(".pill-label")!;
    const clock = pill.querySelector<HTMLElement>(".elapsed")!;
    const p = pill.getBoundingClientRect(), c = cell.getBoundingClientRect();
    const others = Array.from(row.querySelectorAll<HTMLElement>(":scope > td:not(.status-cell):not([hidden])")).map(td => td.getBoundingClientRect())
      .filter(r => r.width > 0 && r.height > 0 && r.left < p.right - 0.5 && r.right > p.left + 0.5 && r.top < p.bottom - 0.5 && r.bottom > p.top + 0.5);
    const k = clock.getBoundingClientRect();
    return { title: row.querySelector(".thread-title")?.textContent, inside: p.left >= c.left - 0.5 && p.right <= c.right + 0.5, overlaps: others.length,
      cut: text.scrollWidth > text.clientWidth, clockInside: clock.hidden || (k.width > 0 && k.right <= p.right + 0.5) };
  }));
  for (const width of [1440, 1280, 1100, 980, 640, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))));
    const shown = await boxes();
    assert.ok(shown.length >= 4, `${width}: rows with a status`);
    for (const box of shown) {
      assert.equal(box.inside, true, `${width}: ${box.title}'s pill stays in its cell`);
      assert.equal(box.overlaps, 0, `${width}: ${box.title}'s pill paints over no other cell`);
      assert.equal(box.clockInside, true, `${width}: ${box.title}'s clock stays in its pill`);
      if (box.title !== "Migration running") assert.equal(box.cut, false, `${width}: a short label (${box.title}) is whole`);
    }
    if (width === 1440) assert.equal(shown.find((box: { title?: string | null }) => box.title === "Migration running")!.cut, true, "the long label gives way with an ellipsis");
  }
  assert.equal(await pill.evaluate((node: HTMLElement) => globalThis.getComputedStyle(node.querySelector(".pill-label")!).textOverflow), "ellipsis");
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("Group order waits for the saved order: disabled while the feed loads, then the saved order, and an untouched open dialog follows a newer one", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  await fixtures();
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const session = await f.signIn("teams");
  const save = async (groupOrder: string[]) => assert.equal((await f.post(session, "/api/group-order", { groupOrder })).status, 200);
  await save(["idle", "error", "waiting", "working"]);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  await page.goto(await f.link("teams"));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const home = page.url();
  // The first snapshot is held until the test lets it through.
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route((url: URL) => url.pathname.endsWith("/api/threads"), async (route: any) => { await held; await route.continue(); });
  await page.goto(`${home}/feed-harness`);
  await page.locator("#group-order").waitFor();
  assert.equal(await page.locator("#summary").textContent(), "Loading activity…");
  assert.equal(await page.locator("#group-order").isDisabled(), true, "no dialog of the defaults before the saved order is known");
  release();
  await page.waitForFunction(() => globalThis.document.getElementById("summary")?.textContent !== "Loading activity…");
  assert.equal(await page.locator("#group-order").isDisabled(), false);
  const labels = () => page.locator("#order-list .order-label").allTextContents();
  await page.locator("#group-order").click();
  await page.locator("#order-dialog[open]").waitFor();
  assert.deepEqual(await labels(), ["Idle", "Error", "Waiting", "Working"], "the saved order");
  // Saved in another tab while this dialog is open and untouched: the dialog follows it.
  await save(["working", "idle", "error", "waiting"]);
  await page.evaluate(() => (globalThis as any).__feed.refresh());
  await page.waitForFunction(() => Array.from(globalThis.document.querySelectorAll("#order-list .order-label")).map(node => node.textContent).join() === "Working,Idle,Error,Waiting");
  // A draft the person changed stays theirs.
  await page.getByRole("button", { name: "Move Working down" }).click();
  assert.deepEqual(await labels(), ["Idle", "Working", "Error", "Waiting"]);
  await save(["error", "waiting", "working", "idle"]);
  await page.evaluate(() => (globalThis as any).__feed.refresh());
  assert.deepEqual(await labels(), ["Idle", "Working", "Error", "Waiting"], "a changed draft is never overwritten");
  await page.locator("#order-cancel").click();
  await page.locator("#order-dialog").waitFor({ state: "hidden" });
  await page.locator("#group-order").click();
  assert.deepEqual(await labels(), ["Error", "Waiting", "Working", "Idle"], "reopened, the newest saved order");
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(csp.console, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test("Columns waits for the saved layout the same way: disabled while the feed loads, then the saved layout, an untouched open dialog follows a newer one and a changed draft stays", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  await fixtures();
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const session = await f.signIn("gchat");
  const save = async (order: string[], hidden: string[]) =>
    assert.equal((await f.post(session, "/api/columns", { device: "desktop", order, widths: {}, hidden })).status, 200);
  await save(["conversation", "message", "status", "comment", "channel", "last", "actions"], ["comment"]);
  const browser = await launchBrowser(t);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  await page.goto(await f.link("gchat"));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const home = page.url();
  // The first snapshot is held until the test lets it through.
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route((url: URL) => url.pathname.endsWith("/api/threads"), async (route: any) => { await held; await route.continue(); });
  await page.goto(`${home}/feed-harness`);
  await page.locator("#columns-quick").waitFor();
  assert.equal(await page.locator("#summary").textContent(), "Loading activity…");
  assert.equal(await page.locator("#columns-quick").isDisabled(), true, "no dialog of the default columns before the saved layout is known");
  assert.equal(await page.locator("#columns-button").isDisabled(), true);
  release();
  await page.waitForFunction(() => globalThis.document.getElementById("summary")?.textContent !== "Loading activity…");
  assert.equal(await page.locator("#columns-quick").isDisabled(), false);
  assert.equal(await page.locator("#columns-button").isDisabled(), false);
  const draft = () => page.$$eval("#columns-list li", (items: HTMLElement[]) => items.map(item => `${item.dataset.key}${item.dataset.hidden ? "-" : ""}`).join());
  await page.locator("#columns-quick").click();
  await page.locator("#columns-dialog[open]").waitFor();
  assert.equal(await draft(), "conversation,message,status,comment-,channel,last,actions", "the saved layout");
  // Saved in another tab while this dialog is open and untouched: the dialog follows it.
  await save(["conversation", "message", "comment", "channel", "status", "last", "actions"], []);
  await page.evaluate(() => (globalThis as any).__feed.refresh());
  await page.waitForFunction(() => Array.from(globalThis.document.querySelectorAll<HTMLElement>("#columns-list li")).map(item => item.dataset.key).join() === "conversation,message,comment,channel,status,last,actions");
  // A draft the person changed stays theirs.
  await page.getByRole("button", { name: "Move Status left" }).click();
  assert.equal(await draft(), "conversation,message,comment,status,channel,last,actions");
  await save(["conversation", "message", "comment", "channel", "status", "last", "actions"], ["channel"]);
  await page.evaluate(() => (globalThis as any).__feed.refresh());
  assert.equal(await draft(), "conversation,message,comment,status,channel,last,actions", "a changed draft is never overwritten");
  await page.locator("#columns-cancel").click();
  await page.locator("#columns-dialog").waitFor({ state: "hidden" });
  await page.locator("#columns-button").click();
  assert.equal(await draft(), "conversation,message,comment,channel-,status,last,actions", "reopened, the newest saved layout");
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(csp.console, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// The Last message column: the newest message a person sent the agent in the thread, beside the
// conversation's title (its first message). Text only, two lines at most with the whole preview in
// the tooltip, a dash while none is recorded, found by the search, hidden like any other optional
// column, and on a phone a line of its own under the title only where there is one.
test("the Last message column shows each thread's last message to the agent, a dash without one, is searched and hidden, and takes its own line on a phone", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  await fixtures();
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot: slackSnapshot } });
  const browser = await launchBrowser(t);
  const row = (page: any, title: string) => page.locator("#threads tr, #pinned-threads tr").filter({ has: page.locator(".thread-title", { hasText: title }) }).first();
  {
    const { ctx, page, errors, csp } = await signedIn(browser, f, "slack");
    assert.equal(await page.locator('#table th[data-col="message"] .col-label').textContent(), "Last message");
    const cell = row(page, "Migration running").locator("td.message-cell");
    assert.equal(await cell.locator(".message-text").textContent(), LAST_MESSAGE);
    assert.equal(await cell.locator(".message-text").getAttribute("title"), LAST_MESSAGE, "the whole preview is the tooltip");
    assert.equal(await cell.locator("b").count(), 0, "a message's markup is text");
    // Two lines at most, inside its cell.
    const fit = await cell.evaluate((td: HTMLElement) => {
      const text = td.querySelector(".message-text") as HTMLElement, box = text.getBoundingClientRect(), bounds = td.getBoundingClientRect();
      return { lines: box.height / parseFloat(globalThis.getComputedStyle(text).lineHeight), inside: box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5, cut: text.scrollHeight > text.clientHeight + 1 };
    });
    assert.ok(fit.lines <= 2.05, `at most two lines, got ${fit.lines}`);
    assert.equal(fit.inside, true);
    assert.equal(fit.cut, true, "the long message is cut in the cell");
    // A thread with none recorded says so instead of repeating its title.
    const none = row(page, "Quiet idea").locator("td.message-cell");
    assert.equal(await none.textContent(), "—");
    assert.match(await none.locator(".message-none").getAttribute("title"), /^No message recorded yet\./);
    // The search box reads it.
    await page.locator("#search").fill("NIGHTLY export");
    await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads tr[data-key]").length === 1);
    assert.equal(await page.locator("#threads tr[data-key] .thread-title").textContent(), "Migration running");
    await page.locator("#search").fill("");
    await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads tr[data-key]").length > 1);
    // Hidden from the Columns dialog like any optional column, and saved.
    await page.locator("#columns-quick").click();
    await page.locator("#columns-dialog[open]").waitFor();
    await page.getByRole("button", { name: "Hide the Last message column" }).click();
    const [saved] = await Promise.all([page.waitForResponse((r: any) => r.url().endsWith("/api/columns")), page.locator("#columns-save").click()]);
    assert.equal(saved.status(), 200);
    assert.deepEqual((await getUser(OWNERS.slack)).activityColumns.hidden, ["message"]);
    assert.equal(await row(page, "Migration running").locator("td.message-cell").isHidden(), true);
    assert.deepEqual(await headers(page), ["conversation", "comment", "channel", "status", "last", "actions"]);
    assert.deepEqual(await csp.violations(), []);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
  {
    // A request the gateway posted for the person (Teams, Google Chat) is their message.
    const { ctx, page, errors } = await signedIn(browser, f, "gchat");
    assert.equal(await row(page, "Launch plan").locator("td.message-cell .message-text").textContent(), "Launch plan");
    assert.deepEqual(errors, []);
    await ctx.close();
  }
  {
    // A phone (the touch layout is its own: the computer's hidden column does not apply once saved).
    const session = await f.signIn("slack");
    assert.equal((await f.post(session, "/api/columns", { device: "touch", order: ["conversation", "message", "comment", "channel", "status", "last", "actions"], widths: {}, hidden: [] })).status, 200);
    const { ctx, page, errors, csp } = await signedIn(browser, f, "slack", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    // Each cell's box (null for one that takes no room) and the grid line it sits on.
    const boxes = (title: string) => row(page, title).evaluate((tr: HTMLElement) => {
      const cell = (selector: string) => {
        const node = tr.querySelector(selector) as HTMLElement, r = node.getBoundingClientRect();
        return { line: globalThis.getComputedStyle(node).display === "none" ? 0 : Number(globalThis.getComputedStyle(node).gridRowStart), shown: r.height > 0, top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      };
      const own = tr.getBoundingClientRect();
      return { row: { left: own.left, right: own.right }, title: cell(".thread-cell"), message: cell(".message-cell"), status: cell(".status-cell"), actions: cell(".actions"), comment: cell(".comment-cell") };
    });
    const withOne = await boxes("Migration running"), without = await boxes("Quiet idea");
    assert.equal(withOne.message.shown, true, "the preview is shown");
    assert.ok(withOne.title.bottom <= withOne.message.top + 0.5 && withOne.message.bottom <= withOne.status.top + 0.5, "under the title, above the status line");
    assert.ok(withOne.message.left >= withOne.row.left && withOne.message.right <= withOne.row.right + 0.5, "inside the row");
    assert.deepEqual([withOne.message.line - withOne.title.line, withOne.status.line - withOne.title.line, withOne.actions.line - withOne.title.line, withOne.comment.line - withOne.title.line], [1, 2, 2, 3],
      "the status line and the comment move down one");
    assert.equal(without.message.line, 0, "no empty line where there is no message");
    assert.deepEqual([without.status.line - without.title.line, without.actions.line - without.title.line, without.comment.line - without.title.line], [1, 1, 2], "a row without one keeps its lines");
    assert.ok(Math.abs((without.status.top - without.title.bottom) - (withOne.status.top - withOne.message.bottom)) < 1.5, "the status line keeps its distance from the line above");
    // More unfolds the row's actions under the status line; the comment stays last.
    await row(page, "Migration running").locator(".more-toggle").tap();
    const unfolded = await boxes("Migration running");
    assert.deepEqual([unfolded.message.line - unfolded.title.line, unfolded.status.line - unfolded.title.line, unfolded.actions.line - unfolded.title.line, unfolded.comment.line - unfolded.title.line], [1, 2, 3, 4]);
    assert.ok(unfolded.status.bottom <= unfolded.actions.top + 0.5, "the unfolded actions sit under the status line");
    assert.deepEqual(await csp.violations(), []);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

// CONV-SERVICE-ACTIVITY-01 (2026-12-14): 1,028 open conversations showed as 1,000 with nothing
// saying the list was cut, and the oldest were reachable by nothing on the page. The server now
// counts the threads past its bound (`beyond`): the counts include them, one line says the list
// was cut, and the search box also asks the server, which searches every thread.
test("a list cut at the server's bound says so in one line, and the search finds a thread past it", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  await upsertChannelEntry(SLACK, { name: "feed", type: "channel" });
  await saveChannelMeta((await getChannelEntry(SLACK)).slug, { access: "approved" });
  const row = (n: number, title = `Task ${n}`) => ({ channel_id: SLACK, channelName: "#feed", starter_id: OWNERS.slack, thread_ts: `${300 + n}.000001`, title, status: "idle", last_message_ms: now - n * 1000 });
  const searches: string[] = [];
  const snapshot = async (_client: unknown, _user: string, requested: any) => {
    if (requested.search) { searches.push(requested.search); return { rows: /otter/i.test(requested.search) ? [row(5000, "Quarterly otter budget")] : [], total: 1 }; }
    const rows = Array.from({ length: 150 }, (_, n) => row(n));
    return { rows, total: 178, truncated: true, beyondTotal: 28,
      beyond: [{ channel_id: SLACK, channelName: "#feed", isDM: false, total: 28, counts: { active: 28, open: 28, working: 0, waiting: 0, error: 0, idle: 28, later: 0, done: 0, hidden: 0 } }] };
  };
  const f = await activityApp(t, { source: harnessSource(), options: { snapshot } });
  const browser = await launchBrowser(t);
  const { ctx, page, errors, csp } = await signedIn(browser, f, "slack");
  await page.locator("#feed-cut").waitFor();
  assert.equal(await page.locator("#feed-cut").textContent(), "Showing the newest 100 of 178 open conversations. Search looks through all of them; Load more shows older ones.");
  assert.match(await page.locator("#summary").textContent() ?? "", /^178 visible/, "the counts include the threads past the bound");
  // (Load more is the paging part's, not mounted by this harness: test/activity-feed-actions-ui-browser.test.ts.)
  assert.equal(await page.evaluate(() => (globalThis as any).__feed.state().more.open), true, "the open group has more past the bound");
  await page.locator("#search").fill("otter");
  await page.locator("#threads tr", { hasText: "Quarterly otter budget" }).waitFor();
  assert.deepEqual(searches, ["otter"], "one server search once the box rests");
  // Completed has nothing past the bound: no line.
  await page.locator("#search").fill("");
  await page.locator('[data-action="filter"][data-filter="done"]').click();
  assert.equal(await page.locator("#feed-cut").isHidden(), true);
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
  await ctx.close();
});
