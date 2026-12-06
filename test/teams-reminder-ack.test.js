// Reminder acknowledgements on Teams and Google Chat: an Acknowledge button on every notice (and
// ✅ where the reaction reaches the gateway), the clicker admitted to the conversation, the click
// bound to the reminder's own notices, and the unchanged escalation chain. The cards are the neutral
// model's (reminder-acks.ts), rendered here by each chat system's real renderer as its connector does.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { addSchedule } = await import("../src/config/schedules.js");
const { addAck, getAck, getAcks, deleteAck, findAckByMessage } = await import("../src/config/acks.js");
const { startScheduler, tick, resetSchedulerState } = await import("../src/gateway/scheduler.js");
const { setUser, upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { createTeamsReminderAckControls } = await import("../src/platforms/msteams/reminder-ack-controls.ts");
const { createGoogleChatReminderAckControls } = await import("../src/platforms/googlechat/reminder-ack-controls.ts");
const { REMINDER_ACK_ACTION, acknowledgeReminder, reminderAckUi, reminderAckedUi } = await import("../src/gateway/reminder-acks.ts");
const { renderUiCard: renderTeamsCard } = await import("../src/platforms/msteams/ui-render.ts");
const { renderUiCard: renderChatCard } = await import("../src/platforms/googlechat/ui-render.ts");
const { normalizeTeamsInteraction } = await import("../src/platforms/msteams/interactions.js");
const { createIngest } = await import("../src/platforms/ingest.js");

await setUser("29:ack-owner", { name: "Ack Owner", approved: true, platform: "msteams" });
await setUser("29:ack-other", { name: "Ack Other", approved: true, platform: "msteams" });
await setUser("29:ack-stranger", { name: "Stranger", platform: "msteams" });

function fakeConnector(platform, capabilities) {
  const posts = [];
  const cards = [];
  const updates = [];
  let n = 0;
  // What the connector's renderUi/updateUi send: the chat system's own rendering of the card.
  const render = (ui, options = {}) => (platform === "msteams" ? renderTeamsCard(ui, options).card : renderChatCard(ui, { capabilities, ...options }));
  return {
    renderUi: (ui, options) => ({ card: render(ui, options) }),
    async updateUi({ ui, ...payload }) { updates.push({ ...payload, card: render(ui) }); },
    posts, cards, updates, platform, capabilities, botId: platform === "msteams" ? "28:ack-bot" : "",
    ready: () => true,
    async post(payload) { posts.push(payload); n++; return { messageId: `${platform}-m${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { cards.push(payload); n++; return { messageId: `${platform}-c${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async updateCard(payload) { updates.push(payload); },
    async edit() {}, async remove() {}, async openDm(userId) { return `dm-${userId}`; },
    threadFor: (key) => (/^[0-9]+$/.test(String(key || "")) ? String(key) : null), supportsThreads: () => true,
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
}

async function teamsConversation(nativeId) {
  const conversationId = `teams:${nativeId}`;
  const entry = await upsertChannelEntry(conversationId, { name: "reminders", type: "channel", isDM: false, platform: "msteams" });
  await saveChannelMeta(entry.slug, defaultChannelMeta({ channelId: conversationId, name: "reminders", type: "channel", isDM: false, platform: "msteams" }));
  return { conversationId, entry };
}

const invoke = ({ nativeId, actor, replyToId, data }) => normalizeTeamsInteraction({
  type: "invoke", name: "adaptiveCard/action", id: randomUUID(), replyToId,
  from: { id: actor }, conversation: { id: nativeId }, serviceUrl: "https://smba.trafficmanager.net/emea/",
  value: { action: { type: "Action.Execute", verb: REMINDER_ACK_ACTION, data: { cgAction: REMINDER_ACK_ACTION, ...data } } },
});
const respond = (card) => card;
const cardText = (card) => JSON.stringify(card);

test("a Teams reminder with acknowledgement posts an Acknowledge card naming its ack row", async (t) => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  registerTransport("msteams", { getConnector: () => connector });
  const timer = startScheduler({ slack: { snapshot: () => ({ connected: false }) }, immediate: false });
  t.after(() => { clearInterval(timer); resetSchedulerState(); unregisterTransport("msteams"); for (const ack of getAcks()) deleteAck(ack.id); });
  const { conversationId } = await teamsConversation(`19:${randomUUID()}@thread.tacv2`);
  const now = Date.now();
  addSchedule({ kind: "reminder", channelId: conversationId, slug: "teams-ack", prompt: "Reminder: rotate the keys", once: true,
    runAt: new Date(now - 1000).toISOString(), ack: true, notify: "user", notifyUserId: "29:ack-owner", createdBy: "29:ack-owner", escalateAfterMin: 1, dmAfterMin: 1 });
  await tick(now);
  for (let i = 0; i < 10 && !getAcks().some(a => a.channelId === conversationId); i++) await setImmediate();
  assert.equal(connector.posts.length, 0, "the reminder is one card message, not text plus a card");
  assert.equal(connector.cards.length, 1);
  const [posted] = connector.cards;
  assert.equal(posted.text, "⏰ Reminder: rotate the keys");
  assert.doesNotMatch(posted.text, /<@|<!channel>|:white_check_mark:/, "no Slack control markup on Teams");
  const ack = getAcks().find(a => a.channelId === conversationId);
  assert.equal(ack.messageTs, "msteams-c1");
  const action = posted.card.actions[0];
  assert.equal(action.type, "Action.Execute");
  assert.equal(action.verb, REMINDER_ACK_ACTION);
  assert.equal(action.data.r, ack.id, "the button names the ack row the scheduler saved");
  assert.equal(action.fallback.type, "Action.Submit");
  assert.match(cardText(posted.card), /react ✅/);

  // The 2nd notice is also a card with the same row id, threaded under the reminder.
  await tick(Date.parse(ack.nextAt) + 1);
  for (let i = 0; i < 10 && getAck(ack.id)?.stage !== "sent2"; i++) await setImmediate();
  const second = connector.cards.at(-1);
  assert.equal(connector.cards.length, 2);
  assert.equal(second.threadKey, "msteams-c1");
  assert.match(second.text, /2nd notice: rotate the keys/);
  assert.equal(second.card.actions[0].data.r, ack.id);
  assert.deepEqual(getAck(ack.id).messageTsList, ["msteams-c1", "msteams-c2"]);
});

test("the Teams Acknowledge button checks the clicker, the conversation and the notice, then closes every notice", async () => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  const controls = createTeamsReminderAckControls({ connector });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  const { conversationId } = await teamsConversation(nativeId);
  const other = await teamsConversation(`19:${randomUUID()}@thread.tacv2`);
  const ack = addAck({ channelId: conversationId, messageTs: "100", messageTsList: ["100", "101"], title: "rotate the keys", nextAt: new Date(Date.now() + 3_600_000).toISOString() });

  const denied = await controls.onAction(invoke({ nativeId, actor: "29:ack-stranger", replyToId: "100", data: { a: ack.id } }), { respond });
  assert.match(cardText(denied), /not authorized/);
  assert.ok(getAck(ack.id), "an unapproved clicker cannot acknowledge");

  const elsewhere = await controls.onAction(invoke({ nativeId: other.conversationId.slice(6), actor: "29:ack-other", replyToId: "100", data: { a: ack.id } }), { respond });
  assert.match(cardText(elsewhere), /different reminder or conversation/);
  const foreignNotice = await controls.onAction(invoke({ nativeId, actor: "29:ack-other", replyToId: "999", data: { a: ack.id } }), { respond });
  assert.match(cardText(foreignNotice), /different reminder or conversation/);
  assert.ok(getAck(ack.id));

  const done = await controls.onAction(invoke({ nativeId, actor: "29:ack-other", replyToId: "101", data: { a: ack.id } }), { respond });
  assert.match(cardText(done), /Acknowledged by Ack Other/);
  assert.equal(getAck(ack.id), null);
  assert.deepEqual(connector.updates.map(u => u.messageId).sort(), ["100", "101"]);
  for (const update of connector.updates) {
    assert.equal(update.conversationId, nativeId);
    assert.equal(update.card.actions, undefined, "the button is gone for everyone");
  }
  const again = await controls.onAction(invoke({ nativeId, actor: "29:ack-other", replyToId: "101", data: { a: ack.id } }), { respond });
  assert.match(cardText(again), /no longer waiting/);
});

test("a Teams reminder with a very long body still answers its clicker with the acknowledged card", async () => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  const controls = createTeamsReminderAckControls({ connector });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  const { conversationId } = await teamsConversation(nativeId);
  // Long enough that the router's notice (body + closing line) is clipped at the card model's limit.
  const body = `rotate ${"the keys ".repeat(443)}`.trim();
  assert.ok(body.length > 3950);
  const ack = addAck({ channelId: conversationId, messageTs: "200", messageTsList: ["200"], title: body, nextAt: new Date(Date.now() + 3_600_000).toISOString() });
  const done = await controls.onAction(invoke({ nativeId, actor: "29:ack-other", replyToId: "200", data: { a: ack.id } }), { respond });
  assert.deepEqual(done, renderTeamsCard(reminderAckedUi({ heading: "⏰ Reminder", body, by: "Ack Other" })).card, "the card every notice now shows");
  assert.match(cardText(done), /✅ Acknowledged by Ack Other — reminder closed\./);
});

test("a ✅ on a Teams reminder closes it and its cards; a robot reaction never acknowledges", async () => {
  const connector = fakeConnector("msteams", teamsAdapter.capabilities);
  const runs = [];
  const ingest = createIngest({ connector, log: { warn() {}, error() {}, info() {} }, run: async (args) => { runs.push(args); return { content: "ok", engine: "claude" }; } });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  const { conversationId } = await teamsConversation(nativeId);
  const ack = addAck({ channelId: conversationId, messageTs: "200", title: "renew the cert", nextAt: new Date(Date.now() + 3_600_000).toISOString() });
  const reaction = (reactionAction, userId = "29:ack-owner") => ({ platform: "msteams", conversationId, rawConversationId: nativeId, kind: "channel", isDM: false,
    threadKey: "200", messageId: randomUUID(), replyToId: "200", userId, userName: "Ack Owner", text: "Continue the task from this message.",
    mentionsBot: false, trigger: "reaction", reactionAction, attachments: [] });
  await ingest(reaction("engage"));
  assert.ok(getAck(ack.id), "a robot reaction is a request to work, not an acknowledgement");
  assert.equal(runs.length, 1);
  await ingest(reaction("ack"));
  assert.equal(getAck(ack.id), null);
  assert.match(connector.posts.at(-1).text, /Acknowledged — reminder closed/);
  assert.equal(connector.updates.length, 1);
  assert.match(cardText(connector.updates[0].card), /Acknowledged by Ack Owner/);
});

test("Google Chat's Acknowledge button closes the reminder and answers a refusal privately", async () => {
  const connector = fakeConnector("googlechat", googleChatAdapter.capabilities);
  const controls = createGoogleChatReminderAckControls({ connector, log: { warn() {} } });
  const conversationId = "gchat:spaces/ACKSPACE";
  const entry = await upsertChannelEntry(conversationId, { name: "ack space", type: "channel", isDM: false, platform: "googlechat" });
  await saveChannelMeta(entry.slug, defaultChannelMeta({ channelId: conversationId, name: "ack space", type: "channel", isDM: false, platform: "googlechat" }));
  await setUser("chat-ack@example.com", { name: "Chat Acker", approved: true, platform: "googlechat" });
  const ack = addAck({ channelId: conversationId, messageTs: "spaces/ACKSPACE/messages/m1", title: "water the plants", nextAt: new Date(Date.now() + 3_600_000).toISOString() });
  const click = (userId) => ({ conversationId, rawConversationId: "spaces/ACKSPACE", messageId: "spaces/ACKSPACE/messages/m1", userId, userResourceName: "users/1" });
  await controls.onAction(click("nobody@example.com"), { data: { a: ack.id } });
  assert.ok(getAck(ack.id));
  assert.equal(connector.posts.at(-1).ephemeralTo, "users/1");
  assert.match(connector.posts.at(-1).text, /not authorized/);
  await controls.onAction(click("chat-ack@example.com"), { data: { a: ack.id } });
  assert.equal(getAck(ack.id), null);
  assert.equal(connector.updates.length, 1);
  assert.match(JSON.stringify(connector.updates[0].card), /Acknowledged by Chat Acker/);
});

test("acknowledgeReminder refuses a reminder of another conversation and never resolves without an actor", async () => {
  const ack = addAck({ channelId: "teams:19:a@thread.tacv2", messageTs: "300", nextAt: new Date(Date.now() + 3_600_000).toISOString() });
  assert.deepEqual(await acknowledgeReminder({ conversationId: "teams:19:b@thread.tacv2", ackId: ack.id, actorId: "29:x" }), { ok: false, reason: "conversation" });
  assert.deepEqual(await acknowledgeReminder({ conversationId: "teams:19:a@thread.tacv2", ackId: ack.id, actorId: "" }), { ok: false, reason: "actor" });
  assert.deepEqual(await acknowledgeReminder({ conversationId: "teams:19:a@thread.tacv2", ackId: "not-an-id", actorId: "29:x" }), { ok: false, reason: "gone" });
  assert.ok(findAckByMessage("teams:19:a@thread.tacv2", "300"));
  assert.throws(() => reminderAckUi({ ackId: "", heading: "x", body: "y" }));
  deleteAck(ack.id);
});
