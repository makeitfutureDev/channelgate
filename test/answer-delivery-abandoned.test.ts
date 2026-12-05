// The moment a saved answer is given up on is an Audit feed event, with the reason. The existing
// tests reach reason "attempts"; these reach the other two through the real recovery route
// (gateway/turn-answer-recovery.ts) over a connected chat system:
//   refused   the conversation was archived, or its requester may no longer be answered there
//   expired   nobody could be handed the answer for the whole seven-day retention window
// and hold that an answer which is merely waiting for its chat system writes no event at all.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const store = await load("../src/config/store.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { deliverTurnAnswer } = await import("../src/gateway/turn-answer.ts");
const { recoverConnectedTurnAnswers } = await import("../src/gateway/turn-answer-recovery.ts");

const DAY = 86_400_000;
const slackOff = { snapshot: () => ({ connected: false }), getClient: () => null };
const db = getDb();
const state = (id: string) => (db.prepare("SELECT state, payload FROM turn_answers WHERE id=?").get(id) as Row | undefined);
async function abandoned(channelId: string) {
  for (let i = 0; i < 5; i++) await tick(); // the audit row is written without being awaited
  return (db.prepare("SELECT author, slug, data FROM events WHERE event='answer_delivery_abandoned' AND channel=? ORDER BY id").all(channelId) as Row[])
    .map((row) => ({ author: row.author, slug: row.slug, ...JSON.parse(row.data || "{}") }));
}

let seq = 0;
test.beforeEach(() => { db.exec("DELETE FROM turn_answers"); });
async function savedAnswer(t: { after: (fn: () => void) => void }, { connected = true } = {}) {
  const n = ++seq;
  const rawChannelId = `spaces/ABANDONED${n}`, channelId = `gchat:${rawChannelId}`, authorId = `abandoned-${n}@example.com`, id = `abandoned-answer-${n}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `abandoned-${n}`, platform: "googlechat", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, platform: "googlechat", type: "channel", isDM: false }), access: "approved" });
  await store.setUser(authorId, { name: "Requester", approved: true, platform: "googlechat" });
  const sent: Row[] = [];
  const connector = { platform: "googlechat", deliveryIdentity: "test:abandoned", ready: () => true,
    async post(payload: Row) { sent.push(payload); return { conversationId: rawChannelId, messageId: `m-${sent.length}`, threadKey: payload.threadKey || "" }; },
    async edit(payload: Row) { sent.push(payload); } };
  if (connected) {
    registerTransport("googlechat", { getConnector: () => connector });
    t.after(() => unregisterTransport("googlechat"));
  }
  const threadKey = `${rawChannelId}/threads/work`;
  const outcome = await deliverTurnAnswer({ platform: "googlechat", rawChannelId, channelId, threadKey, sessionKey: threadKey, authorId, slug: entry.slug,
    isDM: false, identity: "test:abandoned", text: "THE_SAVED_ANSWER", footer: "" } as any, id, async () => "defer", async () => assert.fail("deferred"));
  assert.equal(outcome, "pending");
  return { id, channelId, slug: entry.slug as string, authorId, sent };
}

test("a saved answer whose conversation is deliverable is sent, and nothing is recorded as abandoned", async (t) => {
  const a = await savedAnswer(t);
  await recoverConnectedTurnAnswers(slackOff);
  assert.equal(state(a.id)?.state, "delivered");
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].text, /THE_SAVED_ANSWER/);
  assert.deepEqual(await abandoned(a.channelId), []);
});

test("a saved answer whose conversation was archived is abandoned once, with reason refused, and never sent", async (t) => {
  const a = await savedAnswer(t);
  await store.patchChannelMeta(a.slug, { archived: true, archivedReason: "removed" });
  assert.equal((await store.getChannelMeta(a.slug)).archived, true);
  await recoverConnectedTurnAnswers(slackOff);
  assert.deepEqual({ ...state(a.id) }, { state: "cancelled", payload: "{}" }, "given up on, and its text erased");
  assert.equal(a.sent.length, 0);
  const rows = await abandoned(a.channelId);
  assert.deepEqual(rows.map((row) => [row.reason, row.attempts, row.author, row.slug, row.platform]), [["refused", 0, a.authorId, a.slug, "googlechat"]]);
  assert.equal(JSON.stringify(rows).includes("THE_SAVED_ANSWER"), false, "the event carries facts, never the answer's text");
  // Later passes find nothing to give up on again.
  await recoverConnectedTurnAnswers(slackOff, Date.now() + 5 * 60_000);
  assert.equal((await abandoned(a.channelId)).length, 1);
});

test("a saved answer whose requester is no longer a user is refused the same way", async (t) => {
  const a = await savedAnswer(t);
  await store.setUser(a.authorId, { approved: false });
  await recoverConnectedTurnAnswers(slackOff);
  assert.equal(state(a.id)?.state, "cancelled");
  assert.equal(a.sent.length, 0);
  assert.deepEqual((await abandoned(a.channelId)).map((row) => row.reason), ["refused"]);
});

test("an answer nobody could be handed is kept silently for seven days, then abandoned once with reason expired", async (t) => {
  const a = await savedAnswer(t, { connected: false });
  // Its chat system is not connected: every pass leaves it waiting and writes nothing.
  for (const days of [0, 1, 6.9]) {
    await recoverConnectedTurnAnswers(slackOff, Date.now() + days * DAY);
    assert.equal(state(a.id)?.state, "pending", `still waiting after ${days} days`);
  }
  assert.deepEqual(await abandoned(a.channelId), []);

  await recoverConnectedTurnAnswers(slackOff, Date.now() + 7 * DAY + 60_000);
  assert.equal(state(a.id), undefined, "the row is gone");
  const rows = await abandoned(a.channelId);
  assert.deepEqual(rows.map((row) => [row.reason, row.author, row.slug, row.platform]), [["expired", a.authorId, a.slug, "googlechat"]]);
  assert.equal(JSON.stringify(rows).includes("THE_SAVED_ANSWER"), false);
  await recoverConnectedTurnAnswers(slackOff, Date.now() + 9 * DAY);
  assert.equal((await abandoned(a.channelId)).length, 1, "once");
});
