// `ask_questions` on Microsoft Teams and Google Chat: the neutral form intent built from the
// stored question record, each chat system's card for it, and a click's way back — through the
// REAL transports, their durable inbox and the shared ingest — into the same store Slack's cards
// use. The engine is a recording fake; every chat write is a recording fake connector.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createQuestion, getQuestion, formatQuestionAnswers, cancelPendingQuestions, updateQuestion, listPendingQuestions, bindQuestionMessage } = await load("../src/gateway/questions.js");
const { COMMANDS } = await load("../src/gateway/commands.ts");
const { questionFormIntent, questionAnswersFromSubmission, questionFormNotice } = await load("../src/gateway/question-form.ts");
const { readUiSubmission, uiForm, UiSubmissionError } = await load("../src/platforms/ui-intent.ts");
const { QUESTION_SUBMIT_ACTION, QUESTION_CANCEL_ACTION, QUESTION_CLOSED_TEXT, QUESTION_OWNER_TEXT, QUESTION_AMBIGUOUS_REPLY_TEXT, QUESTION_ACCESS_LOST_TEXT, QUESTION_REQUESTER_ONLY_TEXT,
  submittedQuestionFor, retireQuestionFormsForReply } = await load("../src/platforms/question-forms.ts");
const { QUESTION_RESPONDER_TEXT } = await load("../src/gateway/question-access.js");
const { withInboundAnswerScope } = await load("../src/gateway/turn-answer.ts");
const { readEvents } = await load("../src/util/logger.js");
const { mintGatewayCapability, verifyGatewayCapability } = await load("../src/gateway/mcp-capability.js");
const { questionFormCard, questionNoticeCard, teamsQuestionSubmission } = await load("../src/platforms/msteams/question-controls.ts");
const { CARD_ACTION_REFUSED_TEXT } = await load("../src/gateway/card-actions.ts");
const { questionFormChatCard, googleChatQuestionSubmission } = await load("../src/platforms/googlechat/question-controls.ts");
const { validateChatCard } = await load("../src/platforms/googlechat/cards.js");
const { startTeams } = await load("../src/platforms/msteams/transport.js");
const { createTeamsControls } = await load("../src/platforms/msteams/controls.js");
const { teamsAdapter } = await load("../src/platforms/msteams.js");
const { startGoogleChat } = await load("../src/platforms/googlechat/transport.js");
const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
const { googleChatAdapter } = await load("../src/platforms/googlechat.js");
const { googleChatConnectionCapabilities } = await load("../src/config/chat-config/googlechat-connection.ts");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { platformSupports } = await load("../src/platforms/registry.js");
const { createIngest } = await load("../src/platforms/ingest.js");
const { makeInbound } = await load("../src/platforms/inbound.js");
const { getDb } = await load("../src/db/index.js");
const { saveSession } = await load("../src/gateway/sessions.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelEntry } = await load("../src/config/store.js");
const { register } = await load("../src/mcp/tools/questions.js");

const log = { error() {}, warn() {}, info() {}, log() {} };
const SERVICE = "https://smba.trafficmanager.net/emea/";
const AUTHOR = "29:qf-author", OTHER = "29:qf-other", ADMIN = "29:qf-admin";
await setUser(AUTHOR, { name: "Author", approved: true });
await setUser(OTHER, { name: "Other", approved: true });
await setUser("29:qf-admin", { name: "Admin", approved: true, isAdmin: true });

async function until(predicate: () => unknown, what: string) {
  for (let count = 0; count < 1500; count++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`never reached: ${what}`);
}
const rows = (eventId: string) => getDb().prepare("SELECT event_id, status, conversation_id, data FROM inbound_events WHERE event_id = ?").all(eventId);

// One question of each kind: a required single choice, an optional multi choice that also takes a
// written answer, and a required written answer.
const QUESTIONS = { title: "Release plan", questions: [
  { id: "env", prompt: "Which environment?", type: "single", allowCustom: false, options: [{ label: "Staging", value: "stg" }, { label: "Production", value: "prod" }] },
  { id: "checks", prompt: "Which checks?", type: "multi", required: false, options: [{ label: "Unit", value: "unit" }, { label: "Live", value: "live" }, { label: "Security", value: "sec" }] },
  { id: "notes", prompt: "Anything else?", type: "text" },
] };
const pending = (over: Record<string, unknown> = {}) => createQuestion({ channelId: `teams:19:model${randomUUID()}@thread.tacv2`, threadKey: "1700000000001",
  authorId: AUTHOR, slug: "qf-model", isDM: false, ...over }, QUESTIONS);

// ── the intent ────────────────────────────────────────────────────────────────────────────────
test("the form intent is built from the stored question record: one input per kind, required flags, submit and cancel, a text fallback", () => {
  const record = pending();
  const form = questionFormIntent(record);
  assert.equal(form.ref, record.id);
  assert.equal(form.title, "Release plan");
  assert.deepEqual(form.fields.map((field: any) => [field.id, field.kind, field.required]), [
    ["c0", "single-choice", true], ["c1", "multi-choice", false], ["t1", "text", false], ["t2", "text", true]]);
  // Options are named by position: a card never carries the record's own values.
  assert.deepEqual(form.fields[0].options, [{ value: "0", label: "Staging" }, { value: "1", label: "Production" }]);
  assert.deepEqual(form.actions.map((item: any) => [item.id, item.primary, item.submitsInputs]), [["submit", true, true], ["cancel", false, false]]);
  assert.equal(form.text, "Release plan\n1. Which environment? (Staging / Production)\n2. Which checks? (Unit / Live / Security) (optional)\n3. Anything else?");
  assert.doesNotMatch(JSON.stringify(form), /stg|prod|unit|sec"|29:qf-author/, "no stored value and no identity in the intent");
});

test("a submission is read against the rendered form, then mapped to the record's own values", () => {
  const record = pending();
  const form = questionFormIntent(record);
  const read = readUiSubmission(form, { c0: ["1"], c1: ["0", "2"], t1: ["and a smoke test"], t2: "ship on Friday", extra: ["x"], __proto__: ["y"] });
  assert.deepEqual(read, { c0: ["1"], c1: ["0", "2"], t1: ["and a smoke test"], t2: ["ship on Friday"] }, "undeclared inputs are dropped");
  assert.deepEqual(questionAnswersFromSubmission(record, read), {
    env: { values: ["prod"], custom: "" }, checks: { values: ["unit", "sec"], custom: "and a smoke test" }, notes: { values: [], custom: "ship on Friday" } });
  for (const bad of [{ c0: ["7"] }, { c0: ["0", "1"] }, { c0: ["prod"] }, { c1: ["0", "0"] }, { c0: [{ value: "0" }] }, { t2: ["x".repeat(2001)] }, { t2: ["a", "b"] }]) {
    assert.throws(() => readUiSubmission(form, bad), UiSubmissionError, JSON.stringify(bad).slice(0, 40));
  }
  assert.throws(() => uiForm({ ref: record.id, title: "t", text: "t", fields: [{ kind: "single-choice", id: "c0", label: "l", required: true, options: [{ value: "a,b", label: "x" }], selected: [] }], actions: form.actions }),
    /simple option values/, "an option value a chat system could split is refused when the form is made");
});

// ── the renderers ─────────────────────────────────────────────────────────────────────────────
test("Teams renders the intent as one Adaptive Card: a choice set or a text input per question kind, Submit and Cancel", () => {
  const record = pending();
  const card = questionFormCard(questionFormIntent(record));
  assert.equal(card.type, "AdaptiveCard");
  assert.equal(card.fallbackText.split("\n")[0], "Release plan");
  const inputs = card.body.filter((item: any) => item.type.startsWith("Input."));
  assert.deepEqual(inputs.map((item: any) => [item.type, item.id, item.isMultiSelect ?? item.isMultiline, item.isRequired === true]), [
    ["Input.ChoiceSet", "c0", false, true], ["Input.ChoiceSet", "c1", true, false], ["Input.Text", "t1", false, false], ["Input.Text", "t2", true, true]]);
  assert.deepEqual(inputs[0].choices, [{ title: "Staging", value: "0" }, { title: "Production", value: "1" }]);
  assert.equal(inputs[3].maxLength, 2000);
  assert.deepEqual(card.actions.map((item: any) => [item.type, item.title, item.verb, item.fallback.type, item.associatedInputs]), [
    ["Action.Execute", "Submit answers", QUESTION_SUBMIT_ACTION, "Action.Submit", undefined], ["Action.Execute", "Cancel", QUESTION_CANCEL_ACTION, "Action.Submit", "none"]]);
  for (const item of card.actions) assert.deepEqual(item.data, { cgAction: item.verb, q: record.id }, "an action names the durable record only");
  assert.ok(Buffer.byteLength(JSON.stringify(card)) < 24_000);
  JSON.parse(JSON.stringify(card));
  // Teams hands a multi-select back comma-separated, beside the action's own data.
  assert.deepEqual(teamsQuestionSubmission(questionFormIntent(record), { cgAction: QUESTION_SUBMIT_ACTION, q: record.id, c0: "1", c1: "0,2", t2: "a, b", other: "x" }),
    { c0: ["1"], c1: ["0", "2"], t2: "a, b" });
  assert.equal(questionFormCard(questionFormIntent(record), { error: "Still open: 1" }).body[1].text, "Still open: 1");
  assert.equal(questionNoticeCard(questionFormNotice({ ...record, status: "cancelled" })).actions, undefined, "a settled card has nothing to click");
});

test("Google Chat renders the intent as one valid Cards v2 card: a selection or text input per question kind, Submit and Cancel", () => {
  const record = pending({ channelId: "gchat:spaces/MODEL" });
  const card = questionFormChatCard(questionFormIntent(record));
  validateChatCard(card);
  const widgets = card.sections.flatMap((section: any) => section.widgets);
  const inputs = widgets.filter((widget: any) => widget.selectionInput || widget.textInput).map((widget: any) => widget.selectionInput || widget.textInput);
  assert.deepEqual(inputs.map((item: any) => [item.name, item.type]), [["c0", "RADIO_BUTTON"], ["c1", "CHECK_BOX"], ["t1", "SINGLE_LINE"], ["t2", "MULTIPLE_LINE"]]);
  assert.deepEqual(inputs[0].items, [{ text: "Staging", value: "0", selected: false }, { text: "Production", value: "1", selected: false }]);
  const buttons = widgets.flatMap((widget: any) => widget.buttonList?.buttons || []);
  assert.deepEqual(buttons.map((button: any) => button.text), ["Submit answers", "Cancel"]);
  const parameters = (button: any) => Object.fromEntries(button.onClick.action.parameters.map(({ key, value }: any) => [key, value]));
  assert.ok(Object.values(parameters(buttons[0])).includes(QUESTION_SUBMIT_ACTION));
  assert.ok(JSON.stringify(parameters(buttons[1])).includes(record.id));
  assert.doesNotMatch(JSON.stringify(card), /29:qf-author|"stg"|"prod"/);
  assert.deepEqual(googleChatQuestionSubmission(questionFormIntent(record), { c0: { stringInputs: { value: ["1"] } }, c1: { stringInputs: { value: ["0", "2"] } },
    t2: { stringInputs: { value: ["ship it"] } }, other: { stringInputs: { value: ["x"] } } }), { c0: ["1"], c1: ["0", "2"], t2: ["ship it"] });
});

// ── Teams, through the real transport ─────────────────────────────────────────────────────────
// `over`: a run that does something other than answer, and a recording diagnosis hook.
// `group`: a flat group chat instead of the personal chat.
type Over = { run?: (args: any) => Promise<any>; diagnoseRunError?: (args: any) => unknown; group?: boolean };
async function teams(t: any, over: Over = {}) {
  const appId = randomUUID(), native = `19:qf${randomUUID().replace(/-/g, "")}@${over.group ? "thread.v2" : "unq.gbl.spaces"}`, channelId = `teams:${native}`;
  const kind = over.group ? { type: "mpim", isDM: false } : { type: "im", isDM: true };
  const entry = await upsertChannelEntry(channelId, { name: `qf-${native.slice(5, 13)}`, ...kind, platform: "msteams" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, ...kind, platform: "msteams", ...(over.group ? {} : { dmUserId: AUTHOR }), template: "custom", engine: "claude", cleanMode: true, allowNetwork: false });
  const posted: any[] = [], cards: any[] = [], updated: any[] = [], edited: any[] = [], seen: any[] = [];
  const members = [{ id: AUTHOR }, { id: OTHER }];
  const connector: any = { platform: "msteams", botId: `28:${appId}`, capabilities: teamsAdapter.capabilities, members,
    api: { sendActivity: async () => ({}), listMembers: async () => connector.members },
    threadFor: (key: string) => (/^[0-9]+$/.test(String(key || "")) ? String(key) : null),
    async post(payload: any) { posted.push(payload); return { messageId: `p${posted.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload: any) { cards.push(payload); return { messageId: `c${cards.length}`, conversationId: payload.conversationId }; },
    async updateCard(payload: any) { updated.push(payload); },
    async edit(payload: any) { edited.push(payload); },
    async remove() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
  const controls = createTeamsControls({ connector, authorize: async () => assert.fail("no workspace access"), log });
  const ingest = createIngest({ connector, log, queueMemoryReview: () => {}, onCommand: controls.onCommand, controls: controls.conversation,
    queueNotice: controls.queueNotice, harnessSwitch: controls.harnessSwitch, ...(over.diagnoseRunError ? { diagnoseRunError: over.diagnoseRunError } : {}),
    run: async (args: any) => { seen.push(args); return over.run ? over.run(args) : { content: `answer to ${args.text}`, engine: "claude" }; } });
  const transport = await startTeams({ appId, onMessage: (message: any, context: any) => ingest(message, context), onInvoke: controls.onInvoke, log,
    deps: { auth: { token: async () => "test-token" }, api: {}, jwks: { get: async () => ({}) }, connector } });
  t.after(() => transport.stop());
  const context = { channelId, threadKey: channelId, authorId: AUTHOR, slug: entry.slug };
  const click = async (data: Record<string, unknown>, actor = AUTHOR, conversation = native, card = "c1") => {
    const result = await controls.onInvoke({ type: "invoke", name: "adaptiveCard/action", id: randomUUID(), replyToId: card, from: { id: actor }, recipient: { id: `28:${appId}` },
      conversation: { id: conversation, conversationType: over.group ? "groupChat" : "personal" }, serviceUrl: SERVICE, value: { action: { type: "Action.Execute", verb: data.cgAction, data } } });
    return result.body.value.body.map((item: any) => item.text || "").join(" ");
  };
  return { connector, controls, ingest, cards, updated, posted, edited, seen, context, entry, native, channelId, click };
}
const submit = (record: any, answers: Record<string, unknown> = {}) => ({ cgAction: QUESTION_SUBMIT_ACTION, q: record.id, ...answers });

test("Teams: a submitted form closes the request and its answers run as the requester's next turn, once", async (t) => {
  const h = await teams(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  assert.equal(record.status, "pending");
  assert.equal(record.messageTs, "c1", "the card's message is bound to the durable record");
  assert.equal(h.cards.length, 1);
  assert.equal(h.cards[0].conversationId, h.channelId);
  assert.equal(h.cards[0].card.actions[0].data.q, record.id);
  assert.equal((await h.connector.askQuestions(h.context, QUESTIONS)).id, record.id, "the same questions asked again are that card");
  assert.equal(h.cards.length, 1);

  // A required question left open: nothing is submitted, the form comes back with the reason and the draft.
  assert.match(await h.click(submit(record, { c0: "1" })), /answer every required question before submitting \(still open: 3\)/);
  assert.equal(getQuestion(record.id).status, "pending");
  assert.deepEqual(getQuestion(record.id).answers.env.values, ["prod"]);
  // A value the stored definition does not offer never reaches the record.
  assert.match(await h.click(submit(record, { c0: "5", t2: "x" })), /names a choice it does not offer/);
  assert.match(await h.click(submit(record, { c0: "prod", t2: "x" })), /names a choice it does not offer/);
  assert.equal(h.seen.length, 0);

  assert.match(await h.click(submit(record, { c0: "0", c1: "0,2", t2: "ship on Friday" })), /Answers submitted/);
  const closed = getQuestion(record.id);
  assert.equal(closed.status, "submitted");
  assert.deepEqual(closed.answers, { env: { values: ["stg"], custom: "" }, checks: { values: ["unit", "sec"], custom: "" }, notes: { values: [], custom: "ship on Friday" } });
  const [row] = rows(`question:${record.id}`);
  assert.ok(row, "the continuation is a durable inbox event named after the request");
  assert.equal(row.conversation_id, JSON.stringify([h.channelId, h.channelId]), "queued in the form's own session");
  assert.equal(h.updated.at(-1).messageId, "c1");
  assert.equal(h.updated.at(-1).card.actions, undefined, "the shared card loses its buttons");

  await until(() => h.seen.length === 1 && rows(`question:${record.id}`)[0].status === "done", "the continuation turn");
  assert.equal(h.seen[0].text, formatQuestionAnswers(closed));
  assert.equal(h.seen[0].authorId, AUTHOR);
  assert.equal(h.seen[0].threadKey, h.channelId);
  assert.equal(h.seen[0].questionSubmissionId, record.id, "the run re-checks the submission itself");
  assert.notEqual(h.seen[0].untrustedPrincipal, true);

  // The closed card answers, and continues nothing.
  assert.match(await h.click(submit(record, { c0: "1", t2: "again" })), /Answers submitted/);
  assert.match(await h.click({ cgAction: QUESTION_CANCEL_ACTION, q: record.id }), /Answers submitted/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.seen.length, 1);
  assert.equal(rows(`question:${record.id}`).length, 1);
  assert.equal(getQuestion(record.id).answers.notes.custom, "ship on Friday");
});

test("Teams: only the requester or an organization admin, still members, on that conversation's own card may answer; nothing else is trusted", async (t) => {
  const h = await teams(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  const answers = { c0: "0", t2: "fine" };
  // Another member, and an organization admin who is not in the conversation: refused, the form
  // stays open for its requester. The wording is Slack's.
  assert.equal(QUESTION_OWNER_TEXT, QUESTION_RESPONDER_TEXT);
  assert.equal(QUESTION_OWNER_TEXT, "Only the person who requested these questions or an organization admin can answer them.");
  assert.equal(await h.click(submit(record, answers), OTHER), QUESTION_OWNER_TEXT);
  assert.match(await h.click(submit(record, answers), ADMIN), /Only current conversation members can answer/);
  assert.match(await h.click({ cgAction: QUESTION_CANCEL_ACTION, q: record.id }, ADMIN), /Only current conversation members can answer/);
  assert.equal(await h.click({ cgAction: QUESTION_CANCEL_ACTION, q: record.id }, OTHER), QUESTION_OWNER_TEXT);
  // The card's data cannot name an identity or another conversation's request.
  assert.equal(await h.click(submit(record, { ...answers, actorId: AUTHOR, authorId: OTHER }), OTHER), QUESTION_OWNER_TEXT);
  const elsewhere = await teams(t);
  assert.match(await elsewhere.click(submit(record, answers)), /does not belong to this question card/);
  assert.equal(await h.click(submit({ id: randomUUID() }, answers)), QUESTION_CLOSED_TEXT);
  // A reference no question can have is refused by the card action router before any decision.
  assert.equal(await h.click(submit({ id: "../../x" }, answers)), CARD_ACTION_REFUSED_TEXT);
  // The requester left the conversation, or the roster cannot be read: not a yes.
  h.connector.members = [{ id: OTHER }];
  assert.match(await h.click(submit(record, answers)), /Only current conversation members can answer/);
  h.connector.api.listMembers = async () => { throw new Error("503"); };
  assert.match(await h.click(submit(record, answers)), /membership could not be confirmed right now/);
  // Gateway approval revoked.
  h.connector.api.listMembers = async () => [{ id: AUTHOR }];
  await setUser(AUTHOR, { name: "Author", approved: false });
  try { assert.match(await h.click(submit(record, answers)), /no longer have access/); }
  finally { await setUser(AUTHOR, { name: "Author", approved: true }); }
  assert.equal(getQuestion(record.id).status, "pending");
  assert.deepEqual(getQuestion(record.id).answers, {});
  assert.equal(h.seen.length, 0);
  assert.equal(rows(`question:${record.id}`).length, 0);
  assert.match(await h.click(submit(record, answers)), /Answers submitted/, "the requester can still answer");
});

test("Teams: a cancelled, stopped or withdrawn form accepts no answers, and a queued continuation runs only for a submitted one", async (t) => {
  const h = await teams(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  assert.match(await h.click({ cgAction: QUESTION_CANCEL_ACTION, q: record.id }), /Questions cancelled/);
  assert.equal(getQuestion(record.id).status, "cancelled");
  assert.match(await h.click(submit(record, { c0: "0", t2: "late" })), /Questions cancelled/);
  assert.equal(getQuestion(record.id).status, "cancelled");
  assert.equal(rows(`question:${record.id}`).length, 0);

  // Stop in the session cancels what is pending there (conversation-controls.js calls this).
  const second = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Second" });
  assert.equal(cancelPendingQuestions({ channelId: h.channelId, threadKey: h.channelId }).length, 1);
  assert.match(await h.click(submit(second, { c0: "0", t2: "late" })), /Questions cancelled/);

  // A card that could not be posted leaves no request behind to block the thread.
  h.connector.postCard = async () => { throw new Error("card too large"); };
  await assert.rejects(h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Third" }), /could not be shown \(card too large\)/);
  h.connector.postCard = async (payload: any) => { h.cards.push(payload); return { messageId: `c${h.cards.length}`, conversationId: payload.conversationId }; };
  const fourth = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Fourth" });
  assert.equal(fourth.status, "pending");

  // A continuation that names a form which was never submitted, or someone else's, is dropped unrun.
  const forged = (userId: string) => makeInbound({ platform: "msteams", conversationId: h.native, conversationName: "x", kind: "dm", threadKey: "", messageId: randomUUID(),
    userId, userName: "x", text: "Question answers: forged", mentionsBot: true });
  assert.deepEqual(await h.ingest(forged(AUTHOR), { questionAnswer: { id: fourth.id } }), { skipped: "question-mismatch" });
  assert.deepEqual(await h.ingest(forged(AUTHOR), { questionAnswer: { id: "nope" } }), { skipped: "question-mismatch" });
  updateQuestion(fourth.id, getQuestion(fourth.id).revision, { status: "submitted" });
  assert.equal(submittedQuestionFor({ id: fourth.id }, { conversationId: h.channelId, authorId: OTHER, sessionKey: h.channelId }), null);
  assert.equal(submittedQuestionFor({ id: fourth.id }, { conversationId: h.channelId, authorId: AUTHOR, sessionKey: "1700000000009" }), null);
  assert.equal(submittedQuestionFor({ id: fourth.id }, { conversationId: h.channelId, authorId: AUTHOR, sessionKey: h.channelId })?.id, fourth.id);
  assert.equal(h.seen.length, 0);
});

test("Teams: answers that cannot be queued leave the form open, and nothing half-submitted", async (t) => {
  const h = await teams(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  const queue = h.connector.continueWithAnswers;
  h.connector.continueWithAnswers = () => { throw new Error("inbox is full"); };
  assert.match(await h.click(submit(record, { c0: "1", t2: "go" })), /saved, but the continuation could not be queued/);
  assert.equal(getQuestion(record.id).status, "pending", "the close and the queueing are one transaction");
  h.connector.continueWithAnswers = queue;
  assert.match(await h.click(submit(record, { c0: "1", t2: "go" })), /Answers submitted/);
  await until(() => h.seen.length === 1, "the continuation turn");
});

// ── Google Chat, through the real transport ───────────────────────────────────────────────────
const BOT = { name: "users/qfbot", type: "BOT" };
const ana = { email: "ana@qf.example", name: "users/8101" }, bob = { email: "bob@qf.example", name: "users/8102" };
await setUser(ana.email, { name: "Ana", approved: true, googleChatUserName: ana.name });
await setUser(bob.email, { name: "Bob", approved: true, googleChatUserName: bob.name });

async function googleChat(t: any, over: Over = {}) {
  const space = `spaces/QF${randomUUID().replace(/-/g, "").slice(0, 12)}`, thread = `${space}/threads/work`, channelId = `gchat:${space}`;
  const SPACE = { name: space, displayName: "Question forms", spaceType: "SPACE" };
  const posted: any[] = [], cards: any[] = [], updated: any[] = [], edited: any[] = [], seen: any[] = [];
  const connector: any = { platform: "googlechat", botUserId: BOT.name,
    capabilities: googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "http", endpointUrl: "https://qf.example/api/googlechat/events" }),
    api: { listMembers: async () => [{ id: ana.name, email: ana.email }, { id: bob.name, email: bob.email }] },
    async post(payload: any) { posted.push(payload); return { conversationId: space, messageId: `${space}/messages/post-${posted.length}`, threadKey: payload.threadKey || "" }; },
    async postCard(payload: any) { cards.push(payload); return { conversationId: space, messageId: `${space}/messages/card-${cards.length}`, threadKey: payload.threadKey || "" }; },
    async updateCard(payload: any) { updated.push(payload); },
    async edit(payload: any) { edited.push(payload); },
    async remove() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
    // A direct message with a person (the card link rung delivers its links there): Chat opens one
    // only by the person's users/NNN resource name, as the real connector does.
    async openDm(user: string) { return /^users\/[A-Za-z0-9_-]+$/.test(String(user)) ? `spaces/DM${String(user).slice(6)}` : ""; },
  };
  // The capability is the RUNNING connection's: the tool, the page and every click ask it.
  registerTransport("googlechat", { snapshot: () => ({ connected: true }), getConnector: () => connector });
  const controls = createGoogleChatControls({ connector, authorize: async () => assert.fail("no workspace access"), log });
  const ingest = createIngest({ connector, log, queueMemoryReview: () => {}, onCommand: controls.onCommand, controls: controls.conversation, queueNotice: controls.queueNotice,
    harnessSwitch: controls.harnessSwitch, ...(over.diagnoseRunError ? { diagnoseRunError: over.diagnoseRunError } : {}),
    run: async (args: any) => { seen.push(args); return over.run ? over.run(args) : { content: `answer to ${args.text}`, engine: "claude" }; } });
  const transport = await startGoogleChat({ subscription: `projects/cg-test/subscriptions/qf-${randomUUID().slice(0, 8)}`, capabilities: connector.capabilities,
    onMessage: (message: any, context: any) => ingest(message, context), onCard: controls.onCard, log,
    deps: { auth: { token: async () => "t" }, api: {}, connector, puller: { start() {}, async stop() {} } } });
  t.after(async () => { unregisterTransport("googlechat"); await transport.stop(); });
  // The conversation exists once its first message ran.
  await transport.onEvent({ chat: { messagePayload: { space: SPACE, message: { name: `${space}/messages/${randomUUID().slice(0, 8)}`, text: "@Bot plan the release", argumentText: " plan the release",
    sender: { name: ana.name, email: ana.email, displayName: ana.email, type: "HUMAN" }, thread: { name: thread }, annotations: [{ type: "USER_MENTION", userMention: { user: BOT } }] } } } });
  await until(() => seen.length === 1, "the opening turn");
  const entry = await getChannelEntry(channelId);
  const context = { channelId, threadKey: seen[0].threadKey, authorId: ana.email, slug: entry.slug };
  const button = (card: any, action: string) => card.sections.flatMap((section: any) => section.widgets).flatMap((widget: any) => widget.buttonList?.buttons || [])
    .find((item: any) => item.onClick.action.parameters.some(({ value }: any) => value === action));
  const inputs = (values: Record<string, string[]>) => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { stringInputs: { value } }]));
  // A click is durable control work: it is answered (a private line or the replaced card) a moment later.
  const click = async (card: any, action: string, values: Record<string, string[]> = {}, user = ana, message = `${space}/messages/card-${cards.length}`) => {
    const before = posted.length + updated.length;
    await transport.onEvent({ commonEventObject: { formInputs: inputs(values) }, chat: { user: { name: user.name, email: user.email, type: "HUMAN" }, buttonClickedPayload: {
      space: SPACE, message: { name: message, thread: { name: thread }, sender: BOT }, action: button(card, action).onClick.action } } }, {}, { messageId: `click-${randomUUID()}` });
    await until(() => posted.length + updated.length > before, "the click's answer");
  };
  const say = (text: string, user = ana) => transport.onEvent({ chat: { messagePayload: { space: SPACE, message: { name: `${space}/messages/${randomUUID().slice(0, 8)}`, text: `@Bot ${text}`, argumentText: ` ${text}`,
    sender: { name: user.name, email: user.email, displayName: user.email, type: "HUMAN" }, thread: { name: thread }, annotations: [{ type: "USER_MENTION", userMention: { user: BOT } }] } } } });
  return { connector, cards, updated, posted, edited, seen, context, thread, space, channelId, click, say };
}

test("Google Chat: a submitted form closes the request and its answers run as the requester's next turn, once", async (t) => {
  const h = await googleChat(t);
  assert.equal(h.context.threadKey, h.thread);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  assert.equal(record.messageTs, `${h.space}/messages/card-1`);
  assert.equal(h.cards[0].threadKey, h.thread, "the card lands in the thread the person wrote in");
  const card = h.cards[0].card;

  await h.click(card, QUESTION_SUBMIT_ACTION, { c0: ["1"] });
  assert.match(h.posted.at(-1).text, /answer every required question before submitting \(still open: 3\)/);
  assert.equal(h.posted.at(-1).ephemeralTo, ana.name, "the reason goes to the clicker only");
  assert.equal(getQuestion(record.id).status, "pending");
  await h.click(card, QUESTION_SUBMIT_ACTION, { c0: ["4"], t2: ["x"] });
  assert.match(h.posted.at(-1).text, /names a choice it does not offer/);
  assert.equal(h.seen.length, 1);

  await h.click(card, QUESTION_SUBMIT_ACTION, { c0: ["1"], c1: ["1"], t1: ["and a smoke test"], t2: ["ship on Friday"] });
  const closed = getQuestion(record.id);
  assert.equal(closed.status, "submitted");
  assert.deepEqual(closed.answers, { env: { values: ["prod"], custom: "" }, checks: { values: ["live"], custom: "and a smoke test" }, notes: { values: [], custom: "ship on Friday" } });
  const [row] = rows(`question:${record.id}`);
  assert.equal(row.conversation_id, JSON.stringify([h.channelId, h.thread]), "queued in the form's own session");
  assert.equal(h.updated.at(-1).messageId, record.messageTs);
  assert.doesNotMatch(JSON.stringify(h.updated.at(-1).card), /buttonList/, "the shared card loses its buttons");

  await until(() => h.seen.length === 2 && rows(`question:${record.id}`)[0].status === "done", "the continuation turn");
  assert.equal(h.seen[1].text, formatQuestionAnswers(closed));
  assert.equal(h.seen[1].authorId, ana.email);
  assert.equal(h.seen[1].threadKey, h.thread);
  assert.equal(h.seen[1].questionSubmissionId, record.id);

  await h.click(card, QUESTION_SUBMIT_ACTION, { c0: ["0"], t2: ["again"] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.seen.length, 2, "a closed card continues nothing");
  assert.equal(rows(`question:${record.id}`).length, 1);
  assert.equal(getQuestion(record.id).answers.env.values[0], "prod");
});

test("Google Chat: another member, another card's message and a cancelled form are refused", async (t) => {
  const h = await googleChat(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  const card = h.cards[0].card, answers = { c0: ["0"], t2: ["fine"] };
  await h.click(card, QUESTION_SUBMIT_ACTION, answers, bob);
  assert.equal(h.posted.at(-1).text, QUESTION_OWNER_TEXT);
  assert.equal(h.posted.at(-1).ephemeralTo, bob.name);
  // The record's action replayed from a different message of the space.
  await h.click(card, QUESTION_SUBMIT_ACTION, answers, ana, `${h.space}/messages/other-card`);
  assert.match(h.posted.at(-1).text, /does not belong to this question card/);
  assert.equal(getQuestion(record.id).status, "pending");
  assert.equal(h.updated.length, 0, "a refusal never touches the shared card");

  await h.click(card, QUESTION_CANCEL_ACTION, {}, bob);
  assert.equal(getQuestion(record.id).status, "pending", "only the requester cancels");
  await h.click(card, QUESTION_CANCEL_ACTION);
  assert.equal(getQuestion(record.id).status, "cancelled");
  assert.match(JSON.stringify(h.updated.at(-1).card), /Questions cancelled/);
  await h.click(card, QUESTION_SUBMIT_ACTION, answers);
  assert.equal(getQuestion(record.id).status, "cancelled");
  assert.equal(rows(`question:${record.id}`).length, 0);
  assert.equal(h.seen.length, 1);
});

test("Google Chat over Pub/Sub: the form takes the card link rung — a notice in the thread, the links privately to the requester", async (t) => {
  const h = await googleChat(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  // The connection changes to one that delivers no clicks.
  h.connector.capabilities = googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "pubsub", subscription: "projects/p/subscriptions/s" });
  assert.equal(platformSupports("googlechat", "questionForms"), true);
  assert.equal(platformSupports("googlechat", "cardLinks"), true);
  cancelPendingQuestions(h.context);
  const linked = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Again" });
  assert.equal(h.cards.length, 1, "no card: its Submit could never arrive");
  const dm = h.posted.find((post: any) => /\/approve\//.test(post.text));
  assert.ok(dm, "the links were sent");
  assert.notEqual(dm.conversationId, h.space, "privately, never in the shared space");
  const notice = h.posted.at(-1);
  assert.equal(notice.conversationId, h.channelId);
  assert.equal(notice.threadKey, h.thread);
  assert.match(notice.text, /A private link to answer them was sent to .+ by direct message/);
  assert.doesNotMatch(notice.text, /approve/);
  assert.equal(linked.messageTs, `${h.space}/messages/post-${h.posted.length}`, "the notice is the form's message");
  assert.equal(getQuestion(record.id).status, "cancelled");
});

// ── the tool: registered by capability ────────────────────────────────────────────────────────
test("ask_questions registers by capability and foreground origin, never by chat system", async () => {
  const names = (ctx: Record<string, unknown>) => {
    const out: string[] = [];
    register({ registerTool(name: string) { out.push(name); } }, { principalTrusted: true, createdBy: "U1", slug: "s", text: (value: string) => ({ content: [{ type: "text", text: value }] }), ...ctx }, { post: async () => ({ id: "x" }) });
    return out;
  };
  const teamsChannel = "teams:19:abc@thread.tacv2", gchat = "gchat:spaces/AAA";
  assert.deepEqual(names({ channelId: "C123", threadKey: "1700000000.000100", origin: "slack_foreground" }), ["ask_questions"]);
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "1700000000001", origin: "msteams_foreground" }), ["ask_questions"]);
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: teamsChannel, origin: "msteams_foreground" }), ["ask_questions"], "a chat without threads");
  // Not a person's turn in this chat system, not a trusted principal, or not a real thread of it.
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "1700000000001", origin: "slack_foreground" }), []);
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "1700000000001", origin: "schedule" }), [], "a schedule asks only with a signed display address");
  // A scheduled run: its own synthetic session, shown in the schedule's thread or the conversation.
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "" }), ["ask_questions"]);
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "1700000000001" }), ["ask_questions"]);
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "sched-forged" }), [], "never a synthetic session key");
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "", principalTrusted: false }), []);
  // The answers' continuation (and its restart recovery) can ask again in the same place.
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "sched-1-1", origin: "msteams_foreground", questionThreadKey: teamsChannel }), ["ask_questions"]);
  assert.deepEqual(names({ channelId: gchat, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "" }), [], "Google Chat without a connection that delivers clicks");
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "1700000000001", origin: "msteams_foreground", questionThreadKey: "" }), ["ask_questions"]);
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "1700000000001", origin: "background_agent" }), []);
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "1700000000001", origin: "msteams_foreground", principalTrusted: false }), []);
  assert.deepEqual(names({ channelId: teamsChannel, threadKey: "schedule:abc", origin: "msteams_foreground" }), []);
  assert.deepEqual(names({ channelId: "C123", threadKey: "", origin: "schedule", questionThreadKey: "" }), ["ask_questions"], "Slack schedules keep the tool");

  // Google Chat: only while the running connection delivers clicks.
  assert.deepEqual(names({ channelId: gchat, threadKey: "spaces/AAA/threads/t1", origin: "googlechat_foreground" }), []);
  const live = (capabilities: unknown) => ({ snapshot: () => ({ connected: true }), getConnector: () => ({ platform: "googlechat", capabilities }) });
  try {
    registerTransport("googlechat", live(googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "http", endpointUrl: "https://x" })));
    assert.deepEqual(names({ channelId: gchat, threadKey: "spaces/AAA/threads/t1", origin: "googlechat_foreground" }), ["ask_questions"]);
    assert.deepEqual(names({ channelId: gchat, threadKey: gchat, origin: "googlechat_foreground" }), ["ask_questions"]);
    assert.deepEqual(names({ channelId: gchat, threadKey: "spaces/BBB/threads/t1", origin: "googlechat_foreground" }), [], "another space's thread");
    assert.deepEqual(names({ channelId: gchat, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "" }), ["ask_questions"]);
    assert.deepEqual(names({ channelId: gchat, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "spaces/AAA/threads/t1" }), ["ask_questions"]);
    assert.deepEqual(names({ channelId: gchat, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "spaces/BBB/threads/t1" }), []);
    assert.equal(platformSupports("googlechat", "scheduledQuestionForms"), true);
    // Pub/Sub delivers no clicks: the form travels as private links (the card link rung), a person's and a schedule's.
    registerTransport("googlechat", live(googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "pubsub", subscription: "projects/p/subscriptions/s" })));
    assert.deepEqual(names({ channelId: gchat, threadKey: "spaces/AAA/threads/t1", origin: "googlechat_foreground" }), ["ask_questions"]);
    assert.deepEqual(names({ channelId: gchat, threadKey: "sched-1-1", origin: "schedule", questionThreadKey: "" }), ["ask_questions"]);
    assert.equal(platformSupports("googlechat", "scheduledQuestionForms"), true);
    // A connection with neither clicks nor links has no form.
    registerTransport("googlechat", live({ ...googleChatAdapter.capabilities, buttons: false, modals: false, cardLinks: false }));
    assert.deepEqual(names({ channelId: gchat, threadKey: "spaces/AAA/threads/t1", origin: "googlechat_foreground" }), []);
  } finally { unregisterTransport("googlechat"); }
});

test("the tool's wording names no chat system, and a disconnected Teams refuses in words", async () => {
  let definition: any = null, handler: any = null;
  register({ registerTool(_name: string, def: any, fn: any) { definition = def; handler = fn; } },
    { channelId: "teams:19:abc@thread.tacv2", threadKey: "1700000000001", origin: "msteams_foreground", principalTrusted: true, createdBy: AUTHOR, slug: "s",
      text: (value: string) => ({ content: [{ type: "text", text: value }] }) });
  assert.doesNotMatch(definition.description, /Slack|Teams|Google|Block Kit|modal/);
  const result = await handler(QUESTIONS);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Could not post questions: Microsoft Teams is not connected right now\./);
});

// ── a form closed away from its card: a typed reply, /stop ────────────────────────────────────
const REPLY_CONTEXT = /^The user replied in the thread while these questions were pending\./;

test("Teams: the requester's typed reply retires their pending form, as on Slack; the next form is posted and the old card continues nothing", async (t) => {
  const h = await teams(t);
  const typed = (text: string, messageId: string = randomUUID()) => makeInbound({ platform: "msteams", conversationId: h.native, conversationName: "x", kind: "dm", threadKey: "", messageId,
    userId: AUTHOR, userName: "Author", text, mentionsBot: true });
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  // A draft saved by an incomplete Submit travels with the reply as context, never as an answer.
  assert.match(await h.click(submit(record, { c0: "1" })), /still open: 3/);

  await h.ingest(typed("production, and ship on Friday", "reply-1"));
  const retired = getQuestion(record.id);
  assert.equal(retired.status, "cancelled");
  assert.equal(retired.answeredInThread, true);
  assert.equal(h.seen.length, 1, "the reply ran as an ordinary turn");
  assert.match(h.seen[0].text, REPLY_CONTEXT);
  assert.match(h.seen[0].text, /"draftAnswers":\{"env":\{"values":\["prod"\]/);
  assert.match(h.seen[0].text, /User's reply:\nproduction, and ship on Friday$/);
  assert.equal(h.seen[0].questionSubmissionId, undefined);
  await until(() => h.updated.some((item: any) => item.messageId === "c1" && /Continued with your reply in the thread/.test(JSON.stringify(item.card))), "the retired card");
  assert.equal(h.updated.at(-1).card.actions, undefined, "the retired card loses its buttons");

  // The reply's one re-run after a restart is told the same thing; any other message is not.
  const scope = { conversationId: h.channelId, sessionKey: h.channelId, authorId: AUTHOR };
  assert.match(retireQuestionFormsForReply({ ...scope, replyId: "reply-1", rerun: true }).context, REPLY_CONTEXT);
  assert.deepEqual(retireQuestionFormsForReply({ ...scope, replyId: "reply-1" }), { retired: [], context: "" });
  assert.deepEqual(retireQuestionFormsForReply({ ...scope, replyId: "reply-2", rerun: true }), { retired: [], context: "" });

  // Different questions are no longer refused as "already has pending questions".
  const next = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Follow-up" });
  assert.equal(next.status, "pending");
  assert.equal(h.cards.length, 2);
  // A late click on the old card answers with its outcome and queues nothing.
  assert.match(await h.click(submit(record, { c0: "0", t2: "late" })), /Continued with your reply in the thread/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rows(`question:${record.id}`).length, 0);
  assert.equal(h.seen.length, 1);
  assert.equal(getQuestion(record.id).status, "cancelled");
  assert.equal(getQuestion(next.id).status, "pending", "the click on the old card does not touch the new form");

  // /stop cancels the session's pending form and replaces its card.
  await h.ingest(typed("/stop"));
  assert.equal(getQuestion(next.id).status, "cancelled");
  assert.notEqual(getQuestion(next.id).answeredInThread, true);
  await until(() => h.updated.some((item: any) => item.messageId === "c2" && /Questions cancelled/.test(JSON.stringify(item.card))), "the stopped card");
  assert.equal(h.seen.length, 1, "a command is not a reply");
});

test("Teams: the largest form the tool allows can be submitted", async (t) => {
  const h = await teams(t);
  const questions = Array.from({ length: 20 }, (_, index) => ({ id: `q${index}`, prompt: `Question ${index + 1}?`, type: "text" }));
  const record = await h.connector.askQuestions(h.context, { title: "Long form", questions });
  // 2,000 three-byte characters in each of 20 written answers: about 120 KB of card data.
  const answer = "\u6f22".repeat(2000);
  assert.match(await h.click(submit(record, Object.fromEntries(questions.map((_, index) => [`t${index}`, answer])))), /Answers submitted/);
  const closed = getQuestion(record.id);
  assert.equal(closed.status, "submitted");
  assert.equal(closed.answers.q19.custom, answer);
  // Every other card keeps the small bound.
  const refused = await h.controls.onInvoke({ type: "invoke", name: "adaptiveCard/action", id: randomUUID(), replyToId: "c1", from: { id: AUTHOR }, recipient: { id: h.connector.botId },
    conversation: { id: h.native, conversationType: "personal" }, serviceUrl: SERVICE, value: { action: { type: "Action.Execute", verb: "menu.open", data: { cgAction: "menu.open", note: "x".repeat(7000), more: "x".repeat(7000), rest: "x".repeat(7000) } } } });
  assert.equal(refused.body.statusCode, 400);
});

// A stop saves the request as the person made it (gateway/stopped-turn-context.ts). The question
// context a typed reply travels with is the gateway's, so it is never part of what is saved.
const untilStopped = (args: any) => new Promise((_resolve, reject) => {
  if (args.signal.aborted) { reject(new Error("stopped")); return; }
  args.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
});
const stoppedRequest = (slug: string) => (getDb().prepare("SELECT data FROM stopped_turns WHERE slug = ?").all(slug) as { data: string }[]).map(row => JSON.parse(row.data).text);

test("Teams: stopping a typed reply to an open form saves the person's words, not the question context", async (t) => {
  const h = await teams(t, { run: untilStopped });
  // The thread has been answered before: its session exists, so a stop is carried forward.
  await saveSession(h.entry.slug, h.channelId, randomUUID(), "claude");
  const typed = (text: string) => makeInbound({ platform: "msteams", conversationId: h.native, conversationName: "x", kind: "dm", threadKey: "", messageId: randomUUID(),
    userId: AUTHOR, userName: "Author", text, mentionsBot: true });
  await h.connector.askQuestions(h.context, QUESTIONS);
  const reply = h.ingest(typed("production, and ship on Friday"));
  await until(() => h.seen.length === 1, "the reply's turn");
  assert.match(h.seen[0].text, REPLY_CONTEXT);
  assert.match(h.seen[0].text, /User's reply:\nproduction, and ship on Friday$/);
  await h.ingest(typed("/stop"));
  await reply;
  assert.deepEqual(stoppedRequest(h.entry.slug), ["production, and ship on Friday"]);
});

test("Google Chat: stopping a typed reply to an open project form saves the person's words, not the question context", async (t) => {
  const h = await googleChat(t, { run: (args: any) => /Friday/.test(args.text) ? untilStopped(args) : Promise.resolve({ content: "ok", engine: "claude" }) });
  await saveSession(h.context.slug, h.context.threadKey, randomUUID(), "claude");
  await h.connector.askQuestions({ ...h.context, privateAccess: false }, QUESTIONS);
  await h.say("production, ship on Friday");
  await until(() => h.seen.length === 2, "the reply's turn");
  assert.match(h.seen[1].text, REPLY_CONTEXT);
  assert.match(h.seen[1].text, /User's reply:\nproduction, ship on Friday$/);
  await h.say("/stop");
  await until(() => stoppedRequest(h.context.slug).length === 1, "the saved request");
  assert.deepEqual(stoppedRequest(h.context.slug), ["production, ship on Friday"]);
});

test("Google Chat: the requester's typed reply retires their pending form, another member's does not, and /stop replaces the card", async (t) => {
  const h = await googleChat(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  const card = h.cards[0].card;

  await h.say("I think production", bob);
  await until(() => h.seen.length === 2, "the other member's turn");
  assert.equal(getQuestion(record.id).status, "pending", "someone else's message answers nothing");
  assert.doesNotMatch(h.seen[1].text, REPLY_CONTEXT);

  await h.say("production, ship on Friday");
  await until(() => h.seen.length === 3, "the requester's reply");
  assert.equal(getQuestion(record.id).status, "cancelled");
  assert.equal(getQuestion(record.id).answeredInThread, true);
  assert.match(h.seen[2].text, REPLY_CONTEXT);
  assert.match(h.seen[2].text, /User's reply:\n\s*production, ship on Friday$/);
  await until(() => h.updated.some((item: any) => item.messageId === record.messageTs && /Continued with your reply in the thread/.test(JSON.stringify(item.card))), "the retired card");
  assert.doesNotMatch(JSON.stringify(h.updated.at(-1).card), /buttonList/);

  const next = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Follow-up" });
  assert.equal(next.status, "pending");
  assert.equal(h.cards.length, 2);
  // A late Submit on the old card continues nothing.
  await h.click(card, QUESTION_SUBMIT_ACTION, { c0: ["0"], t2: ["late"] }, ana, record.messageTs);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rows(`question:${record.id}`).length, 0);
  assert.equal(h.seen.length, 3);
  assert.equal(getQuestion(next.id).status, "pending");

  await h.say("/stop", bob);
  await until(() => getQuestion(next.id).status === "cancelled", "the stop");
  await until(() => h.updated.some((item: any) => item.messageId === next.messageTs && /Questions cancelled/.test(JSON.stringify(item.card))), "the stopped card");
  assert.equal(h.seen.length, 3);
});

// ── beside the command registry and the diagnosis hook ────────────────────────────────────────
const crash = () => Object.assign(new Error("Claude exited with code 1"), { details: { engine: "claude", processEnded: true } });

test("Teams: a message the command registry answered is not a reply to the form; /clear cancels it once and replaces its card", async (t) => {
  const h = await teams(t);
  const dispatched = t.mock.method(COMMANDS, "dispatch");
  const settle = t.mock.method(h.connector, "settleQuestions");
  const typed = (text: string) => makeInbound({ platform: "msteams", conversationId: h.native, conversationName: "x", kind: "dm", threadKey: "", messageId: randomUUID(),
    userId: AUTHOR, userName: "Author", text, mentionsBot: true });
  const record = await h.connector.askQuestions(h.context, QUESTIONS);

  // The requester's own /status, /context and /tasks are commands: the form stays up.
  for (const text of ["/status", "/context", "/tasks", "/help"]) {
    assert.deepEqual(await h.ingest(typed(text)), { command: true }, text);
    assert.equal(getQuestion(record.id).status, "pending", text);
  }
  assert.equal(settle.mock.callCount(), 0);
  assert.equal(h.updated.length, 0);
  assert.equal(h.seen.length, 0);

  // /clear goes through the registry, cancels the form (not "answered in the thread") and its card is replaced once.
  assert.deepEqual(await h.ingest(typed("/clear")), { command: true });
  const closed = getQuestion(record.id);
  assert.equal(closed.status, "cancelled");
  assert.notEqual(closed.answeredInThread, true);
  await until(() => h.updated.some((item: any) => item.messageId === "c1" && /Questions cancelled/.test(JSON.stringify(item.card))), "the cleared card");
  assert.equal(settle.mock.callCount(), 1);
  assert.deepEqual(settle.mock.calls[0].arguments[0].map((item: any) => item.id), [record.id]);
  assert.equal(h.updated.length, 1);
  assert.match(h.posted.at(-1).text, /^Session cleared\. Your next message in this session starts fresh\. Pending questions were cancelled too\.$/);
  // /tasks is the registry's too; /help is answered by the Teams guide before it.
  assert.deepEqual(dispatched.mock.calls.map((call: any) => call.arguments[0].name), ["status", "context", "tasks", "clear"]);
  assert.equal(h.seen.length, 0, "no command ran a turn");

  // The next message is an ordinary turn with no question context, and a new form can be asked.
  await h.ingest(typed("carry on"));
  assert.equal(h.seen.length, 1);
  assert.doesNotMatch(h.seen[0].text, REPLY_CONTEXT);
  assert.equal(settle.mock.callCount(), 1);
});

test("Google Chat: the requester's /status leaves their form up; another member's /cancel cancels it once", async (t) => {
  const h = await googleChat(t);
  const dispatched = t.mock.method(COMMANDS, "dispatch");
  const settle = t.mock.method(h.connector, "settleQuestions");
  const record = await h.connector.askQuestions(h.context, QUESTIONS);

  await h.say("/status");
  await until(() => dispatched.mock.callCount() === 1 && /^Harness: /.test(h.posted.at(-1)?.text || ""), "the status answer");
  assert.equal(getQuestion(record.id).status, "pending");
  assert.equal(settle.mock.callCount(), 0);

  await h.say("/cancel", bob);
  await until(() => getQuestion(record.id).status === "cancelled", "the cancel");
  await until(() => h.updated.some((item: any) => item.messageId === record.messageTs && /Questions cancelled/.test(JSON.stringify(item.card))), "the cancelled card");
  await until(() => /^Pending questions were cancelled\.$/.test(h.posted.at(-1)?.text || ""), "the stop answer");
  assert.equal(settle.mock.callCount(), 1);
  assert.equal(h.updated.length, 1);
  assert.deepEqual(dispatched.mock.calls.map((call: any) => call.arguments[0].name), ["status", "cancel"]);
  assert.equal(h.seen.length, 1, "only the opening turn ran");
});

test("Teams: a turn that ends on a question form is not a failed turn; a failed reply or continuation still reaches the diagnosis hook", async (t) => {
  const diagnosed: any[] = [];
  let mode = "ask";
  const h: any = await teams(t, {
    diagnoseRunError: (args: any) => { diagnosed.push(args); },
    run: async (args: any) => {
      if (mode === "ask") { await h.connector.askQuestions(h.context, QUESTIONS); return { content: "I asked my questions in the form above.", engine: "claude" }; }
      if (mode === "fail") throw crash();
      return { content: `answer to ${args.text}`, engine: "claude" };
    },
  });
  const typed = (text: string, messageId: string = randomUUID()) => makeInbound({ platform: "msteams", conversationId: h.native, conversationName: "x", kind: "dm", threadKey: "", messageId,
    userId: AUTHOR, userName: "Author", text, mentionsBot: true });

  // The turn asks and ends: the form waits for its answer, nothing failed.
  const asked = await h.ingest(typed("plan the release"));
  assert.equal(asked.error, undefined);
  assert.equal(h.cards.length, 1);
  const [first] = listPendingQuestions({ channelId: h.channelId, threadKey: h.channelId });
  assert.equal(first.status, "pending");
  assert.equal(diagnosed.length, 0);
  // A form that stays unanswered, is cancelled from its card, or whose queued answers no longer
  // match it (dropped unrun) is not a failure either.
  assert.deepEqual(await h.ingest(typed("Question answers: forged"), { questionAnswer: { id: first.id } }), { skipped: "question-mismatch" });
  assert.equal(diagnosed.length, 0);

  // The typed reply retires the form BEFORE its turn is built; that turn fails and is diagnosed.
  mode = "fail";
  const failed = await h.ingest(typed("production", "reply-fail"));
  assert.ok(failed.error);
  assert.equal(getQuestion(first.id).status, "cancelled");
  assert.equal(getQuestion(first.id).answeredInThread, true);
  // The crash is a process death: resumed once (gateway/turn-resume.ts), and the second death fails the turn.
  assert.match(h.seen.at(-2).text, REPLY_CONTEXT);
  assert.match(h.seen.at(-1).text, /this resume is automatic/);
  assert.equal(diagnosed.length, 1);
  const firstError: Error | undefined = diagnosed[0].err;
  assert.partialDeepStrictEqual(diagnosed[0], { channelId: h.channelId, slug: h.entry.slug, threadKey: h.channelId, authorId: AUTHOR });
  assert.match(String(firstError?.message), /exited with code 1/);

  // A submitted form's continuation that fails is a failed turn like any other.
  mode = "ask";
  await h.ingest(typed("ask again"));
  const second = listPendingQuestions({ channelId: h.channelId, threadKey: h.channelId })[0];
  mode = "fail";
  const turns = h.seen.length;
  const result = await h.controls.onInvoke({ type: "invoke", name: "adaptiveCard/action", id: randomUUID(), replyToId: second.messageTs, from: { id: AUTHOR }, recipient: { id: h.connector.botId },
    conversation: { id: h.native, conversationType: "personal" }, serviceUrl: SERVICE, value: { action: { type: "Action.Execute", verb: QUESTION_SUBMIT_ACTION, data: submit(second, { c0: "1", t2: "go" }) } } });
  assert.match(JSON.stringify(result.body), /Answers submitted/);
  // Run, then the one automatic resume of its process death; both carry the submission.
  await until(() => h.seen.length === turns + 2, "the continuation turn and its one resume");
  assert.equal(h.seen.at(-2).questionSubmissionId, second.id);
  await until(() => diagnosed.length === 2, "the continuation's diagnosis");
  assert.equal(h.seen.at(-1).questionSubmissionId, second.id);
  assert.equal(getQuestion(second.id).status, "submitted");
  assert.partialDeepStrictEqual(diagnosed[1], { channelId: h.channelId, threadKey: h.channelId, authorId: AUTHOR });
});

// ── answering on someone's behalf ─────────────────────────────────────────────────────────────
const adminAudit = (id: string) => readEvents({ limit: 400 }).filter((event: any) => event.event === "question_admin_action" && event.questionId === id);

test("Teams: an organization admin in the conversation answers a member's form on their behalf; the turn stays the requester's and says who answered", async (t) => {
  const h = await teams(t);
  h.connector.members = [{ id: AUTHOR }, { id: OTHER }, { id: ADMIN }];
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  // An incomplete Submit by the admin saves a draft and comes back to the admin only.
  assert.match(await h.click(submit(record, { c0: "1" }), ADMIN), /still open: 3/);
  assert.equal(getQuestion(record.id).status, "pending");
  assert.equal(h.updated.length, 0, "the shared card is untouched");
  // A card payload cannot make anyone an admin, and a demoted admin is an ordinary member again.
  assert.equal(await h.click(submit(record, { c0: "0", t2: "x", isAdmin: true, answeredBy: ADMIN, actorId: ADMIN }), OTHER), QUESTION_OWNER_TEXT);
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: false });
  try { assert.equal(await h.click(submit(record, { c0: "0", t2: "x" }), ADMIN), QUESTION_OWNER_TEXT); }
  finally { await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true }); }
  // The requester lost access: nobody answers for them.
  await setUser(AUTHOR, { name: "Author", approved: false });
  try { assert.match(await h.click(submit(record, { c0: "0", t2: "x" }), ADMIN), /no longer have access/); }
  finally { await setUser(AUTHOR, { name: "Author", approved: true }); }
  assert.equal(getQuestion(record.id).status, "pending");
  assert.equal(h.seen.length, 0);

  assert.match(await h.click(submit(record, { c0: "0", t2: "ship on Friday" }), ADMIN), /Answers submitted/);
  const closed = getQuestion(record.id);
  assert.equal(closed.status, "submitted");
  assert.equal(closed.authorId, AUTHOR);
  assert.equal(closed.answeredBy, ADMIN);
  assert.match(h.updated.at(-1).card.body[1].text, /^Answers submitted by Admin \(organization admin\) on behalf of Author\n/);
  await until(() => h.seen.length === 1, "the continuation turn");
  assert.equal(h.seen[0].authorId, AUTHOR, "the turn runs as the requester, never as the admin");
  assert.equal(h.seen[0].questionSubmissionId, record.id);
  // What the harness is told is the core's one text for a submission, which ends with who answered.
  assert.equal(h.seen[0].text, formatQuestionAnswers(closed));
  assert.ok(h.seen[0].text.endsWith("Continue the task using these user-provided answers.\n\nNote: these answers were submitted by Admin (organization admin) on behalf of Author."));
  assert.deepEqual(adminAudit(record.id).map((event: any) => [event.author, event.requesterId, event.action, event.platform]).sort(),
    [[ADMIN, AUTHOR, "save", "msteams"], [ADMIN, AUTHOR, "save", "msteams"], [ADMIN, AUTHOR, "submit", "msteams"]]);

  // The requester's own answers are not labelled or audited; an admin's Cancel is.
  const own = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Own" });
  assert.match(await h.click(submit(own, { c0: "0", t2: "mine" })), /Answers submitted/);
  assert.equal(getQuestion(own.id).answeredBy, undefined);
  await until(() => h.seen.length === 2, "the requester's own continuation");
  assert.equal(h.seen[1].text, formatQuestionAnswers(getQuestion(own.id)));
  assert.deepEqual(adminAudit(own.id), []);
  const third = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Third" });
  assert.match(await h.click({ cgAction: QUESTION_CANCEL_ACTION, q: third.id }, ADMIN), /Questions cancelled by Admin \(organization admin\) on behalf of Author/);
  assert.equal(getQuestion(third.id).status, "cancelled");
  assert.deepEqual(adminAudit(third.id).map((event: any) => event.action), ["cancel"]);
});

const cara = { email: "cara@qf.example", name: "users/8103" };
await setUser(cara.email, { name: "Cara", approved: true, isAdmin: true, googleChatUserName: cara.name });

test("Google Chat: an organization admin in the space answers on the requester's behalf; a non-member admin and another member are refused privately", async (t) => {
  const h = await googleChat(t);
  const record = await h.connector.askQuestions(h.context, QUESTIONS);
  const card = h.cards[0].card, answers = { c0: ["1"], t2: ["ship on Friday"] };
  // An admin who is not a member of the space: refused, to them only, and the card stays.
  await h.click(card, QUESTION_SUBMIT_ACTION, answers, cara);
  assert.match(h.posted.at(-1).text, /Only current conversation members can answer/);
  assert.equal(h.posted.at(-1).ephemeralTo, cara.name);
  await h.click(card, QUESTION_SUBMIT_ACTION, answers, bob);
  assert.equal(h.posted.at(-1).text, QUESTION_OWNER_TEXT);
  assert.equal(h.updated.length, 0);
  assert.equal(getQuestion(record.id).status, "pending");

  h.connector.api.listMembers = async () => [{ id: ana.name, email: ana.email }, { id: bob.name, email: bob.email }, { id: cara.name, email: cara.email }];
  await h.click(card, QUESTION_SUBMIT_ACTION, answers, cara);
  const closed = getQuestion(record.id);
  assert.equal(closed.status, "submitted");
  assert.equal(closed.answeredBy, cara.email);
  assert.match(JSON.stringify(h.updated.at(-1).card), /Answers submitted by Cara \(organization admin\) on behalf of Ana/);
  await until(() => h.seen.length === 2, "the continuation turn");
  assert.equal(h.seen[1].authorId, ana.email, "the turn runs as the requester");
  assert.equal(h.seen[1].threadKey, h.thread);
  assert.equal(h.seen[1].questionSubmissionId, record.id);
  assert.match(h.seen[1].text, /Note: these answers were submitted by Cara \(organization admin\) on behalf of Ana\.$/);
  assert.deepEqual(adminAudit(record.id).map((event: any) => [event.author, event.requesterId, event.action, event.platform]).sort(),
    [[cara.email, ana.email, "save", "googlechat"], [cara.email, ana.email, "submit", "googlechat"]]);
});

// ── forms from scheduled runs ─────────────────────────────────────────────────────────────────
test("Teams: a scheduled run's form is shown to its creator in the chat; Submit continues as the creator with the run's session named, and a typed reply does too", async (t) => {
  const h = await teams(t);
  const scheduled = { ...h.context, threadKey: "", sessionThreadKey: "sched-qf-1-1700000000000", sourceSudo: false };
  const record = await h.connector.askQuestions(scheduled, QUESTIONS);
  assert.equal(record.status, "pending");
  assert.equal(record.authorId, AUTHOR, "the addressee is the schedule's creator");
  assert.equal(record.sessionThreadKey, scheduled.sessionThreadKey);
  assert.equal(record.threadKey, h.channelId, "a chat without threads: the form belongs to the conversation's own session");
  assert.equal(h.cards[0].conversationId, h.channelId);
  assert.equal((await h.connector.askQuestions(scheduled, QUESTIONS)).id, record.id, "the same run asking again is that card");
  assert.equal(h.cards.length, 1);
  // Never a synthetic session as a display address, and never another member.
  assert.equal(await h.click(submit(record, { c0: "0", t2: "x" }), OTHER), QUESTION_OWNER_TEXT);

  assert.match(await h.click(submit(record, { c0: "0", t2: "ship on Friday" })), /Answers submitted/);
  await until(() => h.seen.length === 1, "the continuation turn");
  assert.equal(h.seen[0].authorId, AUTHOR);
  assert.equal(h.seen[0].threadKey, h.channelId, "the run re-checks the display session, then resumes the fire's own (gateway/run.js)");
  assert.equal(h.seen[0].questionSubmissionId, record.id);
  assert.equal(typeof h.seen[0].verifyQuestionAccess, "function", "access is re-checked once the run holds the fire's session");
  await h.seen[0].verifyQuestionAccess();
  assert.equal(submittedQuestionFor({ id: record.id }, { conversationId: h.channelId, authorId: AUTHOR, sessionKey: h.channelId })?.id, record.id);
  assert.equal(submittedQuestionFor({ id: record.id }, { conversationId: h.channelId, authorId: OTHER, sessionKey: h.channelId }), null);

  // A typed reply answers a schedule's form too, and continues that run.
  const typed = (text: string, messageId: string = randomUUID()) => makeInbound({ platform: "msteams", conversationId: h.native, conversationName: "x", kind: "dm", threadKey: "", messageId,
    userId: AUTHOR, userName: "Author", text, mentionsBot: true });
  const second = await h.connector.askQuestions({ ...scheduled, sessionThreadKey: "sched-qf-1-1700000000001" }, { ...QUESTIONS, title: "Second" });
  await h.ingest(typed("staging please", "sched-reply-1"));
  assert.equal(getQuestion(second.id).status, "cancelled");
  assert.equal(getQuestion(second.id).answeredInThread, true);
  assert.equal(h.seen.length, 2);
  assert.equal(h.seen[1].questionSubmissionId, second.id, "the reply resumes the scheduled run that asked");
  assert.match(h.seen[1].text, REPLY_CONTEXT);
  // That reply's re-run after a restart is still that run's continuation.
  await withInboundAnswerScope({ namespace: "qf", eventId: "sched-reply-1", owner: "o", rerun: true }, () => h.ingest(typed("staging please", "sched-reply-1")));
  assert.equal(h.seen[2].questionSubmissionId, second.id);
  assert.match(h.seen[2].text, REPLY_CONTEXT);

  // Two cards, one of them a schedule's: a typed reply cannot say which task it continues.
  const third = await h.connector.askQuestions({ ...scheduled, sessionThreadKey: "sched-qf-1-1700000000002" }, { ...QUESTIONS, title: "Third" });
  const fourth = await h.connector.askQuestions({ ...scheduled, sessionThreadKey: "sched-qf-2-1700000000003" }, { ...QUESTIONS, title: "Fourth" });
  assert.deepEqual(await h.ingest(typed("production")), { command: true });
  assert.equal(h.posted.at(-1).text, QUESTION_AMBIGUOUS_REPLY_TEXT);
  assert.equal(getQuestion(third.id).status, "pending");
  assert.equal(getQuestion(fourth.id).status, "pending");
  assert.equal(h.seen.length, 3);
  // Each card still continues its own run.
  const result = await h.controls.onInvoke({ type: "invoke", name: "adaptiveCard/action", id: randomUUID(), replyToId: fourth.messageTs, from: { id: AUTHOR }, recipient: { id: h.connector.botId },
    conversation: { id: h.native, conversationType: "personal" }, serviceUrl: SERVICE, value: { action: { type: "Action.Execute", verb: QUESTION_SUBMIT_ACTION, data: submit(fourth, { c0: "1", t2: "go" }) } } });
  assert.match(JSON.stringify(result.body), /Answers submitted/);
  await until(() => h.seen.length === 4, "the fourth card's continuation");
  assert.equal(h.seen[3].questionSubmissionId, fourth.id);
  assert.equal(getQuestion(third.id).status, "pending");
});

test("Google Chat: a scheduled run's form goes to the schedule's thread, or opens its own; Submit continues there, and Pub/Sub sends it as links", async (t) => {
  const h = await googleChat(t);
  const fire = { ...h.context, sessionThreadKey: "sched-qf-9-1700000000000", sourceSudo: false };
  // The schedule delivers into a thread: the card goes there.
  const inThread = await h.connector.askQuestions({ ...fire, threadKey: h.thread }, QUESTIONS);
  assert.equal(h.cards[0].threadKey, h.thread);
  assert.equal(inThread.threadKey, h.thread);
  assert.equal(inThread.sessionThreadKey, fire.sessionThreadKey);
  await h.click(h.cards[0].card, QUESTION_SUBMIT_ACTION, { c0: ["1"], t2: ["go"] });
  await until(() => h.seen.length === 2, "the continuation turn");
  assert.equal(h.seen[1].authorId, ana.email);
  assert.equal(h.seen[1].threadKey, h.thread);
  assert.equal(h.seen[1].questionSubmissionId, inThread.id);
  assert.equal(typeof h.seen[1].verifyQuestionAccess, "function");

  // No thread of its own: the card is a new top-level message, and the thread Chat opens for it is the form's.
  const opened = `${h.space}/threads/opened`;
  const postCard = h.connector.postCard;
  h.connector.postCard = async (payload: any) => ({ ...await postCard(payload), threadKey: payload.threadKey || opened });
  const topLevel = await h.connector.askQuestions({ ...fire, threadKey: "", sessionThreadKey: "sched-qf-9-1700000000001" }, { ...QUESTIONS, title: "Top level" });
  assert.equal(h.cards[1].threadKey, "", "posted at the top level of the space");
  assert.equal(topLevel.threadKey, opened);
  await h.click(h.cards[1].card, QUESTION_SUBMIT_ACTION, { c0: ["0"], t2: ["ok"] }, ana, topLevel.messageTs);
  await until(() => h.seen.length === 3, "the second continuation");
  assert.equal(h.seen[2].threadKey, opened, "the answer continues in the card's own thread");
  assert.equal(h.seen[2].questionSubmissionId, topLevel.id);

  // Over Pub/Sub no click is delivered: a schedule's form takes the card link rung — the links go
  // privately to its creator and the thread gets a notice — and one shown before the switch stays open.
  const waiting = await h.connector.askQuestions({ ...fire, threadKey: h.thread, sessionThreadKey: "sched-qf-9-1700000000002" }, { ...QUESTIONS, title: "Waiting" });
  h.connector.capabilities = googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "pubsub", subscription: "projects/p/subscriptions/s" });
  assert.equal(platformSupports("googlechat", "scheduledQuestionForms"), true);
  const cards = h.cards.length;
  const linked = await h.connector.askQuestions({ ...fire, threadKey: h.thread, sessionThreadKey: "sched-qf-9-1700000000003" }, { ...QUESTIONS, title: "Linked" });
  assert.equal(h.cards.length, cards, "no card over Pub/Sub");
  assert.match(h.posted.at(-1).text, /Linked\*\nQuestions are waiting for an answer\. A private link/);
  assert.equal(linked.messageTs, `${h.space}/messages/post-${h.posted.length}`);
  assert.equal(linked.sessionThreadKey, "sched-qf-9-1700000000003");
  assert.equal(submittedQuestionFor({ id: inThread.id }, { conversationId: h.channelId, authorId: ana.email, sessionKey: h.thread })?.id, inThread.id, "a submitted schedule form still runs");
  assert.equal(getQuestion(waiting.id).status, "pending");
});

test("a schedule's display address is signed for the conversation's own chat system, never a synthetic session", () => {
  const secret = "qf-capability-secret";
  const base = { secret, slug: "s", authorId: AUTHOR, threadKey: "sched-1-1", origin: "schedule", engine: "claude" };
  for (const [channelId, key] of [["teams:19:abc@thread.tacv2", "1700000000001"], ["teams:19:abc@thread.tacv2", "teams:19:abc@thread.tacv2"], ["teams:19:abc@thread.tacv2", ""],
    ["gchat:spaces/AAA", "spaces/AAA/threads/t1"], ["gchat:spaces/AAA", "gchat:spaces/AAA"], ["C123", "1700000000.000100"]]) {
    const verified = verifyGatewayCapability(mintGatewayCapability({ ...base, channelId, questionThreadKey: key }), { secret });
    assert.equal(verified.ok, true, `${channelId} ${key}`);
    assert.equal(verified.claims.questionThreadKey, key);
  }
  for (const [channelId, key] of [["teams:19:abc@thread.tacv2", "sched-1-1"], ["gchat:spaces/AAA", "spaces/BBB/threads/t1"], ["gchat:spaces/AAA", "1700000000.000100"], ["C123", "1700000000001"]]) {
    assert.throws(() => mintGatewayCapability({ ...base, channelId, questionThreadKey: key }), /routing/, `${channelId} ${key}`);
  }
});

// ── a restart between a turn asking a form and that turn ending ───────────────────────────────
test("Teams: a reply's re-run after a restart does not retire the form its own interrupted run asked; only forms that predate the reply are closed", async (t) => {
  let asking = true;
  const h: any = await teams(t, { run: async (args: any) => {
    if (asking) await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Asked by the interrupted run" });
    return { content: `answer to ${args.text}`, engine: "claude" };
  } });
  const typed = (text: string, messageId: string) => makeInbound({ platform: "msteams", conversationId: h.native, conversationName: "x", kind: "dm", threadKey: "", messageId,
    userId: AUTHOR, userName: "Author", text, mentionsBot: true });
  asking = false;
  const earlier = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Earlier" });
  // First pass: the reply closes the form that was up, then its run asks a new one (and the gateway restarts).
  asking = true;
  await h.ingest(typed("go with staging", "reply-restart"));
  assert.equal(getQuestion(earlier.id).status, "cancelled");
  assert.equal(getQuestion(earlier.id).answeredInThread, true);
  const [asked] = listPendingQuestions({ channelId: h.channelId, threadKey: h.channelId, authorId: AUTHOR });
  assert.equal(asked.title, "Asked by the interrupted run");
  const settled = h.updated.length;

  // The one re-run: the same message, marked by the durable intake.
  asking = false;
  await withInboundAnswerScope({ namespace: "qf", eventId: "reply-restart", owner: "o", rerun: true }, () => h.ingest(typed("go with staging", "reply-restart")));
  const still = getQuestion(asked.id);
  assert.equal(still.status, "pending", "nobody answered the form the interrupted run asked");
  assert.notEqual(still.answeredInThread, true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(h.updated.length, settled, "its card is not replaced with 'Continued with your reply in the thread'");
  assert.equal(h.seen.length, 2);
  assert.match(h.seen[1].text, REPLY_CONTEXT, "the re-run is told about the form its first pass closed");
  assert.match(h.seen[1].text, /"title":"Earlier"/);
  assert.doesNotMatch(h.seen[1].text, /Asked by the interrupted run/);
  // The form is still answerable from its card, and a NEW typed reply answers it.
  assert.match(await h.click(submit(asked, { c0: "1" })), /still open: 3/);
  await h.ingest(typed("production then", "reply-after"));
  assert.equal(getQuestion(asked.id).status, "cancelled");
  assert.equal(getQuestion(asked.id).answeredInThread, true);
});

test("Google Chat: the same restart rule — a re-run retires nothing and reports only what its first pass closed", async (t) => {
  const h = await googleChat(t);
  const scope = { conversationId: h.channelId, sessionKey: h.thread, authorId: ana.email };
  const earlier = await h.connector.askQuestions(h.context, QUESTIONS);
  const first = retireQuestionFormsForReply({ ...scope, replyId: "gc-reply" });
  assert.deepEqual(first.retired.map((item: any) => item.id), [earlier.id]);
  const asked = await h.connector.askQuestions(h.context, { ...QUESTIONS, title: "Asked by the interrupted run" });
  const rerun = retireQuestionFormsForReply({ ...scope, replyId: "gc-reply", rerun: true });
  assert.deepEqual(rerun.retired, []);
  assert.match(rerun.context, /"title":"Release plan"/);
  assert.doesNotMatch(rerun.context, /Asked by the interrupted run/);
  assert.equal(getQuestion(asked.id).status, "pending");
  // A re-run of a message whose first pass closed nothing is an ordinary turn.
  assert.deepEqual(retireQuestionFormsForReply({ ...scope, replyId: "gc-other", rerun: true }), { retired: [], context: "" });
  assert.equal(getQuestion(asked.id).status, "pending");
});

// ── review follow-ups ─────────────────────────────────────────────────────────────────────────
test("Teams group chat: a schedule's card is the root of its own session; Submit and a reply quoting the card continue the run, a plain message does not", async (t) => {
  const h = await teams(t, { group: true });
  const scheduled = { ...h.context, threadKey: "", sessionThreadKey: "sched-qf-g-1700000000000", sourceSudo: false };
  const session = (card: string) => getDb().prepare("SELECT thread_key FROM conversation_reply_sessions WHERE conversation_id = ? AND message_id = ?").get(h.channelId, card)?.thread_key;
  const record = await h.connector.askQuestions(scheduled, QUESTIONS);
  assert.equal(h.cards[0].threadKey, "", "posted into the chat");
  assert.equal(record.threadKey, "group:c1", "the chat system's flat-chat session for the card, never the conversation id");
  assert.equal(session("c1"), "group:c1", "the card is registered as that session's root");
  assert.match(await h.click(submit(record, { c0: "0", t2: "ship on Friday" })), /Answers submitted/);
  await until(() => h.seen.length === 1, "the continuation turn");
  assert.equal(h.seen[0].authorId, AUTHOR);
  assert.equal(h.seen[0].threadKey, "group:c1");
  assert.equal(h.seen[0].questionSubmissionId, record.id);
  assert.equal(typeof h.seen[0].verifyQuestionAccess, "function");

  const typed = (text: string, replyToId = "") => makeInbound({ platform: "msteams", conversationId: h.native, conversationName: "x", kind: "group", threadKey: "", messageId: randomUUID(),
    replyToId, userId: AUTHOR, userName: "Author", text, mentionsBot: true });
  const second = await h.connector.askQuestions({ ...scheduled, sessionThreadKey: "sched-qf-g-1700000000001" }, { ...QUESTIONS, title: "Second" });
  assert.equal(second.threadKey, "group:c2");
  // A plain message in a flat chat starts its own session (reply-sessions.js): the form stays up.
  await h.ingest(typed("staging please"));
  assert.equal(getQuestion(second.id).status, "pending");
  assert.equal(h.seen[1].questionSubmissionId, undefined);
  assert.notEqual(h.seen[1].threadKey, "group:c2");
  // Another member quoting the card answers nothing.
  await h.ingest({ ...typed("production", "c2"), userId: OTHER, userName: "Other" });
  assert.equal(getQuestion(second.id).status, "pending");
  // The requester quoting the card: that reply is the answer and resumes the run that asked.
  await h.ingest(typed("staging please", "c2"));
  assert.equal(getQuestion(second.id).status, "cancelled");
  assert.equal(getQuestion(second.id).answeredInThread, true);
  assert.equal(h.seen.at(-1).threadKey, "group:c2");
  assert.equal(h.seen.at(-1).questionSubmissionId, second.id);
  assert.match(h.seen.at(-1).text, REPLY_CONTEXT);
  // A channel's card opens its own reply chain; a personal chat is one session: neither is remapped.
  assert.equal(teamsAdapter.questionFormCardSession("1700000000009", "teams:19:x@thread.tacv2"), "");
  assert.equal(teamsAdapter.questionFormCardSession("", h.channelId), "");
});

test("Teams and Google Chat: a schedule's form whose requester lost access before the run is refused in Slack's words, not as a failed run", async (t) => {
  const diagnosed: any[] = [];
  const refusing = (author: string, name: string) => async (args: any) => {
    // gateway/run.js re-checks once the run holds the fire's session; the requester is gone by then.
    await setUser(author, { name, approved: false });
    try { await args.verifyQuestionAccess(); } finally { await setUser(author, { name, approved: true }); }
    return assert.fail("the run must not start");
  };
  const errorsBefore = readEvents({ limit: 400 }).filter((event: any) => event.event === "run_error").length;

  const teamsChat = await teams(t, { diagnoseRunError: (args: any) => { diagnosed.push(args); }, run: refusing(AUTHOR, "Author") });
  const first = await teamsChat.connector.askQuestions({ ...teamsChat.context, threadKey: "", sessionThreadKey: "sched-qf-lost-1700000000000", sourceSudo: false }, QUESTIONS);
  assert.match(await teamsChat.click(submit(first, { c0: "0", t2: "go" })), /Answers submitted/);
  const said = (h: any) => [...h.posted, ...h.edited].some((item: any) => item.text === QUESTION_ACCESS_LOST_TEXT);
  await until(() => said(teamsChat), "the Teams refusal");
  assert.equal(QUESTION_ACCESS_LOST_TEXT, "The submitted answers were not run because the requester no longer has access or access could not be verified.");
  assert.ok(![...teamsChat.posted, ...teamsChat.edited].some((item: any) => /⚠️|no longer have access to answer/.test(String(item.text))), "never the raw error");

  let runs = 0;
  const chat: any = await googleChat(t, { diagnoseRunError: (args: any) => { diagnosed.push(args); },
    run: async (args: any) => runs++ ? refusing(ana.email, "Ana")(args) : { content: "ok", engine: "claude" } });
  const second = await chat.connector.askQuestions({ ...chat.context, threadKey: chat.thread, sessionThreadKey: "sched-qf-lost-1700000000001", sourceSudo: false }, QUESTIONS);
  await chat.click(chat.cards[0].card, QUESTION_SUBMIT_ACTION, { c0: ["1"], t2: ["go"] });
  await until(() => said(chat), "the Google Chat refusal");
  await setUser(ana.email, { name: "Ana", approved: true, googleChatUserName: ana.name });
  assert.equal(getQuestion(second.id).status, "submitted");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(diagnosed.length, 0, "an authorization refusal opens no diagnosis");
  // Through the shared turn lifecycle (gateway/turn-lifecycle.ts): said exactly once on each chat
  // system, and the conversation's Activity row ends idle, not failed.
  for (const h of [teamsChat, chat] as any[]) {
    const sentences: unknown[] = [...h.posted, ...h.edited].filter((item: any) => item.text === QUESTION_ACCESS_LOST_TEXT);
    assert.equal(sentences.length, 1, "the refusal is delivered once");
  }
  // The row is the conversation's own session: the fire's session is taken inside the run.
  for (const channelId of [teamsChat.channelId, chat.channelId]) {
    const statuses = getDb().prepare("SELECT status FROM platform_threads WHERE channel_id = ?").all(channelId).map((row: any) => row.status);
    assert.ok(statuses.length > 0 && statuses.every((status: string) => status === "idle"), `${channelId}: the thread outcome is idle (${statuses})`);
  }
  assert.equal(readEvents({ limit: 400 }).filter((event: any) => event.event === "run_error").length, errorsBefore, "and is not audited as a run error");
});

test("Google Chat: an admin cannot submit for a requester the gateway cannot name as a sender; refused plainly before anything is saved, Cancel still works", async (t) => {
  const h = await googleChat(t);
  const guest = "qf-synthetic-guest";
  await setUser(guest, { name: "Guest", approved: true });
  h.connector.api.listMembers = async () => [{ id: ana.name, email: ana.email }, { id: cara.name, email: cara.email }, { id: guest }];
  const message = `${h.space}/messages/card-guest`;
  const record = bindQuestionMessage(createQuestion({ ...h.context, authorId: guest, isDM: false }, QUESTIONS).id, message, "");
  const card = questionFormChatCard(questionFormIntent(record));
  await h.click(card, QUESTION_SUBMIT_ACTION, { c0: ["1"], t2: ["ship on Friday"] }, cara, message);
  assert.equal(h.posted.at(-1).text, QUESTION_REQUESTER_ONLY_TEXT);
  assert.equal(h.posted.at(-1).ephemeralTo, cara.name);
  assert.doesNotMatch(h.posted.at(-1).text, /again in a moment/);
  const still = getQuestion(record.id);
  assert.equal(still.status, "pending");
  assert.deepEqual(still.answers || {}, record.answers || {}, "no draft was saved");
  assert.deepEqual(adminAudit(record.id), [], "and nothing was audited");
  assert.equal(h.updated.length, 0, "the shared card stays");
  assert.equal(h.seen.length, 1);
  await h.click(card, QUESTION_CANCEL_ACTION, {}, cara, message);
  assert.equal(getQuestion(record.id).status, "cancelled");
  assert.match(JSON.stringify(h.updated.at(-1).card), /Questions cancelled by Cara \(organization admin\) on behalf of Guest/);
});

// ── who answered: one line and one note, written in the core ─────────────────────────────────
test("the answered-by line and what the harness is told are the same on Slack, Teams and Google Chat, for the requester's own answer and an admin's on their behalf", async () => {
  const { questionOutcomeLine, questionOnBehalfNote, questionFormNotice } = await import("../src/gateway/question-form.ts");
  const { questionNoticeCard } = await import("../src/platforms/msteams/question-controls.ts");
  const { questionNoticeChatCard } = await import("../src/platforms/googlechat/question-controls.ts");
  const { buildQuestionCard } = await load("../src/slack/question-views.js");
  const base = { id: "11111111-1111-4111-8111-111111111111", title: "Rollout", status: "submitted", revision: 3, channelId: "C1", threadKey: "1.1", authorId: "requester", slug: "s",
    questions: [{ id: "scope", prompt: "Which scope?", type: "single", required: true, allowCustom: false, options: [{ label: "Team", value: "team" }] }], answers: { scope: { values: ["team"], custom: "" } } };
  const behalf = { answeredBy: "admin", answeredByName: "Cara", requesterName: "Ana" };
  const cases: Array<[Record<string, unknown>, string, string]> = [
    [base, "Answers submitted", ""],
    [{ ...base, answeredBy: "requester" }, "Answers submitted", ""],
    [{ ...base, ...behalf }, "Answers submitted by Cara (organization admin) on behalf of Ana", "Note: these answers were submitted by Cara (organization admin) on behalf of Ana."],
    // A name the directory does not hold still says what happened.
    [{ ...base, answeredBy: "admin" }, "Answers submitted by an organization admin (organization admin) on behalf of the requester", "Note: these answers were submitted by an organization admin (organization admin) on behalf of the requester."],
    [{ ...base, status: "cancelled" }, "Questions cancelled", ""],
    [{ ...base, status: "cancelled", ...behalf }, "Questions cancelled by Cara (organization admin) on behalf of Ana", ""],
    [{ ...base, status: "cancelled", answeredInThread: true }, "Continued with your reply in the thread", ""],
  ];
  for (const [record, line, note] of cases) {
    assert.equal(questionOutcomeLine(record as any), line);
    const notice = questionFormNotice(record as any);
    // Each chat system's settled card shows the core's line, unchanged.
    assert.equal(notice.text.split("\n")[0], line);
    assert.equal(questionNoticeCard(notice).body[1].text.split("\n")[0], line, "Teams");
    assert.ok(JSON.stringify(questionNoticeChatCard(notice)).includes(JSON.stringify(line).slice(1, -1)), "Google Chat");
    assert.equal(buildQuestionCard(record).blocks[1].elements[0].text, line, "Slack");
    // What the turn is told: the answers, and who supplied them only when it was not the requester.
    if (record.status !== "submitted") continue;
    assert.equal(questionOnBehalfNote(record as any), note);
    const told = formatQuestionAnswers(record);
    assert.match(told, /^Answers submitted to the agent's questions \(Rollout\):\n1\. Which scope\?\nAnswer: Team\n\nContinue the task using these user-provided answers\./);
    assert.equal(told.endsWith(note ? `user-provided answers.\n\n${note}` : "user-provided answers."), true);
    assert.equal(/on behalf of/.test(told), Boolean(note));
  }
});
