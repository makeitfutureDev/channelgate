// The one card action router (src/gateway/card-actions.ts) and the neutral handlers registered on
// it (src/gateway/card-action-handlers.ts). The router: only registered actions with a reference
// their own pattern accepts run; identity is the envelope's alone; a failure is one fixed sentence.
// The handlers: each answers a click with the same decision the Teams controls give today, for
// the same fixtures, because each calls the same core decision with the envelope's identity.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createCardActionRouter, cardActions, routeCardAction, CARD_ACTION_REFUSED_TEXT } = await load("../src/gateway/card-actions.ts");
const { registerNeutralCardActions } = await load("../src/gateway/card-action-handlers.ts");
const { setUser, upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await load("../src/config/store.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { teamsAdapter } = await load("../src/platforms/msteams.js");
const { ensureConversation } = await load("../src/platforms/ingest.js");
const { createTeamsQueueControls } = await load("../src/platforms/msteams/queue-controls.js");
const { QUEUE_DONE_TEXT, STILL_QUEUED_TITLE } = await load("../src/platforms/queue-choice.js");
const { createTeamsHarnessSwitchControls } = await load("../src/platforms/msteams/harness-switch-controls.ts");
const { harnessSwitchChoices, HARNESS_CHOICE_GONE_TEXT } = await load("../src/platforms/harness-switch-choice.ts");
const { createTeamsQuestionControls, questionNoticeCard } = await load("../src/platforms/msteams/question-controls.ts");
const { QUESTION_CLOSED_TEXT, QUESTION_OWNER_TEXT } = await load("../src/platforms/question-forms.ts");
const { createQuestion, getQuestion, bindQuestionMessage } = await load("../src/gateway/questions.js");
const { requestApproval, handlePlatformApproval } = await load("../src/gateway/approvals.ts");
const { createTeamsBackgroundControls } = await load("../src/platforms/msteams/background-controls.js");
const { backgroundJobStatus, backgroundStatusLines, BACKGROUND_ACCESS_DENIED } = await load("../src/gateway/background-status.js");
const { createTeamsReminderAckControls } = await load("../src/platforms/msteams/reminder-ack-controls.ts");
const { REMINDER_ACK_REASONS } = await load("../src/gateway/reminder-acks.ts");
const { addAck, getAck } = await load("../src/config/acks.js");

const AUTHOR = "29:router-author", OTHER = "29:router-other", STRANGER = "29:router-stranger", ADMIN = "29:router-admin";
await setUser(AUTHOR, { name: "Router Author", approved: true, platform: "msteams" });
await setUser(OTHER, { name: "Router Other", approved: true, platform: "msteams" });
await setUser(STRANGER, { name: "Stranger", platform: "msteams" });
await setUser(ADMIN, { name: "Router Admin", approved: true, isAdmin: true, platform: "msteams" });

const native = () => `19:router${randomUUID().replace(/-/g, "")}@thread.tacv2`;
// A click as a chat system's folder hands it over: identity from its verified envelope.
const clickOf = (over: Record<string, unknown>) => ({ platform: "msteams", conversationId: "teams:19:x@thread.tacv2", actorId: AUTHOR, messageId: "card-1",
  threadKey: "", action: "queue.cancel", data: {}, values: {}, transport: {}, ...over });
// A Teams invoke response card's text, line by line.
const lines = (card: any) => card.body.map((item: any) => item.text);
const respond = (card: unknown) => card;

// ── the router ───────────────────────────────────────────────────────────────────────────────

test("the registry takes only closed names, once, with a plain reference pattern and a handler", () => {
  const router = createCardActionRouter({ audit: () => {} });
  const handle = async () => ({ final: true, text: "ok" });
  router.define({ name: "demo.go", refPattern: /^[a-z]+$/, handle });
  assert.throws(() => router.define({ name: "demo.go", refPattern: /^[a-z]+$/, handle }), /already registered/);
  for (const name of ["", "Demo.go", "demo go", "1demo", `d${"x".repeat(80)}`, "demo/go", 7]) {
    assert.throws(() => router.define({ name, refPattern: /x/, handle } as any), TypeError, String(name));
  }
  assert.throws(() => router.define({ name: "demo.global", refPattern: /x/g, handle }), TypeError);
  assert.throws(() => router.define({ name: "demo.sticky", refPattern: /x/y, handle }), TypeError);
  assert.throws(() => router.define({ name: "demo.text", refPattern: "x", handle } as any), TypeError);
  assert.throws(() => router.define({ name: "demo.none", refPattern: /x/ } as any), TypeError);
  assert.deepEqual(router.names(), ["demo.go"]);
});

test("an unknown action, a reference its pattern refuses, or a broken envelope gets the fixed refusal and an audit row", async () => {
  const audits: [string, Record<string, unknown>][] = [];
  const router = createCardActionRouter({ audit: (event: string, fields: Record<string, unknown>) => { audits.push([event, fields]); } });
  let calls = 0;
  router.define({ name: "demo.go", refPattern: /^[a-z]{3}$/, handle: async () => { calls++; return { final: true, text: "done" }; } });
  const refused = { final: false, denied: true, text: CARD_ACTION_REFUSED_TEXT, reply: { text: CARD_ACTION_REFUSED_TEXT, privately: true } };
  assert.deepEqual(await router.route(clickOf({ action: "demo.other", data: { r: "abc" } })), refused);
  assert.deepEqual(await router.route(clickOf({ action: "Not A Name<script>", data: { r: "abc" } })), refused);
  assert.deepEqual(await router.route(clickOf({ action: "demo.go", data: { r: "abcd" } })), refused);
  assert.deepEqual(await router.route(clickOf({ action: "demo.go", data: { r: ["abc"] } })), refused);
  assert.deepEqual(await router.route(clickOf({ action: "demo.go", data: {} })), refused);
  assert.deepEqual(await router.route(clickOf({ action: "demo.go", data: { r: "abc" }, actorId: "" })), refused);
  assert.deepEqual(await router.route(clickOf({ action: "demo.go", data: { r: "abc" }, conversationId: undefined })), refused);
  // A conversation id of one chat system clicked "on" another is not an envelope.
  assert.deepEqual(await router.route(clickOf({ action: "demo.go", data: { r: "abc" }, conversationId: "gchat:spaces/AAA" })), refused);
  assert.equal(calls, 0);
  assert.deepEqual(audits.map(([event, fields]) => [event, fields.reason, fields.action]), [
    ["card_action_refused", "unknown", "demo.other"], ["card_action_refused", "unknown", ""], ["card_action_refused", "ref", "demo.go"],
    ["card_action_refused", "ref", "demo.go"], ["card_action_refused", "ref", "demo.go"], ["card_action_refused", "envelope", "demo.go"],
    ["card_action_refused", "envelope", "demo.go"], ["card_action_refused", "envelope", "demo.go"],
  ]);
  assert.deepEqual(await router.route(clickOf({ action: "demo.go", data: { r: "abc" } })), { final: true, text: "done" });
});

test("a handler's failure reaches the clicker as the fixed sentence, never its own words", async () => {
  const audits: [string, Record<string, unknown>][] = [];
  const router = createCardActionRouter({ audit: (event: string, fields: Record<string, unknown>) => { audits.push([event, fields]); } });
  router.define({ name: "demo.fail", refPattern: /^x$/, handle: async () => { throw new Error("SQLITE_BUSY at /home/agent/secret.db"); } });
  router.define({ name: "demo.empty", refPattern: /^x$/, handle: async () => undefined as any });
  for (const action of ["demo.fail", "demo.empty"]) {
    const result = await router.route(clickOf({ action, data: { r: "x" } }));
    assert.equal(result.text, CARD_ACTION_REFUSED_TEXT);
    assert.doesNotMatch(JSON.stringify(result), /SQLITE|secret/);
  }
  assert.equal(audits[0][0], "card_action_failed");
  assert.match(String(audits[0][1].error), /SQLITE_BUSY/, "the reason stays in the audit log");
});

test("identity is the envelope's alone: card data naming a conversation, a person or a message never reaches a handler", async () => {
  const router = createCardActionRouter({ audit: () => {} });
  const seen: any[] = [];
  router.define({ name: "demo.see", refPattern: /^ok$/, handle: async (click: any) => { seen.push(click); return { final: false, text: "seen" }; } });
  await router.route(clickOf({ action: "demo.see", conversationId: "teams:19:mine@thread.tacv2", actorId: OTHER, messageId: "m-1",
    data: { r: "ok", conversationId: "teams:19:theirs@thread.tacv2", actorId: AUTHOR, userId: AUTHOR, authorId: AUTHOR, messageId: "m-2",
      platform: "googlechat", threadKey: "t", tenantId: "other", nativeConversationId: "19:theirs", keep: "yes" } }));
  const [click] = seen;
  assert.equal(click.conversationId, "teams:19:mine@thread.tacv2");
  assert.equal(click.actorId, OTHER);
  assert.equal(click.messageId, "m-1");
  assert.equal(click.platform, "msteams");
  assert.deepEqual(click.data, { r: "ok", keep: "yes" });
  assert.equal(click.ref, "ok");
  assert.ok(Object.isFrozen(click) && Object.isFrozen(click.data));
});

test("the gateway's router has the neutral handlers registered, and a second registration is refused", () => {
  assert.deepEqual(cardActions.names(), ["approval.respond", "bgjob.status", "harness.retry", "harness.switch", "questions.cancel", "questions.submit",
    "queue.cancel", "queue.steer", "reminder.ack"]);
  assert.throws(() => registerNeutralCardActions(cardActions), /already registered/);
  assert.equal(registerNeutralCardActions(createCardActionRouter()).names().length, 9);
});

// ── each handler decides as the Teams control does ───────────────────────────────────────────

// A queued intake row and the live session lanes, as answerQueueChoice reads them.
function queueFixture(conversationId: string, { status = "queued", ahead = [] as { authorId: string }[] } = {}) {
  const row = { conversationId, sessionKey: "s1", authorId: AUTHOR, status };
  const store: any = {
    platform: "msteams", updated: [] as unknown[],
    async updateCard(payload: unknown) { store.updated.push(payload); },
    queuedEvent: () => row,
    cancelQueuedEvent: () => (row.status === "queued" ? ((row.status = "done"), true) : false),
    queuedAhead: () => ahead,
    prioritizeQueuedEvent: () => true,
  };
  const conversation = { steerState: () => "own", steer: () => "steered" };
  return { row, store, conversation };
}

test("queue.steer and queue.cancel answer as the Teams busy-thread card does", async () => {
  const nativeId = native(), conversationId = `teams:${nativeId}`;
  const event = { q: "bot", e: `fp-${randomUUID()}` };
  const cases = [
    { name: "a stranger", action: "queue.cancel", actor: OTHER, fixture: {} },
    { name: "another conversation", action: "queue.cancel", actor: AUTHOR, fixture: {}, conversation: `teams:${native()}` },
    { name: "already started", action: "queue.cancel", actor: AUTHOR, fixture: { status: "running" } },
    { name: "another person's message ahead", action: "queue.steer", actor: AUTHOR, fixture: { ahead: [{ authorId: OTHER }] } },
    { name: "the sender cancels", action: "queue.cancel", actor: AUTHOR, fixture: {} },
    { name: "the sender steers", action: "queue.steer", actor: AUTHOR, fixture: {} },
  ];
  for (const item of cases) {
    const where = item.conversation || conversationId;
    const teams = queueFixture(conversationId, item.fixture);
    const controls = createTeamsQueueControls({ connector: teams.store, conversation: teams.conversation, log: { warn() {} } });
    const card = await controls.onAction({ action: item.action, data: event, conversationId: where, actorId: item.actor,
      nativeConversationId: where.slice(6), responseMessageId: "card-1" }, { respond });
    const routed = queueFixture(conversationId, item.fixture);
    const result = await routeCardAction(clickOf({ action: item.action, conversationId: where, actorId: item.actor, data: event,
      transport: { queue: { lanes: new Set(["bot", "graph"]), store: routed.store, conversation: routed.conversation, auditEvent: "teams_queue_choice" } } }));
    const teamsLines = lines(card);
    if (teamsLines[0] === STILL_QUEUED_TITLE) {
      assert.equal(result.final, false, item.name);
      assert.equal(result.denied, undefined, item.name);
      assert.equal(result.text, teamsLines[1], item.name);
    } else {
      assert.equal(result.text, teamsLines[0], item.name);
      assert.equal(result.final, teams.store.updated.length === 1, `${item.name}: settled exactly when Teams repaints the shared card`);
      if (result.final) assert.deepEqual([result.replace.title, result.replace.text], ["Queued message", teamsLines[0]], item.name);
      else assert.deepEqual(result.reply, { text: teamsLines[0], privately: true }, item.name);
    }
    assert.equal(routed.row.status, teams.row.status, `${item.name}: the same effect on the row`);
  }
  // The queue card's data still names its row the way posted cards do; a malformed one is refused.
  assert.equal((await routeCardAction(clickOf({ action: "queue.cancel", conversationId, data: { q: "bot", e: "bad id with spaces" },
    transport: { queue: { lanes: new Set(["bot"]), store: queueFixture(conversationId).store, conversation: {}, auditEvent: "x" } } }))).text, CARD_ACTION_REFUSED_TEXT);
  const gone = queueFixture(conversationId, { status: "done" });
  assert.equal((await routeCardAction(clickOf({ action: "queue.steer", conversationId, data: event,
    transport: { queue: { lanes: new Set(["bot"]), store: gone.store, conversation: gone.conversation, auditEvent: "x" } } }))).text, QUEUE_DONE_TEXT);
});

test("harness.switch and harness.retry answer as the Teams harness card does, and run the waiting message once", async () => {
  const conversationId = `teams:${native()}`;
  const ask = { failedEngine: "claude", otherEngine: "codex", kind: "usage_limit", transientRetries: 0, bothFailed: false, fallbackError: "", alsoFailed: [] };
  const record = (platform = "msteams") => harnessSwitchChoices.create({ platform, message: { conversationId, userId: AUTHOR }, sessionKey: "s1", ask, replay: { id: randomUUID() } });
  const reruns: unknown[] = [];
  const rerunTurn = (run: unknown) => { reruns.push(run); return { accepted: true }; };
  const teams = createTeamsHarnessSwitchControls({ connector: { platform: "msteams", rerunTurn, updateCard: async () => {} } });
  const viaTeams = async (action: string, h: string, actor = AUTHOR) => lines(await teams.onAction({ action, data: { h }, conversationId, actorId: actor,
    nativeConversationId: conversationId.slice(6), responseMessageId: "card-1" }, { respond }))[0];
  const viaRouter = (action: string, h: string, actor = AUTHOR) => routeCardAction(clickOf({ action, conversationId, actorId: actor, data: { h }, transport: { rerunTurn } }));

  for (const [action, actor] of [["harness.switch", OTHER], ["harness.retry", OTHER]]) {
    const [a, b] = [record(), record()];
    const result = await viaRouter(action, a, actor);
    assert.equal(result.text, await viaTeams(action, b, actor));
    assert.equal(result.denied, true);
    assert.ok(harnessSwitchChoices.get(a), "a refused click leaves the choice waiting");
  }
  const unknown = randomUUID();
  assert.equal((await viaRouter("harness.switch", unknown)).text, HARNESS_CHOICE_GONE_TEXT);
  assert.equal(await viaTeams("harness.switch", unknown), HARNESS_CHOICE_GONE_TEXT);
  // Another chat system's choice is not this one's to answer.
  const elsewhere = record("googlechat");
  assert.equal((await viaRouter("harness.switch", elsewhere)).text, await viaTeams("harness.switch", elsewhere));
  for (const action of ["harness.switch", "harness.retry"]) {
    const [a, b] = [record(), record()];
    const result = await viaRouter(action, a);
    assert.equal(result.text, await viaTeams(action, b));
    assert.equal(result.final, true);
    assert.equal(result.replace.text, result.text);
    assert.equal(harnessSwitchChoices.get(a), null, "consumed");
    assert.equal((await viaRouter(action, a)).text, HARNESS_CHOICE_GONE_TEXT, "a second click runs nothing");
  }
  assert.equal(reruns.length, 4, "each accepted click queued its message exactly once");
  // A card naming another conversation's choice, clicked here: the envelope decides.
  const mine = record();
  const foreign = await routeCardAction(clickOf({ action: "harness.switch", conversationId: `teams:${native()}`, data: { h: mine, conversationId }, transport: { rerunTurn } }));
  assert.equal(foreign.text, "This control belongs to a different conversation.");
  assert.ok(harnessSwitchChoices.get(mine));
});

test("questions.submit and questions.cancel answer as the Teams question form does", async () => {
  const nativeId = `19:qr${randomUUID().replace(/-/g, "")}@unq.gbl.spaces`, channelId = `teams:${nativeId}`;
  const entry = await upsertChannelEntry(channelId, { name: `qr-${nativeId.slice(5, 13)}`, type: "im", isDM: true, platform: "msteams" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "im", isDM: true, platform: "msteams", dmUserId: AUTHOR, template: "custom", engine: "claude" });
  const connector: any = { platform: "msteams", capabilities: teamsAdapter.capabilities, members: [{ id: AUTHOR }, { id: OTHER }],
    api: { listMembers: async () => connector.members }, threadFor: () => null,
    updates: [] as unknown[], async updateCard(payload: unknown) { connector.updates.push(payload); }, async postCard() { return { messageId: "c1" }; } };
  const surface = { platform: "msteams", connector, available: () => true, show: async () => ({ messageId: "c1" }), settle: async () => {} };
  const teams = createTeamsQuestionControls({ connector, log: { warn() {} } });
  const QUESTIONS = { title: "Release plan", questions: [
    { id: "env", prompt: "Which environment?", type: "single", allowCustom: false, options: [{ label: "Staging", value: "stg" }, { label: "Production", value: "prod" }] },
    { id: "notes", prompt: "Anything else?", type: "text" },
  ] };
  const ask = () => bindQuestionMessage(createQuestion({ channelId, threadKey: channelId, authorId: AUTHOR, slug: entry.slug, isDM: true }, QUESTIONS).id, "c1", "");
  const viaTeams = async (action: string, data: Record<string, unknown>, actor = AUTHOR) => teams.onAction({ action, data, conversationId: channelId, actorId: actor,
    nativeConversationId: nativeId, responseMessageId: "c1" }, { respond });
  const viaRouter = (action: string, data: Record<string, unknown>, values: Record<string, unknown> = {}, actor = AUTHOR, conversationId = channelId) =>
    routeCardAction(clickOf({ action, conversationId, actorId: actor, messageId: "c1", data, values, transport: { questions: surface, continueWithAnswers: () => ({ accepted: true }) } }));

  // Another member: refused privately, the form stays open.
  const [a, b] = [ask(), ask()];
  const other = await viaRouter("questions.submit", { q: a.id }, { c0: ["0"], t1: "x" }, OTHER);
  assert.deepEqual([other.text, other.denied, other.final], [QUESTION_OWNER_TEXT, true, false]);
  assert.deepEqual(lines(await viaTeams("questions.submit", { q: b.id, c0: "0", t1: "x" }, OTHER)), [QUESTION_OWNER_TEXT]);
  // An unknown request.
  const unknown = randomUUID();
  assert.equal((await viaRouter("questions.cancel", { q: unknown })).text, QUESTION_CLOSED_TEXT);
  assert.deepEqual(lines(await viaTeams("questions.cancel", { q: unknown })), [QUESTION_CLOSED_TEXT]);
  // A required answer left open: the form comes back with the reason, in both.
  const partial = await viaRouter("questions.submit", { q: a.id }, { c0: ["1"] });
  assert.match(partial.text, /answer every required question before submitting \(still open: 2\)/);
  assert.equal(partial.form.error, partial.text);
  assert.equal(partial.form.form.ref, a.id);
  assert.match(JSON.stringify(await viaTeams("questions.submit", { q: b.id, c0: "1" })), new RegExp(partial.text.replace(/[()]/g, "\\$&")));
  // A click in another conversation naming this form in its data: the envelope's conversation decides.
  const foreign = await viaRouter("questions.submit", { q: a.id, conversationId: channelId }, { c0: ["0"], t1: "x" }, AUTHOR, `teams:${native()}`);
  assert.equal(foreign.text, "This action does not belong to this question card.");
  // The requester cancels: the outcome replaces the card, in both.
  const cancelled = await viaRouter("questions.cancel", { q: a.id });
  assert.deepEqual([cancelled.text, cancelled.final], ["Questions cancelled.", true]);
  assert.deepEqual(await viaTeams("questions.cancel", { q: b.id }), questionNoticeCard(cancelled.replace));
  assert.equal(getQuestion(a.id).status, "cancelled");
  assert.equal(getQuestion(b.id).status, "cancelled");
  // Submitted: answers saved, continuation accepted once, card settled.
  const c = ask();
  const submitted = await viaRouter("questions.submit", { q: c.id }, { c0: ["0"], t1: "ship it" });
  assert.deepEqual([submitted.text, submitted.final], ["✅ Answers submitted. Continuing with them…", true]);
  assert.equal(getQuestion(c.id).status, "submitted");
  const closed = await viaRouter("questions.submit", { q: c.id }, { c0: ["1"], t1: "again" });
  assert.deepEqual([closed.text, closed.final], [QUESTION_CLOSED_TEXT, true], "a closed form continues nothing");
  assert.equal(getQuestion(c.id).answers.notes.custom, "ship it");
});

test("approval.respond decides as handlePlatformApproval does, on the envelope's conversation, message and clicker", async (t) => {
  const CHANNEL = `teams:${native()}`, SLUG = `router-approval-${randomUUID().slice(0, 8)}`;
  await saveChannelMeta(SLUG, { channelId: CHANNEL, platform: "msteams", access: "approved", autoMode: false, adminMode: false });
  const cards: any[] = [];
  registerTransport("msteams", { getConnector: () => ({ platform: "msteams", ready: () => true,
    postCard: async (payload: any) => { cards.push(payload); return { messageId: `a${cards.length}`, conversationId: CHANNEL }; },
    updateCard: async () => {}, openDm: async () => "", post: async () => { throw new Error("no links"); } }) });
  t.after(() => unregisterTransport("msteams"));
  const pending = requestApproval(null, { channelId: CHANNEL, slug: SLUG, authorId: AUTHOR, threadKey: "group:1", toolName: "Review plan",
    toolInput: { details: "Exact action preview" }, approvalType: "agent" });
  await new Promise((resolve) => setImmediate(resolve));
  const id = cards.at(-1).card.actions[0].data.id, messageId = `a${cards.length}`;
  const direct = (over: Record<string, unknown>) => handlePlatformApproval({ id, conversationId: CHANNEL, messageId, actorId: AUTHOR, decision: "approve", ...over });
  const routed = (over: Record<string, unknown>, data: Record<string, unknown> = {}) => routeCardAction(clickOf({ action: "approval.respond",
    conversationId: CHANNEL, messageId, actorId: AUTHOR, data: { id, decision: "approve", ...data }, ...over }));
  for (const [over, data] of [
    [{ actorId: STRANGER }, {}],
    [{ messageId: "forged" }, {}],
    [{ conversationId: `teams:${native()}` }, {}],
    [{}, { scope: "forever" }],
    [{}, { decision: "maybe" }],
    // The card's data cannot speak for the clicker, the conversation or the message.
    [{ actorId: STRANGER }, { actorId: AUTHOR, conversationId: CHANNEL, messageId }],
  ] as [Record<string, unknown>, Record<string, unknown>][]) {
    const expected = await direct({ ...over, ...data, actorId: over.actorId || AUTHOR, conversationId: over.conversationId || CHANNEL, messageId: over.messageId || messageId });
    const result = await routed(over, data);
    assert.equal(expected.ok, false);
    assert.deepEqual([result.final, result.denied, result.text, result.reply.text], [false, true, expected.error, `Approval unavailable: ${expected.error}`]);
  }
  // A scope chosen in the card's input decides like one in its data.
  const approved = await routed({ values: { scope: ["once"] } });
  assert.equal(approved.final, true);
  assert.equal(approved.replace.title, "Approval recorded");
  assert.equal((await pending).allow, true);
  const again = await direct({});
  assert.equal(again.code, 409);
  assert.equal((await routed({})).text, again.error);
});

test("bgjob.status reports a job as the Teams status card does, only for the envelope's conversation", async () => {
  const nativeId = native(), conversationId = `teams:${nativeId}`;
  const { slug } = (await ensureConversation({ conversationId, rawConversationId: nativeId, conversationName: "Jobs", kind: "channel", isDM: false,
    platform: "msteams", userId: AUTHOR })).entry;
  const JOB = "0f1e2d3c-aaaa-bbbb-cccc-111122223333", OTHER_JOB = "9f8e7d6c-aaaa-bbbb-cccc-444455556666";
  const all = new Map([
    [JOB, { id: JOB, slug, kind: "agent", label: "nightly report", runtimeMs: 125_000, maxMs: 3_600_000, tail: "step 1\nstep 2", finished: false }],
    [OTHER_JOB, { id: OTHER_JOB, slug: "someone-else", kind: "shell", label: "secret build", runtimeMs: 5_000, maxMs: 60_000, tail: "TOKEN=…", finished: false }],
  ]);
  const jobs = { status: (id: string) => all.get(id) || null, listForChannel: () => [] };
  const router = registerNeutralCardActions(createCardActionRouter({ audit: () => {} }), { jobs });
  const teams = createTeamsBackgroundControls({ connector: { post: async () => ({}) }, status: (args: any) => backgroundJobStatus({ ...args, jobs }) });
  const viaTeams = async (id: string, actor = AUTHOR) => teams.onAction({ action: "bgjob.status", data: { id }, conversationId, actorId: actor,
    invokeName: "adaptiveCard/action", nativeConversationId: nativeId }, { respond });
  const viaRouter = (id: string, actor = AUTHOR) => router.route(clickOf({ action: "bgjob.status", conversationId, actorId: actor, data: { id } }));

  const running = await viaRouter(JOB);
  const card = await viaTeams(JOB);
  assert.equal(running.text, lines(card).join("\n\n"));
  assert.equal(running.text, backgroundStatusLines(backgroundJobStatus({ jobId: JOB, slug, jobs })).join("\n\n"));
  assert.deepEqual([running.final, running.reply.privately], [false, true]);
  assert.deepEqual(running.reply.card.actions.map((item: any) => [item.action, item.label]), [["bgjob.status", "Refresh"]]);
  assert.deepEqual(card.actions.map((item: any) => item.title), ["Refresh"]);
  assert.equal(running.reply.card.ref, JOB);
  // Another conversation's job reads nothing, and an outsider reads nothing at all.
  const foreign = await viaRouter(OTHER_JOB);
  assert.equal(foreign.text, lines(await viaTeams(OTHER_JOB)).join("\n\n"));
  assert.doesNotMatch(JSON.stringify(foreign), /secret build|TOKEN/);
  assert.deepEqual(foreign.reply.card.actions, []);
  const denied = await viaRouter(JOB, STRANGER);
  assert.deepEqual([denied.text, denied.denied], [BACKGROUND_ACCESS_DENIED, true]);
  assert.deepEqual(lines(await viaTeams(JOB, STRANGER)), [BACKGROUND_ACCESS_DENIED]);
  assert.equal((await viaRouter("../../etc/passwd")).text, CARD_ACTION_REFUSED_TEXT);
});

test("reminder.ack acknowledges as the Teams reminder card does, and closes every notice of the reminder", async () => {
  const conversation = async () => {
    const nativeId = native(), conversationId = `teams:${nativeId}`;
    const entry = await upsertChannelEntry(conversationId, { name: "reminders", type: "channel", isDM: false, platform: "msteams" });
    await saveChannelMeta(entry.slug, defaultChannelMeta({ channelId: conversationId, name: "reminders", type: "channel", isDM: false, platform: "msteams" }));
    return { nativeId, conversationId };
  };
  const { conversationId } = await conversation();
  const other = await conversation();
  const updates: any[] = [];
  const connector = { platform: "msteams", capabilities: teamsAdapter.capabilities, async updateCard(payload: unknown) { updates.push(payload); } };
  const teams = createTeamsReminderAckControls({ connector });
  const reminder = () => addAck({ channelId: conversationId, messageTs: "100", messageTsList: ["100", "101"], title: "rotate the keys",
    nextAt: new Date(Date.now() + 3_600_000).toISOString() });
  const viaTeams = async (a: string, actor: string, where = conversationId, messageId = "100") => lines(await teams.onAction({ action: "reminder.ack",
    data: { a }, conversationId: where, actorId: actor, responseMessageId: messageId }, { respond }));
  const viaRouter = (a: string, actor: string, where = conversationId, messageId = "100") => routeCardAction(clickOf({ action: "reminder.ack",
    conversationId: where, actorId: actor, messageId, data: { a }, transport: { connector } }));

  const [a, b] = [reminder(), reminder()];
  for (const [actor, where, messageId, reason] of [
    [STRANGER, conversationId, "100", "denied"],
    [OTHER, other.conversationId, "100", "conversation"],
    [OTHER, conversationId, "999", "conversation"],
  ]) {
    const result = await viaRouter(a.id, actor, where, messageId);
    assert.deepEqual([result.text, result.final, result.denied], [REMINDER_ACK_REASONS[reason], false, true], `${actor} ${reason}`);
    assert.deepEqual(await viaTeams(b.id, actor, where, messageId), [REMINDER_ACK_REASONS[reason]]);
  }
  assert.ok(getAck(a.id) && getAck(b.id), "nothing was acknowledged");
  const acked = await viaRouter(a.id, OTHER, conversationId, "101");
  assert.deepEqual([acked.final, acked.text], [true, "✅ Acknowledged by Router Other"]);
  assert.equal(acked.replace.title, "⏰ Reminder");
  assert.match(acked.replace.text, /rotate the keys\n\n✅ Acknowledged by Router Other — reminder closed\./);
  assert.equal(getAck(a.id), null);
  assert.deepEqual(updates.map((item) => item.messageId), ["100", "101"], "every notice of the reminder was closed");
  const teamsAcked = await viaTeams(b.id, OTHER, conversationId, "101");
  assert.ok(teamsAcked.includes("✅ Acknowledged by Router Other — reminder closed."));
  assert.deepEqual(updates.map((item) => item.messageId), ["100", "101", "100", "101"]);
  const gone = await viaRouter(a.id, OTHER);
  assert.deepEqual([gone.text, gone.denied], [REMINDER_ACK_REASONS.gone, undefined]);
  assert.deepEqual(await viaTeams(a.id, OTHER), [REMINDER_ACK_REASONS.gone]);
});
