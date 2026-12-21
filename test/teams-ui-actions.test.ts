// Teams card clicks through the one card action router (src/platforms/msteams/ui-actions.ts and
// msteams/controls.js). Every Teams card already posted keeps working: its data, captured from the
// cards Teams shows today, decodes to the router action and record it always named, from an
// Action.Execute invoke and from a legacy Submit message alike, with the clicker, the conversation
// and the message taken from Teams' envelope only. applyCardResult turns the router's answer into
// the invoke response and, once settled, the shared card.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createCardActionRouter, cardActions } = await load("../src/gateway/card-actions.ts");
const { neutralCardActions } = await load("../src/gateway/card-action-handlers.ts");
const { createTeamsControls } = await load("../src/platforms/msteams/controls.js");
const { applyCardResult } = await load("../src/platforms/msteams/ui-actions.ts");
const { recoveryRetryAction, interruptedCard, RECOVERY_RETRY_ACTION } = await load("../src/platforms/msteams/recovery-controls.js");
const { queuedMessageCard } = await load("../src/platforms/msteams/queue-controls.js");
const { harnessSwitchCard } = await load("../src/platforms/harness-switch-choice.ts");
const { questionFormCard } = await load("../src/platforms/msteams/question-controls.ts");
const { approvalRequestCard } = await import("../src/gateway/approval-card.ts");
const { backgroundStartedUi } = await load("../src/gateway/background-status.js");
const { reminderAckUi } = await load("../src/gateway/reminder-acks.ts");
const { renderUiCard } = await load("../src/platforms/msteams/ui-render.ts");
const { uiActionButton, uiCard, uiChoiceField, uiForm, uiNotice } = await load("../src/platforms/ui-intent.ts");

const NATIVE = "19:uiactions@thread.tacv2", CONVERSATION = `teams:${NATIVE}`, BOT = "28:ui-actions-bot", ACTOR = "29:clicker";
const SERVICE = "https://smba.trafficmanager.net/emea/";
const APPROVAL = "6c1d8a4e-2f1b-4a7c-9d3e-5b6a7c8d9e0f", CHOICE = randomUUID(), QUESTION = randomUUID(), RETRY = randomUUID();
const JOB = "0f1e2d3c-aaaa-bbbb-cccc-111122223333", ACK = "0123abcd", EVENT = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

// The data of every current Teams card, as clients send it back today (captured from the cards
// below and frozen here so a change to a builder cannot hide a change to what posted cards carry).
const CAPTURED = [
  { card: "approval", data: { cgAction: "approval.respond", id: APPROVAL, scope: "thread", decision: "approve", comment: "" }, action: "approval.respond", ref: APPROVAL },
  { card: "approval (deny)", data: { cgAction: "approval.respond", id: APPROVAL, scope: "once", decision: "deny" }, action: "approval.respond", ref: APPROVAL },
  { card: "queued message (steer)", data: { cgAction: "queue.steer", q: "bot", e: EVENT }, action: "queue.steer", ref: `bot:${EVENT}` },
  { card: "queued message (cancel)", data: { cgAction: "queue.cancel", q: "graph", e: EVENT }, action: "queue.cancel", ref: `graph:${EVENT}` },
  { card: "harness switch", data: { cgAction: "harness.switch", h: CHOICE }, action: "harness.switch", ref: CHOICE },
  { card: "harness retry", data: { cgAction: "harness.retry", h: CHOICE }, action: "harness.retry", ref: CHOICE },
  { card: "question form (submit)", data: { cgAction: "questions.submit", q: QUESTION, c0: "0,1", t1: "a, b" }, action: "questions.submit", ref: QUESTION },
  { card: "question form (cancel)", data: { cgAction: "questions.cancel", q: QUESTION }, action: "questions.cancel", ref: QUESTION },
  { card: "background job", data: { cgAction: "bgjob.status", id: JOB }, action: "bgjob.status", ref: JOB },
  { card: "reminder", data: { cgAction: "reminder.ack", a: ACK }, action: "reminder.ack", ref: ACK },
  { card: "interrupted request", data: { cgAction: "recovery.retry", r: RETRY }, action: "recovery.retry", ref: RETRY },
  // Posted since the card model (background-status.js, reminder-acks.ts): the record as `r`.
  { card: "background job (card model)", data: { cgAction: "bgjob.status", r: JOB }, action: "bgjob.status", ref: JOB },
  { card: "reminder (card model)", data: { cgAction: "reminder.ack", r: ACK }, action: "reminder.ack", ref: ACK },
];

// A router with every real action's name, reference pattern and reference reader, whose handlers
// only record what they were handed.
function recordingRouter() {
  const seen: any[] = [];
  const router = createCardActionRouter({ audit: () => {} });
  for (const definition of [...neutralCardActions(), recoveryRetryAction]) {
    router.define({ ...definition, handle: (click: any) => { seen.push(click); return { final: false, text: "recorded" }; } });
  }
  return { seen, router };
}
const connector = () => ({ platform: "msteams", botId: BOT, api: { sendActivity: async () => ({}) },
  async post() { return { messageId: "m" }; }, async postCard() { return { messageId: "c" }; }, async updateCard() {} });
const execute = (data: Record<string, unknown>, replyToId = "card-7") => ({ type: "invoke", name: "adaptiveCard/action", id: randomUUID(), replyToId,
  from: { id: ACTOR }, recipient: { id: BOT }, conversation: { id: NATIVE, conversationType: "channel" }, serviceUrl: SERVICE,
  value: { action: { type: "Action.Execute", verb: data.cgAction, data } } });
const submit = (data: Record<string, unknown>, replyToId = "card-7") => ({ type: "message", id: randomUUID(), replyToId,
  from: { id: ACTOR }, recipient: { id: BOT }, conversation: { id: NATIVE, conversationType: "channel" }, serviceUrl: SERVICE, value: data });

test("every current Teams card's data still names its router action and record, from Execute and legacy Submit alike", async () => {
  const { seen, router } = recordingRouter();
  const controls = createTeamsControls({ connector: connector(), route: router.route, authorize: async () => assert.fail("no workspace access") });
  for (const item of CAPTURED) {
    for (const [kind, activity] of [["Execute", execute(item.data)], ["Submit", submit(item.data)]] as const) {
      seen.length = 0;
      await controls.onInvoke(activity);
      assert.equal(seen.length, 1, `${item.card} (${kind}) reached its handler`);
      const [click] = seen;
      assert.equal(click.action, item.action, `${item.card} (${kind})`);
      assert.equal(click.ref, item.ref, `${item.card} (${kind})`);
      assert.deepEqual([click.platform, click.conversationId, click.actorId], ["msteams", CONVERSATION, ACTOR], `${item.card} (${kind}): the envelope's identity`);
      // A question form is answered from its record, never bound to the invoke's reply id (as before).
      assert.equal(click.messageId, item.action.startsWith("questions.") ? "" : "card-7", `${item.card} (${kind})`);
    }
  }
  // The approval card's inputs and decision still travel to its decision.
  seen.length = 0;
  await controls.onInvoke(execute(CAPTURED[0].data));
  assert.deepEqual([seen[0].data.decision, seen[0].data.scope], ["approve", "thread"]);
});

test("the cards posted today carry the data captured above (the harness switch its shared ref)", () => {
  const actionsOf = (card: any) => card.actions.map((action: any) => action.data);
  assert.deepEqual(actionsOf(queuedMessageCard({ position: 1, queuedEvent: { kind: "bot", eventId: EVENT } })),
    [{ cgAction: "queue.queue", r: `bot:${EVENT}` }, { cgAction: "queue.steer", r: `bot:${EVENT}` }, { cgAction: "queue.cancel", r: `bot:${EVENT}` }]);
  // The harness-switch card is the shared one now: its record rides as `r` (cards posted before
  // carry `h`, captured above, and still decode).
  assert.deepEqual(actionsOf(renderUiCard(harnessSwitchCard(CHOICE, { failedEngine: "claude", otherEngine: "codex", kind: "usage_limit", transientRetries: 0, bothFailed: false, fallbackError: "", alsoFailed: [] })).card),
    [{ cgAction: "harness.switch", r: CHOICE }, { cgAction: "harness.retry", r: CHOICE }]);
  // The approval card is the shared one now: its request rides as `r` and each button carries its
  // own answer (cards posted before carry `id` and a decision, captured above, and still decide).
  assert.deepEqual(actionsOf(renderUiCard(approvalRequestCard({ id: APPROVAL, toolName: "Bash", approvalType: "permission" }, { scopes: ["once"] })).card),
    [{ cgAction: "approval.respond", r: APPROVAL, scope: "once" }, { cgAction: "approval.respond", r: APPROVAL, decision: "deny" }]);
  assert.deepEqual(actionsOf(renderUiCard(backgroundStartedUi({ id: JOB, kind: "shell", label: "build" })).card), [CAPTURED[11].data]);
  assert.deepEqual(actionsOf(renderUiCard(reminderAckUi({ ackId: ACK, heading: "⏰ Reminder", body: "rotate" })).card), [CAPTURED[12].data]);
  assert.deepEqual(actionsOf(interruptedCard("A request was interrupted.", RETRY)), [{ cgAction: RECOVERY_RETRY_ACTION, r: RETRY }]);
  const form = uiForm({ ref: QUESTION, title: "Pick", text: "Pick one", fields: [uiChoiceField({ id: "c0", label: "Which?", options: [{ label: "A", value: "0" }, { label: "B", value: "1" }] })],
    actions: [{ id: "submit", label: "Submit answers", primary: true, submitsInputs: true }, { id: "cancel", label: "Cancel", submitsInputs: false }] });
  assert.deepEqual(actionsOf(questionFormCard(form)), [{ cgAction: "questions.submit", q: QUESTION }, { cgAction: "questions.cancel", q: QUESTION }]);
});

test("the interrupted-request card reads as before, and Run again is a router action", () => {
  const card = interruptedCard("This Teams request was interrupted.", RETRY);
  assert.deepEqual(card.body.map((item: any) => item.text), ["⚠️ Interrupted", "This Teams request was interrupted.",
    "Check the conversation first. If it should run again, the person who asked can choose Run again within 24 hours."]);
  assert.deepEqual(card.actions.map((action: any) => [action.type, action.title, action.verb]), [["Action.Execute", "Run again", RECOVERY_RETRY_ACTION]]);
  assert.ok(cardActions.has(RECOVERY_RETRY_ACTION));
});

test("card data naming an identity, a conversation or a message never reaches the handler", async () => {
  const { seen, router } = recordingRouter();
  const controls = createTeamsControls({ connector: connector(), route: router.route, authorize: async () => assert.fail("no workspace access") });
  await controls.onInvoke(execute({ cgAction: "harness.switch", h: CHOICE, actorId: "29:forged", conversationId: "teams:19:other@thread.v2",
    messageId: "forged", platform: "googlechat", authorId: "29:forged" }));
  const [click] = seen;
  assert.deepEqual([click.actorId, click.conversationId, click.messageId, click.platform], [ACTOR, CONVERSATION, "card-7", "msteams"]);
  for (const key of ["actorId", "conversationId", "messageId", "platform", "authorId"]) assert.equal(Object.hasOwn(click.data, key), false, key);
});

test("an action no Teams card offers is refused by the router in its one sentence", async () => {
  const controls = createTeamsControls({ connector: connector(), authorize: async () => assert.fail("no workspace access") });
  const result = await controls.onInvoke(execute({ cgAction: "nothing.here", r: "x" }));
  assert.match(result.body.value.body[0].text, /no longer available/);
});

test("a decision that fails answers as Teams always has, not as a dead button", async () => {
  const audits: string[] = [];
  const router = createCardActionRouter({ audit: (event: string) => { audits.push(event); } });
  for (const definition of [...neutralCardActions(), recoveryRetryAction]) {
    router.define({ ...definition, handle: () => { throw new Error("database is locked"); } });
  }
  const controls = createTeamsControls({ connector: connector(), route: router.route, authorize: async () => assert.fail("no workspace access") });
  for (const item of CAPTURED) {
    const result: any = await controls.onInvoke(execute(item.data));
    assert.equal(result.status, 200, item.card);
    assert.deepEqual(result.body.value.body.map((block: any) => block.text),
      ["Action could not be completed", "Reopen the controls to check the current state before trying again."], item.card);
    assert.doesNotMatch(JSON.stringify(result), /locked|no longer available/, item.card);
  }
  assert.ok(audits.length >= CAPTURED.length && audits.every((event) => event === "card_action_failed"), "the reason stays in the audit log");
});

// ── applyCardResult ─────────────────────────────────────────────────────────────────────────────
const interaction = { action: "demo.go", data: {}, actorId: ACTOR, conversationId: CONVERSATION, nativeConversationId: NATIVE,
  responseMessageId: "card-9", invokeName: "adaptiveCard/action" };
function surface() {
  const updates: any[] = [];
  return { updates, connector: { async updateCard(payload: unknown) { updates.push(payload); } } };
}
const respond = (card: unknown) => card;

test("a settled answer repaints the shared card on the clicked message and answers with the same card", async () => {
  const s = surface();
  const answered: any = await applyCardResult(interaction, { final: true, text: "Done.", replace: uiNotice("Approval recorded", "Done.\nmore") }, respond, { connector: s.connector });
  assert.deepEqual(answered.body.map((item: any) => item.text), ["Approval recorded", "Done.\nmore"]);
  assert.equal(s.updates.length, 1);
  assert.deepEqual([s.updates[0].conversationId, s.updates[0].messageId, s.updates[0].text], [NATIVE, "card-9", "Approval recorded: Done."]);
  assert.deepEqual(s.updates[0].card, answered);
  // The outcome as its one line, where that is the card's Teams look.
  const line: any = await applyCardResult(interaction, { final: true, text: "↪️ Steering", replace: uiNotice("Queued message", "↪️ Steering") }, respond,
    { connector: s.connector, look: { line: "bold", lineWhenSettled: true } });
  assert.deepEqual(line.body, [{ type: "TextBlock", text: "↪️ Steering", wrap: true, weight: "Bolder" }]);
  assert.equal(s.updates.at(-1).text, "↪️ Steering");
});

test("a decision that repaints its own cards is not repainted again, and a missing message id repaints nothing", async () => {
  const s = surface();
  let done = 0;
  await applyCardResult(interaction, { final: true, text: "ok", replace: uiNotice("⏰ Reminder", "ok") }, respond,
    { connector: s.connector, look: { repaintsItself: true, done: () => { done++; } } });
  await applyCardResult({ ...interaction, responseMessageId: "" }, { final: true, text: "ok", replace: uiNotice("x", "ok") }, respond, { connector: s.connector });
  assert.equal(s.updates.length, 0);
  assert.equal(done, 1);
});

test("a card no longer decidable (gone) is repainted on the clicked message with its own notice, past the look's settled card", async () => {
  const s = surface();
  const notice = "This request was replaced by a newer card and decides nothing any more.";
  const answered: any = await applyCardResult(interaction, { final: true, gone: true, text: notice, replace: uiNotice("↪️ ChannelGate user approval", notice),
    reply: { text: notice, privately: true } }, respond, { connector: s.connector, look: { repaintsItself: true, settled: () => ({ type: "AdaptiveCard", body: [{ type: "TextBlock", text: "Approval recorded" }] }) } });
  assert.deepEqual(answered.body.map((item: any) => item.text), ["↪️ ChannelGate user approval", notice]);
  assert.equal(s.updates.length, 1);
  assert.deepEqual([s.updates[0].messageId, s.updates[0].card], ["card-9", answered]);
});

test("a private answer is the invoke response only; a form comes back with its error; a card answer is rendered", async () => {
  const s = surface();
  const refused: any = await applyCardResult(interaction, { final: false, denied: true, text: "No.", reply: { text: "Not yours.", privately: true } }, respond, { connector: s.connector });
  assert.deepEqual(refused.body, [{ type: "TextBlock", text: "Not yours.", wrap: true }]);
  const form = uiForm({ ref: QUESTION, title: "Pick", text: "Pick one", fields: [uiChoiceField({ id: "c0", label: "Which?", required: true, options: [{ label: "A", value: "0" }] })],
    actions: [{ id: "go", label: "Submit", primary: true, submitsInputs: true }] });
  const again: any = await applyCardResult(interaction, { final: false, text: "Answer 1.", form: { form, error: "Answer 1." } }, respond, { connector: s.connector });
  assert.equal(again.body[1].text, "Answer 1.");
  assert.equal(again.body[1].color, "Attention");
  assert.equal(again.body.at(-1).type, "Input.ChoiceSet");
  const card = uiCard({ ref: JOB, title: "Status", text: "running", body: [{ kind: "text", md: "running" }], actions: [uiActionButton({ action: "bgjob.status", label: "Refresh" })] });
  const status: any = await applyCardResult(interaction, { final: false, text: "running", reply: { text: "running", privately: true, card } }, respond, { connector: s.connector });
  assert.deepEqual(status.actions.map((action: any) => [action.title, action.data.r]), [["Refresh", JOB]]);
  assert.equal(s.updates.length, 0, "nothing private touches the shared card");
});

test("a settled queued-message card is forgotten before its repaint, so its message starting meanwhile repaints nothing", async () => {
  const { createTeamsQueueControls } = await load("../src/platforms/msteams/queue-controls.js");
  const event = { kind: "bot", eventId: EVENT };
  const updates: any[] = [];
  const teams: any = { platform: "msteams", async postCard() { return { messageId: "queued-card" }; },
    async updateCard(payload: any) {
      updates.push(payload);
      // The queued message starts while this repaint is still on its way (a steer interrupts the run).
      if (updates.length === 1) { teams.queuedEventStarted(event); await new Promise((resolve) => setTimeout(resolve, 5)); }
    } };
  const steered = "↪️ Steering — your queued message runs next.";
  const route = async () => ({ final: true, text: steered, replace: uiNotice("Queued message", steered) });
  const queue = createTeamsQueueControls({ connector: teams, conversation: {}, log: { warn() {} }, route });
  await queue.notice({ message: { rawConversationId: NATIVE, threadKey: "" }, position: 1, queuedEvent: event, isQueued: () => true });
  const answered: any = await queue.onAction({ action: "queue.steer", data: { cgAction: "queue.steer", q: "bot", e: EVENT }, actorId: ACTOR,
    conversationId: CONVERSATION, nativeConversationId: NATIVE, responseMessageId: "queued-card", invokeName: "adaptiveCard/action" }, { respond });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(updates.map((update) => update.text), [steered], "only the outcome repaint reaches the card");
  assert.deepEqual(answered.body, [{ type: "TextBlock", text: steered, wrap: true, weight: "Bolder" }]);
});

// ── Each Teams look equals the card Teams built by hand before routing ───────────────────────────
// The real decisions on a router of their own, their stores stubbed, clicked through the real Teams
// controls: what the clicker gets must be the card the old per-feature code answered with.
const { registerNeutralCardActions } = await load("../src/gateway/card-action-handlers.ts");
const { backgroundJobStatus, backgroundStatusLines } = await load("../src/gateway/background-status.js");
const { reminderAckedUi } = await load("../src/gateway/reminder-acks.ts");

// The job status card as Teams has always shown it (frozen from the builder it replaced): no title,
// the activity in monospace, Refresh naming the job as `id` while the job lives.
function expectedStatusCard(status: any) {
  const [headline, ...rest] = backgroundStatusLines(status);
  const block = (text: string, extra = {}) => ({ type: "TextBlock", text, wrap: true, ...extra });
  const data = { cgAction: "bgjob.status", id: status.id };
  const live = status.state === "running" || status.state === "finishing";
  return { type: "AdaptiveCard", version: "1.4", body: [block(headline), ...rest.map((text: string) => block(text, { fontType: "Monospace", isSubtle: true }))],
    ...(live ? { actions: [{ type: "Action.Execute", title: "Refresh", verb: "bgjob.status", data, fallback: { type: "Action.Submit", title: "Refresh", data } }] } : {}) };
}
const { gatewayRoot } = await load("../src/config/paths.js");
const { mkdirSync, writeFileSync, rmSync } = await import("node:fs");
const pathModule = await import("node:path");

function lookRouter(deps: Record<string, unknown>, extra: any[] = []) {
  const router = createCardActionRouter({ audit: () => {} });
  registerNeutralCardActions(router, deps);
  for (const definition of extra) router.define(definition);
  return router;
}
const clickThrough = async (router: any, data: Record<string, unknown>, teams: any = connector()) =>
  (await createTeamsControls({ connector: teams, route: router.route, authorize: async () => assert.fail("no workspace access") }).onInvoke(execute(data))).body.value;

test("the job status look is the Teams status card it always was in the running, finishing, finished and unknown states", async () => {
  const slug = `ui-actions-${randomUUID().slice(0, 8)}`;
  const live = new Map<string, any>([
    ["0f1e2d3c-aaaa-bbbb-cccc-000000000001", { slug, finished: false, kind: "shell", label: "npm test", runtimeMs: 125_000, maxMs: 3_600_000, tail: "  step 1\nstep 2\n\nok" }],
    ["0f1e2d3c-aaaa-bbbb-cccc-000000000002", { slug, finished: true, kind: "agent", label: "review", runtimeMs: 30_000, maxMs: 600_000, tail: "" }],
    ["0f1e2d3c-aaaa-bbbb-cccc-000000000003", { slug, finished: false, kind: "shell", label: "quiet", runtimeMs: 10, maxMs: 60_000, tail: "" }],
  ]);
  const jobs = { status: (id: string) => live.get(id) || null };
  const finished = "0f1e2d3c-aaaa-bbbb-cccc-000000000004", unknown = "0f1e2d3c-aaaa-bbbb-cccc-000000000005";
  const logs = pathModule.join(gatewayRoot(), "logs", "bg");
  mkdirSync(logs, { recursive: true });
  writeFileSync(pathModule.join(logs, `${slug}__${finished}.log`), "built\nall green\n");
  try {
    const router = lookRouter({ access: async () => ({ slug }), jobs });
    const states: string[] = [];
    for (const id of [...live.keys(), finished, unknown]) {
      const status = backgroundJobStatus({ jobId: id, slug, jobs });
      states.push(status.state);
      assert.deepEqual(await clickThrough(router, { cgAction: "bgjob.status", id }), expectedStatusCard(status), `${status.state} (${id})`);
    }
    assert.deepEqual(states, ["running", "finishing", "running", "finished", "unknown"]);
  } finally { rmSync(pathModule.join(logs, `${slug}__${finished}.log`), { force: true }); }
});

test("the acknowledged reminder look is the card model's acknowledged reminder, and a refusal stays one plain line", async () => {
  const ack = { id: ACK, channelId: CONVERSATION, messageTs: "card-7", messageTsList: ["card-7"], title: "rotate the keys" };
  let allowed = true;
  const router = lookRouter({ access: async () => allowed, acknowledge: async () => ({ ok: true, ack }), loadUser: async () => ({ name: "Ada" }) });
  const teams = { ...connector(), capabilities: { richCards: "adaptive-cards" } };
  const acked = await clickThrough(router, { cgAction: "reminder.ack", a: ACK }, teams);
  assert.deepEqual(acked, renderUiCard(reminderAckedUi({ heading: "⏰ Reminder", body: "rotate the keys", by: "Ada" })).card);
  assert.deepEqual(acked.body.map((item: any) => item.text), ["⏰ Reminder", "rotate the keys", "✅ Acknowledged by Ada — reminder closed."]);
  assert.equal(acked.actions, undefined, "nothing left to click");
  allowed = false;
  const { REMINDER_ACK_REASONS } = await load("../src/gateway/reminder-acks.ts");
  assert.deepEqual(await clickThrough(router, { cgAction: "reminder.ack", a: ACK }, teams),
    { type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", text: REMINDER_ACK_REASONS.denied, wrap: true }] });
});

test("the still-queued sender card keeps its title, reason and the three buttons; a settled queue card is its bold line", async () => {
  const waiting = "Your message is next in line.";
  let answer: any = { final: false, text: waiting, reply: { text: waiting, privately: true } };
  const steer = { ...neutralCardActions().find((definition: any) => definition.name === "queue.steer"), handle: () => answer };
  const router = createCardActionRouter({ audit: () => {} });
  router.define(steer);
  // A card posted before the card model (`q`/`e`) is answered with the card model's (`r`).
  const button = (title: string, verb: string, style = "") => ({ type: "Action.Execute", title, verb, data: { cgAction: verb, r: `bot:${EVENT}` },
    associatedInputs: "none", ...(style ? { style } : {}), fallback: { type: "Action.Submit", title, data: { cgAction: verb, r: `bot:${EVENT}` }, associatedInputs: "none" } });
  assert.deepEqual(await clickThrough(router, { cgAction: "queue.steer", q: "bot", e: EVENT }), { type: "AdaptiveCard", version: "1.4", fallbackText: waiting,
    body: [{ type: "TextBlock", text: "⏳ Your message is still queued.", wrap: true, weight: "Bolder", size: "Medium" }, { type: "TextBlock", text: waiting, wrap: true }],
    actions: [button("Added to queue", "queue.queue", "positive"), button("Steer Conversation", "queue.steer"), button("Cancel Request", "queue.cancel", "destructive")] });
  answer = { final: false, denied: true, text: "Only the sender can do this.", reply: { text: "Only the sender can do this.", privately: true } };
  assert.deepEqual(await clickThrough(router, { cgAction: "queue.steer", q: "bot", e: EVENT }), { type: "AdaptiveCard", version: "1.4",
    body: [{ type: "TextBlock", text: "Only the sender can do this.", wrap: true, weight: "Bolder" }] });
  answer = { final: true, text: "❌ Cancelled.", replace: uiNotice("Queued message", "❌ Cancelled.") };
  assert.deepEqual(await clickThrough(router, { cgAction: "queue.steer", q: "bot", e: EVENT }), { type: "AdaptiveCard", version: "1.4",
    body: [{ type: "TextBlock", text: "❌ Cancelled.", wrap: true, weight: "Bolder" }] });
});

test("the approval looks are the two-line Approval recorded and Approval unavailable cards", async () => {
  let decided: any = { ok: true, outcome: "Approved for this thread." };
  const router = lookRouter({ approve: async () => decided });
  const twoLine = (title: string, line: string) => ({ type: "AdaptiveCard", version: "1.4",
    body: [{ type: "TextBlock", text: title, weight: "Bolder", wrap: true }, { type: "TextBlock", text: line, wrap: true }], actions: [] });
  assert.deepEqual(await clickThrough(router, CAPTURED[0].data), twoLine("Approval recorded", "Approved for this thread."));
  decided = { ok: true };
  assert.deepEqual(await clickThrough(router, CAPTURED[0].data), twoLine("Approval recorded", "Handled."));
  decided = { ok: false, error: "this approval was already decided." };
  assert.deepEqual(await clickThrough(router, CAPTURED[0].data), twoLine("Approval unavailable", "this approval was already decided."));
});

// ── A comment sent after a restart ──────────────────────────────────────────────────────────────
// Teams' approval card carries its comment box (platforms/approval-delivery.js): Comment is a click
// like any other, named by Teams' verified envelope, so a process that never saw the card opened
// decides it exactly as the one that posted it would have.

test("after a restart a comment on a durable approval decides it once; an altered card decides nothing; a decided one answers already handled", async () => {
  const { setUser, saveChannelMeta } = await load("../src/config/store.js");
  const { createApprovalRequest, getApprovalRequest } = await load("../src/gateway/approval-requests.js");
  const { routeCardAction } = await load("../src/gateway/card-actions.ts");
  const slug = `teams-restart-${randomUUID().slice(0, 8)}`;
  await setUser(ACTOR, { name: "Restart Clicker", approved: true, platform: "msteams" });
  await saveChannelMeta(slug, { channelId: CONVERSATION, platform: "msteams", access: "approved" });
  const durable = (id: string, msgTs: string) => createApprovalRequest({ id, actionKey: `teams-restart:${id}`, status: "pending", channelId: CONVERSATION, msgTs, slug,
    toolName: "Background shell", authorId: "29:requester", approvalType: "agent", requiredTier: "admin", target: "$ make build", action: { kind: "background_shell" } });
  const id = randomUUID(), other = randomUUID();
  durable(id, "card-restart-1");
  durable(other, "card-restart-2");
  // Every click reaches a freshly started process: new controls, the gateway's own router.
  const send = async (data: Record<string, unknown>, replyToId = "card-restart-1") =>
    (await createTeamsControls({ connector: connector(), route: routeCardAction, authorize: async () => assert.fail("no workspace access") }).onInvoke(execute(data, replyToId))).body.value;
  const comment = (ref: string, words: string, extra: Record<string, unknown> = {}) => ({ cgAction: "approval.respond", r: ref, decision: "comment", comment: words, ...extra });
  const lines = (card: any) => card.body.map((block: any) => block.text);

  // Altered: another request's id on this card, or this request's id on another card with its own
  // card's message and conversation smuggled into the data, decides nothing.
  assert.deepEqual(lines(await send(comment(other, "Wrong card"))), ["Approval unavailable", "Approval does not belong to this message"]);
  assert.deepEqual(lines(await send(comment(id, "Elsewhere", { conversationId: CONVERSATION, messageId: "card-restart-1", responseMessageId: "card-restart-1" }), "card-restart-2")),
    ["Approval unavailable", "Approval does not belong to this message"]);
  assert.deepEqual([getApprovalRequest(id).status, getApprovalRequest(other).status], ["pending", "pending"]);
  // The comment decides, once.
  assert.deepEqual(lines(await send(comment(id, "Not this build")))[0], "Approval recorded");
  assert.deepEqual([getApprovalRequest(id).status, getApprovalRequest(id).comment, getApprovalRequest(id).decidedBy], ["denied", "Not this build", ACTOR]);
  assert.deepEqual(lines(await send(comment(id, "Second thoughts"))), ["Approval unavailable", "Approval expired or already handled"]);
  assert.equal(getApprovalRequest(id).comment, "Not this build");
});
