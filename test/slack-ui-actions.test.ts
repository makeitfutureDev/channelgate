// Slack's one Bolt handler for neutral card actions (src/slack/ui-actions.ts): every `cgui:` button
// and dialog, and the legacy "Check status" button of a background job, is acked first, read as a
// click from Bolt's signed body alone, decided by the one card action router and applied the Slack
// way (chat.update of the card, an ephemeral answer, a dialog opened or updated).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const {
  handleSlackUiAction, handleSlackUiView, handleLegacyBgjobStatus, applySlackCardResult, registerSlackUiActions,
  slackClickEnvelope, createSlackDialogSessions, LEGACY_BGJOB_STATUS_ACTION_ID,
} = await load("../src/slack/ui-actions.ts");
const { createCardActionRouter, CARD_ACTION_REFUSED_TEXT } = await load("../src/gateway/card-actions.ts");
const { registerNeutralCardActions } = await load("../src/gateway/card-action-handlers.ts");
const { BACKGROUND_ACCESS_DENIED } = await load("../src/gateway/background-status.js");
const { uiActionButton, uiCard, uiChoiceField, uiNotice, uiTextField } = await load("../src/platforms/ui-intent.ts");
const { renderUiBlocks } = await load("../src/slack/ui-render.ts");

const CHANNEL = "C0CARDS01", USER = "U0CLICKER", OTHER = "U0OTHER01";
const MESSAGE = "1764000000.000100", THREAD = "1763999999.000001";

// A Bolt client that records every call.
function fakeClient({ failEphemeral = false } = {}) {
  const calls: { method: string; args: any }[] = [];
  const record = (method: string, answer: (args: any) => unknown = () => ({ ok: true })) => async (args: any) => {
    calls.push({ method, args });
    return answer(args);
  };
  return {
    calls,
    of: (method: string) => calls.filter((call) => call.method === method).map((call) => call.args),
    chat: {
      update: record("chat.update"),
      postMessage: record("chat.postMessage"),
      postEphemeral: async (args: any) => {
        calls.push({ method: "chat.postEphemeral", args });
        if (failEphemeral) throw Object.assign(new Error("boom"), { data: { error: "user_not_in_channel" } });
        return { ok: true };
      },
    },
    views: { open: record("views.open", () => ({ ok: true, view: { id: "V0DIALOG1" } })), update: record("views.update") },
  };
}
// A block_actions body as Bolt hands it over, for one clicked button.
const clickBody = (button: { action_id: string; value?: string }, over: Record<string, any> = {}) => ({
  type: "block_actions", user: { id: USER }, channel: { id: CHANNEL }, trigger_id: "T0TRIGGER",
  container: { type: "message", channel_id: CHANNEL, message_ts: MESSAGE, thread_ts: THREAD, ...(over.container || {}) },
  message: { ts: MESSAGE, thread_ts: THREAD }, actions: [{ ...button }], ...over.body,
});
// The order things happened in, so "acked first" is a fact of the test, not a hope.
function tracker() {
  const order: string[] = [];
  const clicks: any[] = [];
  return {
    order, clicks,
    ack: async (response?: unknown) => { order.push(`ack${response ? `:${(response as any).response_action}` : ""}`); },
    route: (answer: (click: any) => any) => async (click: any) => { order.push("route"); clicks.push(click); return answer(click); },
  };
}
const quiet = () => {};

test("the click's envelope is Bolt's signed body: user, channel, message and thread", () => {
  assert.deepEqual(slackClickEnvelope(clickBody({ action_id: "cgui:x.y:0" })),
    { channel: CHANNEL, userId: USER, messageTs: MESSAGE, threadTs: THREAD, ephemeral: false });
  // container.channel_id stands in when the body names no channel; an ephemeral card says so.
  assert.deepEqual(slackClickEnvelope({ user: { id: USER }, container: { channel_id: CHANNEL, message_ts: MESSAGE, is_ephemeral: true } }),
    { channel: CHANNEL, userId: USER, messageTs: MESSAGE, threadTs: "", ephemeral: true });
  assert.equal(slackClickEnvelope({ channel: { id: CHANNEL } }), null);
  assert.equal(slackClickEnvelope({ user: { id: USER } }), null);
});

test("a cgui: click is acked first, then routed with the envelope's identity and the button's record only", async () => {
  const t = tracker();
  const client = fakeClient();
  // The value carries a forged identity beside the record: none of it may become the click's identity.
  const value = JSON.stringify({ r: "req-1", s: "seal", actorId: "U0FORGED", conversationId: "C0ELSEWHERE" });
  await handleSlackUiAction({ ack: t.ack, body: clickBody({ action_id: "cgui:demo.go:1", value }), client },
    { route: t.route(() => ({ final: false, text: "ok", reply: { text: "ok", privately: true } })), log: quiet });
  assert.deepEqual(t.order, ["ack", "route"]);
  const [click] = t.clicks;
  assert.deepEqual([click.platform, click.conversationId, click.actorId, click.messageId, click.threadKey, click.action],
    ["slack", CHANNEL, USER, MESSAGE, THREAD, "demo.go"]);
  assert.equal(click.data.r, "req-1");
  assert.equal(click.data.s, "seal");

  // Through a real router the forged keys never reach the handler.
  const router = createCardActionRouter({ audit: () => {} });
  let seen: any = null;
  router.define({ name: "demo.go", refPattern: /^req-\d$/, handle: (routed: any) => { seen = routed; return { final: false, text: "seen", reply: { text: "seen", privately: true } }; } });
  await handleSlackUiAction({ ack: t.ack, body: clickBody({ action_id: "cgui:demo.go:1", value }), client }, { route: router.route, log: quiet });
  assert.deepEqual([seen.conversationId, seen.actorId, seen.ref], [CHANNEL, USER, "req-1"]);
  assert.equal(Object.hasOwn(seen.data, "actorId"), false);
  assert.equal(Object.hasOwn(seen.data, "conversationId"), false);
  // An unknown action gets the router's one sentence, privately, in the card's thread.
  await handleSlackUiAction({ ack: t.ack, body: clickBody({ action_id: "cgui:demo.unknown:0", value }), client }, { route: router.route, log: quiet });
  const last = client.of("chat.postEphemeral").at(-1);
  assert.deepEqual([last.channel, last.user, last.thread_ts, last.text], [CHANNEL, USER, THREAD, CARD_ACTION_REFUSED_TEXT]);
});

test("a link button is only acked; an unreadable button is refused privately without routing", async () => {
  const t = tracker();
  const client = fakeClient();
  const route = t.route(() => { throw new Error("must not route"); });
  await handleSlackUiAction({ ack: t.ack, body: clickBody({ action_id: "cgui::2" }), client }, { route, log: quiet });
  assert.deepEqual([t.order, client.calls], [["ack"], []]);
  await handleSlackUiAction({ ack: t.ack, body: clickBody({ action_id: "cgui:BAD ID:0", value: "{}" }), client }, { route, log: quiet });
  await handleSlackUiAction({ ack: t.ack, body: clickBody({ action_id: "cgui:demo.go:0", value: "not json" }), client }, { route, log: quiet });
  assert.deepEqual(t.order, ["ack", "ack", "ack"]);
  assert.deepEqual(client.of("chat.postEphemeral").map((args) => args.text),
    ["That card could not be read. Use the latest card.", "That card could not be read. Use the latest card."]);
  // A click with no person or conversation in the envelope is acked and dropped.
  await handleSlackUiAction({ ack: t.ack, body: { type: "block_actions", actions: [{ action_id: "cgui:demo.go:0", value: "{}" }] }, client }, { route, log: quiet });
  assert.equal(client.calls.length, 2);
});

const envelope = { channel: CHANNEL, userId: USER, messageTs: MESSAGE, threadTs: THREAD, ephemeral: false };

test("a settled answer repaints the clicked card for everyone; on an ephemeral card it replaces it", async () => {
  const client = fakeClient();
  await applySlackCardResult(client, envelope, { final: true, text: "Done", replace: uiNotice("Approval recorded", "Approved once.") }, { log: quiet });
  const [update] = client.of("chat.update");
  assert.deepEqual([update.channel, update.ts, update.text], [CHANNEL, MESSAGE, "Approved once."]);
  assert.equal(update.blocks[0].type, "header");
  assert.equal(update.blocks.some((block: any) => block.type === "actions"), false, "a settled card has nothing to click");
  assert.equal(client.of("chat.postEphemeral").length, 0);

  // A top-level ephemeral card is replaced in place through its response_url.
  const responses: any[] = [];
  await applySlackCardResult(client, { ...envelope, threadTs: "", ephemeral: true }, { final: true, text: "Done", replace: uiNotice("Done", "Closed.") },
    { respond: async (message: any) => { responses.push(message); }, log: quiet });
  assert.equal(client.of("chat.update").length, 1, "an ephemeral card is not chat.update's");
  assert.deepEqual([responses[0].replace_original, responses[0].text], [true, "Closed."]);
  assert.equal(client.of("chat.postEphemeral").length, 0);

  // An ephemeral card in a thread is never replaced through its response_url (Slack then shows the
  // replacement in the channel pane too): it is deleted, and the settled card posted in the thread.
  const threaded: any[] = [];
  await applySlackCardResult(client, { ...envelope, ephemeral: true }, { final: true, text: "Done", replace: uiNotice("Done", "Closed.") },
    { respond: async (message: any) => { threaded.push(message); }, log: quiet });
  assert.deepEqual(threaded, [{ delete_original: true }]);
  const [posted] = client.of("chat.postEphemeral");
  assert.deepEqual([posted.channel, posted.user, posted.thread_ts, posted.text], [CHANNEL, USER, THREAD, "Closed."]);
  assert.equal(client.of("chat.update").length, 1);
});

test("a private answer from an ephemeral card in a thread leaves exactly one card, in the thread", async () => {
  const client = fakeClient();
  const responses: Array<Record<string, unknown>> = [];
  const respond = async (message: Record<string, unknown>) => { responses.push(message); };
  await applySlackCardResult(client, { ...envelope, ephemeral: true }, { final: false, text: "Status", reply: { text: "Status", privately: true } },
    { respond, log: quiet });
  // Deleted first, then posted again: never a replace_original that Slack would also show in the channel pane.
  assert.deepEqual(responses, [{ delete_original: true }]);
  assert.deepEqual(client.of("chat.postEphemeral").map((args) => [args.channel, args.user, args.thread_ts, args.text]), [[CHANNEL, USER, THREAD, "Status"]]);
  assert.equal(client.of("chat.postMessage").length, 0);

  // The delete failing does not stop the answer: it is still posted in the thread.
  const failing = fakeClient();
  const logged: string[] = [];
  await applySlackCardResult(failing, { ...envelope, ephemeral: true }, { final: false, text: "Status", reply: { text: "Status", privately: true } },
    { respond: async () => { throw Object.assign(new Error("gone"), { data: { error: "expired_url" } }); }, log: (line: string) => logged.push(line) });
  assert.equal(failing.of("chat.postEphemeral").length, 1);
  assert.match(logged.join("\n"), /card answer \(delete\) failed: expired_url/);

  // A top-level ephemeral card is still replaced in place, and nothing new is posted.
  const top = fakeClient();
  const replaced: any[] = [];
  await applySlackCardResult(top, { ...envelope, threadTs: "", ephemeral: true }, { final: false, text: "Status", reply: { text: "Status", privately: true } },
    { respond: async (message: any) => { replaced.push(message); }, log: quiet });
  assert.deepEqual(replaced.map((message) => [message.replace_original, message.response_type, message.text]), [[true, "ephemeral", "Status"]]);
  assert.equal(top.of("chat.postEphemeral").length, 0);
});

test("a private answer is an ephemeral message; a refusal is never posted visibly when that fails", async () => {
  const client = fakeClient({ failEphemeral: true });
  await applySlackCardResult(client, envelope, { final: false, text: "Still **queued**", reply: { text: "Still **queued**", privately: true } }, { log: quiet });
  assert.deepEqual(client.of("chat.postEphemeral").map((args) => args.text), ["Still *queued*"]);
  // Ephemeral delivery failed: a dead-looking button is the bug, so the answer lands in the thread.
  assert.deepEqual(client.of("chat.postMessage"), [{ channel: CHANNEL, thread_ts: THREAD, text: `<@${USER}> Still *queued*` }]);
  await applySlackCardResult(client, envelope, { final: false, denied: true, text: "No", reply: { text: "No", privately: true } }, { log: quiet });
  assert.equal(client.of("chat.postMessage").length, 1, "a refusal stays private");
});

test("a form result comes back to the clicker alone, with its error", async () => {
  const client = fakeClient();
  const form = uiCard({ ref: "q-1", title: "Two questions", text: "Answer both.",
    fields: [uiTextField({ id: "a0", label: "Why?", required: true })], actions: [uiActionButton({ action: "questions.submit", label: "Submit", submitsInputs: true })] });
  await applySlackCardResult(client, envelope, { final: false, text: "Answer every question.", form: { form, error: "Answer every question." } }, { log: quiet });
  assert.equal(client.of("chat.update").length, 0);
  const [answer] = client.of("chat.postEphemeral");
  assert.deepEqual(answer.blocks.slice(0, 2).map((block: any) => block.type), ["header", "section"]);
  assert.match(answer.blocks[1].text.text, /Answer every question\./);
  assert.ok(answer.blocks.some((block: any) => block.type === "input"), "the inputs are in the private copy");
});

test("a dialog opens for the clicker, and its submission answers for the conversation it was opened from", async () => {
  const client = fakeClient();
  const dialogs = createSlackDialogSessions();
  const card = uiCard({ ref: "q-7", title: "Your answer", text: "Pick one.",
    fields: [uiChoiceField({ id: "a0", label: "Which?", required: true, options: [{ value: "0", label: "Red" }, { value: "1", label: "Blue" }] })],
    actions: [uiActionButton({ action: "questions.submit", label: "Answer", submitsInputs: true, opens: "dialog" })] });
  await applySlackCardResult(client, envelope, { final: false, text: "Open", open: card }, { triggerId: "T0TRIGGER", dialogs, log: quiet });
  const [opened] = client.of("views.open");
  assert.equal(opened.trigger_id, "T0TRIGGER");
  assert.equal(opened.view.callback_id, "cgui:questions.submit:0");
  assert.equal(dialogs.size, 1);

  const submission = (user = USER, viewId = "V0DIALOG1") => ({ type: "view_submission", user: { id: user },
    view: { id: viewId, callback_id: opened.view.callback_id, private_metadata: opened.view.private_metadata, title: { text: "Your answer" },
      state: { values: { "cgui:in:a0": { a0: { type: "radio_buttons", selected_option: { value: "1" } } } } } } });

  // Another person, or a view this process never opened whose sealed origin is missing or altered:
  // nothing is routed, the dialog says it expired.
  const altered = (change: (metadata: Record<string, unknown>) => void) => {
    const body = submission(USER, "V0UNKNOWN");
    const metadata = JSON.parse(body.view.private_metadata);
    change(metadata);
    return { ...body, view: { ...body.view, private_metadata: JSON.stringify(metadata) } };
  };
  for (const body of [submission(OTHER), altered((metadata) => { delete metadata.ds; }), altered((metadata) => { metadata.dc = "C0ELSEWHERE"; })]) {
    const t = tracker();
    const acks: any[] = [];
    await handleSlackUiView({ ack: async (response: any) => { acks.push(response); }, body, client },
      { dialogs, route: t.route(() => { throw new Error("must not route"); }), log: quiet });
    assert.equal(t.clicks.length, 0);
    assert.equal(acks[0].response_action, "update");
    assert.match(JSON.stringify(acks[0].view), /expired/);
  }

  // Refused with an error: the dialog shows the form again with it, and stays open.
  const t = tracker();
  await handleSlackUiView({ ack: t.ack, body: submission(), client },
    { dialogs, route: t.route(() => ({ final: false, text: "Pick again.", form: { form: card, error: "Pick again." } })), log: quiet });
  assert.deepEqual(t.order, ["ack:update", "route"]);
  const [click] = t.clicks;
  assert.deepEqual([click.conversationId, click.actorId, click.messageId, click.threadKey, click.action, click.data.r],
    [CHANNEL, USER, MESSAGE, THREAD, "questions.submit", "q-7"]);
  assert.deepEqual(click.values, { a0: "1" });
  const [again] = client.of("views.update");
  assert.equal(again.view_id, "V0DIALOG1");
  assert.equal(again.view.callback_id, "cgui:questions.submit:0");
  assert.match(JSON.stringify(again.view.blocks), /Pick again\./);
  assert.equal(dialogs.size, 1, "the dialog is still open");

  // Settled: the card it was opened from is repainted and the dialog shows the outcome.
  await handleSlackUiView({ ack: t.ack, body: submission(), client },
    { dialogs, route: t.route(() => ({ final: true, text: "Answered", replace: uiNotice("Questions answered", "Blue.") })), log: quiet });
  const [repaint] = client.of("chat.update");
  assert.deepEqual([repaint.channel, repaint.ts, repaint.text], [CHANNEL, MESSAGE, "Blue."]);
  const outcome = client.of("views.update").at(-1);
  assert.equal(outcome.view.submit, undefined);
  assert.match(JSON.stringify(outcome.view.blocks), /Blue\./);
  assert.equal(dialogs.size, 0);
});

test("the legacy cg_bgjob_status button is answered by the router's bgjob.status, only for the clicked conversation", async () => {
  const JOB = "0f1e2d3c-aaaa-bbbb-cccc-111122223333", OTHER_JOB = "9f8e7d6c-aaaa-bbbb-cccc-444455556666";
  const all = new Map([
    [JOB, { id: JOB, slug: "slack-jobs", kind: "agent", label: "nightly report", runtimeMs: 125_000, maxMs: 3_600_000, tail: "step 1\nstep 2", finished: false }],
    [OTHER_JOB, { id: OTHER_JOB, slug: "someone-else", kind: "shell", label: "secret build", runtimeMs: 5_000, maxMs: 60_000, tail: "TOKEN=…", finished: false }],
  ]);
  const admitted: string[][] = [];
  const access = async (conversationId: string, userId: string) => {
    admitted.push([conversationId, userId]);
    return conversationId === CHANNEL && userId === USER ? { slug: "slack-jobs" } : null;
  };
  const router = registerNeutralCardActions(createCardActionRouter({ audit: () => {} }), { access, jobs: { status: (id: string) => all.get(id) || null, listForChannel: () => [] } });
  const client = fakeClient();
  const t = tracker();
  const legacy = (value: string, over: Record<string, any> = {}) => handleLegacyBgjobStatus({ ack: t.ack,
    body: clickBody({ action_id: LEGACY_BGJOB_STATUS_ACTION_ID, value }, over), action: { action_id: LEGACY_BGJOB_STATUS_ACTION_ID, value }, client },
    { route: router.route, log: quiet });

  await legacy(JOB);
  assert.equal(t.order[0], "ack");
  assert.deepEqual(admitted.at(-1), [CHANNEL, USER]);
  const [status] = client.of("chat.postEphemeral");
  assert.deepEqual([status.channel, status.user, status.thread_ts], [CHANNEL, USER, THREAD]);
  assert.match(status.text, /nightly report/);
  assert.equal(status.blocks[0].text.text, "Background work status");
  const refresh = status.blocks.at(-1).elements[0];
  assert.deepEqual([refresh.action_id, refresh.value], ["cgui:bgjob.status:0", JSON.stringify({ r: JOB })]);

  // Its Refresh button comes back through the one cgui: handler. The status card sits in the thread,
  // so it is deleted through its response_url and the refreshed card posted in the same thread:
  // one card remains, in the thread (a response_url replacement also showed in the channel pane).
  const responses: any[] = [];
  await handleSlackUiAction({ ack: t.ack, respond: async (message: any) => { responses.push(message); },
    body: clickBody(refresh, { container: { is_ephemeral: true } }), client }, { route: router.route, log: quiet });
  assert.deepEqual(responses, [{ delete_original: true }]);
  const refreshed = client.of("chat.postEphemeral");
  assert.equal(refreshed.length, 2);
  assert.deepEqual([refreshed[1].channel, refreshed[1].user, refreshed[1].thread_ts], [CHANNEL, USER, THREAD]);
  assert.match(refreshed[1].text, /nightly report/);
  assert.equal(refreshed[1].blocks.at(-1).elements[0].action_id, "cgui:bgjob.status:0", "the refreshed card keeps its Refresh button");

  // Another conversation's job reads nothing; an outsider is told privately, and nothing is posted visibly.
  await legacy(OTHER_JOB);
  assert.doesNotMatch(JSON.stringify(client.of("chat.postEphemeral").at(-1)), /secret build|TOKEN/);
  await legacy(JOB, { body: { user: { id: OTHER } } });
  assert.deepEqual(admitted.at(-1), [CHANNEL, OTHER]);
  assert.equal(client.of("chat.postEphemeral").at(-1).text, BACKGROUND_ACCESS_DENIED);
  await legacy("../../etc/passwd");
  assert.equal(client.of("chat.postEphemeral").at(-1).text, CARD_ACTION_REFUSED_TEXT);
  assert.equal(client.of("chat.postMessage").length, 0);
  assert.equal(client.of("chat.update").length, 0);
});

test("one Bolt action and one view handler take every cgui: id; the legacy job button stays registered", () => {
  const registered: { kind: string; id: unknown }[] = [];
  registerSlackUiActions({ action: (id: unknown) => registered.push({ kind: "action", id }), view: (id: unknown) => registered.push({ kind: "view", id }) });
  assert.deepEqual(registered.map((item) => [item.kind, String(item.id)]), [["action", "/^cgui:/"], ["view", "/^cgui:/"], ["action", "cg_bgjob_status"]]);
  const prefix = registered[0].id as RegExp;
  for (const id of ["cgui:approval.respond:0", "cgui::3"]) assert.ok(prefix.test(id), id);
  for (const id of ["cg_question_submit", "cg_approve_once", "cg_bgjob_status", "xcgui:a:0"]) assert.equal(prefix.test(id), false, id);
  // Every id the renderer writes is one of them.
  const { blocks } = renderUiBlocks(uiCard({ ref: "r1", title: "T", text: "t", actions: [uiActionButton({ action: "demo.go", label: "Go" })] }));
  assert.ok(prefix.test(blocks.at(-1).elements[0].action_id));
});

test("app.js registers the handler once and no longer answers the job button itself", () => {
  const src = readFileSync(new URL("../src/slack/app.js", import.meta.url), "utf8");
  // Once, with the queued-message lane (./busy-thread-choice.js) in front of the harness choice's
  // replay hook (./engine-switch-choice.js) as its transport.
  assert.equal(src.match(/registerSlackUiActions\(app[,)]/g)?.length, 1);
  assert.match(src, /registerSlackUiActions\(app, \{ transport: slackQueueTransport\(slackHarnessTransport\(processMessageEvent\)\) \}\)/);
  assert.doesNotMatch(src, /app\.action\("cg_bgjob_status"/);
  assert.doesNotMatch(src, /app\.(action|view)\(\/\^cgui/);
});

test("a click or dialog whose answer cannot be worked out or shown is still answered, never left silent", async () => {
  // The router (or its transport hook) throws: the clicker hears so, privately.
  const client = fakeClient();
  const t = tracker();
  await handleSlackUiAction({ ack: t.ack, body: clickBody({ action_id: "cgui:demo.go:0", value: JSON.stringify({ r: "req-1" }) }), client },
    { route: t.route(() => { throw new Error("store unavailable"); }), log: quiet });
  assert.deepEqual(t.order, ["ack", "route"]);
  assert.match(client.of("chat.postEphemeral").at(-1).text, /didn’t go through/);
  // The router answers with something Slack cannot render: same private line.
  await handleSlackUiAction({ ack: t.ack, body: clickBody({ action_id: "cgui:demo.go:0", value: JSON.stringify({ r: "req-1" }) }), client },
    { route: async () => ({ final: false, text: "Broken", form: { form: null, error: "" } }), log: quiet });
  assert.match(client.of("chat.postEphemeral").at(-1).text, /didn’t go through/);
  // The legacy job button the same way.
  await handleLegacyBgjobStatus({ ack: t.ack, body: clickBody({ action_id: LEGACY_BGJOB_STATUS_ACTION_ID, value: "job-1" }), action: { value: "job-1" }, client },
    { route: async () => { throw new Error("boom"); }, log: quiet });
  assert.match(client.of("chat.postEphemeral").at(-1).text, /didn’t go through/);

  // A dialog: it said "Checking your answers…" in its ack, and that line is replaced, not left standing.
  const dialogs = createSlackDialogSessions();
  const card = uiCard({ ref: "q-8", title: "Your answer", text: "Pick one.",
    fields: [uiChoiceField({ id: "a0", label: "Which?", required: true, options: [{ value: "0", label: "Red" }] })],
    actions: [uiActionButton({ action: "questions.submit", label: "Answer", submitsInputs: true, opens: "dialog" })] });
  await applySlackCardResult(client, envelope, { final: false, text: "Open", open: card }, { triggerId: "T0TRIGGER", dialogs, log: quiet });
  const opened = client.of("views.open").at(-1);
  const body = { type: "view_submission", user: { id: USER },
    view: { id: "V0DIALOG1", callback_id: opened.view.callback_id, private_metadata: opened.view.private_metadata, title: { text: "Your answer" },
      state: { values: { "cgui:in:a0": { a0: { type: "radio_buttons", selected_option: { value: "0" } } } } } } };
  await handleSlackUiView({ ack: async () => {}, body, client }, { dialogs, route: async () => { throw new Error("boom"); }, log: quiet });
  assert.match(JSON.stringify(client.of("views.update").at(-1).view.blocks), /didn’t go through/);
});

// ── A card's dialog left open across a restart ──────────────────────────────────────────────────

const { setUser, saveChannelMeta } = await load("../src/config/store.js");
const { createApprovalRequest, getApprovalRequest } = await load("../src/gateway/approval-requests.js");
const { approvalRequestCard, APPROVAL_ACTION } = await load("../src/gateway/approval-card.ts");
const { setApprovalClient } = await load("../src/slack/approvals.js");
const { CARD_DIALOG_TTL_MS } = await load("../src/platforms/ui-plan.ts");

const R_CHANNEL = "C0RESTART01", R_SLUG = "slack-dialog-restart", R_MEMBER = "U0RESTARTMEMBER", R_AUTHOR = "U0RESTARTAUTHOR", R_STRANGER = "U0RESTARTSTRANGER";
const R_CARD = "1764000000.000700";
for (const id of [R_MEMBER, R_AUTHOR]) await setUser(id, { name: id, approved: true });
await saveChannelMeta(R_SLUG, { channelId: R_CHANNEL, access: "approved", adminMode: false, autoMode: false });
// A durable sign-off posted as R_CARD in R_CHANNEL (a background shell job waiting for its human factor).
const durableRequest = (id: string) => createApprovalRequest({ id, actionKey: `restart:${id}`, status: "pending", channelId: R_CHANNEL, msgTs: R_CARD, slug: R_SLUG,
  toolName: "Background shell", authorId: R_AUTHOR, approvalType: "agent", requiredTier: "admin", target: "$ make build", action: { kind: "background_shell" } });
const commentButton = (id: string) => {
  const { blocks } = renderUiBlocks(approvalRequestCard({ id, toolName: "Background shell", target: "$ make build", authorId: R_AUTHOR, approvalType: "agent",
    requiredTier: "admin", durable: true }, { scopes: ["once"], commentDialog: true }));
  return blocks.at(-1).elements.find((element: any) => element.text.text === "Comment");
};
// Comment on the card opens its dialog in the process that is about to stop (its own session store).
async function openComment(client: any, id: string, now = Date.now) {
  await handleSlackUiAction({ ack: async () => {}, client, body: clickBody(commentButton(id), { container: { channel_id: R_CHANNEL, message_ts: R_CARD, thread_ts: "" },
    body: { channel: { id: R_CHANNEL }, user: { id: R_MEMBER }, message: { ts: R_CARD } } }) }, { dialogs: createSlackDialogSessions(), now, log: quiet });
  return client.of("views.open").at(-1).view;
}
// The dialog's submission, reaching a process that never opened it (a fresh session store).
async function sendAfterRestart(client: any, view: any, comment: string, { user = R_MEMBER, metadata = view.private_metadata, now = Date.now } = {}) {
  const acks: any[] = [];
  await handleSlackUiView({ ack: async (response?: any) => { acks.push(response ?? null); }, client,
    body: { type: "view_submission", user: { id: user }, view: { id: "V0AFTERRESTART", callback_id: view.callback_id, private_metadata: metadata, title: view.title,
      state: { values: { "cgui:in:comment": { comment: { type: "plain_text_input", value: comment } } } } } } },
  { dialogs: createSlackDialogSessions(), now, log: quiet });
  return acks;
}

test("a card's comment dialog left open across a restart still decides a durable approval, once, from its sealed origin", async () => {
  const client = fakeClient();
  setApprovalClient(client);
  const id = "7a1f0c2e-0000-4d5e-8f00-00000000d001";
  durableRequest(id);
  const view = await openComment(client, id);
  assert.equal(view.callback_id, `cgui:${APPROVAL_ACTION}:2`);
  assert.equal(getApprovalRequest(id).status, "pending", "opening the dialog decides nothing");

  // Not the person it was opened for: expired, nothing decided.
  assert.match(JSON.stringify((await sendAfterRestart(client, view, "No", { user: R_STRANGER }))[0].view), /expired/);
  // The person, after the restart: the same checks (a blank comment is refused in the dialog), then the decision.
  assert.deepEqual(await sendAfterRestart(client, view, "  "), [{ response_action: "errors", errors: { "cgui:in:comment": "Add a comment first." } }]);
  assert.equal(getApprovalRequest(id).status, "pending");
  assert.deepEqual(await sendAfterRestart(client, view, "  Not this build  "), [null], "the dialog closes, as before the restart");
  assert.deepEqual([getApprovalRequest(id).status, getApprovalRequest(id).comment, getApprovalRequest(id).decidedBy], ["denied", "Not this build", R_MEMBER]);
  // The card it was opened from shows the outcome, for everyone.
  const repaint = client.of("chat.update").at(-1);
  assert.deepEqual([repaint.channel, repaint.ts], [R_CHANNEL, R_CARD]);
  assert.match(JSON.stringify(repaint.blocks), /Changes requested by <@U0RESTARTMEMBER>/);
  const repaints = client.of("chat.update").length;

  // Sent again: already handled, said in the dialog; nothing is decided twice.
  const again = await sendAfterRestart(client, view, "Second thoughts");
  assert.equal(again[0].response_action, "update");
  assert.match(JSON.stringify(again[0].view), /already handled and cannot be used twice/);
  assert.deepEqual([getApprovalRequest(id).status, getApprovalRequest(id).comment], ["denied", "Not this build"]);
  assert.equal(client.of("chat.update").length, repaints);
});

test("after a restart a forged, altered or expired dialog decides nothing; a request held in memory answers as expired", async () => {
  const client = fakeClient();
  setApprovalClient(client);
  const id = "7a1f0c2e-0000-4d5e-8f00-00000000d002", other = "7a1f0c2e-0000-4d5e-8f00-00000000d003";
  durableRequest(id);
  durableRequest(other);
  const t0 = 1_800_000_000_000;
  const view = await openComment(client, id, () => t0);
  const metadata = JSON.parse(view.private_metadata);
  const forged = (change: Record<string, unknown>) => JSON.stringify({ ...metadata, ...change });
  for (const [label, changed] of [
    ["another request", forged({ r: other })],
    ["another conversation", forged({ dc: "C0ELSEWHERE" })],
    ["another message", forged({ dm: "1764000000.000999" })],
    ["another person", forged({ du: R_STRANGER })],
    ["another answer", forged({ decision: "approve" })],
    ["a longer life", forged({ dx: String(t0 + 10 * CARD_DIALOG_TTL_MS) })],
    ["no seal", forged({ ds: undefined })],
    ["a seal of the wrong shape", forged({ ds: "x".repeat(43) })],
    ["no origin at all", JSON.stringify({ r: id, decision: "comment" })],
  ] as const) {
    const acks = await sendAfterRestart(client, view, "Forged", { metadata: changed, user: label === "another person" ? R_STRANGER : R_MEMBER, now: () => t0 + 1000 });
    assert.match(JSON.stringify(acks[0]?.view), /expired/, label);
  }
  // Past its life (the in-memory dialog would have expired too).
  assert.match(JSON.stringify((await sendAfterRestart(client, view, "Late", { now: () => t0 + CARD_DIALOG_TTL_MS + 1 }))[0].view), /expired/);
  assert.deepEqual([getApprovalRequest(id).status, getApprovalRequest(other).status], ["pending", "pending"], "nothing was decided");
  assert.equal(client.of("chat.update").length, 0);
  // Within its life it still decides.
  assert.deepEqual(await sendAfterRestart(client, view, "Later", { now: () => t0 + 1000 }), [null]);
  assert.equal(getApprovalRequest(id).status, "denied");

  // A request that lived in memory only is gone with the restart: its dialog, sealed as the gateway
  // seals any dialog it opens, answers that it expired.
  const lost = "7a1f0c2e-0000-4d5e-8f00-00000000d004";
  const { sealCardDialog } = await load("../src/platforms/ui-plan.ts");
  const sealed = sealCardDialog(APPROVAL_ACTION, lost, { decision: "comment" }, { conversationId: R_CHANNEL, actorId: R_MEMBER, messageId: R_CARD, threadKey: "", ephemeral: false }, { now: t0 });
  const acks = await sendAfterRestart(client, view, "Too late", { metadata: JSON.stringify({ r: lost, decision: "comment", ...sealed }), now: () => t0 + 1000 });
  assert.equal(acks[0].response_action, "update");
  assert.match(JSON.stringify(acks[0].view), /This approval expired or was already handled\./);
});
