// The one card action router (src/gateway/card-actions.ts) and the neutral handlers registered on
// it (src/gateway/card-action-handlers.ts). The router: only registered actions with a reference
// their own pattern accepts run; identity is the envelope's alone; a failure is one fixed sentence.
// The handlers: each answers a click with the same decision the Teams controls give today, for
// the same fixtures, because each calls the same core decision with the envelope's identity.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createCardActionRouter, cardActions, routeCardAction, CARD_ACTION_REFUSED_TEXT } = await load("../src/gateway/card-actions.ts");
const { registerNeutralCardActions, neutralCardActions } = await load("../src/gateway/card-action-handlers.ts");
const { setUser, upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await load("../src/config/store.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { withTeamsUi } = await import("./fixtures/ui-connectors.ts");
const { teamsAdapter } = await load("../src/platforms/msteams.js");
const { ensureConversation } = await load("../src/platforms/ingest.js");
const { createTeamsQueueControls } = await load("../src/platforms/msteams/queue-controls.js");
const { QUEUE_DONE_TEXT, STILL_QUEUED_TITLE } = await load("../src/platforms/queue-choice.ts");
const { createTeamsHarnessSwitchControls } = await load("../src/platforms/msteams/harness-switch-controls.ts");
const { harnessSwitchChoices, HARNESS_CHOICE_GONE_TEXT } = await load("../src/platforms/harness-switch-choice.ts");
const { createTeamsQuestionControls, questionNoticeCard, teamsQuestionSubmission } = await load("../src/platforms/msteams/question-controls.ts");
const { QUESTION_CLOSED_TEXT, QUESTION_OWNER_TEXT } = await load("../src/platforms/question-forms.ts");
const { createQuestion, getQuestion, bindQuestionMessage } = await load("../src/gateway/questions.js");
const { requestApproval, handlePlatformApproval } = await load("../src/gateway/approvals.ts");
const { createTeamsBackgroundControls } = await load("../src/platforms/msteams/background-controls.js");
const { backgroundJobStatus, backgroundStatusLines, BACKGROUND_ACCESS_DENIED } = await load("../src/gateway/background-status.js");
const { createTeamsReminderAckControls } = await load("../src/platforms/msteams/reminder-ack-controls.ts");
const { REMINDER_ACK_REASONS } = await load("../src/gateway/reminder-acks.ts");
const { addAck, getAck } = await load("../src/config/acks.js");
const teamsUi = await load("../src/platforms/msteams/ui-render.ts");
const { normalizeTeamsInteraction } = await load("../src/platforms/msteams/interactions.js");
const chatUi = await load("../src/platforms/googlechat/ui-render.ts");
const { googleChatActionData } = await load("../src/platforms/googlechat/controls.js");
const slackUi = await load("../src/slack/ui-render.ts");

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
    assert.equal(result.failed, true, "a failed decision is told apart from a refusal");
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
  assert.deepEqual({ ...click.data }, { r: "ok", keep: "yes" });
  assert.equal(click.ref, "ok");
  assert.ok(Object.isFrozen(click) && Object.isFrozen(click.data));
  // A `__proto__` field of JSON-parsed card data cannot bring the dropped identity back as an inherited property.
  await router.route(clickOf({ action: "demo.see", conversationId: "teams:19:mine@thread.tacv2", actorId: OTHER,
    data: JSON.parse('{"r":"ok","__proto__":{"actorId":"29:victim","conversationId":"teams:19:other@thread.tacv2"},"constructor":{"x":1}}') }));
  const inherited = seen[1];
  assert.equal(Object.getPrototypeOf(inherited.data), null);
  assert.equal(inherited.data.actorId, undefined);
  assert.equal(inherited.data.conversationId, undefined);
  assert.equal(inherited.data.constructor, undefined);
  assert.deepEqual(Object.keys(inherited.data), ["r"]);
});

test("routeCardAction loads the neutral handlers itself: importing the router module alone never routes to an empty registry", () => {
  const script = `const { routeCardAction, cardActions } = await import(${JSON.stringify(new URL("../src/gateway/card-actions.ts", import.meta.url).href)});
const before = cardActions.names().length;
const result = await routeCardAction({ platform: "msteams", conversationId: "teams:19:x@thread.tacv2", actorId: "29:a", messageId: "", threadKey: "",
  action: "bgjob.status", data: { r: "not a job id" }, values: {}, transport: {} });
console.log(JSON.stringify({ before, after: cardActions.names().length, text: result.text }));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: process.env });
  assert.equal(run.status, 0, run.stderr);
  const { before, after, text } = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "");
  assert.deepEqual([before, after, text], [0, 11, CARD_ACTION_REFUSED_TEXT]);
});

test("every neutral handler reads its record under `r`, as the card renderers write it, and under the key older cards carry", () => {
  const byName = new Map(neutralCardActions().map((definition: any) => [definition.name, definition]));
  const legacy: Record<string, Record<string, unknown>> = {
    "queue.merge": { q: "bot", e: "fp-1" }, "queue.queue": { q: "bot", e: "fp-1" }, "queue.steer": { q: "bot", e: "fp-1" }, "queue.cancel": { q: "bot", e: "fp-1" },
    "harness.switch": { h: "bot:fp-1" }, "harness.retry": { h: "bot:fp-1" },
    "questions.submit": { q: "bot:fp-1" }, "questions.cancel": { q: "bot:fp-1" },
    "approval.respond": { id: "bot:fp-1" }, "bgjob.status": { id: "bot:fp-1" }, "reminder.ack": { a: "bot:fp-1" },
  };
  assert.deepEqual([...byName.keys()].sort(), Object.keys(legacy).sort());
  for (const [name, data] of Object.entries(legacy)) {
    const definition: any = byName.get(name);
    assert.equal(definition.refOf({ r: "bot:fp-1" }), "bot:fp-1", name);
    assert.equal(definition.refOf(data), "bot:fp-1", name);
    // `r` is the card model's key: it wins over an older key on the same card.
    assert.equal(definition.refOf({ ...data, r: "bot:fp-2" }), "bot:fp-2", name);
  }
});

test("the gateway's router has the neutral handlers registered, and a second registration is refused", () => {
  assert.deepEqual(cardActions.names(), ["approval.respond", "bgjob.status", "harness.retry", "harness.switch", "questions.cancel", "questions.submit",
    "queue.cancel", "queue.merge", "queue.queue", "queue.steer", "reminder.ack"]);
  assert.throws(() => registerNeutralCardActions(cardActions), /already registered/);
  assert.equal(registerNeutralCardActions(createCardActionRouter()).names().length, 11);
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

test("queue.queue, queue.steer and queue.cancel answer as the Teams busy-thread card does", async () => {
  const nativeId = native(), conversationId = `teams:${nativeId}`;
  const event = { q: "bot", e: `fp-${randomUUID()}` };
  const cases = [
    { name: "a stranger", action: "queue.cancel", actor: OTHER, fixture: {} },
    { name: "another conversation", action: "queue.cancel", actor: AUTHOR, fixture: {}, conversation: `teams:${native()}` },
    { name: "already started", action: "queue.cancel", actor: AUTHOR, fixture: { status: "running" } },
    { name: "another person's message ahead", action: "queue.steer", actor: AUTHOR, fixture: { ahead: [{ authorId: OTHER }] } },
    { name: "the sender cancels", action: "queue.cancel", actor: AUTHOR, fixture: {} },
    { name: "the sender steers", action: "queue.steer", actor: AUTHOR, fixture: {} },
    { name: "the sender acknowledges", action: "queue.queue", actor: AUTHOR, fixture: {} },
    { name: "a stranger acknowledges", action: "queue.queue", actor: OTHER, fixture: {} },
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

test("a Teams multi-choice answer and a written answer with commas decode against the form, as the Teams question form does", async () => {
  const nativeId = `19:qm${randomUUID().replace(/-/g, "")}@unq.gbl.spaces`, channelId = `teams:${nativeId}`;
  const entry = await upsertChannelEntry(channelId, { name: `qm-${nativeId.slice(5, 13)}`, type: "im", isDM: true, platform: "msteams" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "im", isDM: true, platform: "msteams", dmUserId: AUTHOR, template: "custom", engine: "claude" });
  const continued: unknown[] = [];
  const connector: any = { platform: "msteams", capabilities: teamsAdapter.capabilities, members: [{ id: AUTHOR }],
    api: { listMembers: async () => connector.members }, threadFor: () => null, continueWithAnswers: (run: unknown) => { continued.push(run); return { accepted: true }; },
    async updateCard() {}, async postCard() { return { messageId: "c1" }; } };
  const surface = { platform: "msteams", connector, available: () => true, show: async () => ({ messageId: "c1" }), settle: async () => {} };
  const teams = createTeamsQuestionControls({ connector, log: { warn() {} } });
  const QUESTIONS = { title: "Rollout", questions: [
    { id: "regions", prompt: "Which regions?", type: "multi", allowCustom: false, options: [{ label: "EU", value: "eu" }, { label: "US", value: "us" }, { label: "Asia", value: "ap" }] },
    { id: "notes", prompt: "Anything else?", type: "text" },
  ] };
  const ask = () => bindQuestionMessage(createQuestion({ channelId, threadKey: channelId, authorId: AUTHOR, slug: entry.slug, isDM: true }, QUESTIONS).id, "c1", "");
  // What Teams posts back: the multi-select as "0,1", the written answer as typed.
  const inputs = { c0: "0,1", t1: "first, second, third" };
  // One open form per thread: each path answers its own, one after the other.
  const b = ask();
  const viaTeams = await teams.onAction({ action: "questions.submit", data: { q: b.id, ...inputs }, conversationId: channelId, actorId: AUTHOR,
    nativeConversationId: nativeId, responseMessageId: "c1" }, { respond });
  const a = ask();
  const data = { q: a.id, ...inputs };
  const viaRouter = await routeCardAction(clickOf({ action: "questions.submit", conversationId: channelId, messageId: "c1", data, values: {},
    transport: { questions: surface, continueWithAnswers: connector.continueWithAnswers, readSubmission: (form: any) => teamsQuestionSubmission(form, data) } }));
  assert.deepEqual([viaRouter.text, viaRouter.final], ["✅ Answers submitted. Continuing with them…", true]);
  assert.deepEqual(viaTeams, questionNoticeCard(viaRouter.replace));
  for (const id of [a.id, b.id]) {
    const record = getQuestion(id);
    assert.equal(record.status, "submitted");
    assert.deepEqual(record.answers.regions.values, ["eu", "us"]);
    assert.equal(record.answers.notes.custom, "first, second, third");
  }
  assert.equal(continued.length, 2);
});

test("approval.respond decides as handlePlatformApproval does, on the envelope's conversation, message and clicker", async (t) => {
  const CHANNEL = `teams:${native()}`, SLUG = `router-approval-${randomUUID().slice(0, 8)}`;
  await saveChannelMeta(SLUG, { channelId: CHANNEL, platform: "msteams", access: "approved", autoMode: false, adminMode: false });
  const cards: any[] = [];
  const teams = withTeamsUi({ platform: "msteams", ready: () => true,
    postCard: async (payload: any) => { cards.push(payload); return { messageId: `a${cards.length}`, conversationId: CHANNEL }; },
    updateCard: async () => {}, openDm: async () => "", post: async () => { throw new Error("no links"); } });
  registerTransport("msteams", { getConnector: () => teams });
  t.after(() => unregisterTransport("msteams"));
  const pending = requestApproval(null, { channelId: CHANNEL, slug: SLUG, authorId: AUTHOR, threadKey: "group:1", toolName: "Review plan",
    toolInput: { details: "Exact action preview" }, approvalType: "agent" });
  await new Promise((resolve) => setImmediate(resolve));
  const id = cards.at(-1).card.actions[0].data.r, messageId = `a${cards.length}`;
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
  // Teams routes its click through the router too; this one reads the same fake jobs.
  const teams = createTeamsBackgroundControls({ connector: { post: async () => ({}) }, route: router.route });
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

test("bgjob.status's own Refresh card, rendered by the Slack, Teams and Google Chat renderers, routes back to the same job", async () => {
  const nativeId = native(), conversationId = `teams:${nativeId}`;
  const { slug } = (await ensureConversation({ conversationId, rawConversationId: nativeId, conversationName: "Refresh", kind: "channel", isDM: false,
    platform: "msteams", userId: AUTHOR })).entry;
  const JOB = "1a2b3c4d-aaaa-bbbb-cccc-111122223333";
  const all = new Map([[JOB, { id: JOB, slug, kind: "agent", label: "refresh me", runtimeMs: 5_000, maxMs: 3_600_000, tail: "step 1", finished: false }]]);
  const router = registerNeutralCardActions(createCardActionRouter({ audit: () => {} }), { jobs: { status: (id: string) => all.get(id) || null, listForChannel: () => [] } });
  const route = (data: Record<string, unknown>) => router.route(clickOf({ action: "bgjob.status", conversationId, data }));
  const first = await route({ id: JOB });
  const card = first.reply.card;
  assert.deepEqual(card.actions.map((item: any) => item.action), ["bgjob.status"]);

  // Teams: the Adaptive Card's Action.Execute, through the Teams click normalizer and decoder.
  const adaptive = teamsUi.renderUiCard(card).card;
  const execute = adaptive.actions.find((item: any) => item.verb === "bgjob.status");
  const teamsClick = normalizeTeamsInteraction({ type: "invoke", name: "adaptiveCard/action", id: "act-1", replyToId: "card-1",
    from: { id: AUTHOR }, conversation: { id: nativeId }, serviceUrl: "https://smba.trafficmanager.net/emea/",
    value: { action: { type: "Action.Execute", verb: execute.verb, data: execute.data } } });
  assert.equal(teamsUi.decodeTeamsUiClick(teamsClick, card).ref, JOB);
  // Google Chat: the button's parameters, through the Chat click reader and decoder.
  const chatCard = chatUi.renderUiCard(card, { capabilities: { buttons: true } });
  const button = chatCard.sections.flatMap((section: any) => section.widgets)
    .flatMap((widget: any) => widget.buttonList?.buttons || []).find((item: any) => item.onClick?.action?.function === "bgjob.status");
  const chatClick = googleChatActionData({ action: button.onClick.action });
  assert.equal(chatUi.decodeChatUiClick({}, chatClick, card).ref, JOB);
  // Slack: the button's value, through the Slack decoder (which hands the ref back on its own).
  const blocks = slackUi.renderUiBlocks(card).blocks;
  const slackButton = blocks.find((block: any) => block.type === "actions").elements[0];
  const slackClick = slackUi.decodeSlackUiAction({ type: "block_actions", actions: [{ action_id: slackButton.action_id, value: slackButton.value }] }, card);
  assert.equal(slackClick.ref, JOB);

  for (const [system, data] of [["teams", teamsClick.data], ["googlechat", chatClick.data], ["slack", { ...slackClick.data, r: slackClick.ref }]] as const) {
    const again = await route(data as Record<string, unknown>);
    assert.equal(again.text, first.text, system);
    assert.notEqual(again.text, CARD_ACTION_REFUSED_TEXT, system);
    assert.equal(again.reply.card.ref, JOB, system);
  }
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
  const connector = { platform: "msteams", capabilities: teamsAdapter.capabilities, async updateUi(payload: unknown) { updates.push(payload); } };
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
  assert.deepEqual(updates.map((item) => [item.ui.actions.length, item.ui.body.at(-1).md]), [[0, "✅ Acknowledged by Router Other — reminder closed."],
    [0, "✅ Acknowledged by Router Other — reminder closed."]], "with no button, naming who acknowledged it");
  const teamsAcked = await viaTeams(b.id, OTHER, conversationId, "101");
  assert.ok(teamsAcked.includes("✅ Acknowledged by Router Other — reminder closed."));
  assert.deepEqual(updates.map((item) => item.messageId), ["100", "101", "100", "101"]);
  const gone = await viaRouter(a.id, OTHER);
  assert.deepEqual([gone.text, gone.denied], [REMINDER_ACK_REASONS.gone, undefined]);
  assert.deepEqual(await viaTeams(a.id, OTHER), [REMINDER_ACK_REASONS.gone]);
});
