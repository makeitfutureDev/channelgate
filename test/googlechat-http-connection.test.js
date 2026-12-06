// Google Chat's two connections: the HTTP endpoint (clicks + native dialogs, Pub/Sub optional) and
// Pub/Sub (no clicks, no dialogs — every control degrades to typed commands and browser links).
// Covers the live, connection-aware capabilities, the endpoint-only transport, the synchronous
// dialog answer, the settings/variables dialog (write-only credentials), the degraded surfaces and
// numbered long button labels. Google is never reached.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";

import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

const { validatePlatformAdapter, effectiveCapabilities, narrowCapabilities } = await import("../src/platforms/contract.js");
const { capabilitiesFor, platformSupports } = await import("../src/platforms/registry.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const connection = await import("../src/config/chat-config/googlechat-connection.ts");
const { createGoogleChatWebhook } = await import("../src/platforms/googlechat/webhook.js");
const { startGoogleChat } = await import("../src/platforms/googlechat/transport.js");
const { createGoogleChatConnector } = await import("../src/platforms/googlechat/connector.js");
const { createGoogleChatControls } = await import("../src/platforms/googlechat/controls.js");
const { dialogResponse, closeDialogResponse } = await import("../src/platforms/googlechat/dialogs.ts");
const { finalizeChatCard, stripActionButtons, numberLongButtonLabels, displayColumns, optionListText, LONG_LABEL_COLUMNS } = await import("../src/platforms/googlechat/card-controls.ts");
const { chatAction, chatButtons, chatCard, chatLink, chatText, validateChatCard } = await import("../src/platforms/googlechat/cards.js");
const { replyMenuCard, menuActionData } = await import("../src/platforms/googlechat/reply-menu.js");
const { parseChatEvent, normalizeCardEvent } = await import("../src/platforms/googlechat/events.js");
const { googleChatWorkspaceContext } = await import("../src/platforms/googlechat/workspace-access.js");
const { createGoogleChatQueueControls } = await import("../src/platforms/googlechat/queue-controls.js");
const { approvalDeliveryFor } = await import("../src/platforms/approval-delivery.js");
const { withChatUi } = await import("./fixtures/ui-connectors.ts");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings, hasGoogleChatConfig, resolveGoogleChatConfig, googleChatConfigMissing } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");

const HTTP = narrowCapabilities(googleChatAdapter.capabilities, { buttons: true, modals: true }, ["buttons", "modals"]);
const PUBSUB = connection.googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "pubsub", subscription: "projects/p/subscriptions/s" });
const widgets = card => (card?.sections || []).flatMap(section => section.widgets);
const buttonsOf = card => widgets(card).flatMap(widget => widget.buttonList?.buttons || []);

// ── live capabilities (contract) ──────────────────────────────────────────────

const probe = (extra = {}) => ({
  id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "test", status: "scaffold",
  conversationKinds: ["channel"], capabilities: { richCards: "cards-v2", buttons: true, modals: true },
  formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null, health: async () => ({ ready: false }), ...extra,
});

test("a live capability is a confirmed ceiling: unknown, non-boolean or undeclared keys are rejected", () => {
  assert.throws(() => validatePlatformAdapter(probe({ liveCapabilityKeys: ["buttonz"], liveCapabilities: () => ({}) })), /unknown live capability/);
  assert.throws(() => validatePlatformAdapter(probe({ liveCapabilityKeys: ["richCards"], liveCapabilities: () => ({}) })), /must be a boolean declared true/);
  assert.throws(() => validatePlatformAdapter(probe({ capabilities: { richCards: "cards-v2" }, liveCapabilityKeys: ["buttons"], liveCapabilities: () => ({}) })), /declared true/);
  assert.throws(() => validatePlatformAdapter(probe({ liveCapabilityKeys: ["buttons"] })), /without liveCapabilities/);
  assert.equal(effectiveCapabilities(validatePlatformAdapter(probe())).buttons, true, "no live keys: the static descriptor");
});

test("effective capabilities fail closed: a throw, a missing key or a non-true value is unavailable, and dialogs need buttons", () => {
  let live = () => ({ buttons: true, modals: true });
  const adapter = validatePlatformAdapter(probe({ liveCapabilityKeys: ["buttons", "modals"], liveCapabilities: () => live() }));
  assert.deepEqual([effectiveCapabilities(adapter).buttons, effectiveCapabilities(adapter).modals], [true, true]);
  for (const next of [() => { throw new Error("boom"); }, () => null, () => ({}), () => ({ buttons: "yes", modals: 1 })]) {
    live = next;
    assert.deepEqual([effectiveCapabilities(adapter).buttons, effectiveCapabilities(adapter).modals], [false, false]);
  }
  live = () => ({ buttons: false, modals: true });
  assert.equal(effectiveCapabilities(adapter).modals, false, "no dialogs without buttons");
  assert.equal(narrowCapabilities({ buttons: true, modals: true }, { buttons: false, modals: true }, ["buttons", "modals"]).modals, false);
  assert.throws(() => narrowCapabilities({}, {}, ["nope"]), /Unknown platform capability/);
});

test("Google Chat's buttons and dialogs follow the RUNNING connection's connector, and nothing when disconnected", () => {
  assert.deepEqual(googleChatAdapter.liveCapabilityKeys, ["buttons", "modals", "cardLinks", "questionForms", "scheduledQuestionForms"]);
  assert.equal(platformSupports("googlechat", "buttons"), false);
  const manager = capabilities => ({ snapshot: () => ({ connected: true }), getConnector: () => ({ platform: "googlechat", capabilities }) });
  try {
    registerTransport("googlechat", manager(HTTP));
    assert.equal(platformSupports("googlechat", "buttons"), true);
    assert.equal(platformSupports("googlechat", "modals"), true);
    // Question forms need their Submit delivered: by a click over the endpoint connection...
    registerTransport("googlechat", manager(connection.googleChatConnectionCapabilities(googleChatAdapter.capabilities, { connection: "http", endpointUrl: "https://x" })));
    assert.equal(platformSupports("googlechat", "questionForms"), true);
    assert.equal(platformSupports("googlechat", "cardLinks"), false, "clicks arrive: no link rung");
    assert.equal(capabilitiesFor("googlechat").richCards, "cards-v2", "static facts are untouched");
    // ...and through the card link rung over Pub/Sub, where no click arrives.
    registerTransport("googlechat", manager(PUBSUB));
    assert.equal(platformSupports("googlechat", "buttons"), false);
    assert.equal(platformSupports("googlechat", "modals"), false);
    assert.equal(platformSupports("googlechat", "cardLinks"), true);
    assert.equal(platformSupports("googlechat", "questionForms"), true);
    assert.equal(platformSupports("googlechat", "scheduledQuestionForms"), true);
  } finally { unregisterTransport("googlechat"); }
  assert.equal(platformSupports("googlechat", "modals"), false);
  assert.equal(platformSupports("googlechat", "cardLinks"), false, "disconnected: nothing");
  assert.equal(platformSupports("googlechat", "questionForms"), false);
});

// ── the connection setting ────────────────────────────────────────────────────

test("connection facts: a stored subscription without a choice is Pub/Sub; endpoint-only needs an address; only the endpoint is interactive", () => {
  const key = '{"client_email":"x@y.iam.gserviceaccount.com"}';
  assert.equal(connection.googleChatConnection({ subscription: "projects/p/subscriptions/s" }), "pubsub");
  assert.equal(connection.googleChatConnection({}), "http");
  assert.equal(connection.googleChatConnection({ connection: "bogus", subscription: "x" }), "pubsub");
  assert.equal(connection.googleChatConfigured({ serviceAccountJson: key, connection: "http", endpointUrl: "https://g.example/api/googlechat/events" }), true, "no subscription needed");
  assert.equal(connection.googleChatConfigured({ serviceAccountJson: key, connection: "http", projectNumber: "123456" }), true);
  assert.match(connection.googleChatConfigProblem({ serviceAccountJson: key, connection: "http" }), /Public URL/);
  assert.match(connection.googleChatConfigProblem({ serviceAccountJson: key, connection: "pubsub" }), /no subscription/);
  assert.match(connection.googleChatConfigProblem({ connection: "http", endpointUrl: "https://x" }), /service-account key/);
  assert.equal(connection.googleChatInteractive({ connection: "pubsub", subscription: "s", endpointUrl: "https://x" }), false, "a Public URL alone never turns buttons on");
  assert.equal(connection.googleChatInteractive({ connection: "http", endpointUrl: "https://x" }), true);
  assert.deepEqual([PUBSUB.buttons, PUBSUB.modals, HTTP.buttons, HTTP.modals], [false, false, true, true]);
  assert.match(connection.googleChatConnectionSummary({ connection: "http", endpointUrl: "https://x/api/googlechat/events" }), /^HTTP endpoint connection \(https:\/\/x\/api\/googlechat\/events; buttons and dialogs\)$/);
});

test("Settings: an endpoint-only Google Chat configuration is configured; Pub/Sub still needs its subscription", () => {
  const key = '{"type":"service_account","client_email":"cg@p.iam.gserviceaccount.com","private_key":"unused"}';
  saveSettings({ googleChatServiceAccountJson: key, googleChatSubscription: "", googleChatConnection: "http", publicUrl: "https://gateway.example" });
  assert.equal(resolveGoogleChatConfig().connection, "http");
  assert.equal(resolveGoogleChatConfig().endpointUrl, "https://gateway.example/api/googlechat/events");
  assert.equal(hasGoogleChatConfig(), true);
  saveSettings({ googleChatConnection: "pubsub" });
  assert.equal(hasGoogleChatConfig(), false);
  assert.match(googleChatConfigMissing(), /no subscription/);
  saveSettings({ googleChatSubscription: "projects/p/subscriptions/s" });
  assert.equal(hasGoogleChatConfig(), true);
  saveSettings({ googleChatServiceAccountJson: "", googleChatSubscription: "", googleChatConnection: "", publicUrl: "" });
  assert.equal(hasGoogleChatConfig(), false);
});

// ── the synchronous answer ────────────────────────────────────────────────────

test("the webhook returns a body the event handler supplied, verified first; everything else is {}", async () => {
  const calls = [];
  const handler = createGoogleChatWebhook({
    verify: async auth => (auth === "Bearer good" ? { ok: true, sender: "chat@system.gserviceaccount.com" } : { ok: false, reason: "bad" }),
    onEvent: async (body, _attributes, metadata) => { calls.push(body); if (body.dialog) metadata.respond({ actionResponse: { type: "DIALOG" } }); if (body.array) metadata.respond([1]); },
    log: { warn() {}, error() {} },
  });
  const run = async (body, auth = "Bearer good") => {
    const res = { statusCode: 200 }; res.status = code => { res.statusCode = code; return res; }; res.json = value => { res.body = value; return res; };
    await handler({ body, get: () => auth }, res);
    return res;
  };
  assert.deepEqual((await run({ dialog: true })).body, { actionResponse: { type: "DIALOG" } });
  assert.deepEqual((await run({ plain: true })).body, {});
  assert.deepEqual((await run({ array: true })).body, {}, "only an object can be an answer");
  const refused = await run({ dialog: true }, "Bearer forged");
  assert.equal(refused.statusCode, 401);
  assert.equal(calls.length, 3, "a refused request never reaches the handler");
});

test("documented dialog answer shapes for standalone apps and Workspace add-ons", () => {
  const card = { sections: [{ widgets: [chatText("x")] }] };
  assert.deepEqual(dialogResponse({ card }), { actionResponse: { type: "DIALOG", dialogAction: { dialog: { body: card } } } });
  assert.deepEqual(dialogResponse({ addOn: true, card }), { action: { navigations: [{ pushCard: card }] } });
  assert.deepEqual(closeDialogResponse({ text: "Saved" }), { actionResponse: { type: "DIALOG", dialogAction: { actionStatus: { statusCode: "OK", userFacingMessage: "Saved" } } } });
  assert.deepEqual(closeDialogResponse({ addOn: true }), { action: { navigations: [{ endNavigation: { action: "CLOSE_DIALOG" } }] } });
  assert.deepEqual(closeDialogResponse({ addOn: true, text: "No", ok: false }).action.notification, { text: "No" });
  assert.equal(closeDialogResponse({ ok: false, text: "No" }).actionResponse.dialogAction.actionStatus.statusCode, "INVALID_ARGUMENT");
});

test("dialog events are recognized in both payload shapes and may omit the source message", () => {
  const addOn = parseChatEvent({ chat: { user: { name: "users/1", email: "a@example.com" }, buttonClickedPayload: { space: { name: "spaces/A" }, isDialogEvent: true, dialogEventType: "SUBMIT_DIALOG" } }, commonEventObject: { parameters: { cgAction: "settings.page" } } });
  assert.deepEqual([addOn.type, addOn.isDialogEvent, addOn.dialogEventType, addOn.addOn], ["card", true, "SUBMIT_DIALOG", true]);
  const standalone = parseChatEvent({ type: "CARD_CLICKED", isDialogEvent: true, dialogEventType: "REQUEST_DIALOG", space: { name: "spaces/A" }, user: { name: "users/1" }, message: { name: "spaces/A/messages/m" }, action: { actionMethodName: "menu.settings" } });
  assert.deepEqual([standalone.isDialogEvent, standalone.dialogEventType, standalone.addOn], [true, "REQUEST_DIALOG", false]);
  assert.equal(parseChatEvent({ type: "CARD_CLICKED", space: { name: "spaces/A" }, user: { name: "users/1" }, action: {} }).isDialogEvent, false);
  assert.equal(normalizeCardEvent(addOn), null, "an ordinary click still needs its message");
  assert.equal(normalizeCardEvent(addOn, { dialog: true }).messageId, "");
  assert.equal(normalizeCardEvent({ ...addOn, message: { name: "spaces/OTHER/messages/m" } }, { dialog: true }), null, "a message from another space is refused");
});

const quietLog = { info() {}, warn() {}, error() {} };
const fakeDeps = extra => ({ auth: { token: async () => "tok", reset() {} }, api: {}, connector: { platform: "googlechat" }, ...extra });

test("an endpoint-only transport starts with no subscription: no puller, no reactions, its own durable lane", async () => {
  const warnings = [];
  const transport = await startGoogleChat({ connection: "http", endpointUrl: "https://gateway.example/api/googlechat/events", reactionTopic: "projects/p/topics/t",
    capabilities: HTTP, onMessage: async () => {}, log: { ...quietLog, warn: m => warnings.push(m) }, deps: fakeDeps() });
  try {
    assert.equal(transport.puller, null);
    assert.equal(transport.reactionSubscriptions, null);
    assert.equal(transport.connection, "http");
    // With neither a project number nor an add-on account the endpoint can verify by URL audience
    // only, which any standalone Chat app pointed at this URL satisfies: the status line and the
    // connect log both say so, with the remedy.
    assert.match(transport.detail, /^HTTP endpoint connection \(https:\/\/gateway\.example\/api\/googlechat\/events; buttons and dialogs\); endpoint requests are verified by URL audience only, .*save the project number$/);
    assert.ok(warnings.some(m => /verified by URL audience only/.test(m) && /docs\/PLATFORMS\.md/.test(m)));
    assert.ok(warnings.some(m => /no Pub\/Sub subscription to read it/.test(m)));
  } finally { await transport.stop(); }
  // An app that names itself (project number or add-on account) gets the plain status line.
  const named = await startGoogleChat({ connection: "http", endpointUrl: "https://gateway.example/api/googlechat/events", projectNumber: "123456789012",
    capabilities: HTTP, onMessage: async () => {}, log: quietLog, deps: fakeDeps() });
  try {
    assert.match(named.detail, /^HTTP endpoint connection \(https:\/\/gateway\.example\/api\/googlechat\/events; buttons and dialogs\)$/);
  } finally { await named.stop(); }
});

test("a dialog event is answered inside the request and never queued; over Pub/Sub it is dropped", async () => {
  const dialogs = [];
  const transport = await startGoogleChat({ connection: "http", endpointUrl: "https://gateway.example/api/googlechat/events", capabilities: HTTP,
    onMessage: async () => {}, onCard: async () => { throw new Error("must not queue"); },
    onDialog: async (event, info) => { dialogs.push({ event, info }); return { actionResponse: { type: "DIALOG", dialogAction: { dialog: { body: { sections: [] } } } } }; },
    log: quietLog, deps: fakeDeps() });
  try {
    const secret = "dialog-only-test-fixture-value";
    const envelope = { chat: { user: { name: "users/7", email: "ana@example.com", type: "HUMAN" },
      buttonClickedPayload: { space: { name: "spaces/DLG", spaceType: "SPACE" }, isDialogEvent: true, dialogEventType: "SUBMIT_DIALOG" } },
      commonEventObject: { parameters: { cgAction: "settings.variable.save", stateId: "s" }, formInputs: { variableValue: { stringInputs: { value: [secret] } } } } };
    let answered = null;
    await transport.onEvent(envelope, {}, { source: "http", messageId: "http:x", respond: body => { answered = body; } });
    assert.equal(answered.actionResponse.type, "DIALOG");
    assert.equal(dialogs.length, 1);
    assert.deepEqual(dialogs[0].info, { type: "SUBMIT_DIALOG", addOn: true });
    assert.equal(dialogs[0].event.userId, "ana@example.com");
    const stored = getDb().prepare("SELECT count(*) AS n FROM inbound_events WHERE data LIKE ?").get(`%${secret}%`).n;
    assert.equal(stored, 0, "a dialog's form never reaches the durable inbox");
    await transport.onEvent(envelope, { "ce-type": "google.workspace.chat.button.v1.clicked" }, { source: "pubsub" });
    assert.equal(dialogs.length, 1, "no synchronous channel, no dialog work");
    let refused = null;
    await transport.onEvent({ ...envelope, chat: { ...envelope.chat, user: { name: "users/bot", type: "BOT" } } }, {}, { source: "http", respond: body => { refused = body; } });
    assert.match(refused.action.notification.text, /unavailable/, "an unrecognized dialog event closes with a reason");
  } finally { await transport.stop(); }
});

// ── the settings / variables dialog ───────────────────────────────────────────

let sequence = 0;
async function dialogFixture({ capabilities = HTTP } = {}) {
  const i = ++sequence, raw = `spaces/dialog${i}`, channelId = `gchat:${raw}`, owner = `dlg-owner${i}@example.com`, resource = `users/dlg${i}`;
  await setUser(owner, { approved: true, isAdmin: true, googleChatUserName: resource });
  const entry = await upsertChannelEntry(channelId, { name: "Dialogs", platform: "googlechat", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId, platform: "googlechat", access: "approved", manageAccess: "admins", mode: "worker", allowBash: true, engine: "claude", allowNetwork: false });
  const posts = [];
  const api = { listMembers: async () => [{ id: resource, email: owner, name: "Owner" }],
    createMessage: async (space, body) => { posts.push({ space, ...body }); return { messageId: `${space}/messages/p${posts.length}`, threadName: body.threadName || "" }; },
    patchMessage: async () => {} };
  const connector = createGoogleChatConnector({ auth: {}, capabilities, api, botUserId: "users/bot", actionEndpoint: "" });
  const controls = createGoogleChatControls({ connector, authorize: googleChatWorkspaceContext, publicUrl: () => "https://gateway.example", log: quietLog });
  const message = { conversationId: channelId, rawConversationId: raw, userId: owner, threadKey: `${raw}/threads/t`, raw: { senderName: resource } };
  const replies = [];
  const command = text => controls.onCommand({ message: { ...message, text }, entry, meta: {}, sessionKey: `${raw}/threads/t`, reply: async t => replies.push(t) });
  // A Google Chat click on a button, as the standalone event shape delivers it.
  const click = (button, { type = "SUBMIT_DIALOG", formInputs = {}, user = { name: resource, email: owner, type: "HUMAN" }, addOn = false } = {}) => {
    const parameters = button.onClick.action.parameters;
    const envelope = addOn
      ? { chat: { user, buttonClickedPayload: { space: { name: raw, spaceType: "SPACE" }, message: { name: `${raw}/messages/p1` }, isDialogEvent: true, dialogEventType: type } },
        commonEventObject: { parameters: Object.fromEntries(parameters.map(p => [p.key, p.value])), formInputs } }
      : { type: "CARD_CLICKED", isDialogEvent: true, dialogEventType: type, space: { name: raw, spaceType: "SPACE" }, user,
        message: { name: `${raw}/messages/p1` }, action: { actionMethodName: button.onClick.action.function, parameters }, common: { formInputs } };
    const event = parseChatEvent(envelope);
    return controls.onDialog(normalizeCardEvent(event, { dialog: true }), { type: event.dialogEventType, addOn: event.addOn });
  };
  return { raw, channelId, owner, resource, entry, posts, controls, command, click, replies, connector };
}
const bodyOf = answer => answer.actionResponse?.dialogAction?.dialog?.body || answer.action?.navigations?.[0]?.pushCard;
const findButton = (card, pattern) => buttonsOf(card).find(button => pattern.test(button.text));
const inputs = card => widgets(card).filter(widget => widget.textInput).map(widget => widget.textInput);

test("/secrets over the HTTP endpoint posts a private launcher whose button opens the variables DIALOG", async () => {
  const f = await dialogFixture();
  await f.command("/secrets");
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0].privateMessageViewer, { name: f.resource }, "the launcher is private to its requester");
  const launcher = f.posts[0].cardsV2[0].card;
  const open = findButton(launcher, /Open variables/);
  assert.equal(open.onClick.action.interaction, "OPEN_DIALOG");
  const opened = await f.click(open, { type: "REQUEST_DIALOG" });
  const dialog = bodyOf(opened);
  assert.ok(opened.actionResponse, "a standalone app gets an actionResponse");
  const value = inputs(dialog).find(input => input.name === "variableValue");
  assert.ok(value, "a credential may be typed into the private dialog");
  assert.equal(value.value, "", "a value input is never prefilled");
  assert.ok(!JSON.stringify(dialog).includes("settings.private"), "the dialog never sends the person to the browser form");
  assert.ok(!widgets(dialog).some(w => w.selectionInput?.name === "settingsPage" && w.selectionInput.items.some(item => item.value === "you")), "no You page in the dialog");
});

test("saving a variable in the dialog stores it write-only and never echoes the value", async () => {
  const f = await dialogFixture();
  await f.command("/secrets");
  const opened = bodyOf(await f.click(findButton(f.posts[0].cardsV2[0].card, /Open variables/), { type: "REQUEST_DIALOG" }));
  const save = findButton(opened, /Save variable/);
  const secret = "dialog-saved-test-fixture-value";
  const formInputs = { variableScope: { stringInputs: { value: ["channel"] } }, variableName: { stringInputs: { value: ["DIALOG_TOKEN"] } },
    variableValue: { stringInputs: { value: [secret] } }, variableHostsMode: { stringInputs: { value: ["preserve"] } }, variableHosts: { stringInputs: { value: [""] } } };
  const answer = await f.click(save, { formInputs });
  assert.equal((await getChannelMeta(f.entry.slug)).env.DIALOG_TOKEN.value, secret);
  const after = JSON.stringify(answer);
  assert.ok(after.includes("DIALOG_TOKEN"));
  assert.ok(!after.includes(secret), "the updated dialog never shows the value");
  assert.equal(inputs(bodyOf(answer)).find(input => input.name === "variableValue").value, "");
});

test("a Workspace add-on gets pushCard answers, and another person or an expired window is refused inside the dialog", async () => {
  const f = await dialogFixture();
  await f.command("/settings");
  const open = findButton(f.posts[0].cardsV2[0].card, /Open settings/);
  const opened = await f.click(open, { type: "REQUEST_DIALOG", addOn: true });
  assert.ok(opened.action.navigations[0].pushCard, "add-on dialogs are pushCard navigations");
  const stranger = { name: "users/stranger", email: "stranger@example.com", type: "HUMAN" };
  const refusedOpen = bodyOf(await f.click(open, { type: "REQUEST_DIALOG", user: stranger }));
  assert.match(JSON.stringify(refusedOpen), /belong to the original requester/);
  const page = widgets(bodyOf(opened)).find(w => w.selectionInput?.name === "settingsPage").selectionInput.onChangeAction;
  const pageButton = { onClick: { action: page } };
  const refusedSubmit = bodyOf(await f.click(pageButton, { user: stranger, formInputs: { settingsPage: { stringInputs: { value: ["mcp"] } } } }));
  assert.match(JSON.stringify(refusedSubmit), /expired or belongs to another requester/);
  const moved = bodyOf(await f.click(pageButton, { formInputs: { settingsPage: { stringInputs: { value: ["mcp"] } } } }));
  assert.match(JSON.stringify(moved), /My connections/, "the private window shows the person's own connections");
  const closed = await f.click(pageButton, { type: "CANCEL_DIALOG" });
  assert.equal(closed.actionResponse.dialogAction.actionStatus.statusCode, "OK");
  const afterClose = bodyOf(await f.click(pageButton, { formInputs: { settingsPage: { stringInputs: { value: ["agent"] } } } }));
  assert.match(JSON.stringify(afterClose), /expired/);
});

test("the reply menu opens Files, Variables, Settings and named files as dialogs over the endpoint, and lists typed commands over Pub/Sub", () => {
  const menu = { conversationId: "spaces/M", sessionKey: "spaces/M/threads/t", authorId: "a@example.com", files: [{ name: "report.md", relative: "out/report.md" }] };
  const http = replyMenuCard({ menu, capabilities: HTTP });
  const byLabel = Object.fromEntries(buttonsOf(http).map(button => [button.text, button.onClick.action.interaction || ""]));
  assert.deepEqual([byLabel["⚙️ Settings"], byLabel["🔑 Variables"], byLabel["📂 Files"], byLabel["📄 report.md"]], ["OPEN_DIALOG", "OPEN_DIALOG", "OPEN_DIALOG", "OPEN_DIALOG"]);
  const pubsub = replyMenuCard({ footer: "stats", menu, capabilities: PUBSUB });
  assert.equal(buttonsOf(pubsub).length, 0);
  assert.match(JSON.stringify(pubsub), /\/files .*\/secrets .*\/settings/);
  assert.match(JSON.stringify(pubsub), /\/sendfile out\/report\.md/);
});

// ── Pub/Sub: every button surface degrades ────────────────────────────────────

test("over Pub/Sub /settings, /secrets and /files answer with typed commands and private browser links, never dead buttons", async () => {
  const f = await dialogFixture({ capabilities: PUBSUB });
  await f.command("/settings");
  const settings = f.posts.at(-1).cardsV2[0].card;
  assert.ok(buttonsOf(settings).every(button => button.onClick.openLink), "only link buttons");
  assert.match(JSON.stringify(settings), /settings auto on\|off/);
  assert.ok(buttonsOf(settings).some(button => /\/conversation-settings\/open\//.test(button.onClick.openLink.url)));
  assert.deepEqual(f.posts.at(-1).privateMessageViewer, { name: f.resource });
  const { root } = await googleChatWorkspaceContext({ channelId: f.channelId, slug: f.entry.slug, ownerId: f.owner }, { connector: f.connector });
  await mkdir(root, { recursive: true });
  await writeFile(`${root}/notes.md`, "hello");
  await f.command("/files");
  assert.deepEqual(f.replies, []);
  const files = f.posts.at(-1).cardsV2[0].card;
  assert.ok(buttonsOf(files).every(button => button.onClick.openLink));
  assert.match(JSON.stringify(files), /\/sendfile &lt;path&gt;/);
  assert.match(JSON.stringify(files), /📄 notes\.md/);
});

test("the connector removes action buttons it cannot receive and drops a card left empty", async () => {
  const posts = [];
  const api = { createMessage: async (space, body) => { posts.push(body); return { messageId: `${space}/messages/1` }; }, patchMessage: async () => {} };
  const connector = createGoogleChatConnector({ auth: {}, capabilities: PUBSUB, api });
  await connector.postCard({ conversationId: "spaces/X", card: chatCard("Started", [chatButtons([chatAction("Check status", "bg.status", "", { id: "j" })])]), text: "Job started" });
  assert.deepEqual(posts[0].cardsV2, [], "a buttons-only card becomes text only");
  assert.equal(posts[0].text, "Job started");
  await connector.postCard({ conversationId: "spaces/X", card: chatCard("Mixed", [chatText("Line"), chatButtons([chatAction("Act", "a.b", "s"), chatLink("Open", "https://example.com/x")])]) });
  assert.deepEqual(buttonsOf(posts[1].cardsV2[0].card).map(button => button.text), ["Open"]);
  const http = createGoogleChatConnector({ auth: {}, capabilities: HTTP, api });
  await http.postCard({ conversationId: "spaces/X", card: chatCard("Mixed", [chatButtons([chatAction("Act", "a.b", "s")])]) });
  assert.equal(buttonsOf(posts[2].cardsV2[0].card)[0].text, "Act");
});

test("over Pub/Sub the queue card is not posted and approvals are decided through private links", async () => {
  const pubsubConnector = { capabilities: PUBSUB, postCard: async () => { throw new Error("must not post"); } };
  const queue = createGoogleChatQueueControls({ connector: pubsubConnector, conversation: {}, log: quietLog });
  assert.equal(await queue.notice({ message: { rawConversationId: "spaces/Q" }, position: 1, queuedEvent: { kind: "chat", eventId: "spaces/Q/messages/1" }, isQueued: () => true }), false);
  const posts = [];
  const manager = capabilities => ({ snapshot: () => ({ connected: true }), getConnector: () => withChatUi({ platform: "googlechat", capabilities, ready: () => true,
    postCard: async () => { posts.push("card"); return { messageId: "spaces/A/messages/c" }; }, post: async () => { posts.push("text"); return { messageId: "spaces/A/messages/t" }; } }) });
  try {
    registerTransport("googlechat", manager(PUBSUB));
    const delivery = approvalDeliveryFor("gchat:spaces/A");
    assert.equal(delivery.supportsPrivateLinks, true);
    await delivery.post({ threadKey: "", id: "ap1", title: "Run tool", target: "x", scopes: ["once"], authorId: "a@example.com" });
    assert.deepEqual(posts, ["text"]);
    assert.equal(delivery.requiresLinks, true);
    registerTransport("googlechat", manager(HTTP));
    const native = approvalDeliveryFor("gchat:spaces/A");
    assert.equal(native.supportsPrivateLinks, false);
    await native.post({ threadKey: "", id: "ap2", title: "Run tool", target: "x", scopes: ["once"], authorId: "a@example.com" });
    assert.deepEqual(posts, ["text", "card"]);
  } finally { unregisterTransport("googlechat"); }
});

// ── long labels ───────────────────────────────────────────────────────────────

test("a button row with a label wider than 48 columns becomes numbered text plus numbered buttons", () => {
  const long = "A very long option label that would be cut by Google Chat at eighty characters, losing the end";
  assert.ok(displayColumns(long) > LONG_LABEL_COLUMNS);
  assert.equal(displayColumns("🤖ab"), 4, "emoji take two columns");
  assert.equal(displayColumns("日本"), 4);
  const card = validateChatCard({ sections: [{ widgets: [chatButtons([chatAction("Short", "a.b", "s"), chatAction(long, "a.c", "s")]), chatButtons([chatAction(`<b>${long}</b>`, "a.d", "s")]), chatButtons([chatAction("Ok", "a.e", "s")])] }] });
  const numbered = numberLongButtonLabels(card);
  const [list1, row1, list2, row2, row3] = numbered.sections[0].widgets;
  assert.equal(list1.textParagraph.text, `1. Short<br>2. ${long}`, "the whole label is listed");
  assert.deepEqual(row1.buttonList.buttons.map(button => button.text), ["1", "2"]);
  assert.equal(list2.textParagraph.text, `3. &lt;b&gt;${long}&lt;/b&gt;`, "numbers run across the card and labels are escaped");
  assert.deepEqual(row2.buttonList.buttons.map(button => button.text), ["3"]);
  assert.equal(row3.buttonList.buttons[0].text, "Ok", "a short row is untouched");
  assert.equal(row1.buttonList.buttons[1].onClick.action.function, "a.c", "the action is unchanged");
  const capped = numberLongButtonLabels({ sections: [{ widgets: [chatButtons([chatAction("x".repeat(40), "a", "s")])] }] });
  assert.equal(capped.sections[0].widgets[0].buttonList.buttons[0].text.length, 40);
  assert.equal(optionListText(["a", "b"]), "a · b");
  assert.equal(optionListText(["a", long]), `1. a\n2. ${long}`);
  assert.equal(stripActionButtons({ sections: [{ widgets: [chatButtons([chatAction("x", "a", "s")])] }] }), null);
  assert.equal(finalizeChatCard(null), null);
});

test("long file names in the reply menu are numbered instead of silently cut", async () => {
  const posts = [];
  const api = { createMessage: async (space, body) => { posts.push(body); return { messageId: `${space}/messages/1` }; } };
  const connector = createGoogleChatConnector({ auth: {}, capabilities: HTTP, api });
  const name = "quarterly-financial-results-and-forecast-for-the-board-meeting-final-v7.xlsx";
  await connector.post({ conversationId: "spaces/L", text: "Done", menu: { conversationId: "spaces/L", sessionKey: "", authorId: "a@example.com", files: [{ name, relative: name }] } });
  const card = posts[0].cardsV2[0].card;
  assert.ok(widgets(card).some(w => w.textParagraph?.text === `1. 📄 ${name}`));
  assert.ok(buttonsOf(card).some(button => button.text === "1" && button.onClick.action.parameters.some(p => p.key === "cgAction" && p.value === "menu.file")));
  await connector.post({ conversationId: "spaces/L", text: "Pick", buttons: [{ text: "Yes" }, { text: name }] });
  assert.match(posts[1].text, /Reply with one of:_\n1\. Yes\n2\. quarterly/);
  assert.ok(menuActionData({ kind: "settings", conversationId: "spaces/L" }).s);
});

// ── the files and model dialogs ───────────────────────────────────────────────

const { getThreadEngine, getThreadModel, getThreadEffort, setThreadModel } = await import("../src/gateway/thread-engine.js");
const { modelsForEngine, effortsForModel } = await import("../src/engines/registry.js");
const textOf = card => JSON.stringify(card);
const stranger = { name: "users/stranger", email: "stranger@example.com", type: "HUMAN" };

test("/files over the HTTP endpoint opens a private file-browser DIALOG: folders, a file and back, nothing posted", async () => {
  const f = await dialogFixture();
  const { root } = await googleChatWorkspaceContext({ channelId: f.channelId, slug: f.entry.slug, ownerId: f.owner }, { connector: f.connector });
  await mkdir(`${root}/docs`, { recursive: true });
  await writeFile(`${root}/docs/notes.md`, "dialog preview body");
  await f.command("/files");
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0].privateMessageViewer, { name: f.resource }, "the launcher is private to its requester");
  const open = findButton(f.posts[0].cardsV2[0].card, /Open files/);
  assert.equal(open.onClick.action.interaction, "OPEN_DIALOG");
  const listing = bodyOf(await f.click(open, { type: "REQUEST_DIALOG" }));
  assert.match(textOf(listing), /Conversation files/);
  const folder = bodyOf(await f.click(findButton(listing, /📁 docs/)));
  const file = findButton(folder, /📄 notes\.md/);
  assert.ok(file, "the folder opens inside the dialog");
  const preview = bodyOf(await f.click(file));
  assert.match(textOf(preview), /dialog preview body/);
  assert.ok(buttonsOf(preview).some(button => button.text === "Download" && button.onClick.openLink?.url), "the download opens in the browser");
  const back = bodyOf(await f.click(findButton(preview, /Back to files/)));
  assert.ok(findButton(back, /📄 notes\.md/), "Back returns to the folder");
  const refused = bodyOf(await f.click(file, { user: stranger }));
  assert.match(textOf(refused), /expired or belongs to another requester/);
  assert.equal(f.posts.length, 1, "navigation never posts into the conversation");
  // /files <folder> opens the window on that folder; the folder is sealed into the button.
  await f.command("/files docs");
  const atDocs = bodyOf(await f.click(findButton(f.posts.at(-1).cardsV2[0].card, /Open files/), { type: "REQUEST_DIALOG" }));
  assert.ok(findButton(atDocs, /📄 notes\.md/));
  // A named file on a reply opens its preview as a dialog too.
  const menu = replyMenuCard({ menu: { conversationId: f.raw, sessionKey: `${f.raw}/threads/t`, authorId: f.owner, files: [{ name: "notes.md", relative: "docs/notes.md" }] }, capabilities: HTTP });
  const direct = bodyOf(await f.click(findButton(menu, /📄 notes\.md/), { type: "REQUEST_DIALOG" }));
  assert.match(textOf(direct), /dialog preview body/);
});

test("/model over the HTTP endpoint walks model → effort → scope inside a DIALOG and saves through the shared policy", async () => {
  const f = await dialogFixture();
  const session = `${f.raw}/threads/t`;
  await f.command("/model");
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0].privateMessageViewer, { name: f.resource });
  const open = findButton(f.posts[0].cardsV2[0].card, /Choose model/);
  assert.equal(open.onClick.action.interaction, "OPEN_DIALOG");
  const step1 = bodyOf(await f.click(open, { type: "REQUEST_DIALOG" }));
  assert.match(textOf(step1), /Step 1 of 3/);
  const model = modelsForEngine("claude").find(item => effortsForModel("claude", item.value).length);
  assert.ok(model, "the claude catalog lists a model with efforts");
  const pick = buttonsOf(step1).find(button => button.onClick.action.parameters.some(p => p.key === "model" && p.value === JSON.stringify(model.value)));
  const step2 = bodyOf(await f.click(pick));
  assert.match(textOf(step2), /Step 2 of 3/);
  const backed = bodyOf(await f.click(findButton(step2, /Back/)));
  assert.match(textOf(backed), /Step 1 of 3/, "Back returns to the model step");
  const again = bodyOf(await f.click(pick));
  const effort = effortsForModel("claude", model.value)[0];
  const step3 = bodyOf(await f.click(buttonsOf(again).find(button => button.text === effort)));
  assert.match(textOf(step3), /Step 3 of 3/);
  assert.equal(await getThreadModel(f.entry.slug, session), "", "nothing is saved before the scope is chosen");
  const done = bodyOf(await f.click(findButton(step3, /Just this thread/)));
  assert.match(textOf(done), /Thread overrides updated/);
  assert.equal(await getThreadEngine(f.entry.slug, session), "claude");
  assert.equal(await getThreadModel(f.entry.slug, session), model.value);
  assert.equal(await getThreadEffort(f.entry.slug, session), effort);
  // Change again → the whole conversation.
  const restart = bodyOf(await f.click(findButton(done, /Change again/)));
  const second = bodyOf(await f.click(buttonsOf(restart).find(button => button.onClick.action.parameters.some(p => p.key === "model" && p.value === JSON.stringify(model.value)))));
  const scope = bodyOf(await f.click(findButton(second, /Inherited default/)));
  const saved = bodyOf(await f.click(findButton(scope, /Whole conversation/)));
  assert.match(textOf(saved), /Channel defaults updated/);
  assert.equal((await getChannelMeta(f.entry.slug)).model, model.value);
  const refused = bodyOf(await f.click(findButton(saved, /Change again/), { user: stranger }));
  assert.match(textOf(refused), /expired or belongs to another requester/);
  assert.equal(f.posts.length, 1, "the walk never posts into the conversation");
});

test("the model dialog refuses a save when the runtime changed after it was shown, and offers the way back", async () => {
  const f = await dialogFixture();
  await f.command("/model");
  const step1 = bodyOf(await f.click(findButton(f.posts[0].cardsV2[0].card, /Choose model/), { type: "REQUEST_DIALOG" }));
  const model = modelsForEngine("claude").find(item => effortsForModel("claude", item.value).length);
  const pick = buttonsOf(step1).find(button => button.onClick.action.parameters.some(p => p.key === "model" && p.value === JSON.stringify(model.value)));
  const step3 = bodyOf(await f.click(findButton(bodyOf(await f.click(pick)), /Inherited default/)));
  await setThreadModel(f.entry.slug, `${f.raw}/threads/t`, model.value);
  const refused = bodyOf(await f.click(findButton(step3, /Just this thread/)));
  assert.match(textOf(refused), /These settings changed/);
  assert.ok(findButton(refused, /Back to models/));
  // A forged model value is refused inside the window.
  const forged = { onClick: { action: { function: "model.pick", parameters: [...pick.onClick.action.parameters.filter(p => p.key !== "model"), { key: "model", value: JSON.stringify("not-a-model") }] } } };
  assert.match(textOf(bodyOf(await f.click(forged))), /Choose a model from the list/);
});

test("over Pub/Sub /model keeps the settings card (no dialog launcher)", async () => {
  const f = await dialogFixture({ capabilities: PUBSUB });
  await f.command("/model");
  const card = f.posts.at(-1).cardsV2[0].card;
  assert.ok(!buttonsOf(card).some(button => button.onClick.action?.interaction === "OPEN_DIALOG"));
  assert.match(textOf(card), /harness\|model\|effort/, "the typed runtime commands stand in for the buttons");
});
