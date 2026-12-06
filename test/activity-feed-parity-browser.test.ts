// The Activity page of the versioned dashboard release (ui/activity/pages/activity.ts, the feed's
// page entry), against the behaviour the server-rendered page was tested for, in a real Chromium
// under the release's exact policy, for a Slack person with a linked Microsoft Teams account, a
// Teams-only and a Google-Chat-only person, each signed in through the real link exchange, over the
// real routes, stream and stores (the Slack index and the other chat systems' thread records):
//   - the page and every module and stylesheet come from /ui/<rev>/ (every stylesheet linked by the
//     shell up front); a call link opens the Call panel bound to its conversation; a release
//     without the page serves the server-rendered page again, and the release page comes back;
//   - columns (activity-columns-browser): the default order, rows under their headers, the Actions
//     on one line, resize, reorder, keyboard and double-click resets, the Columns dialog, all saved
//     to the person's account and restored on reload; a comment saved with Enter; a phone layout;
//   - Completed (activity-completed-browser): one ungrouped list, newest completion first, a live
//     completion moves its row, the grouping choice is kept apart from Completed;
//   - conversation cards (activity-cards-layout-browser): every cell inside its card and under its
//     header, the heading band spanning the card and, where the chat system gives the conversation
//     a link, the heading opening it, for saved widths, a narrow window and a phone;
//   - participants (activity-participants-browser): Hide, Hidden and Show for a participant, pinned
//     rows included, on desktop and phone, and their own new message bringing a row back;
//   - shared Done (activity-shared-done-browser): another person's completion stays visible and
//     green to a participant, closing and hiding stay personal, and only the participant's own new
//     message undoes their Hide;
//   - the rest of activity-reuse-browser: the open link (the chat system's app in place with a
//     browser alternative where it has one, a new tab otherwise), Later at several widths, the
//     group order saved for its viewer only, Mark All Done on desktop and phone, pins in their own
//     table, the subscription meters and the way to the Subscriptions page, and a header whose
//     controls share one row;
//   - activity-page.test.js's behaviour: hostile text stays text, the theme switch is saved with the
//     session's token, status groups are named on their first row and running work shows a clock,
//     a refused Done is put back and said;
//   - a 1,000-row snapshot renders, filters and takes a live update within budget;
//   - nothing violates the page's policy and no page error happens.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { openActivityPageMenu, openActivityRowActions, selectActivityFilter } from "./activity-browser-controls.js";

ensureTestEnv();
const load = (name: string): Promise<Record<string, any>> => import(name);
const { getDb } = await load("../src/db/index.js");
const { saveSettings } = await load("../src/config/settings.js");
const { getUser, setUser, saveChannelMeta, getChannelEntry, upsertChannelEntry } = await load("../src/config/store.js");
const { recordPlatformThreadRequest, setPlatformThreadDone } = await load("../src/gateway/platform-threads.js");
const { indexSlackThread, recordSlackThreadParticipation, setSlackThreadDone } = await load("../src/gateway/slack-threads.js");
const { registerTransport } = await load("../src/platforms/live.js");
const { createActivityGrantUrl, createAccountActivityUrl } = await load("../src/web/activity.js");
const { forgetListMemberships } = await load("../src/gateway/dashboard-viewers.ts");
// The Slack person's threads come from the real Slack index (the fixture's default lists none).
const { activityThreadSnapshot } = await load("../src/slack/home-threads.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });

type Owner = "slack" | "teams" | "gchat";
type Page = any;
const OWNER_LIST: Owner[] = ["slack", "teams", "gchat"];
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
// Each person's second person on the same chat system, a member of the same conversations.
const PARTNER: Record<Owner, string> = { slack: "U_PARITY_PARTNER", teams: "29:parity-partner", gchat: "parity-partner@example.com" };
const GCHAT_NAMES: Record<string, string> = { [OWNERS.gchat]: "users/9876", [PARTNER.gchat]: "users/5555" };
// Each person's two conversations on their own chat system.
const CONVERSATIONS: Record<Owner, [string, string]> = {
  slack: ["CPARITYA", "CPARITYB"],
  teams: ["teams:19:parity-a@thread.tacv2", "teams:19:parity-b@thread.tacv2"],
  gchat: ["gchat:spaces/PARITYA", "gchat:spaces/PARITYB"],
};
const NAMES: Record<string, string> = {
  CPARITYA: "parity-one", CPARITYB: "parity-two",
  "teams:19:parity-a@thread.tacv2": "Parity desk", "teams:19:parity-b@thread.tacv2": "Second desk",
  "gchat:spaces/PARITYA": "parity space", "gchat:spaces/PARITYB": "second space",
};
const NAV = ["Activity", "Calls", "Automations", "ROI", "Subscriptions", "Settings"];
const ORDER = ["conversation", "comment", "channel", "status", "last", "actions"];

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "sessions", "followup_done", "platform_thread_messages", "platform_thread_participants", "platform_threads",
    "slack_thread_participants", "slack_threads", "activity_sessions", "active_runs"]) {
    try { getDb().exec(`DELETE FROM ${table}`); } catch { /* a table this schema does not have */ }
  }
  forgetListMemberships();
});

// ---------------------------------------------------------------------------------------------
// The server and its people.

interface Thread { owner: Owner; channelId: string; threadTs: string; title: string }

let serial = 400_000;
function slackClient() {
  const roots = new Map<string, Record<string, string>>();
  const client = {
    auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    users: { info: async () => ({ user: { profile: { display_name: "Atlas" } } }) },
    conversations: {
      members: async () => ({ members: [OWNERS.slack, PARTNER.slack] }),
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

const subscriptions = async () => ({
  refreshAfterSeconds: 600,
  subscriptions: [
    { provider: "claude", harness: "claude", kind: "subscription", status: "ok", name: "Claude", plan: "Max", account: { email: "claude@example.com", workspace: "Claude workspace" },
      windows: [{ id: "weekly", label: "Weekly · Fable", usedPercent: 63, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }], updatedAt: new Date().toISOString(), stale: false },
    { provider: "codex", harness: "codex", kind: "subscription", status: "ok", name: "Codex", plan: "Pro", account: { email: "codex@example.com", workspace: "Codex workspace" },
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 10, resetsAt: null }], updatedAt: new Date().toISOString(), stale: false },
    { provider: "qwen", harness: "claude", kind: "api-key", status: "api-key", name: "API fixture", windows: [] },
  ],
});

// The app with the working tree's release (the page included), the three owners and their
// partners, every one a member of their conversations.
async function serve(t: any, { source = overlaySource() }: { source?: ReturnType<typeof overlaySource> } = {}) {
  const { client, roots } = slackClient();
  const f = await activityApp(t, { source, options: { getClient: () => client, snapshot: activityThreadSnapshot, readSubscriptions: subscriptions } });
  await setUser(PARTNER.slack, { approved: true, isAdmin: false, name: "Partner" });
  await setUser(PARTNER.teams, { approved: true, isAdmin: false, name: "Partner", platform: "msteams" });
  await setUser(PARTNER.gchat, { approved: true, isAdmin: false, name: "Partner", platform: "googlechat", googleChatUserName: GCHAT_NAMES[PARTNER.gchat] });
  const teams = { platform: "msteams", ready: () => true, post: async () => ({ messageId: "1" }),
    api: { listMembers: async () => [{ id: OWNERS.teams }, { id: OWNERS.linked }, { id: PARTNER.teams }] } };
  const chat = { platform: "googlechat", ready: () => true, post: async () => ({ messageId: "1" }),
    api: { listMembers: async () => Object.values(GCHAT_NAMES).map(id => ({ id })) } };
  registerTransport("msteams", { getConnector: () => teams });
  registerTransport("googlechat", { getConnector: () => chat });
  for (const owner of OWNER_LIST) {
    for (const id of CONVERSATIONS[owner]) {
      await upsertChannelEntry(id, { name: NAMES[id], type: "channel" });
      await saveChannelMeta((await getChannelEntry(id)).slug, { access: "approved" });
    }
  }
  // A thread started by `userId` in `channelId`, `at` ms ago or now.
  async function thread(owner: Owner, channelId: string, title: string, { userId = OWNER_IDS[owner], at = Date.now() }: { userId?: string; at?: number } = {}): Promise<Thread> {
    const slug = (await getChannelEntry(channelId)).slug;
    if (owner === "slack") {
      const root = { ts: `${Math.floor(at / 1000) - 100_000 + (serial++ % 1000)}.${String(serial).padStart(6, "0")}`, user: userId, text: title };
      roots.set(`${channelId}:${root.ts}`, root);
      assert.ok(indexSlackThread({ channelId, slug, root, agentEngaged: true }));
      return { owner, channelId, threadTs: root.ts, title };
    }
    const key = owner === "gchat" ? `${channelId.slice(6)}/threads/${serial++}` : String(1_700_000_000_000 + serial++);
    assert.ok(recordPlatformThreadRequest({ channelId, slug, threadKey: key, messageId: `${key}-root`, userId, title, opened: true, threaded: true, at }));
    return { owner, channelId, threadTs: key, title };
  }
  // A new message by `userId` in the thread (its own message: it brings a hidden thread back).
  async function message(item: Thread, userId: string, at = Date.now()) {
    if (item.owner === "slack") {
      assert.ok(recordSlackThreadParticipation(item.channelId, item.threadTs, userId, (at / 1000).toFixed(6)));
      return;
    }
    const slug = (await getChannelEntry(item.channelId)).slug;
    assert.ok(recordPlatformThreadRequest({ channelId: item.channelId, slug, threadKey: item.threadTs, messageId: `${item.threadTs}-${serial++}`, userId, title: "", at }));
  }
  // The thread's starter completes it at `at`.
  function done(item: Thread, at: number) {
    const changed = item.owner === "slack" ? setSlackThreadDone(item.channelId, item.threadTs, OWNER_IDS[item.owner], true, at)
      : setPlatformThreadDone(item.channelId, item.threadTs, OWNER_IDS[item.owner], true, at);
    assert.ok(changed, `${item.title} completed`);
  }
  const link = (owner: Owner, who: "owner" | "partner" = "owner"): Promise<string> => {
    if (who === "owner") return f.link(owner);
    if (owner === "slack") return Promise.resolve(createActivityGrantUrl({ baseUrl: f.base, ownerId: PARTNER.slack, teamId: "T_WORK" }));
    return createAccountActivityUrl({ platform: owner === "teams" ? "msteams" : "googlechat", userId: PARTNER[owner], baseUrl: f.base });
  };
  return { f, thread, message, done, link, roots };
}

interface Tab { context: any; page: Page; errors: string[]; csp: Awaited<ReturnType<typeof cspCollector>>; home: string; path: string }

// A fresh browser context signed in through `link`, on the dashboard's home.
async function open(browser: any, link: string, viewport = { width: 1440, height: 900 }): Promise<Tab> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  await page.goto(link);
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  await loaded(page);
  return { context, page, errors, csp, home: page.url(), path: new URL(page.url()).pathname };
}

const loaded = (page: Page) => page.waitForFunction(() => globalThis.document.getElementById("summary")?.textContent !== "Loading activity…"
  && /conversation/.test(globalThis.document.getElementById("result-count")?.textContent ?? ""));
const titles = (page: Page, section = "#threads") => page.$$eval(`${section} .thread-title`, (nodes: Element[]) => nodes.map(node => node.textContent));
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const count = (page: Page, filter: string) => page.locator(`#filters button[data-filter="${filter}"] span:last-child`);
const counted = (page: Page, filter: string, value: number) => page.waitForFunction(([id, wanted]: [string, string]) =>
  globalThis.document.querySelector(`#filters button[data-filter="${id}"] span:last-child`)?.textContent === wanted, [filter, String(value)]);
const noOverflow = (page: Page) => page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth);
// Lets a live update that would change the page arrive before asserting that it did not.
const settle = (page: Page) => page.waitForTimeout(400);
const empty = (page: Page) => page.waitForFunction(() => !globalThis.document.querySelector("#threads tr, #pinned-threads tr"));

async function clean(tab: Tab, label: string) {
  assert.deepEqual(await tab.csp.violations(), [], `${label}: no violation`);
  assert.deepEqual(tab.csp.console, [], `${label}: no policy message`);
  assert.deepEqual(tab.errors, [], `${label}: no page error`);
  await tab.context.close();
}


// ---------------------------------------------------------------------------------------------

test("the Activity page is the release's for every owner: every module and stylesheet from /ui/<rev>/, a call link binds the panel, and a release without it serves the server-rendered page", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const source = overlaySource();
  const s = await serve(t, { source });
  const release = s.f.store.current()!;
  const rev = release.revision;
  const page = release.manifest.activity.pages.find((entry: any) => entry.view === "activity")!;
  assert.deepEqual({ ...page, styles: undefined }, { view: "activity", label: "Activity", order: 10, paths: [""], requires: [], entry: "activity/pages/activity.js", styles: undefined });
  // The feed's own stylesheet is a page style, so the shell links it up front.
  assert.ok(page.styles.includes("activity/feed/compose.css"), page.styles.join(", "));
  const browser = await launchBrowser(t);

  for (const owner of OWNER_LIST) {
    const [primary] = CONVERSATIONS[owner];
    const prefix = owner[0].toUpperCase();
    const alpha = await s.thread(owner, primary, `${prefix} Alpha`);
    await s.thread(owner, primary, `${prefix} Bravo`);
    // Another person's thread in the same conversation never shows.
    await s.thread(owner, primary, `${prefix} stranger`, { userId: PARTNER[owner] });

    const scripts: string[] = [], styles: string[] = [];
    const tab = await open(browser, await s.link(owner));
    tab.page.on("request", (request: any) => {
      const path = new URL(request.url()).pathname;
      if (request.resourceType() === "script") scripts.push(path);
      if (request.resourceType() === "stylesheet") styles.push(path);
    });
    const response = await tab.page.goto(tab.home);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    const html = await response.text();
    for (const style of page.styles) assert.ok(html.includes(`<link rel="stylesheet" href="/ui/${rev}/${style}">`), `${owner}: ${style} linked by the shell`);
    await loaded(tab.page);
    assert.ok(scripts.includes(`/ui/${rev}/activity/pages/activity.js`), `${owner}: the entry: ${scripts.join(", ")}`);
    assert.deepEqual([...scripts, ...styles].filter(name => !name.startsWith(`/ui/${rev}/`)), [], `${owner}: nothing from outside the release`);
    assert.equal(await tab.page.title(), "Activity · ChannelGate");
    assert.deepEqual(await tab.page.locator(".page-nav a").allTextContents(), NAV, `${owner}: the navigation`);
    assert.equal(await tab.page.locator('.page-nav a[aria-current="page"]').textContent(), "Activity");
    assert.deepEqual((await titles(tab.page)).sort(), [`${prefix} Alpha`, `${prefix} Bravo`], `${owner}: their own threads only`);
    // Nothing is linked later: the feed's stylesheet was there before the module asked for it.
    assert.equal(await tab.page.locator(`link[rel="stylesheet"][href="/ui/${rev}/activity/feed/compose.css"]`).count(), 1);

    // A call link: the panel opens for that conversation (the server's boot.voice.callTarget, the
    // one Start sends, as the server-rendered page did); nothing starts until Start.
    const starts: string[] = [];
    tab.page.on("request", (request: any) => { if (request.url().includes("/call/start")) starts.push(request.url()); });
    await tab.page.goto(`${tab.home}?call=${encodeURIComponent(alpha.channelId)}&thread=${encodeURIComponent(alpha.threadTs)}`);
    const panel = tab.page.locator("#call-overlay");
    await panel.waitFor();
    const voice = await tab.page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!).voice);
    assert.deepEqual(voice.callTarget, { channelId: alpha.channelId, threadTs: alpha.threadTs }, `${owner}: bound to the link's thread`);
    assert.equal(await tab.page.locator("#call-agent").getAttribute("aria-pressed"), "true");
    await tab.page.getByRole("button", { name: "Start call", exact: true }).waitFor();
    assert.deepEqual(starts, [], `${owner}: no call starts by itself`);
    // A malformed target is ignored.
    await tab.page.goto(`${tab.home}?call=bad!`);
    await loaded(tab.page);
    assert.equal(await panel.isVisible(), false, `${owner}: no panel for a malformed target`);

    // Rolled back: a release without the page serves the server-rendered page at the same address
    // with the same rows; the release page comes back with it.
    source.set({ omit: ["activity"] });
    const legacy = await tab.page.goto(tab.home);
    assert.match(legacy.headers()["content-security-policy"], /script-src 'nonce-[A-Za-z0-9_-]+'/, `${owner}: the server-rendered page`);
    assert.doesNotMatch(await legacy.text(), /id="cg-boot"/);
    await tab.page.waitForFunction(() => globalThis.document.querySelectorAll("#threads .thread-title").length === 2);
    assert.deepEqual((await titles(tab.page)).sort(), [`${prefix} Alpha`, `${prefix} Bravo`]);
    source.set({});
    const back = await tab.page.goto(tab.home);
    assert.match(back.headers()["content-security-policy"], /script-src [^;]*\/ui\/[0-9a-f]{64}\/;/, `${owner}: the release page again`);
    await loaded(tab.page);
    assert.deepEqual((await titles(tab.page)).sort(), [`${prefix} Alpha`, `${prefix} Bravo`]);
    await clean(tab, owner);
  }
});

test("columns: the order, rows under their headers, Actions on one line, resize, reorder, resets and the Columns dialog, saved and restored; a comment saved with Enter", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  const s = await serve(t);
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const [primary] = CONVERSATIONS[owner];
    const first = await s.thread(owner, primary, `${owner} first columns fixture`, { at: Date.now() - 60_000 });
    await s.thread(owner, primary, `${owner} second columns fixture`);
    await setUser(OWNER_IDS[owner], { activityGroupBy: "status" });
    const tab = await open(browser, await s.link(owner));
    const { page } = tab;
    const userId = OWNER_IDS[owner];
    const saved = () => page.waitForResponse((answer: any) => answer.url().endsWith("/api/columns"));
    const headers = (table = "#table") => page.$$eval(`${table} thead th`, (cells: HTMLElement[]) => cells.map(cell => cell.dataset.col));
    const rowCells = () => page.$$eval("#threads tr:first-child td", (cells: HTMLElement[]) => cells.filter(cell => !cell.hidden).map(cell => cell.className));
    const aligned = () => page.evaluate(() => {
      const ths = [...globalThis.document.querySelectorAll("#table thead th")], tds = [...globalThis.document.querySelectorAll("#threads tr:first-child td")];
      return ths.every((th, index) => Math.abs(th.getBoundingClientRect().left - tds[index].getBoundingClientRect().left) < 1.5);
    });
    const oneLine = () => page.locator("#threads tr:first-child .actions").evaluate((cell: HTMLElement) => {
      const boxes = [...cell.querySelectorAll("a,button")].filter(item => (item as HTMLElement).checkVisibility()).flatMap(item => [...item.getClientRects()]);
      const bounds = cell.getBoundingClientRect();
      return { count: boxes.length, fits: boxes.every(box => Math.abs(box.top - boxes[0].top) < 1 && box.left >= bounds.left && box.right <= bounds.right) };
    });
    assert.deepEqual(await headers(), ORDER, owner);
    assert.deepEqual(await rowCells(), ["thread-cell", "comment-cell", "channel-cell", "status-cell", "time-cell", "actions"], owner);
    assert.equal(await aligned(), true, `${owner}: every header sits over its column`);
    const line = await oneLine();
    // Open, Call, Settings, Done, Later, Pin and Hide.
    assert.equal(line.count, 7, `${owner}: every row action`);
    assert.equal(line.fits, true, `${owner}: the default Actions width fits every button`);

    // Actions grows by a drag and is saved.
    const actionsHandle = page.locator('#table th[data-col="actions"] .col-resize');
    const actionsBefore = (await page.locator('#table th[data-col="actions"]').boundingBox()).width;
    const actionsBox = await actionsHandle.boundingBox();
    let answer = saved();
    await page.mouse.move(actionsBox.x + actionsBox.width / 2, actionsBox.y + actionsBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(actionsBox.x + actionsBox.width / 2 + 64, actionsBox.y + actionsBox.height / 2, { steps: 8 });
    await page.mouse.up();
    assert.equal((await answer).status(), 200);
    const actionsAfter = (await page.locator('#table th[data-col="actions"]').boundingBox()).width;
    assert.ok(Math.abs(actionsBefore + 64 - actionsAfter) < 2, `${owner}: Actions grows by the dragged distance`);
    assert.equal((await getUser(userId)).activityColumns.widths.actions, Math.round(actionsAfter));
    assert.equal((await oneLine()).fits, true);

    // A comment: Enter saves it to the viewer's account.
    const comment = page.getByRole("textbox", { name: `Comment on: ${first.title}` });
    await comment.fill("Waiting for Ana");
    const commented = page.waitForResponse((reply: any) => reply.url().endsWith("/api/comment"));
    await comment.press("Enter");
    assert.equal((await commented).status(), 200);
    assert.equal((await getUser(userId)).activityComments[JSON.stringify([first.channelId, first.threadTs])], "Waiting for Ana", owner);

    // Conversation 150px narrower.
    const handle = page.locator('#table th[data-col="conversation"] .col-resize');
    const before = (await page.locator('#table th[data-col="conversation"]').boundingBox()).width;
    const box = await handle.boundingBox();
    answer = saved();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 75, box.y + box.height / 2, { steps: 5 });
    await page.mouse.move(box.x + box.width / 2 - 150, box.y + box.height / 2, { steps: 5 });
    await page.mouse.up();
    assert.equal((await answer).status(), 200);
    const after = (await page.locator('#table th[data-col="conversation"]').boundingBox()).width;
    assert.ok(Math.abs(before - 150 - after) < 3, `${owner}: resized from ${before} to ${after}`);
    assert.equal(await aligned(), true, `${owner}: rows follow a resized header`);
    assert.equal((await getUser(userId)).activityColumns.widths.conversation, Math.round(after));

    // Status dropped onto the left half of Conversation.
    answer = saved();
    const target = await page.locator('#table th[data-col="conversation"]').boundingBox();
    await page.locator('#table th[data-col="status"] .col-label').dragTo(page.locator('#table th[data-col="conversation"]'), { targetPosition: { x: 4, y: target.height / 2 } });
    assert.equal((await answer).status(), 200);
    const moved = ["status", "conversation", "comment", "channel", "last", "actions"];
    assert.deepEqual(await headers(), moved, owner);
    assert.deepEqual(await rowCells(), ["status-cell", "thread-cell", "comment-cell", "channel-cell", "time-cell", "actions"]);
    assert.equal(await aligned(), true);

    // A reload restores the comment, the order and the widths.
    await page.reload();
    await loaded(page);
    await page.waitForFunction(() => (globalThis.document.querySelector("#table thead th") as HTMLElement | null)?.dataset.col === "status");
    assert.equal(await comment.inputValue(), "Waiting for Ana");
    assert.ok(Math.abs((await page.locator('#table th[data-col="conversation"]').boundingBox()).width - after) < 2, `${owner}: the width survives a reload`);
    assert.ok(Math.abs((await page.locator('#table th[data-col="actions"]').boundingBox()).width - actionsAfter) < 2, `${owner}: Actions survives a reload`);
    assert.equal(await aligned(), true);

    // The keyboard cannot shrink Actions below its buttons; Home resets it.
    await actionsHandle.focus();
    answer = saved();
    for (let i = 0; i < 10; i++) await actionsHandle.press("Shift+ArrowLeft");
    assert.equal((await answer).status(), 200);
    // Each key press saves; the last save is the narrowest width.
    for (let i = 0; i < 20 && (await getUser(userId)).activityColumns.widths.actions !== 220; i++) await page.waitForTimeout(50);
    assert.equal((await getUser(userId)).activityColumns.widths.actions, 220, `${owner}: the minimum Actions width`);
    assert.equal((await oneLine()).fits, true, `${owner}: the minimum width still fits every button`);
    answer = saved();
    await actionsHandle.press("Home");
    assert.equal((await answer).status(), 200);
    assert.equal((await getUser(userId)).activityColumns.widths.actions, undefined);

    // A double-click resets a width; the Columns dialog resets everything.
    answer = saved();
    await handle.dblclick();
    assert.equal((await answer).status(), 200);
    assert.deepEqual((await getUser(userId)).activityColumns.widths, {});
    await page.getByRole("button", { name: "▤ Columns" }).click();
    await page.getByRole("button", { name: "Reset order and widths" }).click();
    answer = saved();
    await page.getByRole("button", { name: "Save columns" }).click();
    assert.equal((await answer).status(), 200);
    assert.deepEqual(await headers(), ORDER);

    // A phone keeps the stacked layout and the comment field, with no sideways scroll.
    await page.setViewportSize({ width: 390, height: 900 });
    assert.equal(await noOverflow(page), true, `${owner}: no sideways scroll on a phone`);
    assert.equal(await comment.isVisible(), true);
    await clean(tab, owner);
  }
});

test("Completed is one list, newest completion first, at 1440px and 390px; a live completion moves its row; the grouping choice stays apart", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  const s = await serve(t);
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const [primary, second] = CONVERSATIONS[owner];
    const now = Date.now();
    const older = await s.thread(owner, primary, `${owner} older completion`, { at: now - 50_000 });
    const latest = await s.thread(owner, second, `${owner} latest completion`, { at: now - 40_000 });
    const middle = await s.thread(owner, primary, `${owner} middle completion`, { at: now - 30_000 });
    s.done(older, now - 20_000); s.done(middle, now - 15_000); s.done(latest, now - 10_000);
    // The pinned one is listed in Completed like any other.
    await setUser(OWNER_IDS[owner], { activityGroupBy: "channel", activityPinnedThreads: [JSON.stringify([older.channelId, older.threadTs])] });
    let expected = [latest.title, middle.title, older.title];
    for (const width of [1440, 390]) {
      const tab = await open(browser, await s.link(owner), { width, height: 900 });
      const { page } = tab;
      await selectActivityFilter(page, "done");
      await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads .thread-title").length === 3);
      assert.equal(await page.locator("#group-by").inputValue(), "none", `${owner} ${width}: Completed is ungrouped`);
      assert.deepEqual(await titles(page), expected, `${owner} ${width}`);
      assert.equal(await page.locator("#threads tr[data-group]").count(), 0);
      assert.equal(await page.locator("#pinned-section").isVisible(), false);
      if (width === 1440) {
        // A later completion of the oldest one (another tab, the server) moves it to the top.
        s.done(older, Date.now());
        await page.waitForFunction((title: string) => globalThis.document.querySelector("#threads .thread-title")?.textContent === title, older.title);
        expected = [older.title, latest.title, middle.title];
      }
      assert.deepEqual(await titles(page), expected, `${owner} ${width}: newest completion first`);
      // Grouping chosen while in Completed is the one Active uses; Completed stays one list.
      await page.locator("#group-by").selectOption("channel");
      await selectActivityFilter(page, "active");
      assert.equal(await page.locator("#group-by").inputValue(), "channel");
      await page.reload();
      await loaded(page);
      await selectActivityFilter(page, "done");
      await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads .thread-title").length === 3);
      assert.equal(await page.locator("#group-by").inputValue(), "none");
      assert.deepEqual(await titles(page), expected);
      assert.equal(await noOverflow(page), true, `${owner} ${width}: no sideways scroll`);
      await clean(tab, `${owner} ${width}`);
    }
  }
});

test("conversation cards keep every cell inside the card and under its header, and the heading opens the conversation where it has a link", { skip: !process.env.CG_BROWSER_MODULE, timeout: 300_000 }, async (t) => {
  const s = await serve(t);
  const browser = await launchBrowser(t);
  const cases = [
    { name: "default widths", widths: {}, viewport: { width: 1440, height: 900 } },
    { name: "a column wider than the viewport", widths: { conversation: 900 }, viewport: { width: 1440, height: 900 } },
    { name: "every flexible column resized narrow", widths: { conversation: 300, comment: 120, channel: 100 }, viewport: { width: 1440, height: 900 } },
    { name: "a narrow desktop window", widths: {}, viewport: { width: 760, height: 900 } },
    // A phone stacks the cells in its own grid; only the heading link is measured there.
    { name: "phone", widths: {}, viewport: { width: 390, height: 800 }, headingOnly: true },
    { name: "status grouping with fixed columns", widths: { conversation: 300, comment: 120, channel: 100 }, viewport: { width: 1440, height: 900 }, groupBy: "status" },
  ];
  for (const owner of OWNER_LIST) {
    for (const channelId of CONVERSATIONS[owner]) {
      for (let index = 0; index < 3; index++) await s.thread(owner, channelId, `${owner} card ${index} in ${NAMES[channelId]}`, { at: Date.now() - index * 3_600_000 });
    }
    let links = 0;
    for (const testCase of cases) {
      await setUser(OWNER_IDS[owner], { activityGroupBy: testCase.groupBy ?? "channel", activityColumns: { order: ORDER, widths: testCase.widths } });
      const tab = await open(browser, await s.link(owner), testCase.viewport);
      await tab.page.locator("#threads tr[data-group]").first().waitFor();
      const measured = await tab.page.evaluate((base: string) => {
        const box = (node: Element) => node.getBoundingClientRect();
        const ths = [...globalThis.document.querySelectorAll("#table thead th")].filter(th => !(th as HTMLElement).hidden);
        return [...globalThis.document.querySelectorAll<HTMLElement>("#threads tr")].map(tr => {
          tr.scrollIntoView({ block: "center" });
          const card = box(tr), tds = [...tr.querySelectorAll("td")].filter(td => !td.hidden);
          const heading = globalThis.getComputedStyle(tr, "::before");
          const band = tr.dataset.group === undefined ? null : ["width", "paddingLeft", "paddingRight"].reduce((sum, key) => sum + Number.parseFloat((heading as any)[key]), 0);
          const link = tr.querySelector<HTMLAnchorElement>("a.group-open"), shown = Boolean(link && globalThis.getComputedStyle(link).display !== "none");
          let opens: boolean | null = null;
          if (tr.dataset.group !== undefined && tr.parentElement!.dataset.cards !== undefined && link) {
            const bandTop = card.top + tr.clientTop, bandHeight = Number.parseFloat(heading.height);
            const hit = globalThis.document.elementFromPoint(card.left + card.width / 2, bandTop + bandHeight / 2);
            const title = tr.querySelector(".thread-title")!, titleBox = box(title);
            const titleHit = globalThis.document.elementFromPoint(titleBox.left + 4, titleBox.top + titleBox.height / 2);
            opens = shown && hit === link && link.getAttribute("href")!.startsWith(`${base}/open-channel/`)
              && Math.abs(box(link).height - bandHeight) < 1.5 && Math.abs(box(link).width - tr.clientWidth) < 1.5 && Boolean(titleHit && title.contains(titleHit));
          } else opens = shown ? false : null;
          return {
            inside: tds.every(td => box(td).left >= card.left && box(td).right <= card.right),
            aligned: tds.every((td, index) => Math.abs(box(td).left - box(ths[index]).left) < 1.5 && Math.abs(box(td).right - box(ths[index]).right) < 1.5),
            bandSpansCard: band === null || Math.abs(band - tr.clientWidth) < 1.5,
            opens,
          };
        });
      }, tab.path);
      assert.ok(measured.length > 0, `${owner}: ${testCase.name}`);
      for (const row of measured) {
        assert.notEqual(row.opens, false, `${owner}: ${testCase.name}: only a card heading opens its conversation, over the whole band`);
        if (row.opens) links++;
        if (testCase.headingOnly) continue;
        assert.equal(row.inside, true, `${owner}: ${testCase.name}: every cell stays inside its row`);
        assert.equal(row.aligned, true, `${owner}: ${testCase.name}: every cell sits under its header`);
        assert.equal(row.bandSpansCard, true, `${owner}: ${testCase.name}: the group heading spans the row`);
      }
      await clean(tab, `${owner}: ${testCase.name}`);
    }
    // Slack gives every conversation a link; the others follow their declared facts.
    if (owner === "slack") assert.ok(links > 0, "a Slack card heading opens its conversation");
  }
});

test("a participant hides, finds and shows a thread on desktop and phone, pinned rows included, and their own new message brings it back", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  const s = await serve(t);
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const [primary] = CONVERSATIONS[owner];
    const shared = await s.thread(owner, primary, `${owner} shared conversation`, { at: Date.now() - 60_000 });
    await s.message(shared, PARTNER[owner], Date.now() - 30_000);
    const tab = await open(browser, await s.link(owner, "partner"));
    const { page } = tab;
    const title = page.getByRole("link", { name: shared.title, exact: true });
    await title.waitFor();
    assert.equal(await button(page, `Mark done: ${shared.title}`).isVisible(), false, `${owner}: a participant cannot complete the starter's thread`);
    await openActivityRowActions(page, shared.title);
    await button(page, `Pin: ${shared.title}`).click();
    await page.locator("#pinned-threads tr").waitFor();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await openActivityRowActions(page, shared.title);
      await button(page, `Hide: ${shared.title}`).click();
      await empty(page);
      await counted(page, "active", 0);
      await selectActivityFilter(page, "hidden");
      await openActivityRowActions(page, shared.title);
      const show = button(page, `Show: ${shared.title}`);
      await show.waitFor();
      assert.equal(await noOverflow(page), true, `${owner} ${width}: no sideways scroll`);
      await show.click();
      await page.waitForFunction(() => !globalThis.document.querySelector("#threads tr"));
      await selectActivityFilter(page, "active");
      await title.waitFor();
    }
    await openActivityRowActions(page, shared.title);
    await button(page, `Hide: ${shared.title}`).click();
    await empty(page);
    await page.reload();
    await loaded(page);
    await selectActivityFilter(page, "hidden");
    await openActivityRowActions(page, shared.title);
    await button(page, `Show: ${shared.title}`).waitFor();
    // Their own new message brings it back, live.
    await s.message(shared, PARTNER[owner]);
    await page.waitForFunction(() => !globalThis.document.querySelector("#threads tr"));
    await selectActivityFilter(page, "active");
    await title.waitFor();
    await clean(tab, owner);
  }
});

for (const width of [1440, 390]) {
  test(`shared Done stays visible to a participant and closing and hiding stay personal at ${width}px`, { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
    const s = await serve(t);
    const browser = await launchBrowser(t);
    for (const owner of OWNER_LIST) {
      const [primary] = CONVERSATIONS[owner];
      const item = await s.thread(owner, primary, `${owner} shared ${width}`, { at: Date.now() - 60_000 });
      await s.message(item, PARTNER[owner], Date.now() - 30_000);
      const mineTab = await open(browser, await s.link(owner), { width, height: 900 });
      const theirsTab = await open(browser, await s.link(owner, "partner"), { width, height: 900 });
      const mine = mineTab.page, theirs = theirsTab.page;
      for (const page of [mine, theirs]) await page.getByRole("link", { name: item.title, exact: true }).waitFor();
      const action = (page: Page, name: string) => button(page, `${name}: ${item.title}`);
      const filter = (page: Page, value: string) => page.locator(`#filters button[data-filter="${value}"]`);
      const sharedDone = async (page: Page, section: string) => {
        const row = page.locator(`${section} tr.s-done`);
        await row.waitFor();
        assert.equal(await row.locator(".pill.done").textContent(), "Done");
        const colors = await row.evaluate((element: HTMLElement) => {
          const green = (color: string) => { const [r, g, b] = color.match(/[\d.]+/g)!.map(Number); return g > r && g > b; };
          return { title: green(globalThis.getComputedStyle(element.querySelector(".thread-title")!).color), pill: green(globalThis.getComputedStyle(element.querySelector(".pill.done")!).color) };
        });
        assert.deepEqual(colors, { title: true, pill: true }, `${owner}: shared completion is visibly green`);
        assert.equal(await noOverflow(page), true);
      };

      assert.equal(await action(theirs, "Mark done").isVisible(), false, `${owner}: a participant cannot complete the starter's thread`);
      await openActivityRowActions(mine, item.title);
      await action(mine, "Pin").click();
      await mine.locator("#pinned-threads tr").waitFor();
      await action(mine, "Mark done").click();
      await empty(mine);
      await counted(mine, "active", 0);
      assert.equal(await noOverflow(mine), true);
      await sharedDone(theirs, "#threads");
      assert.equal(await filter(theirs, "active").getAttribute("aria-pressed"), "true");
      await counted(theirs, "active", 1);
      assert.equal(await action(theirs, "Reopen").isVisible(), false);
      assert.equal(await action(theirs, "Mark done").isVisible(), false);

      await selectActivityFilter(mine, "done");
      await action(mine, "Reopen").waitFor();
      await sharedDone(mine, "#threads");
      await openActivityRowActions(theirs, item.title);
      await action(theirs, "Pin").click();
      await sharedDone(theirs, "#pinned-threads");
      await openActivityRowActions(theirs, item.title);
      await action(theirs, "Hide").click();
      await empty(theirs);
      await counted(theirs, "active", 0);
      await action(mine, "Reopen").waitFor();
      await counted(mine, "done", 1);
      assert.equal(await count(mine, "done").textContent(), "1", `${owner}: a participant's Hide leaves the starter's Completed entry`);

      // Reopen restores the starter's thread, and keeps the participant's own Hide.
      await action(mine, "Reopen").click();
      await empty(mine);
      await selectActivityFilter(mine, "active");
      await mine.locator("#pinned-threads tr:not(.s-done)").waitFor();
      await action(mine, "Mark done").waitFor();
      await empty(theirs);
      await theirs.reload();
      await loaded(theirs);
      await selectActivityFilter(theirs, "hidden");
      await openActivityRowActions(theirs, item.title);
      await action(theirs, "Show").waitFor();
      await theirs.locator("#threads tr:not(.s-done)").waitFor();
      assert.equal(await noOverflow(theirs), true);
      // The starter's new message does not undo the participant's Hide.
      await s.message(item, OWNER_IDS[owner], Date.now() + 1000);
      await settle(theirs);
      await openActivityRowActions(theirs, item.title);
      await action(theirs, "Show").waitFor();
      await counted(theirs, "active", 0);
      assert.equal(await count(theirs, "active").textContent(), "0", `${owner}: another person's message cannot undo a Hide`);
      // The participant's own message does.
      await s.message(item, PARTNER[owner], Date.now() + 2000);
      await empty(theirs);
      await selectActivityFilter(theirs, "active");
      await theirs.locator("#pinned-threads tr:not(.s-done)").waitFor();
      await mine.getByRole("link", { name: item.title, exact: true }).waitFor();
      assert.equal(await action(theirs, "Mark done").isVisible(), false);
      assert.equal(await noOverflow(mine), true);
      assert.equal(await noOverflow(theirs), true);
      await clean(mineTab, `${owner} starter`);
      await clean(theirsTab, `${owner} participant`);
    }
  });
}

test("the open link, Later at several widths, the group order for its viewer only, Mark All Done, pins, the meters and the header", { skip: !process.env.CG_BROWSER_MODULE, timeout: 300_000 }, async (t) => {
  const s = await serve(t);
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const [primary, second] = CONVERSATIONS[owner];
    const handoff = await s.thread(owner, primary, `${owner} handoff`, { at: Date.now() - 50_000 });
    const later = await s.thread(owner, primary, `${owner} postpone this`, { at: Date.now() - 40_000 });
    const outside = await s.thread(owner, second, `${owner} outside the search`, { at: Date.now() - 30_000 });
    const tab = await open(browser, await s.link(owner));
    const { page, context } = tab;

    // The open link: one per row; the chat system's app in place with a Ctrl/⌘-click browser
    // alternative where the row says it has one, a new tab otherwise; the server's redirect.
    const opener = page.getByRole("link", { name: new RegExp(`^Open in .+: ${handoff.title}$`) });
    await opener.waitFor();
    assert.equal(await page.locator("#threads tr a.open-link").count(), 3, `${owner}: one open link per row`);
    const facts = await page.evaluate(async () => {
      const boot = JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!);
      return (await (await fetch(`${boot.base}/api/threads`, { cache: "no-store" })).json()).rows;
    });
    const row = facts.find((entry: any) => entry.title === handoff.title);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await noOverflow(page), true);
      for (const anchor of [opener, page.getByRole("link", { name: handoff.title, exact: true })]) {
        assert.equal(await anchor.getAttribute("target"), row.canOpenInBrowser ? "_self" : "_blank", `${owner} ${width}: where the link opens`);
      }
    }
    const href = await opener.getAttribute("href");
    const opened = await context.request.get(new URL(href, tab.home).href, { maxRedirects: 0 });
    assert.equal(opened.status(), 303, owner);
    const location = new URL(opened.headers().location);
    if (owner === "slack") {
      assert.equal(location.protocol, "slack:");
      assert.equal(location.searchParams.get("team"), "T_WORK");
      assert.equal(location.searchParams.get("thread_ts"), handoff.threadTs);
      const web = await context.request.get(new URL(`${href}?browser=1`, tab.home).href, { maxRedirects: 0 });
      assert.equal(web.status(), 303);
      assert.equal(new URL(web.headers().location).protocol, "https:");
    } else assert.match(location.href, owner === "teams" ? /^https:\/\/teams\.microsoft\.com\// : /^https:\/\/chat\.google\.com\//, owner);

    // Later at several widths: the row's controls stay inside its action cell without overlap.
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await openActivityRowActions(page, later.title);
      const delay = button(page, `Delay for later: ${later.title}`);
      await delay.waitFor();
      const layout = await page.locator("#threads tr").filter({ has: page.getByRole("link", { name: later.title, exact: true }) }).locator(".actions").evaluate((cell: HTMLElement) => {
        const bounds = cell.getBoundingClientRect();
        const controls = [...cell.querySelectorAll("a,button")].filter(item => (item as HTMLElement).checkVisibility()).map(item => {
          const r = item.getBoundingClientRect();
          return { text: item.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        return { left: bounds.left, right: bounds.right, controls };
      });
      for (const control of layout.controls) assert.ok(control.left >= layout.left - 1 && control.right <= layout.right + 1, `${owner} ${width}: ${control.text} inside its action cell`);
      for (let i = 0; i < layout.controls.length; i++) for (let j = i + 1; j < layout.controls.length; j++) {
        const a = layout.controls[i], c = layout.controls[j];
        assert.ok(a.right <= c.left + 1 || c.right <= a.left + 1 || a.bottom <= c.top + 1 || c.bottom <= a.top + 1, `${owner} ${width}: ${a.text} overlaps ${c.text}`);
      }
      assert.equal(await delay.innerText(), "Later");
      await delay.click();
      await counted(page, "later", 1);
      await selectActivityFilter(page, "later");
      await openActivityRowActions(page, later.title);
      const resume = button(page, `Resume: ${later.title}`);
      await resume.waitFor();
      assert.equal(await noOverflow(page), true, `${owner} ${width}: no sideways scroll`);
      await resume.click();
      await counted(page, "later", 0);
      await selectActivityFilter(page, "active");
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Pins: a pinned thread moves to its own table above, and back.
    await openActivityRowActions(page, handoff.title);
    await button(page, `Pin: ${handoff.title}`).click();
    await page.waitForFunction((title: string) => [...globalThis.document.querySelectorAll("#pinned-threads .thread-title")].some(node => node.textContent === title), handoff.title);
    assert.ok(!(await titles(page)).includes(handoff.title), `${owner}: a pinned thread leaves the ordinary table`);
    assert.deepEqual((await getUser(OWNER_IDS[owner])).activityPinnedThreads, [JSON.stringify([handoff.channelId, handoff.threadTs])]);
    await button(page, `Unpin: ${handoff.title}`).click();
    await page.waitForFunction(() => (globalThis.document.getElementById("pinned-section") as HTMLElement).hidden);

    // The group order: saved for this viewer, and not another person's.
    await page.locator("#group-by").selectOption("status");
    await page.getByRole("button", { name: "⇅ Group order" }).click();
    const dialog = page.locator("#order-dialog");
    await dialog.waitFor();
    const firstStatus = await page.locator("#order-list li").first().textContent();
    await page.locator("#order-list li").nth(1).getByRole("button", { name: /^Move .+ up$/ }).click();
    assert.notEqual(await page.locator("#order-list li").first().textContent(), firstStatus);
    const orderSaved = page.waitForResponse((answer: any) => answer.url().endsWith("/api/group-order"));
    await page.getByRole("button", { name: "Save order" }).click();
    assert.equal((await orderSaved).status(), 200);
    await dialog.waitFor({ state: "hidden" });
    const savedOrder = (await getUser(OWNER_IDS[owner])).activityGroupOrder;
    assert.ok(Array.isArray(savedOrder) && savedOrder[0] !== "error", `${owner}: the order is saved: ${JSON.stringify(savedOrder)}`);
    assert.equal((await getUser(PARTNER[owner]))?.activityGroupOrder, undefined, `${owner}: another person's order is untouched`);
    await page.reload();
    await loaded(page);
    await page.getByRole("button", { name: "⇅ Group order" }).click();
    assert.notEqual(await page.locator("#order-list li").first().textContent(), firstStatus, `${owner}: the order survives a reload`);
    await page.locator("#order-cancel").click();

    // The meters: one per subscription account (an API key is not one), and the way to the cards.
    const meters = page.locator("#subscription-quick .subscription-quick");
    await meters.nth(1).waitFor();
    assert.equal(await meters.count(), 2, owner);
    assert.match(await page.locator("#subscription-quick").innerText(), /63%/);
    assert.doesNotMatch(await page.locator("#subscription-quick").innerText(), /API fixture/);
    await openActivityPageMenu(page);
    await page.getByRole("link", { name: "Subscriptions", exact: true }).click();
    await page.waitForURL(`${tab.home}/subscriptions`);
    await page.locator(".subscription-card").nth(1).waitFor();
    await openActivityPageMenu(page);
    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await page.waitForURL(tab.home);
    await loaded(page);

    // The header: the agent, the meters, the navigation, Call and the theme switch share one row.
    for (let width = 2400; width >= 1240; width -= 160) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))));
      const oneRow = await page.evaluate(() => {
        const items = [".agent", "#subscription-quick", ".page-nav", "#call-agent", "#theme-toggle"].map(selector => globalThis.document.querySelector(selector)!.getBoundingClientRect());
        const middle = (items[0].top + items[0].bottom) / 2;
        return items.every(box => box.top <= middle && box.bottom >= middle);
      });
      assert.equal(oneRow, true, `${owner} ${width}px: the header controls share one row`);
    }

    // Mark All Done on a phone and on a desktop: confirmed, it closes every open thread the
    // person started, those outside the search included.
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const search = page.locator("#search");
      await search.fill(handoff.title);
      await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads .thread-title").length === 1);
      if (width === 390) {
        await page.locator("#mark-all-done").click();
        await page.locator("#all-done-dialog").waitFor();
        await page.locator("#all-done-cancel").click();
        await page.locator("#all-done-dialog").waitFor({ state: "hidden" });
        assert.equal(await count(page, "active").textContent(), "3", `${owner}: Cancel closes nothing`);
        continue;
      }
      await page.locator("#mark-all-done").click();
      await page.locator("#all-done-dialog").waitFor();
      const all = page.waitForResponse((answer: any) => answer.url().endsWith("/api/completion-all"));
      await page.locator("#all-done-confirm").click();
      assert.equal((await all).status(), 200);
      await counted(page, "active", 0);
      await search.fill("");
      await selectActivityFilter(page, "done");
      await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads .thread-title").length === 3);
      assert.ok((await titles(page)).includes(outside.title), `${owner}: a thread outside the search is closed too`);
    }
    await clean(tab, owner);
  }
});

test("hostile text stays text, the theme switch is saved with the session's token, status groups and the running clock, and a refused Done is put back", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  const s = await serve(t);
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const [primary] = CONVERSATIONS[owner];
    const hostile = await s.thread(owner, primary, `${owner} <img src=x onerror="globalThis.pwned=1"> title`, { at: Date.now() - 60_000 });
    const idle = await s.thread(owner, primary, `${owner} idle work`, { at: Date.now() - 50_000 });
    const working = await s.thread(owner, primary, `${owner} running work`, { at: Date.now() - 40_000 });
    getDb().prepare("INSERT INTO active_runs(id,data) VALUES(?,?)").run(`run-${owner}`, JSON.stringify({ channelId: working.channelId, threadKey: working.threadTs, startedAt: Date.now() - 65_000 }));
    await setUser(OWNER_IDS[owner], { activityGroupBy: "status" });
    const tab = await open(browser, await s.link(owner));
    const { page } = tab;

    // The title is text: no element from it, nothing ran.
    await page.getByRole("link", { name: hostile.title, exact: true }).waitFor();
    assert.equal(await page.locator("#threads img").count(), 0, owner);
    assert.equal(await page.evaluate(() => (globalThis as any).pwned), undefined);

    // Status groups: named on their first row; the running thread shows a clock that moves.
    const groups = await page.$$eval("#threads tr[data-group]", (rows: HTMLElement[]) => rows.map(row => row.dataset.group));
    assert.ok(groups.length >= 2, `${owner}: ${JSON.stringify(groups)}`);
    const clock = page.locator("#threads tr.s-working .elapsed");
    await clock.waitFor();
    const before = await clock.textContent();
    assert.match(before, /^1m/, `${owner}: the running time`);
    await page.waitForFunction((first: string) => globalThis.document.querySelector("#threads tr.s-working .elapsed")?.textContent !== first, before, { timeout: 5000 });
    getDb().prepare("DELETE FROM active_runs WHERE id=?").run(`run-${owner}`);

    // The theme switch: the opposite theme, saved to the account with the session's token.
    const theme = page.waitForRequest((request: any) => request.url().endsWith("/api/theme") && request.method() === "POST");
    await page.locator("#theme-toggle").click();
    const sent = await theme;
    const boot = await page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));
    assert.equal(sent.headers()["x-cg-csrf"], boot.csrf);
    const chosen = await page.evaluate(() => globalThis.document.documentElement.dataset.theme ?? "system");
    for (let i = 0; i < 20 && (await getUser(OWNER_IDS[owner])).activityTheme === undefined; i++) await page.waitForTimeout(50);
    assert.equal((await getUser(OWNER_IDS[owner])).activityTheme, chosen === "system" ? "system" : chosen, `${owner}: the theme is saved`);

    // A refused Done: the row comes back and the page says so.
    await page.route("**/api/completion", (route: any) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
    await openActivityRowActions(page, idle.title);
    await button(page, `Mark done: ${idle.title}`).click();
    await page.getByRole("link", { name: idle.title, exact: true }).waitFor();
    await page.waitForFunction(() => (globalThis.document.getElementById("notice")?.textContent ?? "") !== "");
    assert.equal(await button(page, `Mark done: ${idle.title}`).count(), 1, `${owner}: the row is put back`);
    await page.unroute("**/api/completion");
    await clean(tab, owner);
  }
});

test("a 1,000-row snapshot renders, filters and takes a live update within budget, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  // Budgets (a CI runner is slower than a desk machine): the first full render, a search keystroke
  // over all rows, and a live snapshot that changes rows.
  const BUDGET = { render: 4000, search: 1500, update: 1500 };
  const s = await serve(t);
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const [primary, second] = CONVERSATIONS[owner];
    await s.thread(owner, primary, `${owner} template`);
    const tab = await open(browser, await s.link(owner));
    const { page, home } = tab;
    // The person's own row facts, as the server declares them, copied onto 1,000 rows.
    const real = await page.evaluate(async () => {
      const boot = JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!);
      return (await (await fetch(`${boot.base}/api/threads`, { cache: "no-store" })).json());
    });
    const template = real.rows[0];
    const statuses = ["working", "waiting", "error", "idle", "later", "done"];
    const rows = Array.from({ length: 1000 }, (_, index) => ({
      ...template, threadTs: `${template.threadTs}-${index}`, title: `Row ${String(index).padStart(4, "0")}`, comment: "",
      channelId: index % 2 ? primary : second, channelName: NAMES[index % 2 ? primary : second],
      status: statuses[index % statuses.length], dismissed: false, pinned: false, lastMessageMs: Date.now() - index * 60_000,
      url: `${template.url.split("/open/")[0]}/open/${encodeURIComponent(index % 2 ? primary : second)}/${index}`,
    }));
    const snapshot = { ...real, rows, counts: undefined, more: {} };
    const body = JSON.stringify(snapshot);
    await page.route("**/api/threads", (route: any) => route.request().method() === "GET" ? route.fulfill({ status: 200, contentType: "application/json", body }) : route.continue());
    // The stream is held, then answers with a snapshot that changes rows.
    let release!: (value: string) => void;
    const held = new Promise<string>(resolve => { release = resolve; });
    let first = true;
    await page.route((url: URL) => url.pathname.endsWith("/stream"), async (route: any) => {
      if (!first) return route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" }, body: "retry: 600000\n\n" });
      first = false;
      await route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" }, body: await held });
    });
    await setUser(OWNER_IDS[owner], { activityGroupBy: "status" });
    const started = Date.now();
    await page.goto(home);
    // Active lists every open thread, those delayed for later included.
    const shown = 1000 - rows.filter(row => row.status === "done").length;
    await page.waitForFunction((wanted: number) => globalThis.document.querySelectorAll("#threads tr").length === wanted, shown, { timeout: 30_000 });
    const render = Date.now() - started;
    t.diagnostic(`${owner}: 1,000-row snapshot rendered (${shown} active rows) in ${render} ms`);
    assert.ok(render < BUDGET.render, `${owner}: first render ${render} ms`);

    // A search keystroke over every row.
    const search = page.locator("#search");
    await search.click();
    const typed = Date.now();
    await search.press("9");
    await page.waitForFunction(() => [...globalThis.document.querySelectorAll("#threads .thread-title")].every(node => node.textContent!.includes("9")));
    const searched = Date.now() - typed;
    t.diagnostic(`${owner}: search over 1,000 rows in ${searched} ms`);
    assert.ok(searched < BUDGET.search, `${owner}: search ${searched} ms`);
    await search.fill("");
    await page.waitForFunction((wanted: number) => globalThis.document.querySelectorAll("#threads tr").length === wanted, shown);

    // A live snapshot: one title and every working row's status change.
    const changed = { ...snapshot, rows: rows.map(row => row.title === "Row 0003" ? { ...row, title: "Row 0003 renamed" } : row.status === "working" ? { ...row, status: "idle" } : row) };
    const sent = Date.now();
    release(`retry: 600000\n\nevent: threads\ndata: ${JSON.stringify(changed)}\n\n`);
    await page.waitForFunction(() => [...globalThis.document.querySelectorAll("#threads .thread-title")].some(node => node.textContent === "Row 0003 renamed")
      && !globalThis.document.querySelector("#threads tr.s-working"), undefined, { timeout: 30_000 });
    const update = Date.now() - sent;
    t.diagnostic(`${owner}: live 1,000-row update applied in ${update} ms`);
    assert.ok(update < BUDGET.update, `${owner}: live update ${update} ms`);
    await page.unroute("**/api/threads");
    await clean(tab, owner);
  }
});
