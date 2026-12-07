// The Activity feed composed from the versioned dashboard release (ui/activity/feed/compose,
// stream, quick-meters), mounted inside the Activity chrome on an in-memory harness page (there is
// no page entry yet), in a real Chromium under the release's exact policy, for a Slack person with
// a linked Microsoft Teams account, a Teams-only and a Google-Chat-only person, each signed in
// through the real link exchange, over the real routes, stream and stores:
//   - the subscription meters render in the header, with their tooltip;
//   - a stream the server drops says "Reconnecting…", reloads the feed and reconnects by itself;
//   - a live update (a comment saved in another tab) changes its row while the focus, the text and
//     the caret stay in the search field, with no reload of the feed;
//   - a row's Call opens the voice-call panel bound to that thread, on each person's own chat system;
//   - a row's Settings opens the thread's Settings dialog;
//   - the stream's access-ended ends the page (the notice, the badge, no rows) and the stream stays
//     closed;
//   - nothing violates the page's policy.
// And, on a harness whose stream events the test fires itself (the stream's own word, which the
// chrome's badge cannot produce): a long outage says "Updates delayed" through a later failed
// reconnect and a stream that reopens before any snapshot, until a snapshot arrives; the stream
// alone ends the page on access-ended when the chrome does not follow the stream; leaving the page
// stops the stream and a page restored from the back-forward cache reloads.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string): Promise<Record<string, any>> => import(name);
const { getDb } = await load("../src/db/index.js");
const { saveSettings } = await load("../src/config/settings.js");
const { setUser, saveChannelMeta, getChannelEntry, upsertChannelEntry } = await load("../src/config/store.js");
const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { indexSlackThread } = await load("../src/gateway/slack-threads.js");
// The Slack person's threads come from the real Slack index (the fixture's default lists none).
const { activityThreadSnapshot } = await load("../src/slack/home-threads.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });

type Owner = "slack" | "teams" | "gchat";
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
// Each person's conversation on their own chat system, and its name.
const SPEC: Record<Owner, { prefix: string; channelId: string; name: string }> = {
  slack: { prefix: "S", channelId: "CLIVE1", name: "live" },
  teams: { prefix: "T", channelId: "teams:19:live@thread.tacv2", name: "Live desk" },
  gchat: { prefix: "G", channelId: "gchat:spaces/LIVE", name: "live space" },
};
const SESSION_ENDED = "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.";

// The harness page: the Activity chrome and the composed feed. Test-only: part of the in-memory
// release the test serves, never of the shipped one.
const HARNESS = `import { activitySurface } from "../../kit/page.js";
import { mountChrome } from "../chrome.js";
import { mountFeed } from "../feed/compose.js";
const surface = activitySurface();
const chrome = mountChrome(document.getElementById("cg-app"), surface);
const feed = mountFeed(chrome, surface);
globalThis.__feed = feed;
`;
const harnessSource = () => overlaySource({
  files: { "activity/pages/feed-live-harness.js": HARNESS },
  activity: [{ view: "feed-live-harness", label: "Feed live harness", order: 92, paths: ["feed-live-harness"], entry: "activity/pages/feed-live-harness.js",
    styles: ["kit/kit.css", "activity/chrome.css", "views/subscriptions.css", "views/thread-settings.css", "activity/call-overlay.css",
      "activity/feed/table.css", "activity/feed/dialogs.css", "activity/feed/compose.css"] }],
});

const subscriptions = async () => ({
  refreshAfterSeconds: 600,
  subscriptions: [
    { provider: "claude", harness: "claude", kind: "subscription", status: "ok", name: "Claude", plan: "Max",
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 63, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }], updatedAt: new Date().toISOString(), stale: false },
    { provider: "codex", harness: "codex", kind: "subscription", status: "ok", name: "Codex", plan: "Pro",
      windows: [{ id: "five", label: "5 hours", usedPercent: 92, resetsAt: null }], updatedAt: new Date().toISOString(), stale: false },
    { provider: "qwen", harness: "claude", kind: "api-key", status: "api-key", name: "Qwen", windows: [], message: "Billed per use." },
  ],
});

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "sessions", "followup_done", "platform_thread_messages", "platform_thread_participants", "platform_threads",
    "slack_thread_participants", "slack_threads", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

// The Slack client: the threads' roots (who started each) and membership.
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

let serial = 300_000;
// Each person's two threads in their own conversation, indexed as the Slack index or the other
// chat systems' thread records do it.
async function fixtures(roots: Map<string, Record<string, string>>) {
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { prefix, channelId, name } = SPEC[owner];
    await upsertChannelEntry(channelId, { name, type: "channel" });
    const slug = (await getChannelEntry(channelId)).slug;
    await saveChannelMeta(slug, { access: "approved" });
    for (const word of ["Alpha", "Bravo"]) {
      const title = `${prefix} ${word}`;
      if (owner === "slack") {
        const root = { ts: `${serial++}.000001`, user: OWNER_IDS[owner], text: title };
        roots.set(`${channelId}:${root.ts}`, root);
        assert.ok(indexSlackThread({ channelId, slug, root, agentEngaged: true }));
      } else {
        const key = owner === "gchat" ? `spaces/LIVE/threads/${serial++}` : String(1_700_000_000_000 + serial++);
        assert.ok(recordPlatformThreadRequest({ channelId, slug, threadKey: key, messageId: owner === "gchat" ? key.replace("/threads/", "/messages/") : key,
          userId: OWNER_IDS[owner], title, opened: true, threaded: true }));
      }
    }
  }
}

const base = (page: any) => page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!).base as string);
const titles = (page: any) => page.$$eval("#threads .thread-title, #pinned-threads .thread-title", (nodes: Element[]) => nodes.map(node => node.textContent).sort());
const button = (page: any, name: string) => page.getByRole("button", { name, exact: true });

test("the composed feed: meters, a dropped stream reconnecting, a live update under the search field's focus, Call and Settings from a row, and an ended session, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  const { client, roots } = slackClient();
  await fixtures(roots);
  const f = await activityApp(t, { source: harnessSource(), options: { getClient: () => client, snapshot: activityThreadSnapshot, readSubscriptions: subscriptions } });
  const browser = await launchBrowser(t);

  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { prefix } = SPEC[owner];
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    let harness = false;
    const requests: { path: string; method: string; at: number }[] = [];
    page.on("request", (request: any) => { if (harness) requests.push({ path: new URL(request.url()).pathname, method: request.method(), at: Date.now() }); });
    page.on("response", (answer: any) => { if (harness && answer.status() >= 400 && !new URL(answer.url()).pathname.startsWith("/fonts/")) errors.push(`${answer.status()} ${new URL(answer.url()).pathname}`); });
    const csp = await cspCollector(page);
    const streams = () => requests.filter(request => request.path.endsWith("/stream"));
    const feedReads = () => requests.filter(request => request.path.endsWith("/api/threads") && request.method === "GET");

    await page.goto(await f.link(owner));
    await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
    const home = page.url();
    await page.goto("about:blank");
    // The harness's first stream is held, then answered with one snapshot and closed: the server
    // dropping it. Every later one reaches the real server.
    let release!: (body: string) => void;
    const held = new Promise<string>(resolve => { release = resolve; });
    let first = true;
    await page.route((url: URL) => url.pathname.endsWith("/stream"), async (route: any) => {
      if (!first) return route.continue();
      first = false;
      const body = await held;
      await route.fulfill({ status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" }, body });
    });

    harness = true;
    const response = await page.goto(`${home}/feed-live-harness`);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], /script-src [^;]*\/ui\/[0-9a-f]{64}\/;/, `${owner}: the release's policy`);
    await page.waitForFunction(() => /conversation/.test(globalThis.document.getElementById("result-count")?.textContent ?? "") && globalThis.document.getElementById("summary")?.textContent !== "Loading activity…");
    assert.deepEqual(await titles(page), [`${prefix} Alpha`, `${prefix} Bravo`], `${owner}: their own threads`);
    // Every text the connection badge and the feed's notice show, in order.
    await page.evaluate(() => {
      for (const [id, name] of [["connection-text", "__badge"], ["notice", "__notice"]]) {
        const node = globalThis.document.getElementById(id)!;
        const seen: string[] = [node.textContent ?? ""];
        (globalThis as any)[name] = seen;
        new (globalThis as any).MutationObserver(() => { if (seen.at(-1) !== node.textContent) seen.push(node.textContent ?? ""); }).observe(node, { childList: true, characterData: true, subtree: true });
      }
    });
    const badge = () => page.evaluate(() => [...(globalThis as any).__badge] as string[]);

    // The meters: one per subscription account, in the header, with their details on hover.
    const meters = page.locator("header.top #subscription-quick .subscription-quick");
    await meters.first().waitFor();
    assert.deepEqual(await page.locator("#subscription-quick .subscription-quick-name").allTextContents(), ["Claude", "Codex"], `${owner}: the subscriptions`);
    assert.match(await meters.first().getAttribute("aria-label"), /^Claude · Weekly 63% · Resets in /);
    assert.deepEqual(await meters.evaluateAll((nodes: Element[]) => nodes.map(node => node.className)), ["subscription-quick normal", "subscription-quick critical"]);
    assert.equal(await page.locator("#subscriptions-notice").textContent(), "");
    await meters.nth(1).hover();
    const tip = page.locator(".usage-tip");
    await tip.waitFor();
    assert.match(await tip.textContent(), /^Codex\n5 hours 92% · Reset time unavailable$/);
    const placed = await tip.evaluate((node: HTMLElement) => ({ left: globalThis.getComputedStyle(node).left, top: globalThis.getComputedStyle(node).top, box: node.getBoundingClientRect().top }));
    assert.notEqual(placed.left, "8px", `${owner}: placed under its meter`);
    assert.ok(placed.box > 0, `${owner}: below the header`);
    await page.mouse.move(700, 600);
    await tip.waitFor({ state: "hidden" });

    // The server drops the first stream after a failed snapshot and a good one: the failure is said
    // until the snapshot shows, the badge says Reconnecting…, the feed is read again, and the
    // browser reconnects to the real server.
    const snapshot = await page.evaluate(async (at: string) => (await fetch(`${at}/api/threads`, { cache: "no-store" })).json(), await base(page));
    for (const row of snapshot.rows) if (row.title === `${prefix} Bravo`) row.comment = "from the dropped stream";
    const readsBefore = feedReads().length;
    release(`retry: 300\n\nevent: threads-unavailable\ndata: {}\n\nevent: threads\ndata: ${JSON.stringify(snapshot)}\n\n`);
    const bravo = page.getByRole("textbox", { name: `Comment on: ${prefix} Bravo` });
    await page.waitForFunction(() => (globalThis as any).__badge.filter((text: string) => text === "Live updates").length >= 2, undefined, { timeout: 15_000 });
    const history = await badge();
    const live = history.indexOf("Live updates");
    assert.ok(live >= 0 && history.indexOf("Reconnecting…", live) > live && history.lastIndexOf("Live updates") > history.indexOf("Reconnecting…", live), `${owner}: ${history.join(" → ")}`);
    assert.equal(streams().length, 2, `${owner}: one reconnect`);
    assert.deepEqual(await page.evaluate(() => (globalThis as any).__notice), ["", "Activity couldn’t refresh. We’ll try again automatically.", ""], `${owner}: threads-unavailable is said`);
    assert.ok(feedReads().length > readsBefore, `${owner}: the feed is read again after the drop`);
    await page.waitForFunction((field: string) => (globalThis.document.querySelector(`input[aria-label="${field}"]`) as HTMLInputElement | null)?.value === "", `Comment on: ${prefix} Bravo`);
    assert.equal(await bravo.inputValue(), "", `${owner}: the server's own snapshot replaced the dropped one`);

    // A live update: a comment saved in another tab changes its row through the stream, while the
    // focus, the text and the caret stay in the search field and the feed is not read again.
    const search = page.locator("#search");
    await search.click();
    await search.pressSequentially("Alpha");
    await page.waitForFunction(() => globalThis.document.querySelectorAll("#threads .thread-title").length === 1);
    const readsBeforeUpdate = feedReads().length;
    const row = snapshot.rows.find((item: any) => item.title === `${prefix} Alpha`);
    const other = await f.signIn(owner);
    assert.equal((await f.post(other, "/api/comment", { channelId: row.channelId, threadTs: row.threadTs, comment: "seen in another tab" })).status, 200);
    const alpha = page.getByRole("textbox", { name: `Comment on: ${prefix} Alpha` });
    await page.waitForFunction((field: string) => (globalThis.document.querySelector(`input[aria-label="${field}"]`) as HTMLInputElement | null)?.value === "seen in another tab", `Comment on: ${prefix} Alpha`);
    assert.deepEqual(await page.evaluate(() => {
      const active = globalThis.document.activeElement as HTMLInputElement;
      return { id: active.id, value: active.value, caret: active.selectionStart };
    }), { id: "search", value: "Alpha", caret: 5 }, `${owner}: the search field keeps the focus`);
    assert.equal(feedReads().length, readsBeforeUpdate, `${owner}: the stream delivered it`);
    assert.equal(await alpha.getAttribute("title"), "seen in another tab");
    await search.fill("");

    // Call from a row: the panel opens bound to that thread (nothing starts until Start).
    const call = button(page, `Call the agent: ${prefix} Bravo`);
    await call.click();
    const panel = page.locator("#call-overlay");
    await panel.waitFor();
    assert.equal(await panel.locator(".call-binding").textContent(), `Will open in ${snapshot.rows.find((item: any) => item.title === `${prefix} Bravo`).channelName} · ${prefix} Bravo`, `${owner}: bound to the row's thread`);
    assert.equal(await page.locator("#call-agent").getAttribute("aria-pressed"), "true");
    assert.ok(!requests.some(request => request.path.includes("/call/")), `${owner}: no call was started`);
    await panel.locator(".call-hide").click();
    await panel.waitFor({ state: "hidden" });

    // Settings from a row: the thread's Settings dialog, filled from the server.
    await button(page, `Settings: ${prefix} Alpha`).click();
    const dialog = page.locator("#thread-settings-dialog");
    await dialog.waitFor();
    assert.equal(await page.locator("#thread-settings-thread").textContent(), `${prefix} Alpha`);
    await page.locator("#thread-settings-form label").first().waitFor();
    assert.deepEqual(await page.locator("#thread-settings-form label").allTextContents(), ["Harness", "Model", "Effort"], `${owner}: ${await page.locator("#thread-settings-error").textContent()}`);
    await page.locator("#thread-settings-cancel").click();
    await dialog.waitFor({ state: "hidden" });

    // Access ends: the stream says so; the page ends and its stream stays closed.
    const streamsBefore = streams().length;
    await setUser(OWNER_IDS[owner], { approved: false });
    await page.waitForFunction((words: string) => globalThis.document.getElementById("notice")?.textContent === words, SESSION_ENDED);
    assert.equal(await page.locator("#connection-text").textContent(), "Session ended");
    assert.deepEqual(await titles(page), [], `${owner}: nothing of the ended session stays on screen`);
    assert.equal(await page.locator("#subscription-quick").isHidden(), true);
    assert.equal(await page.locator("#search").isDisabled(), true);
    await page.waitForTimeout(2500);
    assert.equal(streams().length, streamsBefore, `${owner}: the stream is not reopened`);
    await setUser(OWNER_IDS[owner], { approved: true });

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], owner);
    assert.deepEqual(errors, [], owner);
    await ctx.close();
  }
});

// The harness whose stream the test drives: the surface's listen() is replaced by an in-page
// dispatcher (the same order as the kit's: the chrome's listeners first, then the stream's), so no
// EventSource opens and `__fire(event, data)` delivers an event. `?connection=off` mounts the
// chrome without its badge, so nothing but the stream listens to access-ended.
const DRIVEN = `import { activitySurface } from "../../kit/page.js";
import { mountChrome } from "../chrome.js";
import { mountFeed } from "../feed/compose.js";
const real = activitySurface();
const handlers = new Map();
const surface = { ...real, listen(event, handler) {
  if (!handlers.has(event)) handlers.set(event, new Set());
  handlers.get(event).add(handler);
  return () => handlers.get(event)?.delete(handler);
} };
globalThis.__fire = (event, data = "") => { for (const handler of [...(handlers.get(event) ?? [])]) handler(data); };
globalThis.__listeners = event => handlers.get(event)?.size ?? 0;
const connection = new URLSearchParams(location.search).get("connection") !== "off";
const chrome = mountChrome(document.getElementById("cg-app"), surface, { connection });
globalThis.__feed = mountFeed(chrome, surface);
`;
const drivenSource = () => overlaySource({
  files: { "activity/pages/feed-driven-harness.js": DRIVEN },
  activity: [{ view: "feed-driven-harness", label: "Feed driven harness", order: 93, paths: ["feed-driven-harness"], entry: "activity/pages/feed-driven-harness.js",
    styles: ["kit/kit.css", "activity/chrome.css", "views/subscriptions.css", "views/thread-settings.css", "activity/call-overlay.css",
      "activity/feed/table.css", "activity/feed/dialogs.css", "activity/feed/compose.css"] }],
});

test("the stream has the last word on the badge: Updates delayed survives a failed reconnect and a stale reopen; the stream alone ends the page; leaving stops it", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const { client, roots } = slackClient();
  await fixtures(roots);
  const f = await activityApp(t, { source: drivenSource(), options: { getClient: () => client, snapshot: activityThreadSnapshot, readSubscriptions: subscriptions } });
  const browser = await launchBrowser(t);

  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { prefix } = SPEC[owner];
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10_000);
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    const csp = await cspCollector(page);
    await page.goto(await f.link(owner));
    await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
    const home = page.url();
    const loaded = () => page.waitForFunction(() => /conversation/.test(globalThis.document.getElementById("result-count")?.textContent ?? ""));
    const badge = () => page.evaluate(() => {
      const node = globalThis.document.getElementById("connection")!;
      return `${node.className} | ${node.textContent}`;
    });
    const fire = (event: string, data = "") => page.evaluate(([name, body]: string[]) => (globalThis as any).__fire(name, body), [event, data]);

    // A long outage, on a fake clock.
    await page.clock.install();
    await page.goto(`${home}/feed-driven-harness`);
    await loaded();
    await fire("open");
    assert.equal(await badge(), "connection live | Live updates", owner);
    // The feed cannot be read while the stream is down.
    // Switched off below, never removed while the page runs (see steadyRoutes in ui-browser-fixture.ts).
    let failing = true;
    const threadsPath = (url: URL) => url.pathname.endsWith("/api/threads");
    await page.route(threadsPath, (route: any) => (failing ? route.fulfill({ status: 500, contentType: "application/json", body: "{}" }) : route.fallback()));
    await fire("error");
    assert.equal(await badge(), "connection reconnecting | Reconnecting…", owner);
    // Two minutes later the last update is older than 90 seconds.
    await page.clock.runFor(125_000);
    assert.equal(await badge(), "connection reconnecting | Updates delayed", owner);
    // The browser's next reconnect attempt fails: the chrome guesses Reconnecting…, the stream's word
    // stays (also once the feed read it triggers has failed).
    await fire("error");
    await page.clock.runFor(1_000);
    assert.equal(await badge(), "connection reconnecting | Updates delayed", `${owner}: a failed reconnect does not hide the delay`);
    await page.clock.runFor(61_000);
    assert.equal(await badge(), "connection reconnecting | Updates delayed", `${owner}: the next tick keeps it`);
    // The stream reopens, but nothing new has arrived yet: still delayed, not live.
    await fire("open");
    assert.equal(await badge(), "connection reconnecting | Updates delayed", `${owner}: a reopen with stale rows is not live`);
    // A snapshot arrives: live again.
    failing = false;
    const snapshot = await page.evaluate(async () => {
      const base = JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!).base as string;
      return (await fetch(`${base}/api/threads`, { cache: "no-store" })).text();
    });
    await fire("threads", snapshot);
    assert.equal(await badge(), "connection live | Live updates", `${owner}: a snapshot ends the delay`);
    assert.deepEqual(await titles(page), [`${prefix} Alpha`, `${prefix} Bravo`], owner);

    // Leaving the page stops the stream (its listeners go; the chrome's stay), and a page restored
    // from the back-forward cache reloads.
    const streamEvents = ["threads", "threads-unavailable", "access-ended", "error", "open"];
    const counts = () => page.evaluate((events: string[]) => events.map(event => (globalThis as any).__listeners(event)), streamEvents);
    assert.deepEqual(await counts(), [2, 1, 2, 2, 2], `${owner}: the chrome's and the stream's listeners`);
    await page.evaluate(() => globalThis.dispatchEvent(new (globalThis as any).PageTransitionEvent("pagehide", { persisted: true })));
    assert.deepEqual(await counts(), [1, 0, 1, 1, 1], `${owner}: only the chrome's remain`);
    assert.equal(await page.evaluate(() => (globalThis as any).__feed.stream.status()), "ended");
    await Promise.all([page.waitForEvent("load"), page.evaluate(() => globalThis.dispatchEvent(new (globalThis as any).PageTransitionEvent("pageshow", { persisted: true })))]);
    await loaded();

    // The chrome without its badge listens to nothing: the stream alone ends the page.
    await page.goto(`${home}/feed-driven-harness?connection=off`);
    await loaded();
    assert.equal(await page.locator("#connection").count(), 0, `${owner}: no badge`);
    assert.deepEqual(await counts(), [1, 1, 1, 1, 1], `${owner}: only the stream listens`);
    await fire("access-ended");
    await page.waitForFunction((words: string) => globalThis.document.getElementById("notice")?.textContent === words, SESSION_ENDED);
    assert.deepEqual(await titles(page), [], `${owner}: nothing of the ended session stays on screen`);
    assert.equal(await page.locator("#search").isDisabled(), true);
    assert.equal(await page.evaluate(() => (globalThis as any).__feed.stream.status()), "ended");
    assert.deepEqual(await counts(), [0, 0, 0, 0, 0], `${owner}: the stream stopped listening`);

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], owner);
    assert.deepEqual(errors, [], owner);
    await ctx.close();
  }
});
