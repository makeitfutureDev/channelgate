// A Slack question form under rate limiting. @slack/web-api pauses a client's WHOLE request queue
// for a 429's Retry-After (10 s), and every Bolt listener shares that one pooled client with run
// streaming and background reads. A question form's click raced its access check (the live roster
// read) against 1.5 s on that client, so a person who belonged there was refused with "Access
// verification took too long" while any other Slack call was being rate-limited, and its
// views.open would have missed the trigger's three seconds anyway. The form's trigger-bound
// steps — the access check, opening and paging the modal, a submission's check — run on the
// dedicated interactive client (src/slack/app.js createInteractiveSlackClient), as the menu
// buttons do; the continuation turn keeps the listener client. The rule itself is unchanged: a
// removed member is refused, and a roster the interactive client cannot read grants nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await load("../src/config/store.js");
const { getQuestion } = await load("../src/gateway/questions.js");
const { postQuestions, handleQuestionAction, handleQuestionView, registerQuestionActions } = await load("../src/slack/questions.js");
const { buildQuestionCard, buildQuestionModal } = await load("../src/slack/question-views.js");

type Payload = Record<string, unknown>;
type Element = Payload & { action_id?: string };
type Block = { block_id?: string; elements?: Element[] };
type View = { blocks: Block[] } & Payload;

const OWNER = "UQIC_OWNER";
const ADMIN = "UQIC_ADMIN";
const CHANNEL = "CQUESTION_INTERACTIVE";
await setUser(OWNER, { name: "Form owner", approved: true, isAdmin: false });
await setUser(ADMIN, { name: "Form admin", approved: true, isAdmin: true });
const entry = await upsertChannelEntry(CHANNEL, { name: "question-interactive", type: "channel", isDM: false });
await saveChannelMeta(entry.slug, { ...await getChannelMeta(entry.slug), channelId: CHANNEL, access: "approved", platform: "slack", isDM: false });

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
const elements = (view: View) => view.blocks.flatMap((b) => (b.elements || []).map((el) => ({ ...el, block_id: b.block_id })));
const choice = (id: string) => ({ id, prompt: `Pick ${id}`, type: "single", required: true, allowCustom: false,
  options: [{ label: "Yes", value: "yes" }, { label: "No", value: "no" }] });

// The listener client while another call's 429 holds its queue: nothing on it ever settles.
function pausedListener() {
  const parked: string[] = [];
  const park = (method: string) => () => new Promise(() => { parked.push(method); });
  return { parked, client: {
    conversations: { members: park("conversations.members") },
    views: { open: park("views.open"), update: park("views.update") },
    chat: { update: park("chat.update"), postEphemeral: park("chat.postEphemeral"), postMessage: park("chat.postMessage") },
  } };
}

// The interactive client: answers at once, or fails a 429 at once (rejectRateLimitedCalls).
function interactiveClient(members: string[]) {
  const log = { rosterReads: 0, opens: [] as Payload[], viewUpdates: [] as Payload[], notices: [] as Payload[] };
  const control = { members, rateLimited: false };
  const client = {
    conversations: { members: async () => {
      log.rosterReads++;
      if (control.rateLimited) throw Object.assign(new Error("A rate limit was exceeded"), { code: "slack_webapi_rate_limited_error" });
      return { members: control.members };
    } },
    views: { open: async (payload: Payload) => { log.opens.push(payload); return { ok: true }; },
      update: async (payload: Payload) => { log.viewUpdates.push(payload); return { ok: true }; } },
    chat: { update: async () => ({ ok: true }), postEphemeral: async (payload: Payload) => { log.notices.push(payload); return { ok: true }; },
      postMessage: async () => ({ ok: true, ts: `1900.${randomUUID()}` }) },
  };
  return { log, control, client };
}

async function postForm(count = 6) {
  const poster = interactiveClient([OWNER, ADMIN]);
  const questions = Array.from({ length: count }, (_, i) => choice(`q${i + 1}`));
  const record = await postQuestions({ channelId: CHANNEL, authorId: OWNER, slug: entry.slug, threadKey: `1800.${randomUUID()}` },
    { title: "Six questions", questions }, { client: poster.client });
  return getQuestion(record.id);
}

const cardAction = (record: Payload, actionId: string) => {
  const action = elements(buildQuestionCard(record)).find((el) => el.action_id === actionId);
  assert.ok(action, actionId);
  return action;
};
const cardBody = (record: { messageTs: string; threadKey: string }, user: string) =>
  ({ user: { id: user }, channel: { id: CHANNEL }, message: { ts: record.messageTs, thread_ts: record.threadKey }, trigger_id: "trigger-qic" });

test("Answer questions opens the form while the listener client's queue is paused by a 429", async () => {
  const record = await postForm();
  const listener = pausedListener();
  const interactive = interactiveClient([OWNER, ADMIN]);
  let acks = 0;
  const started = performance.now();
  await handleQuestionAction({ ack: async () => { acks++; }, body: cardBody(record, OWNER), action: cardAction(record, "cg_question_open"),
    client: listener.client, interactive: interactive.client }, { processMessage: async () => {} });
  assert.equal(acks, 1);
  assert.ok(performance.now() - started < 1500, "the open must not wait for the access timeout");
  assert.equal(interactive.log.opens.length, 1, "the modal opens on the interactive client");
  assert.equal(interactive.log.opens[0].trigger_id, "trigger-qic");
  assert.equal(interactive.log.rosterReads, 1, "membership is still read live");
  assert.deepEqual(listener.parked, []);
  assert.equal(interactive.log.notices.length, 0);
});

test("an admin opening someone else's form reads the roster on the interactive client for both people", async () => {
  const record = await postForm();
  const listener = pausedListener();
  const interactive = interactiveClient([OWNER, ADMIN]);
  await handleQuestionAction({ ack: async () => {}, body: cardBody(record, ADMIN), action: cardAction(record, "cg_question_open"),
    client: listener.client, interactive: interactive.client }, { processMessage: async () => {} });
  assert.equal(interactive.log.opens.length, 1);
  assert.equal(interactive.log.rosterReads, 2);
  assert.deepEqual(listener.parked, []);
});

test("a removed member is still refused on the interactive client, and the modal never opens", async () => {
  const record = await postForm();
  const interactive = interactiveClient([ADMIN]);
  // The listener client answers here, so the refusal notice can be read on it.
  const notices: Payload[] = [];
  const listener = { ...interactive.client, chat: { ...interactive.client.chat, postEphemeral: async (p: Payload) => { notices.push(p); return { ok: true }; } },
    views: { open: async () => assert.fail("the listener must not open the modal"), update: async () => ({}) } };
  await handleQuestionAction({ ack: async () => {}, body: cardBody(record, OWNER), action: cardAction(record, "cg_question_open"),
    client: listener, interactive: interactive.client }, { processMessage: async () => {} });
  assert.equal(interactive.log.opens.length, 0);
  assert.equal(notices.length, 1);
  assert.match(String(notices[0].text), /Only current conversation members can answer these questions/);
});

test("a roster the interactive client cannot read (its own 429) grants nothing", async () => {
  const record = await postForm();
  const interactive = interactiveClient([OWNER, ADMIN]);
  interactive.control.rateLimited = true;
  const notices: Payload[] = [];
  const listener = { ...interactive.client, chat: { ...interactive.client.chat, postEphemeral: async (p: Payload) => { notices.push(p); return { ok: true }; } } };
  await handleQuestionAction({ ack: async () => {}, body: cardBody(record, OWNER), action: cardAction(record, "cg_question_open"),
    client: listener, interactive: interactive.client }, { processMessage: async () => {} });
  assert.equal(interactive.log.opens.length, 0);
  assert.match(String(notices[0]?.text), /membership could not be confirmed/);
});

test("Next on a paged form is checked and repainted on the interactive client while the listener is paused", async () => {
  const record = await postForm();
  const listener = pausedListener();
  const interactive = interactiveClient([OWNER, ADMIN]);
  const first = buildQuestionModal(record, 0) as View;
  const values = Object.fromEntries(record.questions.slice(0, 3).map((q: { id: string }) => [`q:${q.id}`, { choice: { type: "radio_buttons", selected_option: { value: "yes" } } }]));
  const view = { ...first, id: "VQIC", hash: "hash-qic", state: { values } };
  const acks: unknown[] = [];
  const started = performance.now();
  // Slack needs the acknowledgment within three seconds; the card repaint after it runs on the
  // listener client and simply waits out the pause, so the handler itself is not awaited.
  let acknowledged: () => void = () => {};
  const ackSeen = new Promise<void>((resolve) => { acknowledged = resolve; });
  void handleQuestionView({ ack: async (value: unknown) => { acks.push(value); acknowledged(); }, body: { user: { id: OWNER }, view }, view,
    client: listener.client, interactive: interactive.client }, { processMessage: async () => {} });
  await Promise.race([ackSeen, new Promise((resolve) => setTimeout(resolve, 3000))]);
  assert.ok(performance.now() - started < 1500, "acknowledged inside the access budget");
  assert.equal(acks.length, 1);
  assert.equal((acks[0] as Payload)?.response_action, "update", JSON.stringify(acks[0]));
  assert.equal(interactive.log.rosterReads, 1);
  assert.equal(Object.keys(getQuestion(record.id).answers).length, 3, "the page's answers are saved");
});

test("an admin's submission is rechecked on the interactive client and the continuation keeps the listener client", async () => {
  const record = await postForm(1);
  const listener = pausedListener();
  const interactive = interactiveClient([OWNER, ADMIN]);
  // Answer through the interactive path first (a choose is a save on the card).
  await handleQuestionAction({ ack: async () => {}, body: cardBody(record, ADMIN), action: cardAction(record, "cg_question_choose:q1:0"),
    client: interactive.client, interactive: interactive.client }, { processMessage: async () => {} });
  const answered = getQuestion(record.id);
  const reads = interactive.log.rosterReads;
  let continuationClient: unknown = null;
  await handleQuestionAction({ ack: async () => {}, body: cardBody(answered, ADMIN), action: cardAction(answered, "cg_question_submit"),
    client: listener.client, interactive: interactive.client }, { processMessage: async (_event: unknown, usedClient: unknown, options: { onQuestionSubmissionAccepted: (r: Payload) => boolean }) => {
    continuationClient = usedClient;
    options.onQuestionSubmissionAccepted({ runId: randomUUID(), rec: { channelId: CHANNEL, authorId: OWNER, slug: entry.slug, threadKey: answered.threadKey } });
  } });
  await settle();
  assert.equal(continuationClient, listener.client, "the turn itself runs on the listener client");
  assert.ok(interactive.log.rosterReads >= reads + 4, "the click and the continuation both recheck both people on the interactive client");
  assert.equal(getQuestion(record.id).status, "submitted");
  assert.ok(!listener.parked.includes("conversations.members"));
});

test("registered question handlers hand the interactive client to every click and view", async () => {
  const record = await postForm();
  const listener = pausedListener();
  const interactive = interactiveClient([OWNER, ADMIN]);
  let actionHandler: ((payload: Payload) => Promise<void>) | null = null;
  registerQuestionActions({ action(_pattern: unknown, fn: (payload: Payload) => Promise<void>) { actionHandler = fn; }, view() {} },
    async () => {}, {}, { interactiveClient: () => interactive.client });
  assert.ok(actionHandler);
  await (actionHandler as (payload: Payload) => Promise<void>)({ ack: async () => {}, body: cardBody(record, OWNER), action: cardAction(record, "cg_question_open"), client: listener.client });
  assert.equal(interactive.log.opens.length, 1);
  assert.deepEqual(listener.parked, []);
});

test("before Slack starts (no interactive client yet) the listener client is used", async () => {
  const record = await postForm();
  const only = interactiveClient([OWNER, ADMIN]);
  let actionHandler: ((payload: Payload) => Promise<void>) | null = null;
  registerQuestionActions({ action(_pattern: unknown, fn: (payload: Payload) => Promise<void>) { actionHandler = fn; }, view() {} },
    async () => {}, {}, { interactiveClient: () => null });
  await (actionHandler as unknown as (payload: Payload) => Promise<void>)({ ack: async () => {}, body: cardBody(record, OWNER), action: cardAction(record, "cg_question_open"), client: only.client });
  assert.equal(only.log.opens.length, 1);
});
