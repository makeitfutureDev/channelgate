// A reminder's (and a scheduled task's) notify ping in each surface's own mention form: a Teams
// mention entity (in the Acknowledge card's msteams.entities, or beside the text), a Google Chat
// inline mention (`users/all` for the space), and Slack's unchanged `<!channel>` / `<@U…>` prefix.
// Slack control markup never reaches Teams or Google Chat, and Teams — whose bots cannot mention a
// channel — posts a channel-wide reminder without a fake ping.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { addSchedule, getSchedules, deleteSchedule } = await import("../src/config/schedules.js");
const { getAck, getAcks, deleteAck } = await import("../src/config/acks.js");
const { startScheduler, tick, resetSchedulerState, runSchedule } = await import("../src/gateway/scheduler.js");
const { setUser } = await import("../src/config/store.js");
const { notifyMention, noticeWithMention, withNotifyMention } = await import("../src/platforms/notify-mentions.ts");
const { deliverResult } = await import("../src/platforms/deliver.ts");
const { renderUiCard: renderTeamsCard } = await import("../src/platforms/msteams/ui-render.ts");
const { renderUiCard: renderChatCard } = await import("../src/platforms/googlechat/ui-render.ts");

await setUser("29:notify-owner", { name: "Nora Owner", approved: true, platform: "msteams" });
await setUser("nora@example.com", { name: "Nora Chat", approved: true, platform: "googlechat" });

const SLACK_MARKUP = /<@|<!channel>|<!here>|:white_check_mark:/;

function fakeConnector(platform, capabilities, roster = []) {
  const posts = [];
  const cards = [];
  let n = 0;
  // As the connector renders the neutral card: the chat system's own renderer.
  const renderUi = (ui, options = {}) => ({ card: platform === "msteams" ? renderTeamsCard(ui, options).card : renderChatCard(ui, { capabilities, ...options }) });
  return {
    posts, cards, platform, capabilities, ready: () => true, renderUi,
    async post(payload) { posts.push(payload); n++; return { messageId: `${platform}-m${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { cards.push(payload); n++; return { messageId: `${platform}-c${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async updateCard() {}, async edit() {}, async remove() {}, async openDm(userId) { return `dm-${userId}`; },
    threadFor: (key) => (key ? String(key) : null), supportsThreads: () => true,
    async directory() { return { map: new Map(roster), maxWords: 3 }; },
  };
}

async function fire(t, platform, connector, schedule) {
  registerTransport(platform, { getConnector: () => connector });
  const timer = startScheduler({ slack: { snapshot: () => ({ connected: false }) }, immediate: false });
  t.after(() => {
    clearInterval(timer); resetSchedulerState(); unregisterTransport(platform);
    for (const ack of getAcks()) deleteAck(ack.id);
    for (const s of getSchedules()) deleteSchedule(s.id);
  });
  const now = Date.now();
  addSchedule({ kind: "reminder", slug: `notify-${randomUUID().slice(0, 6)}`, once: true, runAt: new Date(now - 1000).toISOString(),
    escalateAfterMin: 1, dmAfterMin: 1, ...schedule });
  await tick(now);
  for (let i = 0; i < 20 && connector.posts.length + connector.cards.length === 0; i++) await setImmediate();
}

const teamsId = () => `teams:19:${randomUUID()}@thread.tacv2`;
const nora = { type: "mention", text: "<at>Nora Owner</at>", mentioned: { id: "29:notify-owner", name: "Nora Owner" } };

test("a Teams Acknowledge reminder for a person carries the mention entity in the card", async (t) => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  const channelId = teamsId();
  await fire(t, "msteams", connector, { channelId, prompt: "rotate the keys", ack: true, notify: "user", notifyUserId: "29:notify-owner", createdBy: "29:notify-owner" });
  assert.equal(connector.cards.length, 1);
  const [posted] = connector.cards;
  assert.equal(posted.text, "⏰ Reminder: rotate the keys");
  assert.deepEqual(posted.card.msteams, { entities: [nora] }, "the card notifies the person through msteams.entities");
  assert.ok(posted.card.body.some(b => b.text === "<at>Nora Owner</at>"), "the <at> tag is in the card body the entity matches");
  assert.doesNotMatch(JSON.stringify(posted), SLACK_MARKUP);

  // The 2nd notice pings the same person the same way.
  const ack = getAcks().find(a => a.channelId === channelId);
  await tick(Date.parse(ack.nextAt) + 1);
  for (let i = 0; i < 20 && getAck(ack.id)?.stage !== "sent2"; i++) await setImmediate();
  const second = connector.cards.at(-1);
  assert.equal(connector.cards.length, 2);
  assert.deepEqual(second.card.msteams, { entities: [nora] });
  assert.doesNotMatch(JSON.stringify(second), SLACK_MARKUP);
});

test("a Teams reminder without acknowledgement mentions the person in its text with the entity", async (t) => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  await fire(t, "msteams", connector, { channelId: teamsId(), prompt: "Reminder: stand-up in 5", notify: "user", notifyUserId: "29:notify-owner", createdBy: "29:notify-owner" });
  assert.equal(connector.cards.length, 0);
  const [posted] = connector.posts;
  assert.equal(posted.text, "<at>Nora Owner</at> ⏰ **Reminder:** stand-up in 5");
  assert.deepEqual(posted.mentions, [nora]);
});

test("a channel-wide Teams reminder posts no fake ping and saved control markup is defanged", async (t) => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  await fire(t, "msteams", connector, { channelId: teamsId(), prompt: "deploy freeze <at>Mallory</at> <!channel>", notify: "channel", createdBy: "29:notify-owner" });
  const [posted] = connector.posts;
  assert.equal(posted.text, "⏰ **Reminder:** deploy freeze Mallory @channel", "Slack's broadcast becomes the plain word");
  assert.doesNotMatch(posted.text, /<at>|<!channel>/, "neither a model-authored <at> tag nor Slack's broadcast survives");
  assert.equal(posted.mentions, undefined, "no mention entity: Teams bots cannot mention a channel");
});

test("Google Chat reminders ping the space with users/all and a person by their numeric id", async (t) => {
  const connector = fakeConnector("googlechat", googleChatAdapter.capabilities, [["nora@example.com", "1234"]]);
  await fire(t, "googlechat", connector, { channelId: "gchat:spaces/NOTIFYALL", prompt: "water the plants <users/all>", notify: "channel", createdBy: "nora@example.com" });
  const [space] = connector.posts;
  assert.match(space.text, /^<chat-user data-user="users\/all"> ⏰ \*\*Reminder:\*\* water the plants/);
  assert.doesNotMatch(space.text.slice(space.text.indexOf(">") + 1), /<users\/|<chat-user/, "the saved text's own broadcast is defanged");
  assert.doesNotMatch(space.text, SLACK_MARKUP);

  const card = fakeConnector("googlechat", googleChatAdapter.capabilities, [["nora@example.com", "1234"]]);
  resetSchedulerState();
  await fire(t, "googlechat", card, { channelId: "gchat:spaces/NOTIFYONE", prompt: "file the report", ack: true, notify: "user", notifyUserId: "nora@example.com", createdBy: "nora@example.com" });
  const [posted] = card.cards;
  assert.equal(posted.text, '<chat-user data-user="users/1234"> ⏰ Reminder: file the report', "the inline mention rides the card message's text");
  assert.ok(posted.chatCard || posted.card, "the Acknowledge card is still posted");
});

test("notifyMention follows each surface's declared broadcast and mention syntax", async () => {
  const none = { directory: async () => ({ map: new Map(), maxWords: 1 }) };
  assert.deepEqual(await notifyMention("C1", { notify: "channel" }, { connector: none }), { tag: "<!channel>", mentions: [] });
  assert.deepEqual(await notifyMention("C1", { notify: "user", notifyUserId: "U1" }, { connector: none }), { tag: "<@U1>", mentions: [] });
  assert.equal(await notifyMention(teamsId(), { notify: "channel" }, { connector: none }), null);
  assert.equal(await notifyMention(teamsId(), { notify: "none", notifyUserId: "29:notify-owner" }, { connector: none }), null);
  assert.equal(await notifyMention(teamsId(), { notify: "user", notifyUserId: "<bad id>" }, { connector: none }), null);
  const teams = await notifyMention(teamsId(), { notify: "user", notifyUserId: "29:notify-owner" }, { connector: none });
  assert.deepEqual(teams, { tag: "<at>Nora Owner</at>", mentions: [nora] });
  // A display name is escaped in the tag; the entity keeps the plain name.
  const odd = await notifyMention(teamsId(), { notify: "user", notifyUserId: "29:odd" }, { connector: none, loadUser: async () => ({ name: "A <b>" }) });
  assert.equal(odd.tag, "<at>A &lt;b&gt;</at>");
  assert.equal(odd.mentions[0].mentioned.name, "A <b>");
  assert.deepEqual(await notifyMention("gchat:spaces/X", { notify: "user", notifyUserId: "users/77" }, { connector: none }), { tag: '<chat-user data-user="users/77">', mentions: [] });
  assert.deepEqual(noticeWithMention("gchat:spaces/X", "hello", null), { text: "hello", mentions: [] });
  const formatted = withNotifyMention({ text: "a", chunks: [{ text: "a", mentions: [] }, { text: "b", mentions: [] }] }, teams);
  assert.equal(formatted.chunks[0].text, "<at>Nora Owner</at> a");
  assert.deepEqual(formatted.chunks[0].mentions, [nora]);
  assert.deepEqual(formatted.chunks[1].mentions, []);
});

test("a Teams scheduled task announces and delivers with the native mention, never Slack markup", async (t) => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  registerTransport("msteams", { getConnector: () => connector });
  t.after(() => { unregisterTransport("msteams"); for (const s of getSchedules()) deleteSchedule(s.id); });
  const channelId = teamsId();
  const sched = addSchedule({ channelId, slug: "notify-task", createdBy: "29:notify-owner", cron: "0 * * * *", prompt: "Check the build",
    description: "Build check", notify: "user", notifyUserId: "29:notify-owner" });
  await runSchedule(sched, { runner: async () => ({ engine: "claude", content: "All green." }) });
  const announce = connector.posts.find(p => /Running/.test(p.text));
  assert.equal(announce.text, "<at>Nora Owner</at> ⏰ **Running:** Build check");
  assert.deepEqual(announce.mentions, [nora]);
  for (const p of connector.posts) assert.doesNotMatch(p.text, SLACK_MARKUP);

  // Direct-in-channel results carry the ping on the first chunk (deliverResult's notifyMention).
  const results = fakeConnector("msteams", teamsAdapter.capabilities);
  await deliverResult(results, { channel: channelId.slice(6), result: { content: "Done." },
    notifyMention: { tag: "<at>Nora Owner</at>", mentions: [nora] } });
  assert.equal(results.posts[0].text, "<at>Nora Owner</at> Done.");
  assert.deepEqual(results.posts[0].mentions, [nora]);
});

test("Slack reminders keep the inline <!channel> / <@U…> prefix byte for byte", async (t) => {
  const posts = [];
  const client = {
    chat: { postMessage: async (payload) => { posts.push(payload); return { ts: `1700000000.00000${posts.length}` }; } },
    conversations: { open: async () => ({ channel: { id: "D1" } }) },
  };
  const timer = startScheduler({ slack: { snapshot: () => ({ connected: true }), getClient: () => client }, immediate: false });
  t.after(() => { clearInterval(timer); resetSchedulerState(); for (const ack of getAcks()) deleteAck(ack.id); for (const s of getSchedules()) deleteSchedule(s.id); });
  const now = Date.now();
  addSchedule({ kind: "reminder", channelId: "C_NOTIFY", slug: "slack-notify", prompt: "Reminder: pay invoices", once: true, runAt: new Date(now - 1000).toISOString(), notify: "channel", createdBy: "U1" });
  addSchedule({ kind: "reminder", channelId: "C_NOTIFY2", slug: "slack-notify2", prompt: "review PRs", once: true, runAt: new Date(now - 1000).toISOString(), notify: "user", notifyUserId: "U2", ack: true, createdBy: "U1", escalateAfterMin: 1 });
  await tick(now);
  for (let i = 0; i < 20 && posts.length < 2; i++) await setImmediate();
  const byChannel = Object.fromEntries(posts.map(p => [p.channel, p.text]));
  assert.equal(byChannel.C_NOTIFY, "<!channel> ⏰ *Reminder:* pay invoices");
  // With the Acknowledge button the line's hint names both ways; without ack it is unchanged.
  assert.equal(byChannel.C_NOTIFY2, "<@U2> ⏰ *Reminder:* review PRs\n\n_Choose Acknowledge, or react :white_check_mark:._");
  const ack = getAcks().find(a => a.channelId === "C_NOTIFY2");
  await tick(Date.parse(ack.nextAt) + 1);
  for (let i = 0; i < 20 && posts.length < 3; i++) await setImmediate();
  assert.equal(posts.at(-1).text, "<@U2> 🔔 *Reminder — 2nd notice:* review PRs — still not acknowledged. Choose Acknowledge, or react :white_check_mark:.");
});
