// Google Chat card clicks through the one card action router (src/platforms/googlechat/ui-actions.ts
// and googlechat/controls.js). Every Chat card already posted keeps working: its parameters,
// captured from the cards Chat shows today, decode to the router action and record they always
// named, with the clicker, the conversation and the message taken from Google's verified event
// only. applyCardResult writes the router's answer back as each card always was: the settled card
// on the clicked message, or a private answer to the clicker.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createCardActionRouter } = await load("../src/gateway/card-actions.ts");
const { neutralCardActions, registerNeutralCardActions } = await load("../src/gateway/card-action-handlers.ts");
const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
const { applyCardResult } = await load("../src/platforms/googlechat/ui-actions.ts");
const { queuedMessageChatCard } = await load("../src/platforms/googlechat/queue-controls.js");
const { harnessSwitchCard } = await load("../src/platforms/harness-switch-choice.ts");
const { questionFormChatCard } = await load("../src/platforms/googlechat/question-controls.ts");
const { adaptiveSettingsToChat, chatAction, chatButtons, chatCard, chatText } = await load("../src/platforms/googlechat/cards.js");
const { renderUiCard } = await load("../src/platforms/googlechat/ui-render.ts");
const { backgroundJobsChatCard } = await load("../src/platforms/googlechat/background-controls.js");
const { approvalRequestCard } = await import("../src/gateway/approval-card.ts");
const { backgroundStartedUi, backgroundJobStatus, backgroundStatusLines } = await load("../src/gateway/background-status.js");
const { reminderAckUi, REMINDER_ACK_REASONS } = await load("../src/gateway/reminder-acks.ts");
const { uiActionButton, uiCard, uiChoiceField, uiForm, uiNotice } = await load("../src/platforms/ui-intent.ts");
const { queueRef } = await load("../src/platforms/queue-choice.ts");
const { getDb } = await load("../src/db/index.js");
const { gatewayRoot } = await load("../src/config/paths.js");
const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
const pathModule = await import("node:path");

const SPACE = "spaces/UIACTIONS", CONVERSATION = `gchat:${SPACE}`, MESSAGE = `${SPACE}/messages/card-7`, THREAD = `${SPACE}/threads/t1`;
const ACTOR = "clicker@example.com", ACTOR_RESOURCE = "users/1001";
const APPROVAL = "6c1d8a4e-2f1b-4a7c-9d3e-5b6a7c8d9e0f", CHOICE = randomUUID(), QUESTION = randomUUID();
const JOB = "0f1e2d3c-aaaa-bbbb-cccc-111122223333", ACK = "0123abcd", EVENT = `${SPACE}/messages/queued.a1b2`;

// The parameters of every current Chat card, as Google sends them back today (captured from the
// cards below and frozen here so a change to a builder cannot hide a change to what posted cards
// carry). Values other than cgAction and stateId are JSON, as cards.js chatAction writes them.
const p = (pairs: Record<string, unknown>, raw: Record<string, string> = {}) =>
  [...Object.entries(raw).map(([key, value]) => ({ key, value })), ...Object.entries(pairs).map(([key, value]) => ({ key, value: JSON.stringify(value) }))];
const CAPTURED = [
  { card: "approval (one scope)", parameters: p({ id: APPROVAL, scope: "once", decision: "approve" }, { cgAction: "approval.respond", stateId: "undefined" }), action: "approval.respond", ref: APPROVAL },
  { card: "approval (deny)", parameters: p({ id: APPROVAL, scope: "once", decision: "deny", cgInputs: "none" }, { cgAction: "approval.respond", stateId: "undefined" }), action: "approval.respond", ref: APPROVAL },
  { card: "approval (several scopes)", parameters: p({ id: APPROVAL, decision: "approve" }, { cgAction: "approval.respond", stateId: "undefined" }),
    formInputs: { scope: { stringInputs: { value: ["thread"] } }, comment: { stringInputs: { value: [""] } } }, action: "approval.respond", ref: APPROVAL },
  { card: "queued message (steer)", parameters: p({ q: "chat", e: EVENT }, { cgAction: "queue.steer", stateId: "" }), action: "queue.steer", ref: `chat:${EVENT}` },
  { card: "queued message (cancel)", parameters: p({ q: "chat", e: EVENT }, { cgAction: "queue.cancel", stateId: "" }), action: "queue.cancel", ref: `chat:${EVENT}` },
  { card: "harness switch", parameters: p({ h: CHOICE }, { cgAction: "harness.switch", stateId: "" }), action: "harness.switch", ref: CHOICE },
  { card: "harness retry", parameters: p({ h: CHOICE }, { cgAction: "harness.retry", stateId: "" }), action: "harness.retry", ref: CHOICE },
  { card: "question form (submit)", parameters: p({ q: QUESTION }, { cgAction: "questions.submit", stateId: "" }),
    formInputs: { c0: { stringInputs: { value: ["0", "1"] } } }, action: "questions.submit", ref: QUESTION },
  { card: "question form (cancel)", parameters: p({ q: QUESTION }, { cgAction: "questions.cancel", stateId: "" }), action: "questions.cancel", ref: QUESTION },
  { card: "background job (started, status, /jobs)", parameters: p({ id: JOB }, { cgAction: "bgjob.status", stateId: "" }), action: "bgjob.status", ref: JOB },
  { card: "reminder", parameters: p({ a: ACK }, { cgAction: "reminder.ack", stateId: "" }), action: "reminder.ack", ref: ACK },
  // Posted since the card model (background-status.js, reminder-acks.ts): the record as `r`.
  { card: "background job (started, card model)", parameters: p({ r: JOB }, { cgAction: "bgjob.status", stateId: "" }), action: "bgjob.status", ref: JOB },
  { card: "reminder (card model)", parameters: p({ r: ACK }, { cgAction: "reminder.ack", stateId: "" }), action: "reminder.ack", ref: ACK },
  // The approval card since the card model (gateway/approval-card.ts): one button per scope.
  { card: "approval (card model, approve)", parameters: p({ r: APPROVAL, scope: "thread", cgInputs: "none" }, { cgAction: "approval.respond", stateId: "" }), action: "approval.respond", ref: APPROVAL },
  { card: "approval (card model, deny)", parameters: p({ r: APPROVAL, decision: "deny" }, { cgAction: "approval.respond", stateId: "" }), action: "approval.respond", ref: APPROVAL },
];

// The job status card as Google Chat has always shown it (frozen from the builder it replaced): the
// headline's own `**bold**` as <b>, each later line a paragraph, Refresh naming the job as `id`.
function expectedStatusChatCard(status: any) {
  const [headline, ...rest] = backgroundStatusLines(status);
  const line = chatText(headline);
  line.textParagraph.text = line.textParagraph.text.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  const live = status.state === "running" || status.state === "finishing";
  return chatCard("Background work status", [line, ...rest.map(chatText),
    ...(live ? [chatButtons([chatAction("Refresh", "bgjob.status", "", { id: status.id })])] : [])]);
}

// A router with every real action's name, reference pattern and reference reader, whose handlers
// only record what they were handed.
function recordingRouter() {
  const seen: any[] = [];
  const router = createCardActionRouter({ audit: () => {} });
  for (const definition of neutralCardActions()) {
    router.define({ ...definition, handle: (click: any) => { seen.push(click); return { final: false, text: "recorded" }; } });
  }
  return { seen, router };
}
function chat(extra: Record<string, unknown> = {}) {
  const posts: any[] = [], cards: any[] = [], updates: any[] = [];
  return { posts, cards, updates, connector: { platform: "googlechat", capabilities: { buttons: true, modals: false, questionForms: true },
    async post(payload: any) { posts.push(payload); return { messageId: `${SPACE}/messages/post-${posts.length}` }; },
    async postCard(payload: any) { cards.push(payload); return { messageId: `${SPACE}/messages/private-${cards.length}` }; },
    async updateCard(payload: any) { updates.push(payload); },
    // As the connector does: the card state rendered for this connection.
    async updateUi({ ui, ...payload }: any) { updates.push({ ...payload, card: renderUiCard(ui, { capabilities: { buttons: true } }) }); }, ...extra } };
}
// The verified, normalized click as events.js hands it to controls.onCard.
const click = (parameters: unknown[], { formInputs = {}, messageId = MESSAGE }: { formInputs?: unknown; messageId?: string } = {}) => ({
  conversationId: CONVERSATION, rawConversationId: SPACE, userId: ACTOR, userResourceName: ACTOR_RESOURCE, messageId, threadKey: THREAD,
  action: { function: (parameters as any[]).find((item) => item.key === "cgAction")?.value, parameters }, formInputs, raw: {} });
const controlsWith = (router: any, connector: any) =>
  createGoogleChatControls({ connector, route: router.route, authorize: async () => assert.fail("no workspace access"), log: { warn() {} } });

test("every current Chat card's parameters still name its router action and record, with the event's identity", async () => {
  const { seen, router } = recordingRouter();
  const controls = controlsWith(router, chat().connector);
  for (const item of CAPTURED) {
    seen.length = 0;
    await controls.onCard(click(item.parameters, { formInputs: item.formInputs }));
    assert.equal(seen.length, 1, `${item.card} reached its handler`);
    const [routed] = seen;
    assert.deepEqual([routed.action, routed.ref], [item.action, item.ref], item.card);
    assert.deepEqual([routed.platform, routed.conversationId, routed.actorId, routed.messageId, routed.threadKey],
      ["googlechat", CONVERSATION, ACTOR, MESSAGE, THREAD], `${item.card}: the event's identity`);
  }
  // The approval card's decision and its typed inputs still travel to its decision; Deny drops them.
  seen.length = 0;
  await controls.onCard(click(CAPTURED[2].parameters, { formInputs: CAPTURED[2].formInputs }));
  assert.deepEqual([seen[0].data.decision, seen[0].data.scope, seen[0].data.comment], ["approve", "thread", ""]);
  seen.length = 0;
  await controls.onCard(click(CAPTURED[1].parameters, { formInputs: { comment: { stringInputs: { value: ["must not travel"] } } } }));
  assert.equal(seen[0].data.comment, undefined);
  // A question form's inputs are read by its own decoder, against the form that was rendered.
  seen.length = 0;
  await controls.onCard(click(CAPTURED[7].parameters, { formInputs: CAPTURED[7].formInputs }));
  const form = uiForm({ ref: QUESTION, title: "Pick", text: "Pick", fields: [uiChoiceField({ id: "c0", label: "Which?", multi: true, options: [{ label: "A", value: "0" }, { label: "B", value: "1" }] })],
    actions: [{ id: "submit", label: "Submit answers", primary: true, submitsInputs: true }] });
  assert.deepEqual(seen[0].transport.readSubmission(form), { c0: ["0", "1"] });
  assert.equal(typeof seen[0].transport.questions?.settle, "function");
});

test("the cards posted today carry the parameters captured above (the harness switch its shared ref)", () => {
  const actions = (card: any) => card.sections.flatMap((section: any) => section.widgets).flatMap((widget: any) => widget.buttonList?.buttons || [])
    .filter((button: any) => button.onClick?.action).map((button: any) => button.onClick.action.parameters);
  // The approval card is the shared one now: its request rides as `r` and each button carries its
  // own answer (cards posted before carry `id` and a decision, captured above, and still decide).
  const byKey = (list: any[]) => Object.fromEntries(list.map(({ key, value }: any) => [key, value]));
  const approvals = actions(renderUiCard(approvalRequestCard({ id: APPROVAL, toolName: "Bash", approvalType: "permission" }, { scopes: ["once", "thread"] }), { capabilities: { buttons: true } }));
  assert.deepEqual(approvals.map(byKey), [byKey(p({ r: APPROVAL, scope: "once", cgInputs: "none" }, { cgAction: "approval.respond", stateId: "" })),
    byKey(CAPTURED[13].parameters), byKey(CAPTURED[14].parameters)]);
  // The queued card is the shared one now: Added to queue first, and its row rides as `r` (an event
  // id with slashes in its base64url form; cards posted before carry `q`/`e`, captured above).
  const queueParameters = (verb: string) => p({ r: queueRef({ kind: "chat", eventId: EVENT }) }, { cgAction: verb, stateId: "" });
  assert.deepEqual(actions(queuedMessageChatCard({ queuedEvent: { kind: "chat", eventId: EVENT } })),
    ["queue.queue", "queue.steer", "queue.cancel"].map(queueParameters));
  const form = uiForm({ ref: QUESTION, title: "Pick", text: "Pick one", fields: [uiChoiceField({ id: "c0", label: "Which?", options: [{ label: "A", value: "0" }, { label: "B", value: "1" }] })],
    actions: [{ id: "submit", label: "Submit answers", primary: true, submitsInputs: true }, { id: "cancel", label: "Cancel", submitsInputs: false }] });
  assert.deepEqual(actions(questionFormChatCard(form)), [CAPTURED[7].parameters, CAPTURED[8].parameters]);
  const rendered = (card: unknown) => renderUiCard(card, { capabilities: { buttons: true } });
  assert.deepEqual(actions(rendered(backgroundStartedUi({ id: JOB, kind: "shell", label: "build" }))), [CAPTURED[11].parameters]);
  // The harness-switch card is the shared one now: its record rides as `r` (cards posted before
  // carry `h`, captured above, and still decode).
  assert.deepEqual(actions(rendered(harnessSwitchCard(CHOICE, { failedEngine: "claude", otherEngine: "codex", kind: "usage_limit", transientRetries: 0, bothFailed: false, fallbackError: "", alsoFailed: [] }))),
    [p({ r: CHOICE }, { cgAction: "harness.switch", stateId: "" }), p({ r: CHOICE }, { cgAction: "harness.retry", stateId: "" })]);
  assert.deepEqual(actions(backgroundJobsChatCard([{ id: JOB, what: "Background job", label: "build", runtimeMs: 1000 }])), [CAPTURED[9].parameters]);
  assert.deepEqual(actions(rendered(reminderAckUi({ ackId: ACK, heading: "⏰ Reminder", body: "rotate" }))), [CAPTURED[12].parameters]);
});

test("card parameters naming a message or a platform never reach the handler; the event's do", async () => {
  const { seen, router } = recordingRouter();
  await controlsWith(router, chat().connector).onCard(click(p({ h: CHOICE, messageId: "spaces/OTHER/messages/x", platform: "msteams",
    authorId: "forged@example.com", nativeConversationId: "spaces/OTHER" }, { cgAction: "harness.switch", stateId: "" })));
  const [routed] = seen;
  assert.deepEqual([routed.actorId, routed.conversationId, routed.messageId, routed.platform], [ACTOR, CONVERSATION, MESSAGE, "googlechat"]);
  for (const key of ["messageId", "platform", "authorId", "nativeConversationId"]) assert.equal(Object.hasOwn(routed.data, key), false, key);
});

test("an action no Chat card offers is refused privately in the router's one sentence; menu and settings stay off the router", async () => {
  const c = chat();
  const { seen, router } = recordingRouter();
  const controls = controlsWith(router, c.connector);
  await controls.onCard(click(p({ r: "x" }, { cgAction: "nothing.here", stateId: "" })));
  assert.equal(c.posts.length, 1);
  assert.equal(c.posts[0].ephemeralTo, ACTOR_RESOURCE);
  assert.match(c.posts[0].text, /no longer available/);
  // Settings and files clicks still need their opened controls (no state here: the expiry card).
  await controls.onCard(click(p({ page: "general" }, { cgAction: "settings.page", stateId: "missing" })));
  assert.equal(seen.length, 0);
  assert.match(JSON.stringify(c.cards.at(-1).card), /These controls expired/);
});

test("a decision that fails answers with Chat's private Action unavailable card and keeps its reason in the audit", async () => {
  const router = createCardActionRouter();
  for (const definition of neutralCardActions()) router.define({ ...definition, handle: () => { throw new Error("database is locked"); } });
  const c = chat();
  const controls = controlsWith(router, c.connector);
  for (const item of CAPTURED) {
    await controls.onCard(click(item.parameters, { formInputs: item.formInputs }));
    const answer = c.cards.at(-1);
    assert.equal(answer.privateTo, ACTOR_RESOURCE, item.card);
    assert.equal(answer.card.header.title, "Action unavailable", item.card);
    assert.match(JSON.stringify(answer.card), /Reopen the controls or retry the original request/, item.card);
    assert.doesNotMatch(JSON.stringify(answer.card), /locked|no longer available/, item.card);
  }
  assert.equal(c.cards.length, CAPTURED.length);
  assert.equal(c.updates.length, 0, "a failed decision never edits the shared card");
  const failed = getDb().prepare("SELECT data FROM events WHERE event = 'card_action_failed' ORDER BY id DESC LIMIT 1").get();
  assert.match(failed?.data || "", /database is locked/);
});

// ── applyCardResult ─────────────────────────────────────────────────────────────────────────────
const event = { conversationId: CONVERSATION, rawConversationId: SPACE, userId: ACTOR, userResourceName: ACTOR_RESOURCE, messageId: MESSAGE, threadKey: THREAD };

test("a settled answer repaints the clicked card: the notice by default, the outcome line where that is the look", async () => {
  const c = chat();
  await applyCardResult(event, { final: true, text: "Approved.", replace: uiNotice("Approval recorded", "Approved.") }, { connector: c.connector });
  assert.deepEqual(c.updates, [{ conversationId: SPACE, messageId: MESSAGE, card: chatCard("Approval recorded", [chatText("Approved.")]), text: "Approval recorded" }]);
  await applyCardResult(event, { final: true, text: "↪️ Steering", replace: uiNotice("Queued message", "↪️ Steering") }, { connector: c.connector, look: { lineWhenSettled: true } });
  assert.deepEqual(c.updates.at(-1), { conversationId: SPACE, messageId: MESSAGE, card: null, text: "↪️ Steering" });
  assert.equal(c.posts.length + c.cards.length, 0, "a settled card answers nobody privately");
});

test("a card the decision or the feature already settled is not repainted again", async () => {
  const c = chat();
  const told: string[] = [];
  await applyCardResult(event, { final: true, text: "ok", replace: uiNotice("⏰ Reminder", "ok") }, { connector: c.connector, look: { repaintsItself: true } });
  await applyCardResult(event, { final: true, text: "ok", replace: uiNotice("Queued message", "ok") },
    { connector: c.connector, data: { q: "chat", e: EVENT }, look: { done: (_event: unknown, _result: unknown, data: any) => { told.push(data.e); return true; } } });
  assert.equal(c.updates.length, 0);
  assert.deepEqual(told, [EVENT]);
});

test("a card no longer decidable (gone) is repainted even where a decision repaints its own card, and the clicker is told", async () => {
  const c = chat();
  const notice = "This request was replaced by a newer card and decides nothing any more.";
  await applyCardResult(event, { final: true, gone: true, text: notice, replace: uiNotice("↪️ ChannelGate user approval", notice), reply: { text: notice, privately: true } },
    { connector: c.connector, look: { repaintsItself: true } });
  assert.deepEqual(c.updates, [{ conversationId: SPACE, messageId: MESSAGE, card: chatCard("↪️ ChannelGate user approval", [chatText(notice)]), text: "↪️ ChannelGate user approval" }]);
  assert.deepEqual(c.posts, [{ conversationId: SPACE, threadKey: THREAD, ephemeralTo: ACTOR_RESOURCE, text: notice }]);
});

test("a repaint that fails is logged and its line goes to the clicker; a strict repaint fails the click", async () => {
  const warnings: string[] = [];
  const c = chat({ async updateCard() { throw new Error("quota"); } });
  await applyCardResult(event, { final: true, text: "Switched.", replace: uiNotice("Harness choice", "Switched.") },
    { connector: c.connector, look: { label: "harness choice card", lineWhenSettled: true }, log: { warn: (line: string) => warnings.push(line) } });
  assert.deepEqual(warnings, ["[googlechat] harness choice card could not be updated: quota"]);
  assert.deepEqual(c.posts, [{ conversationId: SPACE, threadKey: THREAD, ephemeralTo: ACTOR_RESOURCE, text: "Switched." }]);
  await assert.rejects(applyCardResult(event, { final: true, text: "ok", replace: uiNotice("Approval recorded", "ok") }, { connector: c.connector, look: { strictRepaint: true } }), /quota/);
});

test("a form not yet submittable is drawn again on the clicked card and its reason goes privately", async () => {
  const c = chat();
  const form = uiForm({ ref: QUESTION, title: "Pick", text: "Pick one", fields: [uiChoiceField({ id: "c0", label: "Which?", required: true, options: [{ label: "A", value: "0" }] })],
    actions: [{ id: "submit", label: "Submit answers", primary: true, submitsInputs: true }] });
  await applyCardResult(event, { final: false, text: "Answer 1.", form: { form, error: "Answer 1." } },
    { connector: c.connector, look: { form: (shown: any) => questionFormChatCard(shown) } });
  assert.deepEqual(c.updates, [{ conversationId: SPACE, messageId: MESSAGE, card: questionFormChatCard(form), text: "Pick" }]);
  assert.deepEqual(c.posts, [{ conversationId: SPACE, threadKey: THREAD, ephemeralTo: ACTOR_RESOURCE, text: "Answer 1." }]);
});

test("a private answer is a private line, a private card where the look answers with one, and a quiet reminder reply", async () => {
  const c = chat();
  await applyCardResult(event, { final: false, denied: true, text: "No.", reply: { text: "Not yours.", privately: true } }, { connector: c.connector });
  assert.deepEqual(c.posts, [{ conversationId: SPACE, threadKey: THREAD, ephemeralTo: ACTOR_RESOURCE, text: "Not yours." }]);
  await applyCardResult(event, { final: false, text: "waiting", reply: { text: "waiting", privately: true } },
    { connector: c.connector, look: { answer: () => chatCard("Still", [chatText("waiting")]) } });
  assert.deepEqual(c.cards, [{ conversationId: SPACE, threadKey: THREAD, privateTo: ACTOR_RESOURCE, text: "", card: chatCard("Still", [chatText("waiting")]) }]);
  // A neutral card no look claims is rendered for this connection.
  const status = uiCard({ ref: JOB, title: "Status", text: "running", body: [{ kind: "text", md: "running" }], actions: [uiActionButton({ action: "bgjob.status", label: "Refresh" })] });
  await applyCardResult(event, { final: false, text: "running", reply: { text: "running", privately: true, card: status } }, { connector: c.connector });
  assert.equal(c.cards.at(-1)?.card.header.title, "Status");
  assert.equal(c.updates.length, 0, "nothing private touches the shared card");
  const warnings: string[] = [];
  const failing = chat({ async post() { throw new Error("gone"); } });
  await applyCardResult(event, { final: false, text: "denied", reply: { text: "denied", privately: true } },
    { connector: failing.connector, look: { replyFailed: "reminder acknowledgement reply failed" }, log: { warn: (line: string) => warnings.push(line) } });
  assert.deepEqual(warnings, ["[googlechat] reminder acknowledgement reply failed: gone"]);
  await assert.rejects(applyCardResult(event, { final: false, text: "denied", reply: { text: "denied", privately: true } }, { connector: failing.connector }), /gone/);
});

// ── Each Chat look equals the card the per-feature code built before routing ─────────────────────
// The real decisions on a router of their own, their stores stubbed, clicked through the real Chat
// controls: what the clicker (or the shared card) gets must be what the old code wrote.
function lookRouter(deps: Record<string, unknown>) {
  const router = createCardActionRouter({ audit: () => {} });
  registerNeutralCardActions(router, deps);
  return router;
}

test("the job status look is the Chat status card it always was in the running, finishing, finished and unknown states", async () => {
  const slug = `chat-ui-actions-${randomUUID().slice(0, 8)}`;
  const live = new Map<string, any>([
    ["0f1e2d3c-aaaa-bbbb-cccc-000000000001", { slug, finished: false, kind: "shell", label: "npm test", runtimeMs: 125_000, maxMs: 3_600_000, tail: "  step 1\nstep 2\n\nok" }],
    ["0f1e2d3c-aaaa-bbbb-cccc-000000000002", { slug, finished: true, kind: "agent", label: "review", runtimeMs: 30_000, maxMs: 600_000, tail: "" }],
    ["0f1e2d3c-aaaa-bbbb-cccc-000000000003", { slug, finished: false, kind: "shell", label: "<quiet> & **bold**", runtimeMs: 10, maxMs: 60_000, tail: "" }],
  ]);
  const jobs = { status: (id: string) => live.get(id) || null };
  const finished = "0f1e2d3c-aaaa-bbbb-cccc-000000000004", unknown = "0f1e2d3c-aaaa-bbbb-cccc-000000000005";
  const logs = pathModule.join(gatewayRoot(), "logs", "bg");
  mkdirSync(logs, { recursive: true });
  writeFileSync(pathModule.join(logs, `${slug}__${finished}.log`), "built\nall green\n");
  try {
    const c = chat();
    const controls = controlsWith(lookRouter({ access: async () => ({ slug }), jobs }), c.connector);
    const states: string[] = [];
    for (const id of [...live.keys(), finished, unknown]) {
      const status = backgroundJobStatus({ jobId: id, slug, jobs });
      states.push(status.state);
      await controls.onCard(click(p({ id }, { cgAction: "bgjob.status", stateId: "" })));
      const sent = c.cards.at(-1);
      assert.deepEqual(sent, { conversationId: SPACE, threadKey: THREAD, privateTo: ACTOR_RESOURCE, card: expectedStatusChatCard(status), text: "" }, `${status.state} (${id})`);
      // Refresh on that private card repaints it instead of posting another.
      await controls.onCard(click(p({ id }, { cgAction: "bgjob.status", stateId: "" }), { messageId: c.cards.length ? `${SPACE}/messages/private-${c.cards.length}` : MESSAGE }));
      assert.deepEqual(c.updates.at(-1), { conversationId: SPACE, messageId: `${SPACE}/messages/private-${c.cards.length}`, card: expectedStatusChatCard(status), text: "" });
    }
    assert.deepEqual(states, ["running", "finishing", "running", "finished", "unknown"]);
    // Someone the conversation does not admit gets the reason only.
    const denied = chat();
    await controlsWith(lookRouter({ access: async () => null, jobs }), denied.connector).onCard(click(p({ id: JOB }, { cgAction: "bgjob.status", stateId: "" })));
    assert.deepEqual(denied.posts.map((post) => [post.ephemeralTo, post.text]), [[ACTOR_RESOURCE, "You're not authorized to see this conversation's background work."]]);
    assert.equal(denied.cards.length, 0);
  } finally { rmSync(pathModule.join(logs, `${slug}__${finished}.log`), { force: true }); }
});

test("the approval looks: the decision's own outcome card stays; a refusal is the private Action unavailable card", async () => {
  let decided: any = { ok: true, outcome: "Approved for this thread." };
  const c = chat();
  const controls = controlsWith(lookRouter({ approve: async () => decided }), c.connector);
  // The decision repaints its own card with the outcome (gateway/approvals.ts, through the approval
  // delivery), as on Teams: the router never paints "Approval recorded" over it.
  await controls.onCard(click(CAPTURED[0].parameters));
  decided = { ok: true };
  await controls.onCard(click(CAPTURED[0].parameters));
  assert.equal(c.updates.length, 0, "the router does not repaint a decided approval card");
  assert.equal(c.posts.length + c.cards.length, 0, "and answers nothing privately");
  decided = { ok: false, error: "this approval was already decided." };
  await controls.onCard(click(CAPTURED[0].parameters));
  assert.equal(c.updates.length, 0, "a refusal never edits the shared card");
  assert.deepEqual(c.cards, [{ conversationId: SPACE, threadKey: THREAD, privateTo: ACTOR_RESOURCE,
    card: chatCard("Action unavailable", [chatText("Approval unavailable: this approval was already decided.")]), text: "Action unavailable" }]);
});

test("the queue looks: the still-queued card with the three buttons for the sender, the reason for a stranger, the outcome line when settled", async () => {
  const waiting = "Your message is next in line.";
  let answer: any = { final: false, text: waiting, reply: { text: waiting, privately: true } };
  const router = createCardActionRouter({ audit: () => {} });
  router.define({ ...neutralCardActions().find((definition: any) => definition.name === "queue.steer"), handle: () => answer });
  const c = chat();
  const controls = controlsWith(router, c.connector);
  await controls.onCard(click(CAPTURED[3].parameters));
  const queued = queuedMessageChatCard({ queuedEvent: { kind: "chat", eventId: EVENT } });
  const buttons = queued.sections[0].widgets.at(-1);
  assert.deepEqual(c.cards, [{ conversationId: SPACE, threadKey: THREAD, privateTo: ACTOR_RESOURCE, text: "",
    card: chatCard("⏳ Your message is still queued.", [chatText(waiting), buttons]) }]);
  answer = { final: false, denied: true, text: "Only the sender can do this.", reply: { text: "Only the sender can do this.", privately: true } };
  await controls.onCard(click(CAPTURED[3].parameters));
  assert.deepEqual(c.posts.map((post) => [post.ephemeralTo, post.text]), [[ACTOR_RESOURCE, "Only the sender can do this."]]);
  answer = { final: true, text: "❌ Cancelled.", replace: uiNotice("Queued message", "❌ Cancelled.") };
  await controls.onCard(click(CAPTURED[3].parameters));
  assert.deepEqual(c.updates, [{ conversationId: SPACE, messageId: MESSAGE, card: null, text: "❌ Cancelled." }]);
});

test("a queue card that cannot be repainted nor answered privately ends in the private Action unavailable card, as before", async () => {
  const router = createCardActionRouter({ audit: () => {} });
  router.define({ ...neutralCardActions().find((definition: any) => definition.name === "queue.cancel"),
    handle: () => ({ final: true, text: "❌ Cancelled.", replace: uiNotice("Queued message", "❌ Cancelled.") }) });
  const c = chat({
    async updateCard() { throw new Error("quota"); },
    async post() { throw new Error("quota"); },
  });
  await controlsWith(router, c.connector).onCard(click(CAPTURED[4].parameters));
  assert.deepEqual(c.cards.map((card) => [card.privateTo, card.text]), [[ACTOR_RESOURCE, "Action unavailable"]]);
});

test("the reminder look: the decision closes every notice itself; a refusal is the clicker's quiet private line", async () => {
  const ack = { id: ACK, channelId: CONVERSATION, messageTs: MESSAGE, messageTsList: [MESSAGE, `${SPACE}/messages/other`], title: "rotate the keys" };
  let allowed = true;
  const c = chat();
  const controls = controlsWith(lookRouter({ access: async () => allowed, acknowledge: async () => ({ ok: true, ack }), loadUser: async () => ({ name: "Ada" }) }),
    { ...c.connector, capabilities: { ...c.connector.capabilities, richCards: "cards-v2" } });
  await controls.onCard(click(CAPTURED[10].parameters));
  assert.equal(c.posts.length + c.cards.length, 0);
  assert.ok(c.updates.length >= 1 && c.updates.every((update) => /Acknowledged by Ada/.test(JSON.stringify(update.card))), "every notice names who acknowledged it");
  assert.ok(c.updates.every((update) => !JSON.stringify(update.card).includes("buttonList")), "and offers no button any more");
  allowed = false;
  await controls.onCard(click(CAPTURED[10].parameters));
  assert.deepEqual(c.posts.map((post) => [post.ephemeralTo, post.text]), [[ACTOR_RESOURCE, REMINDER_ACK_REASONS.denied]]);
});

// ── A comment sent after a restart ──────────────────────────────────────────────────────────────
// Google Chat's approval card carries its comment box (platforms/approval-delivery.js): Comment is a
// click like any other, named by Google's verified event, so a process that never saw the card
// opened decides it exactly as the one that posted it would have.

test("after a restart a comment on a durable approval decides it once; an altered card decides nothing; a decided one answers already handled", async () => {
  const { setUser, saveChannelMeta } = await load("../src/config/store.js");
  const { createApprovalRequest, getApprovalRequest } = await load("../src/gateway/approval-requests.js");
  const { routeCardAction } = await load("../src/gateway/card-actions.ts");
  const slug = `chat-restart-${randomUUID().slice(0, 8)}`;
  await setUser(ACTOR, { name: "Restart Clicker", approved: true, platform: "googlechat" });
  await saveChannelMeta(slug, { channelId: CONVERSATION, platform: "googlechat", access: "approved" });
  const durable = (id: string, msgTs: string) => createApprovalRequest({ id, actionKey: `chat-restart:${id}`, status: "pending", channelId: CONVERSATION, msgTs, slug,
    toolName: "Background shell", authorId: "requester@example.com", approvalType: "agent", requiredTier: "admin", target: "$ make build", action: { kind: "background_shell" } });
  const id = randomUUID(), other = randomUUID();
  const CARD = `${SPACE}/messages/restart-1`;
  durable(id, CARD);
  durable(other, `${SPACE}/messages/restart-2`);
  // Every click reaches a freshly started process: new controls, the gateway's own router.
  const send = async (ref: string, words: string, extra: Record<string, unknown> = {}, messageId = CARD) => {
    const c = chat();
    await createGoogleChatControls({ connector: c.connector, route: routeCardAction, authorize: async () => assert.fail("no workspace access"), log: { warn() {} } })
      .onCard(click(p({ r: ref, decision: "comment", ...extra }, { cgAction: "approval.respond", stateId: "" }), { messageId, formInputs: { comment: { stringInputs: { value: [words] } } } }));
    return c;
  };
  const refusal = (c: any) => JSON.stringify(c.cards.map((item: any) => item.card));

  // Altered: another request's id on this card, or this request's id on another card with its own
  // card's message smuggled into the parameters, decides nothing.
  assert.match(refusal(await send(other, "Wrong card")), /Approval does not belong to this message/);
  assert.match(refusal(await send(id, "Elsewhere", { messageId: CARD, platform: "googlechat" }, `${SPACE}/messages/restart-2`)), /Approval does not belong to this message/);
  assert.deepEqual([getApprovalRequest(id).status, getApprovalRequest(other).status], ["pending", "pending"]);
  // The comment decides, once; the decision repaints its own card, so nothing is answered privately.
  const decided = await send(id, "Not this build");
  assert.equal(decided.cards.length + decided.posts.length, 0);
  assert.deepEqual([getApprovalRequest(id).status, getApprovalRequest(id).comment, getApprovalRequest(id).decidedBy], ["denied", "Not this build", ACTOR]);
  assert.match(refusal(await send(id, "Second thoughts")), /Approval unavailable: Approval expired or already handled/);
  assert.equal(getApprovalRequest(id).comment, "Not this build");
});
