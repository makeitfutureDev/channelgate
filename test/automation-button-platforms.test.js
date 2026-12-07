// ⏰ Automation on Microsoft Teams and Google Chat: every post an automation makes there carries the
// core's reply menu (src/gateway/reply-menu.ts) with the automation's own button first — a task's
// result, its failure notice (the menu in the run thread, the button alone elsewhere) and a reminder
// (the button alone, or handed with its Acknowledge card so the connector draws it first in the
// card's own row: test/automation-open-everywhere.test.ts). A connection without clicks (Google Chat
// over Pub/Sub) lists the typed `/automation <id>` in its place. No engine is invoked.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { addSchedule, getSchedules, deleteSchedule, updateSchedule } = await import("../src/config/schedules.js");
const { getAcks, deleteAck } = await import("../src/config/acks.js");
const { startScheduler, tick, resetSchedulerState } = await import("../src/gateway/scheduler.js");
const { deliverResult, postNoticeWithMenu, postNoticeWithAutomation, automationMenu } = await import("../src/platforms/deliver.ts");
const { renderUiCard: renderTeamsCard } = await import("../src/platforms/msteams/ui-render.ts");
const { replyMenuCard: teamsMenuCard } = await import("../src/platforms/msteams/reply-menu.js");
const { replyMenuCard: chatMenuCard } = await import("../src/platforms/googlechat/reply-menu.js");
const { setUser } = await import("../src/config/store.js");

await setUser("29:auto-owner", { name: "Ada Owner", approved: true, platform: "msteams" });

function fakeConnector(platform, capabilities) {
  const posts = [], cards = [];
  let n = 0;
  return {
    posts, cards, platform, capabilities, replyMenu: true, ready: () => true,
    renderUi: (ui, options = {}) => ({ card: renderTeamsCard(ui, options).card }),
    async post(payload) { posts.push(payload); n++; return { messageId: `${platform}-m${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { cards.push(payload); n++; return { messageId: `${platform}-c${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async updateCard() {}, async edit() {}, async remove() {}, async openDm(userId) { return `dm-${userId}`; },
    threadFor: (key) => (key ? String(key) : null), supportsThreads: () => true,
    async directory() { return { map: new Map(), maxWords: 3 }; },
  };
}

function scheduler(t, platform, connector) {
  registerTransport(platform, { getConnector: () => connector });
  const timer = startScheduler({ slack: { snapshot: () => ({ connected: false }) }, immediate: false });
  t.after(() => {
    clearInterval(timer); resetSchedulerState(); unregisterTransport(platform);
    for (const ack of getAcks()) deleteAck(ack.id);
    for (const s of getSchedules()) deleteSchedule(s.id);
  });
}
const settle = async (done) => { for (let i = 0; i < 40 && !done(); i++) await setImmediate(); };
const RAW = () => `19:${randomUUID()}@thread.tacv2`;
// The kinds a drawn Teams menu offers, in order.
const teamsKinds = (menu) => { const card = teamsMenuCard({ menu }); return [...(card.body.find((b) => b.type === "ActionSet")?.actions || []), ...(card.actions || [])].map((a) => a.title); };

test("a Teams reminder without an Acknowledge card carries ⏰ Automation alone; with the card the menu rides the card", async (t) => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  scheduler(t, "msteams", connector);
  const raw = RAW(), now = Date.now();
  const plain = addSchedule({ kind: "reminder", channelId: `teams:${raw}`, slug: "auto-plain", prompt: "stretch", once: true, runAt: new Date(now - 1000).toISOString(), notify: "none", createdBy: "29:auto-owner" });
  await tick(now);
  await settle(() => connector.posts.length > 0);
  const [post] = connector.posts;
  assert.match(post.text, /Reminder:.*stretch/);
  assert.deepEqual(post.menu, { conversationId: raw, sessionKey: "", authorId: "", automationId: plain.id, automationOnly: true });
  assert.deepEqual(teamsKinds(post.menu), ["⏰ Automation"]);

  const acked = addSchedule({ kind: "reminder", channelId: `teams:${raw}`, slug: "auto-ack", prompt: "file the report", once: true, runAt: new Date(now + 60_000).toISOString(),
    ack: true, notify: "none", createdBy: "29:auto-owner" });
  await tick(now + 61_000);
  await settle(() => connector.cards.length > 0);
  assert.equal(connector.cards.length, 1);
  assert.doesNotMatch(JSON.stringify(connector.cards[0].card), /Automation/, "the Acknowledge card itself is the feature's own");
  assert.deepEqual(connector.cards[0].menu, { conversationId: raw, sessionKey: "", authorId: "", automationId: acked.id, automationOnly: true },
    "the connector draws ⏰ Automation into it");
});

test("a Teams task's result leads its menu with ⏰ Automation; its failure carries the menu in the run thread and the button alone elsewhere", async (t) => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  scheduler(t, "msteams", connector);
  const raw = RAW(), channelId = `teams:${raw}`;
  const base = new Date(2026, 8, 7, 9, 0).getTime();
  const cron = `${new Date(base).getMinutes()} ${new Date(base).getHours()} * * *`;
  const old = (row) => updateSchedule(row.id, { createdAt: new Date(base - 86_400_000).toISOString() });
  const task = old(addSchedule({ kind: "task", channelId, slug: "auto-task", cron, prompt: "report", description: "Morning report", createdBy: "29:auto-owner", notify: "none" }));
  await tick(base, { runner: async () => ({ engine: "claude", content: "All good." }) });
  await settle(() => connector.posts.some((p) => /All good/.test(p.text)));
  const result = connector.posts.find((p) => /All good/.test(p.text));
  assert.equal(result.menu.automationId, task.id);
  assert.equal(result.menu.conversationId, raw, "the native conversation the click envelope names");
  assert.equal(result.menu.authorId, "", "unbound, like every automation post");
  assert.equal(result.menu.dashboard, true);
  assert.deepEqual(teamsKinds(result.menu).slice(0, 2), ["⏰ Automation", "📊 Dashboard"]);
  assert.deepEqual(teamsKinds(result.menu).slice(-3), ["📂 Files", "🔑 Variables", "⚙️ Settings"]);
  deleteSchedule(task.id); resetSchedulerState();

  const boom = { runner: async () => { throw new Error("The selected model is unavailable."); } };
  for (const [failureDelivery, alone] of [["run-thread", false], ["channel", true]]) {
    connector.posts.length = 0;
    const failing = old(addSchedule({ kind: "task", channelId, slug: "auto-fail", cron, prompt: "do it", description: "Nightly sync", createdBy: "29:auto-owner", notify: "none", failureDelivery }));
    await tick(base, boom);
    await settle(() => connector.posts.some((p) => /Scheduled run failed/.test(p.text)));
    const failure = connector.posts.find((p) => /Scheduled run failed/.test(p.text));
    assert.ok(failure, failureDelivery);
    assert.equal(failure.menu.automationId, failing.id, failureDelivery);
    assert.equal(failure.menu.automationOnly === true, alone, failureDelivery);
    assert.equal(teamsKinds(failure.menu)[0], "⏰ Automation");
    deleteSchedule(failing.id); resetSchedulerState();
  }
});

test("Google Chat: a result carries the menu with ⏰ Automation; over Pub/Sub the typed menu names /automation <id>", async () => {
  const http = fakeConnector("googlechat", { ...googleChatAdapter.capabilities, buttons: true });
  await deliverResult(http, { channel: "gchat:spaces/AUTO", threadKey: "spaces/AUTO/threads/T1", result: { content: "done" }, ownPost: { kind: "schedule", sessionKey: "fire-1" }, automationId: "a1b2c3d4" });
  assert.equal(http.posts.at(-1).menu.automationId, "a1b2c3d4");
  assert.equal(http.posts.at(-1).menu.conversationId, "spaces/AUTO");
  assert.equal(http.posts.at(-1).menu.sessionKey, "fire-1", "Settings opens the fire's own session");
  assert.match(JSON.stringify(chatMenuCard({ menu: http.posts.at(-1).menu, capabilities: { buttons: true } })), /⏰ Automation/);
  await postNoticeWithAutomation(http, { channel: "gchat:spaces/AUTO", text: "⏰ Scheduled run failed", automationId: "a1b2c3d4" });
  assert.equal(http.posts.at(-1).menu.automationOnly, true);
  await postNoticeWithMenu(http, { channel: "gchat:spaces/AUTO", threadKey: "spaces/AUTO/threads/T1", text: "⏰ Scheduled run failed", automationId: "a1b2c3d4" });
  assert.equal(http.posts.at(-1).menu.automationOnly, undefined);
  assert.equal(http.posts.at(-1).menu.dashboard, true);

  const pubsub = fakeConnector("googlechat", { ...googleChatAdapter.capabilities, buttons: false });
  await postNoticeWithAutomation(pubsub, { channel: "gchat:spaces/AUTO", text: "⏰ Reminder: stretch", automationId: "a1b2c3d4" });
  assert.equal(pubsub.posts.at(-1).menu.automationOnly, true);
  const lone = JSON.stringify(chatMenuCard({ menu: pubsub.posts.at(-1).menu, capabilities: { buttons: false } }));
  assert.match(lone, /Automation: \/automation a1b2c3d4/);
  assert.doesNotMatch(lone, /Files: \/files/);
  const typed = JSON.stringify(chatMenuCard({ menu: automationMenu(pubsub, { channel: "gchat:spaces/AUTO", automationId: "a1b2c3d4" }), capabilities: { buttons: false } }));
  assert.match(typed, /Automation: \/automation a1b2c3d4 · Files: \/files/);
  // A connector that draws no core menu, or a post without an automation, gets none.
  assert.equal(automationMenu({ ...http, replyMenu: false }, { channel: "gchat:spaces/AUTO", automationId: "a1b2c3d4" }), null);
  await deliverResult(http, { channel: "gchat:spaces/AUTO", result: { content: "plain" } });
  assert.equal(http.posts.at(-1).menu, undefined);
});
