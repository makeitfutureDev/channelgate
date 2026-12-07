// The harness-switch card: when a turn dies on a replay-safe provider failure and Settings says
// "ask", the thread gets a card with buttons instead of a silent switch. Drives the real Slack
// pipeline against the stub CLIs, then clicks the buttons the way Slack would.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

process.env.CG_TRANSIENT_RETRY_DELAY_MS = "40";
delete process.env.CG_TRANSIENT_RETRY_ATTEMPTS;
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { processMessageEvent, stopRunsInChannel } = await import("../src/slack/message-pipeline.js");
const { resetEngineCooldowns } = await import("../src/gateway/run.js");
const { getThreadEngine } = await import("../src/gateway/thread-engine.js");
const { readEvents } = await import("../src/util/logger.js");
const { busyThreadChoices } = await import("../src/slack/busy-thread-choice.js");
const { handleSlackUiAction } = await import("../src/slack/ui-actions.ts");
const { renderUiBlocks } = await import("../src/slack/ui-render.ts");
const { getPendingRunChoice } = await import("../src/gateway/active-runs.js");
const {
  HARNESS_SWITCH_CARD_TITLE, HARNESS_RERUN_REFUSED_TEXT, HARNESS_CHOICE_BUSY_TEXT, harnessSwitchCard, harnessSwitchChoices, harnessSwitchText,
} = await import("../src/platforms/harness-switch-choice.ts");
const {
  ENGINE_RETRY_ACTION,
  ENGINE_SWITCH_ACTION,
  SLACK_HARNESS_RERUN_BUSY,
  createEngineSwitchChoiceStore,
  engineSwitchChoices,
  handleEngineSwitchChoice,
  registerEngineSwitchChoiceActions,
  slackHarnessRerun,
  slackHarnessTransport,
} = await import("../src/slack/engine-switch-choice.js");

const USER = "U_SWITCH_CHOICE";
const CHANNEL = "D_SWITCH_CHOICE";

function fakeSlack() {
  const posted = [];
  const ephemeral = [];
  const updated = [];
  const deleted = [];
  let seq = 0;
  const ok = async () => ({ ok: true });
  const client = {
    posted, ephemeral, updated, deleted,
    chat: {
      postMessage: async (message) => { posted.push(message); return { ok: true, ts: `bot.${++seq}` }; },
      update: async (message) => { updated.push(message); return { ok: true }; },
      delete: async (message) => { deleted.push(message); return { ok: true }; },
      postEphemeral: async (message) => { ephemeral.push(message); return { ok: true }; },
    },
    users: {
      info: async ({ user }) => ({ user: { id: user, real_name: "Switch User" } }),
      list: async () => ({ members: [{ id: USER, real_name: "Switch User" }], response_metadata: {} }),
    },
    conversations: {
      history: async () => ({ messages: [] }),
      replies: async () => ({ messages: [] }),
      info: async ({ channel }) => ({ channel: { id: channel } }),
      members: async () => ({ members: [USER], response_metadata: {} }),
    },
    apiCall: ok,
    chatStream: ({ channel, thread_ts }) => ({
      ts: `stream.${++seq}`,
      append: ok,
      stop: async ({ markdown_text = "" } = {}) => { posted.push({ channel, thread_ts, text: markdown_text }); return { ok: true }; },
    }),
  };
  return client;
}
const SWITCH_ID = "cgui:harness.switch:0";
const RETRY_ID = "cgui:harness.retry:1";
const isCard = (m) => Array.isArray(m.blocks) && m.blocks.some((b) => b.type === "actions");
const cardOf = (client) => client.posted.find(isCard);
const buttonOf = (card, actionId) => card?.blocks.flatMap((b) => b.elements || []).find((b) => String(b.action_id).startsWith(actionId.replace(/:\d+$/, ":")));
const refOf = (button) => JSON.parse(button.value).r;
const event = (ts, thread, text = "CODEX_STUB_TRANSIENT_ALWAYS") => ({ type: "message", channel: CHANNEL, channel_type: "im", user: USER, text, thread_ts: thread, ts });
// A click the way Slack delivers it: one block_actions body, through the one `cgui:` handler.
const click = (button, client, { user = USER, ts = "bot.card", thread = "", processMessage = processMessageEvent, channel = CHANNEL } = {}) => handleSlackUiAction({
  ack: async () => {},
  body: { type: "block_actions", user: { id: user }, channel: { id: channel }, container: { message_ts: ts, thread_ts: thread }, message: { ts, thread_ts: thread }, actions: [button] },
  client,
}, { transport: slackHarnessTransport(processMessage), log: () => {} });
// A card posted before the shared card: its own buttons and store, still answered until it expires.
const legacyClick = (action, client, ts = "bot.card", thread = "") => handleEngineSwitchChoice({
  ack: async () => {},
  body: { user: { id: USER }, channel: { id: CHANNEL }, message: { ts, thread_ts: thread } },
  action,
  client,
}, { processMessage: processMessageEvent });
async function until(predicate, what) {
  for (let count = 0; count < 600; count++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`never reached: ${what}`);
}

let entry;
test.before(async () => {
  await setUser(USER, { name: "Switch User", approved: true, isAdmin: false });
  entry = await upsertChannelEntry(CHANNEL, { name: "switch-choice", type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: CHANNEL, name: entry.name, type: "im", isDM: true, template: "custom", engine: "codex", cleanMode: true, allowNetwork: false });
});

test("Slack draws the shared card: one sentence, the two moves, the waiting record as the only data", () => {
  const ask = { failedEngine: "codex", otherEngine: "claude", kind: "transient", transientRetries: 2, bothFailed: false, fallbackError: "", alsoFailed: [] };
  const drawn = renderUiBlocks(harnessSwitchCard("6f1c2a52-3b5e-4c1d-9e2f-0a1b2c3d4e5f", ask));
  assert.equal(drawn.text, "⚠️ Codex hit a temporary provider error — retried 2× before giving up. Nothing ran for your message. Switch this thread to Claude, or try Codex again?");
  assert.equal(drawn.blocks[0].text.text, HARNESS_SWITCH_CARD_TITLE);
  const buttons = drawn.blocks.at(-1).elements;
  assert.deepEqual(buttons.map((b) => [b.action_id, b.text.text, JSON.parse(b.value), b.style]),
    [[SWITCH_ID, "Switch to Claude", { r: "6f1c2a52-3b5e-4c1d-9e2f-0a1b2c3d4e5f" }, "primary"], [RETRY_ID, "Try Codex again", { r: "6f1c2a52-3b5e-4c1d-9e2f-0a1b2c3d4e5f" }, undefined]]);
  assert.match(harnessSwitchText({ ...ask, kind: "usage_limit", failedEngine: "claude", otherEngine: "codex" }), /^⚠️ Claude hit its usage limit\. Nothing ran/);
  assert.match(harnessSwitchText({ ...ask, kind: "authentication" }), /Codex could not authenticate/);
  const both = { ...ask, bothFailed: true, fallbackError: "Claude provider is temporarily unavailable: API Error: 529" };
  assert.match(harnessSwitchText(both), /and Claude could not answer either \(Claude provider is temporarily unavailable: API Error: 529\)\. Nothing ran for your message\. Try again on either harness\?/);
  assert.deepEqual(renderUiBlocks(harnessSwitchCard("6f1c2a52-3b5e-4c1d-9e2f-0a1b2c3d4e5f", both)).blocks.at(-1).elements.map((b) => b.text.text), ["Try Codex again", "Try Claude again"]);
});

test("the legacy store shares the table with the busy-thread card but never sees its rows", () => {
  const store = createEngineSwitchChoiceStore();
  const ev = event("4000.001", "4000.001", "x");
  const mine = store.create({ event: ev, options: {}, ask: { failedEngine: "codex", otherEngine: "claude", kind: "transient" } });
  const theirs = busyThreadChoices.create({ event: { ...ev, ts: "4000.002" }, options: {} });
  assert.ok(store.take(theirs, USER, CHANNEL).ok === false, "a busy-thread row is not a harness choice");
  assert.equal(busyThreadChoices.take(mine, USER, CHANNEL).ok, false, "and vice versa");
  assert.equal(store.take(mine, "U_SOMEONE_ELSE", CHANNEL).reason, "owner");
  assert.equal(store.take(mine, USER, CHANNEL).ok, true);
  assert.equal(store.take(mine, USER, CHANNEL).reason, "claimed", "single-shot");
  store.discard(mine);
  busyThreadChoices.discard(theirs);
  assert.equal(store.take(mine, USER, CHANNEL).reason, "expired");
});

test("ask mode: the exhausted failure posts the card; Switch re-runs the message on the other harness and pins the thread", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineFallbackMode: "ask", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const client = fakeSlack();
  const thread = "4000.100";

  await processMessageEvent(event(thread, thread), client, { botUserId: "U_BOT", teamId: "T_SWITCH" });
  const card = cardOf(client);
  assert.ok(card, `expected the harness-switch card, got ${JSON.stringify(client.posted.map((m) => m.text))}`);
  assert.match(card.text, /Codex hit a temporary provider error — retried 2× before giving up\. Nothing ran for your message\. Switch this thread to Claude, or try Codex again\?/);
  assert.equal(card.thread_ts, thread, "the card lands in the thread the person wrote in");
  assert.ok(!client.posted.some((m) => /Something went wrong/.test(String(m.text || ""))), "the card replaces the bare error line");
  const asked = readEvents({ limit: 50 }).find((e) => e.event === "run_ask_switch" && e.slug === entry.slug);
  assert.ok(asked && asked.to === "claude" && asked.kind === "transient" && asked.transientRetries === 2);
  const record = harnessSwitchChoices.get(refOf(buttonOf(card, SWITCH_ID)));
  assert.equal(record.kind, "harness_switch", "one store for every chat system");
  assert.deepEqual([record.platform, record.channelId, record.threadKey, record.authorId], ["slack", CHANNEL, thread, USER]);
  assert.equal(record.replay.event.ts, thread, "the record keeps the original event to replay");

  await click(buttonOf(card, SWITCH_ID), client, { thread });
  const settled = client.updated.at(-1);
  assert.equal(settled.ts, "bot.card");
  assert.match(settled.text, /Switching this thread to Claude/, "the card says what the click did");
  assert.ok(!settled.blocks.some((b) => b.type === "actions"), "and keeps no buttons");
  await until(() => client.posted.some((m) => /Stub engine reply/.test(String(m.text || ""))), "Claude's answer to the original message");
  assert.equal(await getThreadEngine(entry.slug, thread), "claude", "Switch pins the thread to the chosen harness");
  assert.equal(harnessSwitchChoices.get(record.id), null, "the choice is spent");
  const switched = readEvents({ limit: 50 }).find((e) => e.event === "run_choice_switch" && e.choiceId === record.id);
  assert.ok(switched && switched.platform === "slack" && switched.choice === "switch" && switched.engine === "claude" && switched.admin === false);
});

test("Try again re-runs where it failed; a second failure asks again; a stranger's click is refused", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineFallbackMode: "ask", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const client = fakeSlack();
  const thread = "4000.200";

  await processMessageEvent(event(thread, thread), client, { botUserId: "U_BOT", teamId: "T_SWITCH" });
  const first = cardOf(client);
  assert.ok(first);

  await click(buttonOf(first, RETRY_ID), client, { user: "U_STRANGER", thread });
  assert.match(client.ephemeral.at(-1)?.text || "", /belongs to the person who sent that message/);
  assert.equal(client.ephemeral.at(-1)?.user, "U_STRANGER", "a refusal goes only to the clicker");
  assert.equal(client.updated.length, 0, "and never edits the shared card");
  assert.ok(harnessSwitchChoices.get(refOf(buttonOf(first, RETRY_ID))), "the choice still waits");

  await click(buttonOf(first, RETRY_ID), client, { thread });
  assert.match(client.updated.at(-1).text, /Trying Codex again/);
  await until(() => client.posted.filter(isCard).length === 2, "the retry to fail the same way and ask again");
  assert.equal(await getThreadEngine(entry.slug, thread), "", "Try again does not pin the thread");
  assert.equal(harnessSwitchChoices.get(refOf(buttonOf(first, RETRY_ID))), null, "the first card's choice was consumed");
  await click(buttonOf(first, RETRY_ID), client, { thread });
  assert.match(client.updated.at(-1).text, /already been used, stopped, or expired/);
});

test("a stop discards a pending card with its own wording", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineFallbackMode: "ask", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const client = fakeSlack();
  const thread = "4000.300";
  await processMessageEvent(event(thread, thread), client, { botUserId: "U_BOT", teamId: "T_SWITCH" });
  const card = cardOf(client);
  assert.ok(card);

  const stopped = await stopRunsInChannel(client, CHANNEL, entry.slug, USER, thread);
  assert.equal(stopped, 1);
  assert.ok(client.posted.some((m) => /Discarded 1 pending harness-switch prompt\./.test(String(m.text || ""))));
  assert.equal(harnessSwitchChoices.get(refOf(buttonOf(card, SWITCH_ID))), null);
  await click(buttonOf(card, SWITCH_ID), client, { thread });
  assert.match(client.updated.at(-1).text, /already been used, stopped, or expired/, "a stopped card runs nothing");
});

test("auto mode never posts the card: the turn is answered by the other harness", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const client = fakeSlack();
  const thread = "4000.400";
  await processMessageEvent(event(thread, thread), client, { botUserId: "U_BOT", teamId: "T_SWITCH" });
  assert.equal(cardOf(client), undefined);
  assert.ok(client.posted.some((m) => /retried 2× before giving up — using Claude/.test(String(m.text || "")) || /Stub engine reply/.test(String(m.text || ""))), JSON.stringify(client.posted.map((m) => m.text)));
});

test("a card posted before the upgrade keeps working until it expires", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineFallbackMode: "ask", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const client = fakeSlack();
  const thread = "4000.500";
  // What 0.7.2 stored and posted: a record of kind engine_switch and buttons naming it as their value.
  const id = engineSwitchChoices.create({ event: event(thread, thread), options: { botUserId: "U_BOT", teamId: "T_SWITCH" },
    ask: { failedEngine: "codex", otherEngine: "claude", kind: "transient", transientRetries: 2 } });
  const outcome = await legacyClick({ action_id: ENGINE_SWITCH_ACTION, value: id }, client, "bot.old", thread);
  assert.deepEqual([outcome.ok, outcome.engine, outcome.accepted], [true, "claude", true]);
  assert.ok(client.posted.some((m) => /Stub engine reply/.test(String(m.text || ""))));
  assert.equal(await getThreadEngine(entry.slug, thread), "claude");
  assert.equal(engineSwitchChoices.take(id, USER, CHANNEL).reason, "expired", "single-shot as before");
});

test("Slack still registers both legacy harness-switch actions", () => {
  const registered = [];
  registerEngineSwitchChoiceActions({ action: (id, handler) => registered.push({ id, handler }) }, async () => {});
  assert.deepEqual(registered.map(({ id }) => id), [ENGINE_SWITCH_ACTION, ENGINE_RETRY_ACTION]);
});

test("the replay answers only once the pipeline accepted the message, and one click at a time", async () => {
  const pending = new Set();
  const replay = { event: event("4000.600", "4000.600", "hello"), options: { botUserId: "U_BOT" } };
  const id = harnessSwitchChoices.create({ platform: "slack", message: { conversationId: CHANNEL, userId: USER }, sessionKey: "4000.600",
    ask: { failedEngine: "codex", otherEngine: "claude", kind: "transient", transientRetries: 0, bothFailed: false, fallbackError: "", alsoFailed: [] }, replay });
  let release;
  const seen = [];
  const processMessage = async (receivedEvent, _client, options) => {
    seen.push({ event: receivedEvent, options });
    assert.equal(options.onEngineChoiceAccepted({ runId: `run-${id}`, rec: { channelId: CHANNEL, threadKey: "4000.600", text: "hello" } }), true);
    await new Promise((resolve) => { release = resolve; });
  };
  const rerun = slackHarnessRerun({ processMessage, client: {}, pending });
  const answer = await rerun({ choiceId: id, replay, choice: { engine: "claude", switch: true } });
  assert.deepEqual(answer, { accepted: true }, "accepted before the turn finishes");
  assert.equal(getPendingRunChoice(id), null, "the waiting record became the turn's own row in one step");
  assert.deepEqual(seen[0].event, replay.event);
  assert.deepEqual([seen[0].options.botUserId, seen[0].options.engineChoice, seen[0].options.engineChoiceSwitch, seen[0].options.engineChoiceId], ["U_BOT", "claude", true, id]);
  assert.throws(() => rerun({ choiceId: id, replay, choice: { engine: "claude", switch: true } }), new RegExp(SLACK_HARNESS_RERUN_BUSY));
  release();
  await until(() => !pending.has(id), "the turn to end");
  // A pipeline that answered without running the message (a refused pick) accepted nothing.
  const refused = slackHarnessRerun({ processMessage: async () => {}, client: {}, pending });
  assert.deepEqual(await refused({ choiceId: "other", replay, choice: { engine: "claude", switch: true } }), { accepted: false });
  const broken = slackHarnessRerun({ processMessage: async () => { throw new Error("pipeline down"); }, client: {}, pending });
  await assert.rejects(broken({ choiceId: "another", replay, choice: { engine: "claude", switch: true } }), /pipeline down/);
  assert.throws(() => refused({ choiceId: "x", replay: {}, choice: { engine: "claude", switch: true } }), /cannot be run again/);
});

test("a click while the same choice is being handled keeps the card for another try", async () => {
  const ask = { failedEngine: "codex", otherEngine: "claude", kind: "transient", transientRetries: 0, bothFailed: false, fallbackError: "", alsoFailed: [] };
  const replay = { event: event("4000.650", "4000.650", "hello"), options: {} };
  const id = harnessSwitchChoices.create({ platform: "slack", message: { conversationId: CHANNEL, userId: USER }, sessionKey: "4000.650", ask, replay });
  const button = renderUiBlocks(harnessSwitchCard(id, ask)).blocks.at(-1).elements[0];
  let release;
  const processMessage = () => new Promise((resolve) => { release = resolve; });
  const client = fakeSlack();
  const first = click(button, client, { processMessage, thread: "4000.650" });
  await until(() => typeof release === "function", "the first click to reach the pipeline");
  await click(button, client, { processMessage, thread: "4000.650" });
  assert.equal(client.ephemeral.at(-1).text, HARNESS_CHOICE_BUSY_TEXT, "the second clicker is told the first click is being handled");
  assert.ok(harnessSwitchChoices.get(id), "nothing was consumed by the second click");
  release();
  await first;
  harnessSwitchChoices.discard(id);
});

test("both-engine failure card unwraps provider JSON into a sentence", () => {
  const text = harnessSwitchText({ failedEngine: "claude", otherEngine: "codex", kind: "", transientRetries: 0, bothFailed: true, alsoFailed: [],
    fallbackError: 'API rejected: {"error":{"message":"Please try again later","code":"overloaded"}}' });
  assert.match(text, /Please try again later/);
  assert.doesNotMatch(text, /\{|"error"|overloaded/);
});

test("both-engine failure card extracts a long provider error before limiting its length", async (t) => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const canary = "fixture-fallback-canary";
  const previous = process.env.CODEX_API_KEY;
  process.env.CODEX_API_KEY = canary;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_API_KEY;
    else process.env.CODEX_API_KEY = previous;
  });
  const reason = `The provider is unavailable. ${canary}. ` + "Please try again later. ".repeat(14);
  const body = JSON.stringify({ error: { message: reason, code: "fixture_overloaded" } }).replace(canary, "\\u0066ixture-fallback-canary");
  const eventLine = JSON.stringify({ type: "assistant", error: "overloaded_error", message: { role: "assistant", content: [{ type: "text", text: body }] } });
  const spawn = runtime.spawn.bind(runtime);
  t.mock.method(runtime, "spawn", (target, spec) => {
    if (path.basename(spec.cmd) !== "claude") return spawn(target, spec);
    return spawn(target, { ...spec, cmd: process.execPath, args: ["-e", "console.log(process.argv[1]); process.exitCode = 1", eventLine] });
  });

  const warnings = [];
  t.mock.method(console, "warn", (...lines) => warnings.push(lines.join(" ")));
  const client = fakeSlack();
  await processMessageEvent(event("4000.700", "4000.700"), client, { botUserId: "U_BOT", teamId: "T_SWITCH" });
  const card = cardOf(client);
  assert.ok(card);
  assert.match(card.text, /Claude could not answer either.*The provider is unavailable/);
  assert.doesNotMatch(card.text, /[{}]|"message"|fixture_overloaded/);
  assert.match(card.text, /\[REDACTED\]/);
  assert.ok(!card.text.includes(canary));
  const diagnostics = [...warnings, ...readEvents({ limit: 30 }).filter(row => row.threadKey === "4000.700").map(row => row.error || "")].join("\n");
  assert.match(diagnostics, /\[REDACTED\]/);
  assert.doesNotMatch(diagnostics, /fixture-fallback-canary|ixture-fallback-canary|"error":/);
  assert.equal(card.blocks[1].text.text, card.text, "the sentence is shown as plain text under the title");
  const id = refOf(buttonOf(card, RETRY_ID));
  const record = harnessSwitchChoices.get(id);
  try {
    assert.ok(record);
    assert.ok(record.ask.fallbackError.length <= 300);
    assert.doesNotMatch(record.ask.fallbackError, /[{}]/);
  } finally {
    harnessSwitchChoices.discard(id);
  }
});

// Who may answer another person's card on Slack, as before the shared card: a current admin who is
// a live member of the conversation and admitted by its access policy. Their click resolves the
// choice; the original message and its author are what runs.
test("an admin may answer another person's card only as a live member the conversation admits", async () => {
  const OWNER = "U_SWITCH_OWNER", ADMIN = "U_SWITCH_ADMIN", MEMBER = "U_SWITCH_MEMBER", ROOM = "C_SWITCH_ADMIN";
  await setUser(OWNER, { approved: true, isAdmin: false });
  await setUser(MEMBER, { approved: true, isAdmin: false });
  const room = await upsertChannelEntry(ROOM, { name: "switch-admin", type: "channel", isDM: false });
  const ask = { failedEngine: "claude", otherEngine: "codex", kind: "transient", transientRetries: 0, bothFailed: false, fallbackError: "", alsoFailed: [] };
  for (const mode of ["admin", "nonadmin", "departed", "wrong-channel", "denied", "lookup-failed", "demoted"]) {
    await setUser(ADMIN, { approved: true, isAdmin: true });
    await saveChannelMeta(room.slug, { channelId: ROOM, name: room.name, type: "channel", isDM: false, platform: "slack", ...(mode === "denied" ? { access: "none" } : {}) });
    const original = { type: "message", user: OWNER, channel: ROOM, channel_type: "channel", thread_ts: `5000.${mode.length}`, ts: `5000.${mode.length}`, text: "Private pending message" };
    const replay = { event: original, options: { botUserId: "U_BOT", bypassMention: true } };
    const id = harnessSwitchChoices.create({ platform: "slack", message: { conversationId: ROOM, userId: OWNER }, sessionKey: original.ts, ask, replay });
    const button = renderUiBlocks(harnessSwitchCard(id, ask)).blocks.at(-1).elements[0];
    const runs = [];
    const processMessage = async (receivedEvent, _client, options) => {
      runs.push({ event: receivedEvent, options });
      options.onEngineChoiceAccepted({ runId: `run-${id}`, rec: { channelId: ROOM, threadKey: original.ts, authorId: OWNER, text: original.text } });
    };
    const client = fakeSlack();
    let members = [OWNER, ADMIN, MEMBER];
    if (mode === "departed") members = [OWNER, MEMBER];
    client.conversations.members = async () => {
      if (mode === "lookup-failed") throw new Error("membership unavailable");
      if (mode === "demoted") await setUser(ADMIN, { isAdmin: false });
      return { members, response_metadata: {} };
    };
    const user = mode === "nonadmin" ? MEMBER : ADMIN;
    await click(button, client, { user, processMessage, channel: mode === "wrong-channel" ? "CWRONG" : ROOM, thread: original.ts });
    if (mode === "admin") {
      assert.equal(runs.length, 1);
      assert.deepEqual(runs[0].event, original, "the original request runs, as its author");
      assert.equal(runs[0].options.responderId, undefined);
      assert.match(client.updated.at(-1).text, /Switching this thread to Codex/);
      const row = readEvents({ limit: 50 }).find((e) => e.event === "run_choice_switch" && e.choiceId === id);
      assert.ok(row && row.author === ADMIN && row.requesterId === OWNER, "the admin's answer is audited with the requester");
      assert.equal(JSON.stringify(row).includes(original.text), false);
      continue;
    }
    assert.equal(runs.length, 0, mode);
    assert.equal(client.updated.length, 0, `${mode}: the shared card is left for whoever may answer`);
    const said = client.ephemeral.at(-1)?.text || "";
    assert.match(said, mode === "nonadmin" ? /belongs to the person who sent that message/ : mode === "wrong-channel" ? /different conversation/ : /Only a current organization admin with access/, mode);
    assert.ok(harnessSwitchChoices.get(id), `${mode}: the owner can still answer the card`);
    harnessSwitchChoices.discard(id);
  }
});
