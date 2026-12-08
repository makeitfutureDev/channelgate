// Automation notifications: who a result pings, where a failure goes and whom it pings, and who
// owns the automation. One module (gateway/automation-notify.ts) behind the Automations page, the
// admin console, the `schedules` tool (create, update) and the scheduler.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const notify = await import("../src/gateway/automation-notify.ts");
const store = await import("../src/config/schedules.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { buildSchedulePatch } = await import("../src/config/schedule-patch.js");
const scheduler = await import("../src/gateway/scheduler.js");
const view = await import("../src/gateway/automations-view.js");

const MIN = 60_000;
const base = new Date(2026, 8, 7, 9, 0).getTime();
const cronAt = (ms) => `${new Date(ms).getMinutes()} ${new Date(ms).getHours()} * * *`;

test("pings resolve the owner at post time; unset settings keep the old behavior", () => {
  assert.deepEqual(notify.resultPing({ createdBy: "UOWNER" }), { notify: "channel", notifyUserId: "" }, "unset result ping = the conversation");
  assert.deepEqual(notify.resultPing({ notify: "owner", createdBy: "UOWNER" }), { notify: "user", notifyUserId: "UOWNER" });
  assert.deepEqual(notify.resultPing({ notify: "owner", createdBy: "" }), { notify: "none", notifyUserId: "" }, "no owner, nobody to ping");
  assert.deepEqual(notify.resultPing({ notify: "user", notifyUserId: "<@UPAT>" }), { notify: "user", notifyUserId: "UPAT" });
  assert.deepEqual(notify.resultPing({ notify: "user", notifyUserId: "nora@example.com" }), { notify: "user", notifyUserId: "nora@example.com" }, "an email id keeps its @");
  assert.deepEqual(notify.failurePingOf({ createdBy: "UOWNER" }), { notify: "none", notifyUserId: "" }, "unset failure ping = nobody, as before");
  assert.equal(notify.failureDestination({}), "run-thread");
  assert.equal(notify.failureDestination({ failureNotify: false }), "none", "the old switch off = nowhere");
  assert.equal(notify.failureDestination({ failureNotify: false, failureDelivery: "webhook" }), "webhook", "an explicit destination wins");
  assert.equal(notify.webhookHost("https://hooks.example.com/abc?token=secret"), "hooks.example.com");
  assert.equal(notify.webhookHost("not a url"), "");
});

test("the notify validator checks people, threads and webhooks and keeps a saved webhook", async () => {
  const deps = { checkUrl: async (url) => { if (/internal/.test(url)) throw new Error("resolves to a private address"); }, validThread: (key) => /^\d+\.\d+$/.test(key) };
  const task = { kind: "task", channelId: "C1", createdBy: "UOWNER" };
  assert.deepEqual(await notify.buildNotifyPatch(task, { notify: "owner" }, deps), { patch: { notify: "owner" } });
  assert.match((await notify.buildNotifyPatch(task, { notify: "user" }, deps)).error, /choose a person/);
  assert.match((await notify.buildNotifyPatch(task, { failurePing: "user" }, deps)).error, /person to notify about failures/);
  assert.match((await notify.buildNotifyPatch(task, { failureDelivery: "thread", failureThread: "spaces/x" }, deps)).error, /existing thread/);
  assert.deepEqual((await notify.buildNotifyPatch(task, { failureDelivery: "thread", failureThread: "1790000000.000100" }, deps)).patch,
    { failureDelivery: "thread", failureNotify: true, failureThread: "1790000000.000100" });
  assert.match((await notify.buildNotifyPatch(task, { failureDelivery: "webhook" }, deps)).error, /webhook URL/);
  assert.match((await notify.buildNotifyPatch(task, { failureDelivery: "webhook", failureWebhook: "https://internal.example/x" }, deps)).error, /private address/);
  const saved = { ...task, failureDelivery: "webhook", failureWebhook: "https://hooks.example.com/a" };
  assert.deepEqual((await notify.buildNotifyPatch(saved, { failureDelivery: "webhook", failureWebhook: "" }, deps)).patch,
    { failureDelivery: "webhook", failureNotify: true }, "an empty URL keeps the saved one (the page never receives it)");
  assert.deepEqual((await notify.buildNotifyPatch(task, { failureDelivery: "none" }, deps)).patch, { failureDelivery: "none", failureNotify: false });
  assert.match((await notify.buildNotifyPatch({ ...task, kind: "reminder" }, { failurePing: "owner" }, deps)).error, /agent tasks/);
});

test("failure delivery: run thread, new message, DM, webhook, nowhere — and a failed webhook or DM falls back to the conversation", async () => {
  const posts = [];
  const hooks = [];
  const deps = (over = {}) => ({
    post: async (args) => { posts.push(args); return { ok: true }; },
    dm: async () => ({ ok: true }),
    webhook: async (url, payload, key) => { hooks.push({ url, payload, key }); return { ok: true }; },
    now: () => new Date("2026-12-07T10:00:00Z"),
    ...over,
  });
  const s = { id: "a1", channelId: "C1", description: "Daily trips", createdBy: "UOWNER", failurePing: "owner" };
  const notice = { slack: "⏰ Scheduled run failed: boom", runThread: "1790.1", runId: "r1", error: "boom" };

  assert.deepEqual(await notify.deliverAutomationFailure(s, notice, deps()), { destination: "run-thread", delivered: true });
  assert.deepEqual(posts.at(-1), { threadKey: "1790.1", slack: notice.slack, markdown: notice.slack, ping: { notify: "user", notifyUserId: "UOWNER" }, runThread: true });

  await notify.deliverAutomationFailure({ ...s, failureDelivery: "channel", failurePing: "channel" }, notice, deps());
  assert.equal(posts.at(-1).threadKey, "", "a new top-level message");
  assert.deepEqual(posts.at(-1).ping, { notify: "channel", notifyUserId: "" });

  const before = posts.length;
  assert.deepEqual(await notify.deliverAutomationFailure({ ...s, failureDelivery: "dm" }, notice, deps()), { destination: "dm", delivered: true });
  assert.equal(posts.length, before, "a DM posts nothing in the conversation");
  const dmFailed = await notify.deliverAutomationFailure({ ...s, failureDelivery: "dm" }, notice, deps({ dm: async () => null }));
  assert.equal(dmFailed.fallback, "channel");
  assert.match(posts.at(-1).slack, /direct message could not be opened/);

  const ok = await notify.deliverAutomationFailure({ ...s, failureDelivery: "webhook", failureWebhook: "https://hooks.example.com/x" }, notice, deps());
  assert.deepEqual(ok, { destination: "webhook", delivered: true });
  assert.deepEqual(hooks.at(-1).payload, { event: "automation.failed", automationId: "a1", name: "Daily trips", conversationId: "C1", owner: "UOWNER", runId: "r1", error: "boom", failedAt: "2026-12-07T10:00:00.000Z" });
  assert.equal(hooks.at(-1).key, "r1", "the run id is the idempotency key");

  const down = await notify.deliverAutomationFailure({ ...s, failureDelivery: "webhook", failureWebhook: "https://hooks.example.com/x" }, notice,
    deps({ webhook: async () => ({ ok: false, error: "It answered HTTP 500." }) }));
  assert.deepEqual(down, { destination: "webhook", delivered: true, fallback: "channel", webhookError: "It answered HTTP 500." });
  assert.equal(posts.at(-1).threadKey, "", "the fallback is a top-level message in the conversation");
  assert.match(posts.at(-1).slack, /hooks\.example\.com\) was not reached: It answered HTTP 500\. Posted here instead\./);
  assert.doesNotMatch(posts.at(-1).slack, /\/x/, "the URL's path (which may carry a token) is never posted");

  const count = posts.length;
  assert.deepEqual(await notify.deliverAutomationFailure({ ...s, failureDelivery: "none" }, notice, deps()), { destination: "none", delivered: false });
  assert.deepEqual(await notify.deliverAutomationFailure({ ...s, delivery: "dm-on-match" }, notice, deps()), { destination: "none", delivered: false }, "DM-on-match keeps its old quiet failures by default");
  assert.equal(posts.length, count);
});

test("the people directory lists approved users by chat system, never the API principal", () => {
  const people = notify.peopleDirectory({
    U1: { name: "Zed", approved: true }, U2: { name: "Amy", isAdmin: true }, U3: { name: "Pending" }, U4: { approved: true },
    "g@x.com": { name: "Gina", approved: true, platform: "googlechat" }, api: { name: "API", isAdmin: true },
  }, { isPlatform: (p) => ["slack", "googlechat", "msteams"].includes(p), defaultPlatform: "slack", skip: (id) => id === "api" });
  assert.deepEqual(people.slack.map((p) => p.name), ["Amy", "Zed"]);
  assert.deepEqual(people.googlechat.map((p) => p.id), ["g@x.com"]);
});

// ── owner changes, through the one validator every edit surface uses ─────────────────────────
async function conversation(id, { isDM = false, dmUserId = "", access = "approved" } = {}) {
  const entry = await upsertChannelEntry(id, { name: id.toLowerCase(), type: isDM ? "im" : "channel", isDM });
  await saveChannelMeta(entry.slug, { channelId: id, name: entry.name, type: isDM ? "im" : "channel", isDM, access, ...(dmUserId ? { dmUserId } : {}) });
  return entry;
}

test("only an admin can change the owner, and only to an approved person of that conversation", async () => {
  await setUser("U_OWN_A", { name: "Ada", approved: true, isAdmin: true });
  await setUser("U_OWN_B", { name: "Bob", approved: true });
  await setUser("U_OWN_PENDING", { name: "Pending" });
  await setUser("gchat-person@example.com", { name: "Gina", approved: true, platform: "googlechat" });
  await conversation("C_OWNERS");
  await conversation("C_ADMINS_ONLY", { access: "admins" });
  await conversation("D_OWNERS", { isDM: true, dmUserId: "U_OWN_A" });
  const row = (channelId, patch = {}) => ({ id: "x", channelId, kind: "task", createdBy: "U_OWN_A", ...patch });

  assert.match((await buildSchedulePatch(row("C_OWNERS"), { owner: "U_OWN_B" })).error, /Only an organization admin/);
  assert.deepEqual((await buildSchedulePatch(row("C_OWNERS"), { owner: "U_OWN_A" })).patch, {}, "naming the current owner is not a change");
  assert.deepEqual((await buildSchedulePatch(row("C_OWNERS"), { owner: "U_OWN_B" }, { allowOwner: true })).patch, { createdBy: "U_OWN_B" });
  assert.match((await buildSchedulePatch(row("C_OWNERS"), { owner: "U_OWN_PENDING" }, { allowOwner: true })).error, /approved user/);
  assert.match((await buildSchedulePatch(row("C_OWNERS"), { owner: "gchat-person@example.com" }, { allowOwner: true })).error, /same chat system/);
  assert.match((await buildSchedulePatch(row("C_ADMINS_ONLY"), { owner: "U_OWN_B" }, { allowOwner: true })).error, /not allowed to use this conversation/);
  assert.match((await buildSchedulePatch(row("D_OWNERS"), { owner: "U_OWN_B" }, { allowOwner: true })).error, /direct message/);
  assert.match((await buildSchedulePatch(row("C_OWNERS", { sudo: true }), { owner: "U_OWN_B" }, { allowOwner: true, allowSudo: true })).error, /owned by an organization admin/);
  assert.match((await buildSchedulePatch(row("C_OWNERS", { loop: true }), { owner: "U_OWN_B" }, { allowOwner: true })).error, /thread loop/);
});

test("the Automations page lets an admin hand over an automation, but not a member, and never echoes the webhook URL", async () => {
  await setUser("U_OWN_A", { name: "Ada", approved: true, isAdmin: true });
  await setUser("U_OWN_B", { name: "Bob", approved: true });
  const entry = await conversation("C_HANDOVER");
  const s = store.addSchedule({ channelId: "C_HANDOVER", slug: entry.slug, cron: "0 9 * * *", prompt: "check", createdBy: "U_OWN_B",
    failureDelivery: "webhook", failureWebhook: "https://hooks.example.com/path?token=secret" });
  const member = { user: { isAdmin: false }, allows: async () => true };
  const admin = { user: { isAdmin: true }, allows: async () => true };
  await assert.rejects(view.updateAutomation(member, "U_OWN_B", { ...entry, channelId: "C_HANDOVER" }, s.id, { owner: "U_OWN_A" }), /Only an organization admin/);
  const updated = await view.updateAutomation(admin, "U_OWN_A", { ...entry, channelId: "C_HANDOVER" }, s.id, { owner: "U_OWN_A", notify: "owner", failurePing: "owner" });
  assert.equal(updated.createdBy, "U_OWN_A");
  assert.equal(updated.failureWebhook, "https://hooks.example.com/path?token=secret", "saving without a URL keeps the saved webhook");
  const board = await view.automationBoard(admin, "U_OWN_A", { adminConsole: true });
  const item = board.automations.find((a) => a.id === s.id);
  assert.equal(item.failureWebhookHost, "hooks.example.com");
  assert.equal(item.failureDelivery, "webhook");
  assert.equal(item.notify, "owner");
  assert.equal(item.platform, "slack");
  assert.doesNotMatch(JSON.stringify(board), /token=secret/, "the URL (and its token) never rides the board");
  assert.ok(board.people.slack.some((p) => p.id === "U_OWN_B" && p.name === "Bob"));
});

// ── end to end through the scheduler ─────────────────────────────────────────────────────────
let posts;
let timer;
beforeEach(() => {
  getDb().exec("DELETE FROM schedules");
  store.saveSchedulerCursor(0);
  scheduler.resetSchedulerState();
  posts = [];
  timer = scheduler.startScheduler({ immediate: false, slack: { snapshot: () => ({ connected: true }), getClient: () => ({ chat: {
    postMessage: async (payload) => { posts.push(payload); return { ts: `1788771600.00000${posts.length}`, ok: true }; },
  }, conversations: { open: async ({ users }) => ({ ok: true, channel: { id: `D_${users}` } }) } }) } });
});
afterEach(() => clearInterval(timer));

function failingTask(patch) {
  const row = store.addSchedule({ channelId: "C_FAILNOTIFY", slug: "failnotify", kind: "task", cron: cronAt(base), prompt: "do it", description: "Nightly sync",
    createdBy: "U_FAIL_OWNER", notify: "none", ...patch });
  return store.updateSchedule(row.id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString() });
}
const boom = { runner: async () => { throw new Error("The selected model is unavailable."); } };

const automationButtonOf = (post) => post.blocks?.find((b) => b.type === "actions")?.elements?.[0];

test("a failed run posts a new top-level message pinging the owner when asked", async () => {
  const row = failingTask({ failureDelivery: "channel", failurePing: "owner" });
  await scheduler.tick(base, boom);
  const failure = posts.find((p) => /Scheduled run failed/.test(p.text));
  assert.equal(failure.text, "<@U_FAIL_OWNER> ⏰ Scheduled run failed: The selected model is unavailable.");
  assert.equal(failure.thread_ts, undefined, "a new message, not a reply in the run's thread");
  // Its only control opens the automation's settings (slack/reply-dashboard.js).
  const button = automationButtonOf(failure);
  assert.equal(button.action_id, "cg_reply_automation");
  assert.equal(JSON.parse(button.value).s, row.id);
  assert.equal(failure.blocks.find((b) => b.type === "actions").elements.length, 1);
});

test("every automation post leads its controls with ⏰ Automation: result, failure in the run thread, reminder", async () => {
  const ok = store.addSchedule({ channelId: "C_FAILNOTIFY", slug: "failnotify", kind: "task", cron: cronAt(base), prompt: "report", description: "Morning report",
    createdBy: "U_FAIL_OWNER", notify: "none" });
  store.updateSchedule(ok.id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString() });
  await scheduler.tick(base, { runner: async () => ({ engine: "claude", content: "All good." }) });
  const result = posts.find((p) => /All good/.test(JSON.stringify(p)));
  assert.ok(result, JSON.stringify(posts.map((p) => p.text)));
  assert.equal(automationButtonOf(result).action_id, "cg_reply_automation");
  assert.equal(JSON.parse(automationButtonOf(result).value).s, ok.id);
  assert.ok(result.blocks.find((b) => b.type === "actions").elements.some((b) => b.action_id === "cg_reply_dashboard"), "the usual menu follows");

  posts.length = 0; getDb().exec("DELETE FROM schedules"); scheduler.resetSchedulerState();
  const failed = failingTask({ failureDelivery: "run-thread" });
  await scheduler.tick(base, boom);
  const failure = posts.find((p) => /Scheduled run failed/.test(p.text));
  assert.equal(JSON.parse(automationButtonOf(failure).value).s, failed.id);
  assert.ok(failure.blocks.find((b) => b.type === "actions").elements.some((b) => b.action_id === "cg_reply_dashboard"), "in the run thread the menu follows");

  posts.length = 0; getDb().exec("DELETE FROM schedules"); scheduler.resetSchedulerState();
  const reminder = store.addSchedule({ channelId: "C_FAILNOTIFY", slug: "failnotify", kind: "reminder", cron: cronAt(base), prompt: "Stand-up", createdBy: "U_FAIL_OWNER", notify: "none" });
  store.updateSchedule(reminder.id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString() });
  await scheduler.tick(base, {});
  const posted = posts.find((p) => /Reminder/.test(p.text || ""));
  assert.ok(posted, JSON.stringify(posts));
  assert.equal(JSON.parse(automationButtonOf(posted).value).s, reminder.id);
});

test("an unreachable failure webhook falls back to the conversation and says why", async () => {
  // Stored directly: the editors refuse a private address, but a host can stop answering later.
  failingTask({ failureDelivery: "webhook", failureWebhook: "http://127.0.0.1:9/hook", failurePing: "channel" });
  await scheduler.tick(base, boom);
  const failure = posts.find((p) => /Scheduled run failed/.test(p.text));
  assert.ok(failure, `the failure is posted: ${JSON.stringify(posts.map((p) => p.text))}`);
  assert.match(failure.text, /^<!channel> ⏰ Scheduled run failed: The selected model is unavailable\./);
  assert.match(failure.text, /failure webhook \(127\.0\.0\.1:9\) was not reached: It could not be reached\. Posted here instead\./);
  assert.equal(failure.thread_ts, undefined);
});

test("failures set to nowhere post nothing; the legacy switch still works", async () => {
  failingTask({ failureDelivery: "none" });
  failingTask({ failureNotify: false });
  await scheduler.tick(base, boom);
  assert.equal(posts.filter((p) => /Scheduled run failed/.test(p.text || "")).length, 0);
});

// ── a run that finishes and REPORTS failed ───────────────────────────────────────────────────
// The run completes normally; its automation-result says `failed`. That failure goes where the
// automation's failures go, once, like a run that threw (QA AUT-OPEN-BUTTON-01).
const reportBlock = (status, summary) => `Tried the sync.\n\n\`\`\`automation-result\n${JSON.stringify({ status, summary, connections: [] })}\n\`\`\``;
const reportsFailed = { runner: async () => ({ engine: "claude", content: reportBlock("failed", "exit 1 from the sync script") }) };
const failureNotices = () => posts.filter((p) => /Scheduled task “Nightly sync” failed: exit 1 from the sync script/.test(p.text || ""));
const resultPosts = () => posts.filter((p) => /Tried the sync/.test(JSON.stringify(p)));

test("an agent-reported failure posts one top-level notice when failures go to a new message", async () => {
  failingTask({ failureDelivery: "channel", failurePing: "owner" });
  await scheduler.tick(base, reportsFailed);
  assert.equal(resultPosts().length, 1, "the result itself is still delivered");
  const notices = failureNotices();
  assert.equal(notices.length, 1, JSON.stringify(posts.map((p) => p.text)));
  assert.equal(notices[0].channel, "C_FAILNOTIFY");
  assert.equal(notices[0].thread_ts, undefined, "a new message, not a reply in the run's thread");
  assert.equal(notices[0].text, "<@U_FAIL_OWNER> ⏰ Scheduled task “Nightly sync” failed: exit 1 from the sync script");
});

test("an agent-reported failure reaches the owner's DM once", async () => {
  failingTask({ failureDelivery: "dm" });
  await scheduler.tick(base, reportsFailed);
  const notices = failureNotices();
  assert.equal(notices.length, 1, JSON.stringify(posts.map((p) => [p.channel, p.text])));
  assert.equal(notices[0].channel, "D_U_FAIL_OWNER");
});

test("an agent-reported failure calls the webhook (and falls back once when it is unreachable)", async () => {
  const webhookCalls = () => getDb().prepare("SELECT COUNT(*) AS n FROM events WHERE event IN ('schedule_failure_webhook', 'schedule_failure_webhook_error')").get().n;
  const before = webhookCalls();
  failingTask({ failureDelivery: "webhook", failureWebhook: "http://127.0.0.1:9/hook" });
  await scheduler.tick(base, reportsFailed);
  const notices = failureNotices();
  assert.equal(notices.length, 1, JSON.stringify(posts.map((p) => p.text)));
  assert.match(notices[0].text, /failure webhook \(127\.0\.0\.1:9\) was not reached/);
  assert.equal(webhookCalls() - before, 1, "the webhook was tried exactly once");
});

test("an agent-reported failure posts nothing more in the run thread, nothing at all when failures go nowhere, and nothing for a success", async () => {
  failingTask({ failureDelivery: "run-thread" });
  await scheduler.tick(base, reportsFailed);
  assert.equal(resultPosts().length, 1);
  assert.equal(failureNotices().length, 0, "the result in the run thread is the notice");

  posts.length = 0; getDb().exec("DELETE FROM schedules"); scheduler.resetSchedulerState();
  failingTask({ failureDelivery: "none" });
  await scheduler.tick(base, reportsFailed);
  assert.deepEqual(posts.map((p) => p.text), ["⏰ *Running:* Nightly sync"], "only the start announcement: no result, no notice");

  posts.length = 0; getDb().exec("DELETE FROM schedules"); scheduler.resetSchedulerState();
  failingTask({ failureDelivery: "channel", failurePing: "owner" });
  await scheduler.tick(base, { runner: async () => ({ engine: "claude", content: reportBlock("succeeded", "synced") }) });
  assert.ok(posts.some((p) => /Tried the sync/.test(JSON.stringify(p))), "the result is delivered");
  assert.equal(posts.filter((p) => /failed/i.test(p.text || "")).length, 0, "no failure notice for a success");
});
