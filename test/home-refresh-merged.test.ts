// Repeated App Home Refresh presses are merged, paced and read through Home's own Slack client
// (registry case HOME-REFRESH-MERGED-01). Before the fix every press started a full forced
// re-check of its own on the client card clicks share, and the re-checks queued behind each
// other's rate-limit pauses for half an hour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { createHomePublisher, HOME_REFRESH_MS } = await import("../src/slack/home-tabs.js");
const { HOME_FORCED_REFRESH_MIN_MS, homeRefreshLine, homeThreadBlocks } = await import("../src/slack/home-threads.js");
const { createHomeThreadReader } = await import("../src/slack/home-thread-reader.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const { indexSlackThread } = await import("../src/gateway/slack-threads.js");
const { storedConversationInfo, storedPublicListing } = await import("./fixtures/slack-stored-privacy.ts");

type State = Record<string, unknown>;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const press = (page = 0): State => ({ filter: "active", page, forceThreads: true, discoverThreads: true });
// The automatic refresh is not under test here: its timer never fires.
const noTimers = { setTimer: (() => ({ unref() {} })) as unknown as typeof setTimeout, clearTimer: (() => {}) as typeof clearTimeout };

test("the minimum interval between two re-checks is Home's own pacing", () => {
  assert.equal(HOME_FORCED_REFRESH_MIN_MS, 15_000);
  assert.equal(HOME_FORCED_REFRESH_MIN_MS, HOME_REFRESH_MS);
});

test("many rapid presses run one forced re-check and at most one follow-up, which honours the last press", async () => {
  const gate = deferred(); const renders: State[] = []; const sent: unknown[] = [];
  let clock = 1_000_000;
  const publish = createHomePublisher(async (_client: unknown, _user: string, state: State) => {
    renders.push(state);
    if (renders.length === 1) await gate.promise;
    return { type: "home", page: state.page };
  }, { ...noTimers, now: () => clock });
  const client = { views: { publish: async ({ view }: { view: unknown }) => { sent.push(view); } } };
  const first = publish(client, "U_PRESS", press(0));
  const merged = Array.from({ length: 59 }, (_, n) => publish(client, "U_PRESS", press(n % 3)));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renders.length, 1, "presses while a refresh runs start no render and no Slack read");
  clock += 1_600;
  gate.resolve();
  assert.equal(await first, true);
  const results = await Promise.all(merged);
  assert.ok(results.every((value) => value === true));
  assert.equal(renders.length, 2, "one follow-up, never a backlog");
  assert.equal(renders[0].forceThreads, true);
  assert.equal(renders[1].forceThreads, undefined, "the follow-up re-renders what is known, no forced re-check");
  assert.equal(renders[1].discoverThreads, undefined);
  assert.equal(renders[1].page, 58 % 3, "the last press's view is the one shown");
  assert.equal(renders[1].refreshServed, true);
  assert.equal(renders[1].refreshedAt, renders[0].refreshedAt, "it names the time of the check it shows");
  assert.equal(sent.length, 2);
  await publish.stop();
});

test("a press inside the minimum interval is served from the last check; one after it re-checks", async () => {
  const renders: State[] = []; let clock = 5_000_000;
  const publish = createHomePublisher(async (_c: unknown, _u: string, state: State) => { renders.push(state); return {}; },
    { ...noTimers, now: () => clock });
  const client = { views: { publish: async () => {} } };
  await publish(client, "U_PACE", press());
  clock += HOME_FORCED_REFRESH_MIN_MS - 1;
  await publish(client, "U_PACE", press());
  clock += 1;
  await publish(client, "U_PACE", press());
  assert.deepEqual(renders.map((state) => state.forceThreads === true), [true, false, true]);
  assert.equal(renders[1].refreshServed, true);
  assert.equal(renders[2].refreshedAt, clock);
  // Load older threads served from the last check keeps its history batch (no forced re-check).
  clock += 1;
  await publish(client, "U_PACE", { ...press(), loadOlder: true });
  assert.equal(renders[3].forceThreads, undefined); assert.equal(renders[3].discoverThreads, true);
  // Another person is paced on their own.
  await publish(client, "U_OTHER", press());
  assert.equal(renders[4].forceThreads, true);
  await publish.stop();
});

test("a navigation after a merged press drops the follow-up instead of repainting over it", async () => {
  const gate = deferred(); const renders: State[] = []; const sent: unknown[] = [];
  const publish = createHomePublisher(async (_c: unknown, _u: string, state: State) => {
    renders.push(state);
    if (renders.length === 1) await gate.promise;
    return { tab: state.tab || "activity" };
  }, { ...noTimers });
  const client = { views: { publish: async ({ view }: { view: unknown }) => { sent.push(view); } } };
  const first = publish(client, "U_NAV", press());
  const merged = publish(client, "U_NAV", press(1));
  await publish(client, "U_NAV", { tab: "connections" });
  gate.resolve();
  assert.equal(await first, false, "the refresh the navigation superseded is not published");
  assert.equal(await merged, false);
  assert.deepEqual(sent, [{ tab: "connections" }]);
  assert.equal(renders.length, 2);
  await publish.stop();
});

// A Home whose content depends on what decides the real view: the tab, filter and page, the
// press note and the threads (`threads.value`, changed by a test to stand for a thread's state).
function homeFixture(start: number) {
  const clock = { value: start }; const threads = { value: "two open threads" };
  const reads: State[] = []; const renders: State[] = []; const sent: unknown[] = [];
  const failures = { next: 0 };
  const publish = createHomePublisher(async (_c: unknown, _u: string, state: State) => {
    renders.push(state);
    if (state.forceThreads === true) reads.push(state); // the only render that re-checks Slack
    return { type: "home", blocks: [state.tab || "activity", state.filter || "active", state.page || 0, threads.value,
      homeRefreshLine(state as { refreshedAt?: number; refreshServed?: boolean })] };
  }, { ...noTimers, now: () => clock.value });
  const client = { views: { publish: async ({ view }: { view: unknown }) => {
    if (failures.next > 0) { failures.next--; throw new Error("views.publish failed"); }
    sent.push(view);
  } } };
  return { clock, threads, reads, renders, sent, failures, publish, client };
}

test("a 15-press burst inside one window makes one Slack check and exactly two publishes", async () => {
  const home = homeFixture(7_000_000); const gate = deferred();
  const publish = createHomePublisher(async (_c: unknown, _u: string, state: State) => {
    if (state.forceThreads === true) await gate.promise;
    home.renders.push(state);
    return { type: "home", blocks: [state.page || 0, homeRefreshLine(state as never)] };
  }, { ...noTimers, now: () => home.clock.value });
  const results: Promise<unknown>[] = [publish(home.client, "U_BURST", press())];
  for (let n = 0; n < 4; n++) results.push(publish(home.client, "U_BURST", press())); // during the check
  home.clock.value += 1_500; gate.resolve();
  await Promise.all(results);
  for (let n = 0; n < 10; n++) { // after the check, every 350 ms, all inside the 15 s window
    home.clock.value += 350;
    assert.equal(await publish(home.client, "U_BURST", press()), true, "every press is answered");
  }
  assert.equal(home.renders.filter((state) => state.forceThreads === true).length, 1, "one Slack check");
  assert.equal(home.sent.length, 2, "'Refreshed at' once, then 'Already refreshed at' once; nothing after");
  assert.match(JSON.stringify(home.sent[0]), /Refreshed at/);
  assert.match(JSON.stringify(home.sent[1]), /Already refreshed at/);
  await publish.stop();
});

test("inside the window a changed page, filter, tab or thread still publishes", async () => {
  const home = homeFixture(8_000_000); const { publish, client, sent } = home;
  await publish(client, "U_CHANGE", press(0));
  await publish(client, "U_CHANGE", press(0));
  await publish(client, "U_CHANGE", press(0));
  assert.equal(sent.length, 2);
  await publish(client, "U_CHANGE", press(1)); // another page
  assert.equal(sent.length, 3);
  await publish(client, "U_CHANGE", press(1));
  assert.equal(sent.length, 3, "the same page again is the view already shown");
  home.threads.value = "one open thread"; // a thread's state changed
  await publish(client, "U_CHANGE", press(1));
  assert.equal(sent.length, 4);
  await publish(client, "U_CHANGE", { filter: "done", page: 0 }); // a filter choice
  await publish(client, "U_CHANGE", { tab: "connections" }); // a tab switch
  await publish(client, "U_CHANGE", { filter: "active", page: 1, tab: "activity" }); // back again
  assert.equal(sent.length, 7, "navigation always publishes");
  await publish(client, "U_CHANGE", press(1));
  assert.equal(sent.length, 8, "a press after a navigation publishes its view");
  assert.equal(home.reads.length, 1, "still one Slack check in the window");
  await publish.stop();
});

test("a failed publish is not remembered: the next press publishes again", async () => {
  const home = homeFixture(9_000_000); const { publish, client, sent } = home;
  await publish(client, "U_FAIL", press());
  home.failures.next = 1;
  await assert.rejects(publish(client, "U_FAIL", press()), /views.publish failed/);
  await publish(client, "U_FAIL", press());
  assert.equal(sent.length, 2, "the served view is published by the press after the failure");
  await publish(client, "U_FAIL", press());
  assert.equal(sent.length, 2);
  await publish.stop();
});

test("a press after the window re-checks Slack and publishes", async () => {
  const home = homeFixture(10_000_000); const { publish, client, sent } = home;
  await publish(client, "U_AFTER", press());
  await publish(client, "U_AFTER", press());
  await publish(client, "U_AFTER", press());
  home.clock.value += HOME_FORCED_REFRESH_MIN_MS;
  await publish(client, "U_AFTER", press());
  assert.equal(home.reads.length, 2);
  assert.equal(sent.length, 3);
  assert.match(JSON.stringify(sent[2]), /"Refreshed at/);
  await publish.stop();
});

test("the press note says when the threads were last re-checked, never a silent no-op", () => {
  assert.equal(homeRefreshLine({}), "");
  const at = Date.UTC(2026, 11, 14, 10, 42, 7);
  assert.match(homeRefreshLine({ refreshedAt: at }), /^Refreshed at <!date\^\d+\^\{time_secs\}\|10:42:07 UTC>\.$/);
  const served = homeRefreshLine({ refreshedAt: at, refreshServed: true });
  assert.match(served, /^Already refreshed at <!date.*>; showing that check\. Refresh checks Slack again 15 seconds after the last check\.$/);
  const blocks = homeThreadBlocks({ rows: [], refreshedAt: at, refreshServed: true });
  assert.ok(blocks.some((block: any) => block.type === "context" && block.elements[0].text === served));
  assert.ok(!JSON.stringify(homeThreadBlocks({ rows: [] })).includes("efreshed at"), "an ordinary render shows no press note");
});

test("a rate-limited Home read makes the reader wait Slack's retry-after instead of asking again", async () => {
  let clock = 0; let calls = 0;
  const reader = createHomeThreadReader({ now: () => clock });
  const client = { chat: { getPermalink: async () => {
    calls++;
    throw Object.assign(new Error("A rate-limit has been reached"), { code: "slack_webapi_rate_limited_error", retryAfter: 10 });
  } } };
  await assert.rejects(reader.permalink(client, "C_RATE", "1.000001"), /rate-limit/);
  await assert.rejects(reader.permalink(client, "C_RATE", "2.000001"), (error: any) => error.code === "slack_webapi_rate_limited_error");
  assert.equal(calls, 1, "no Slack call while Slack asked Home to wait");
  clock += 10_000;
  await assert.rejects(reader.permalink(client, "C_RATE", "3.000001"));
  assert.equal(calls, 2, "reads resume after the wait");
});

test("Home renders read through Home's own client and publish through the listener's", async () => {
  const { register } = await import("../src/slack/handlers/home.ts");
  await setUser("U_HOMEREAD", { approved: true, isAdmin: false, nudges: false });
  await upsertChannelEntry("C_HOMEREAD", { name: "#homeread", type: "channel" });
  const entry = await getChannelEntry("C_HOMEREAD");
  await saveChannelMeta(entry.slug, { access: "approved" });
  getDb().prepare("DELETE FROM slack_threads").run();
  const message = { ts: "100.000001", user: "U_HOMEREAD", text: "Task" };
  indexSlackThread({ channelId: "C_HOMEREAD", slug: entry.slug, root: message, agentEngaged: true });
  const readCalls: string[] = [];
  const homeReadClient = {
    auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    users: { conversations: storedPublicListing, info: async () => ({ user: { name: "x" } }) },
    conversations: {
      info: storedConversationInfo,
      replies: async () => { readCalls.push("conversations.replies"); return { messages: [message] }; },
      members: async () => ({ members: ["U_HOMEREAD"] }),
    },
    chat: { getPermalink: async () => { readCalls.push("chat.getPermalink"); return { permalink: "https://example.slack.com/p1" }; } },
  };
  const published: unknown[] = [];
  const listener = { views: { publish: async (args: unknown) => { published.push(args); } } };
  const events = new Map<string, (args: unknown) => Promise<void>>();
  const app = { event: (name: string, fn: (args: unknown) => Promise<void>) => events.set(name, fn),
    action: () => {}, view: () => {}, stop: async () => {} };
  register(app as never, { teamId: "T_TEST", activeAppContexts: { update: () => {} } as never, homeReadClient });
  await events.get("app_home_opened")!({ event: { user: "U_HOMEREAD", tab: "home" }, client: listener });
  assert.equal(published.length, 1, "views.publish went through the listener client");
  assert.ok(readCalls.includes("conversations.replies") && readCalls.includes("chat.getPermalink"), "thread reads went through Home's own client");
  await (app.stop as () => Promise<void>)();
});
