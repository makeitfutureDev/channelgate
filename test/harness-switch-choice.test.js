// "Ask before switching harness" on Teams and Google Chat: the shared decision and card
// (src/platforms/harness-switch-choice.ts), the turn that asks instead of failing over, and the two
// surfaces' renderings of the card (Slack's is driven in engine-switch-choice.test.js). The engine is a fake that fails the way run.js hands a switch back
// (`details.askFallback`); every chat write is a recording fake, and `fakeTransport` stands in for
// a transport's durable intake (the real ones are driven in harness-switch-transport.test.js).
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { makeInbound } = await import("../src/platforms/inbound.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { setUser, getChannelEntry } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getThreadEngine, setThreadModel, getThreadModel } = await import("../src/gateway/thread-engine.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { createTeamsHarnessSwitchControls } = await import("../src/platforms/msteams/harness-switch-controls.ts");
const { createGoogleChatHarnessSwitchControls } = await import("../src/platforms/googlechat/harness-switch-controls.ts");
const {
  HARNESS_SWITCH_ACTION, HARNESS_RETRY_ACTION, HARNESS_CHOICE_GONE_TEXT, HARNESS_RERUN_REFUSED_TEXT, HARNESS_SWITCH_CARD_TITLE, harnessSwitchChoices, createHarnessSwitchChoices,
  harnessSwitchAsk, harnessSwitchText, harnessSwitchButtons, harnessSwitchCard, answerHarnessSwitchChoice,
} = await import("../src/platforms/harness-switch-choice.ts");

const log = { error() {}, warn() {}, info() {}, log() {} };
await setUser("hs-ana", { name: "Ana", approved: true });
await setUser("hs-bob", { name: "Bob", approved: true });
await setUser("hs-root", { name: "Root", approved: true, isAdmin: true });
await setUser("ana@hs.example", { name: "Ana", approved: true });
test.afterEach(() => saveSettings({ engineFallbackMode: "auto" }));

async function until(predicate, what) {
  for (let count = 0; count < 400; count++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`never reached: ${what}`);
}

// A transport, as far as the card is concerned: every message it delivers carries a JSON `replay`
// naming it, and `rerunTurn` accepts an answered choice once and delivers that message again.
function fakeTransport(connector, ingest) {
  const delivered = new Map(), accepted = new Set();
  connector.rerunTurn = ({ choiceId, replay, choice }) => {
    if (accepted.has(choiceId)) return { duplicate: true };
    accepted.add(choiceId);
    const message = delivered.get(replay.id);
    void ingest(message, { replay, harnessChoice: choice });
    return { accepted: true };
  };
  return (message, options = {}) => {
    const replay = JSON.parse(JSON.stringify({ id: message.messageId }));
    delivered.set(replay.id, message);
    return ingest(message, { replay, ...options });
  };
}

// What run.js throws when the caller's policy is "ask" and the other harness could answer.
const limitError = () => Object.assign(new Error("Claude usage limit reached"), {
  details: { engine: "claude", providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, askFallback: { to: "codex", kind: "usage_limit" } },
});
// Fails like that while the turn is told to ask and the thread is not on Codex yet.
function limitedClaude() {
  const seen = [];
  let limited = true;
  return { seen, heal() { limited = false; }, run: async args => {
    seen.push(args);
    if (limited && args.fallbackPolicy === "ask" && await getThreadEngine(args.slug, args.threadKey) !== "codex") throw limitError();
    return { content: `answer to ${args.text}`, engine: "claude" };
  } };
}

function teams({ mode = "ask" } = {}) {
  saveSettings({ engineFallbackMode: mode });
  const conversation = `19:hs${randomUUID().replace(/-/g, "")}@thread.tacv2`;
  const posted = [], cards = [], updated = [], edited = [], removed = [];
  const connector = { platform: "msteams",
    async post(payload) { posted.push(payload); return { messageId: `m${posted.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { cards.push(payload); return { messageId: `c${cards.length}`, conversationId: payload.conversationId }; },
    async updateCard(payload) { updated.push(payload); },
    async edit(payload) { edited.push(payload); },
    async remove(payload) { removed.push(payload); },
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
  const engine = limitedClaude();
  const harnessSwitch = createTeamsHarnessSwitchControls({ connector, log });
  // The fake engine reads the thread's pin the way the orchestrator would.
  const run = async args => engine.run({ ...args, slug: (await getChannelEntry(args.channelId)).slug });
  const ingest = fakeTransport(connector, createIngest({ connector, run, log, harnessSwitch, queueMemoryReview: () => {} }));
  const message = (over = {}) => makeInbound({ platform: "msteams", conversationId: conversation, conversationName: "Harness tests", kind: "channel",
    threadKey: "1700000000001", messageId: randomUUID(), userId: "hs-ana", userName: "Ana", text: "summarise the plan", mentionsBot: true, ...over });
  const click = (button, actorId = "hs-ana", conversationId = `teams:${conversation}`) => {
    let answer = null;
    return harnessSwitch.onAction({ action: button.verb, data: { r: button.data.r }, actorId, conversationId,
      nativeConversationId: conversation, responseMessageId: "c1" }, { respond: card => { answer = card; return card; } }).then(() => answer);
  };
  return { conversation, connector, posted, cards, updated, edited, removed, engine, ingest, message, click, harnessSwitch };
}
const textOf = card => card.body.map(block => block.text).join("\n");

test("one card for every chat system: the sentence, the two moves, the waiting record as its only data", () => {
  const ask = harnessSwitchAsk(limitError());
  assert.deepEqual(ask, { failedEngine: "claude", otherEngine: "codex", kind: "usage_limit", transientRetries: 0, bothFailed: false, fallbackError: "", alsoFailed: [] });
  assert.equal(harnessSwitchText(ask), "⚠️ Claude hit its usage limit. Nothing ran for your message. Switch this thread to Codex, or try Claude again?");
  assert.deepEqual(harnessSwitchButtons(ask).map(item => item.action), [HARNESS_SWITCH_ACTION, HARNESS_RETRY_ACTION]);
  const id = randomUUID();
  const card = harnessSwitchCard(id, ask);
  assert.deepEqual([card.ref, card.title, card.text, card.body], [id, HARNESS_SWITCH_CARD_TITLE, harnessSwitchText(ask), []]);
  assert.deepEqual(card.actions.map(item => [item.kind, item.action, item.label, item.style, item.submitsInputs]),
    [["action", HARNESS_SWITCH_ACTION, "Switch to Codex", "primary", false], ["action", HARNESS_RETRY_ACTION, "Try Claude again", undefined, false]]);
  const both = { ...ask, kind: "", transientRetries: 3, bothFailed: true, fallbackError: "upstream 529", alsoFailed: ["codex"] };
  assert.equal(harnessSwitchText(both), "⚠️ Claude hit a temporary provider error — retried 3× before giving up, and Codex could not answer either (upstream 529). Nothing ran for your message. Try again on either harness?");
  assert.deepEqual(harnessSwitchButtons(both).map(item => item.action), [HARNESS_RETRY_ACTION, HARNESS_SWITCH_ACTION]);
  assert.deepEqual(harnessSwitchCard(id, both).actions.map(item => item.label), ["Try Claude again", "Try Codex again"]);
  const others = { ...ask, alsoFailed: ["claude", "codex"] };
  assert.match(harnessSwitchText(others), /Claude hit its usage limit\. Nothing ran/, "the license that failed first and the other harness are not listed twice");
  assert.equal(harnessSwitchAsk(new Error("plain failure")), null);
  assert.equal(harnessSwitchAsk(Object.assign(new Error("pinned"), { details: { engine: "claude", runtimePinned: true } })), null);
});

test("with the setting on ask, a Teams turn posts the choice and runs nothing more", async () => {
  const h = teams();
  const result = await h.ingest(h.message());
  assert.deepEqual(result, { skipped: "harness-switch-ask" });
  assert.equal(h.engine.seen.length, 1);
  assert.equal(h.engine.seen[0].fallbackPolicy, "ask", "the run is told to hand the switch back");
  assert.equal(h.cards.length, 1);
  assert.match(h.cards[0].text, /Claude hit its usage limit\. Nothing ran for your message\. Switch this thread to Codex, or try Claude again\?/);
  assert.equal(h.cards[0].threadKey, "1700000000001", "the card lands in the thread the person wrote in");
  assert.deepEqual(h.cards[0].card.actions.map(action => action.title), ["Switch to Codex", "Try Claude again"]);
  assert.equal(h.cards[0].card.body[0].text, HARNESS_SWITCH_CARD_TITLE, "the shared card, drawn by Teams' renderer");
  assert.deepEqual(Object.keys(h.cards[0].card.actions[0].data).sort(), ["cgAction", "r"], "the card names the waiting record only");
  assert.equal(h.removed.length, 1, "the working line does not sit beside the card");
  assert.ok(!h.edited.some(payload => /usage limit/.test(payload.text || "")), "no bare error line");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.engine.seen.length, 1, "nothing runs until someone clicks");
});

test("Switch runs the waiting message on the other harness and keeps the thread there", async () => {
  const h = teams();
  await h.ingest(h.message());
  const entry = await getChannelEntry(`teams:${h.conversation}`);
  await setThreadModel(entry.slug, "1700000000001", "claude-opus-4-6");
  const answer = await h.click(h.cards[0].card.actions[0]);
  assert.match(textOf(answer), /Switching this thread to Codex/);
  assert.match(h.updated[0].text, /Switching this thread to Codex/, "the shared card loses its buttons");
  assert.equal(h.updated[0].card.actions, undefined);
  await until(() => h.engine.seen.length === 2 && h.edited.some(payload => /answer to summarise the plan/.test(payload.text || "")), "the re-run's answer");
  assert.equal(h.engine.seen[1].authorId, "hs-ana");
  assert.equal(h.engine.seen[1].text, "summarise the plan");
  assert.equal(await getThreadEngine(entry.slug, "1700000000001"), "codex", "the same pin a typed directive sets");
  assert.equal(await getThreadModel(entry.slug, "1700000000001") || "", "", "a model of the harness it left does not follow");
  // Single shot: the record is gone.
  assert.match(textOf(await h.click(h.cards[0].card.actions[0])), /already been used, stopped, or expired/);
  assert.equal(h.engine.seen.length, 2);
});

test("Try again re-runs the message where it failed and pins nothing", async () => {
  const h = teams();
  await h.ingest(h.message());
  const entry = await getChannelEntry(`teams:${h.conversation}`);
  h.engine.heal();
  const answer = await h.click(h.cards[0].card.actions[1]);
  assert.match(textOf(answer), /Trying Claude again/);
  await until(() => h.engine.seen.length === 2 && h.edited.some(payload => /answer to summarise the plan/.test(payload.text || "")), "the re-run's answer");
  assert.equal(h.engine.seen[1].fallbackPolicy, "ask", "a second failure would ask again");
  assert.equal(await getThreadEngine(entry.slug, "1700000000001") || "", "");
});

test("a re-run is never read as a command or a directive again", async () => {
  const h = teams();
  let commands = 0;
  const seen = [];
  const ingest = createIngest({ connector: h.connector, log, harnessSwitch: h.harnessSwitch, queueMemoryReview: () => {},
    run: async args => { seen.push(args); return { content: "done", engine: "claude" }; },
    onCommand: async () => { commands += 1; return true; } });
  await ingest(h.message({ text: "codex status" }), { harnessChoice: { engine: "claude", switch: false } });
  assert.equal(commands, 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].text, "codex status", "the stored text runs as it is");
  assert.equal(await getThreadEngine((await getChannelEntry(`teams:${h.conversation}`)).slug, "1700000000001") || "", "");
});

test("only the sender, or an admin the conversation admits, may answer", async () => {
  const h = teams();
  await h.ingest(h.message());
  const before = harnessSwitchChoices.size();
  const refused = await h.click(h.cards[0].card.actions[0], "hs-bob");
  assert.match(textOf(refused), /belongs to the person who sent that message/);
  const elsewhere = await h.click(h.cards[0].card.actions[0], "hs-ana", "teams:19:other@thread.tacv2");
  assert.match(textOf(elsewhere), /different conversation/);
  assert.equal(h.updated.length, 0, "a refusal never edits the shared card");
  assert.equal(harnessSwitchChoices.size(), before, "the choice is still waiting");
  assert.equal(h.engine.seen.length, 1);
  h.engine.heal();
  assert.match(textOf(await h.click(h.cards[0].card.actions[1], "hs-root")), /Trying Claude again/);
  await until(() => h.engine.seen.length === 2, "the admin-resolved re-run");
  assert.equal(h.engine.seen[1].authorId, "hs-ana", "an admin's click never becomes the turn's author");
});

test("where the chat system can tell membership, an admin must be a member to answer another person's choice", async () => {
  const h = teams();
  await h.ingest(h.message());
  const id = h.cards[0].card.actions[0].data.r;
  const conversationId = `teams:${h.conversation}`;
  const answer = (isMember, accept = () => assert.fail("nothing may run")) => answerHarnessSwitchChoice({ action: HARNESS_SWITCH_ACTION, data: { h: id },
    conversationId, actorId: "hs-root", platform: "msteams", isMember, accept });
  const asked = [];
  const outsider = await answer(async (conversation, user) => { asked.push([conversation, user]); return false; });
  assert.deepEqual(outsider, { text: "Only a current organization admin with access to this conversation can answer another person's choice.", final: false, denied: true });
  assert.deepEqual(asked, [[conversationId, "hs-root"]]);
  assert.equal((await answer(async () => { throw new Error("lookup failed"); })).denied, true, "a failed lookup admits no one");
  // The sender is never asked about membership.
  let senderAsked = false;
  const own = await answerHarnessSwitchChoice({ action: HARNESS_RETRY_ACTION, data: { h: id }, conversationId, actorId: "hs-ana", platform: "msteams",
    isMember: async () => { senderAsked = true; return false; }, accept: () => ({ accepted: true }) });
  assert.equal(senderAsked, false);
  assert.match(own.text, /Trying Claude again/);
});

test("a forged or foreign choice id answers that the choice is gone", async () => {
  for (const h of ["", "not-an-id", randomUUID(), null]) {
    const result = await answerHarnessSwitchChoice({ action: HARNESS_SWITCH_ACTION, data: { h }, conversationId: "teams:x", actorId: "hs-ana", platform: "msteams", accept: () => assert.fail("nothing to accept") });
    assert.deepEqual(result, { text: HARNESS_CHOICE_GONE_TEXT, final: true });
  }
  await assert.rejects(answerHarnessSwitchChoice({ action: "queue.steer", data: {}, conversationId: "teams:x", actorId: "hs-ana", platform: "msteams" }), /Invalid harness choice/);
});

test("a waiting choice expires, and belongs to the chat system that asked", async () => {
  let at = 1_000_000;
  const choices = createHarnessSwitchChoices({ ttlMs: 1000, now: () => at });
  const ask = harnessSwitchAsk(limitError());
  const message = { conversationId: "teams:19:exp@thread.tacv2", userId: "hs-ana" };
  const accept = () => assert.fail("nothing may be accepted");
  const id = choices.create({ platform: "msteams", message, sessionKey: "t", ask, replay: { id: "m" } });
  assert.equal(choices.get(id).expiresAt, at + 1000, "Activity reads when the card stops waiting");
  const other = await answerHarnessSwitchChoice({ action: HARNESS_RETRY_ACTION, data: { h: id }, conversationId: message.conversationId, actorId: "hs-ana", platform: "googlechat", choices, accept });
  assert.equal(other.text, HARNESS_CHOICE_GONE_TEXT);
  assert.ok(choices.get(id), "another chat system's click does not consume it");
  at += 1001;
  const late = await answerHarnessSwitchChoice({ action: HARNESS_RETRY_ACTION, data: { h: id }, conversationId: message.conversationId, actorId: "hs-ana", platform: "msteams", choices, accept });
  assert.deepEqual(late, { text: HARNESS_CHOICE_GONE_TEXT, final: true });
  assert.equal(choices.get(id), null);
});

test("with the setting on auto, a Teams turn is unchanged: no policy, no card, the failure is shown", async () => {
  const h = teams({ mode: "auto" });
  const ingest = createIngest({ connector: h.connector, log, harnessSwitch: h.harnessSwitch, queueMemoryReview: () => {},
    run: async args => { h.engine.seen.push(args); throw limitError(); } });
  const result = await ingest(h.message(), { replay: { id: "x" } });
  assert.ok(result.error);
  assert.equal(Object.hasOwn(h.engine.seen[0], "fallbackPolicy"), false, "automatic failover stays the run's own decision");
  assert.equal(h.cards.length, 0);
  assert.ok(h.edited.some(payload => /Claude usage limit reached/.test(payload.text || "")));
});

test("a pinned thread's failure carries no choice, so it is shown as it always was", async () => {
  const h = teams();
  const pinned = Object.assign(new Error("Claude usage limit reached"), { details: { engine: "claude", providerError: true, runtimePinned: true, pinnedEngine: "claude" } });
  const ingest = createIngest({ connector: h.connector, log, harnessSwitch: h.harnessSwitch, queueMemoryReview: () => {}, run: async () => { throw pinned; } });
  const result = await ingest(h.message(), { replay: { id: "x" } });
  assert.equal(result.error, pinned);
  assert.equal(h.cards.length, 0);
  assert.ok(h.edited.some(payload => /Claude usage limit reached/.test(payload.text || "")));
});

test("a turn nobody typed is never asked about", async () => {
  const h = teams();
  await h.ingest(h.message());
  h.engine.seen.length = 0;
  await h.ingest(h.message({ text: "transcript summary" }), { automation: { origin: "msteams_meeting_transcript" } });
  assert.equal(Object.hasOwn(h.engine.seen[0], "fallbackPolicy"), false);
});

test("a card that cannot be posted leaves no waiting record and shows the failure", async () => {
  const h = teams();
  const before = harnessSwitchChoices.size();
  h.connector.postCard = async () => { throw new Error("card refused"); };
  const result = await h.ingest(h.message());
  assert.ok(result.error);
  assert.equal(harnessSwitchChoices.size(), before);
  assert.ok(h.edited.some(payload => /Claude usage limit reached/.test(payload.text || "")));
});

function googleChat({ buttons, cardLinks = false }) {
  saveSettings({ engineFallbackMode: "ask" });
  const space = `spaces/HS${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const posted = [], cards = [], updated = [], edited = [];
  const connector = { platform: "googlechat", capabilities: { ...googleChatAdapter.capabilities, buttons, cardLinks },
    async post(payload) { posted.push(payload); return { messageId: `${space}/messages/p${posted.length}`, conversationId: space, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { cards.push(payload); return { messageId: `${space}/messages/c${cards.length}`, conversationId: space }; },
    async updateCard(payload) { updated.push(payload); },
    async edit(payload) { edited.push(payload); },
    async remove() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
  const engine = limitedClaude();
  const harnessSwitch = createGoogleChatHarnessSwitchControls({ connector, log });
  const run = async args => engine.run({ ...args, slug: (await getChannelEntry(args.channelId)).slug });
  const ingest = fakeTransport(connector, createIngest({ connector, run, log, harnessSwitch, queueMemoryReview: () => {} }));
  const thread = `${space}/threads/work`;
  const message = () => makeInbound({ platform: "googlechat", conversationId: space, conversationName: "Harness tests", kind: "channel",
    threadKey: thread, messageId: `${space}/messages/${randomUUID().slice(0, 8)}`, userId: "ana@hs.example", userName: "Ana", text: "summarise the plan", mentionsBot: true });
  const buttonsOf = card => card.sections.flatMap(section => section.widgets).flatMap(widget => widget.buttonList?.buttons || []);
  const click = (button, userId = "ana@hs.example") => {
    const values = Object.fromEntries(button.onClick.action.parameters.map(({ key, value }) => [key, value]));
    return harnessSwitch.onAction({ conversationId: `gchat:${space}`, rawConversationId: space, userId, messageId: `${space}/messages/c1`, threadKey: thread },
      { action: values.cgAction, data: { r: JSON.parse(values.r) } });
  };
  return { space, thread, connector, posted, cards, updated, edited, engine, ingest, message, click, buttonsOf };
}

test("Google Chat over the HTTP endpoint asks with a Cards v2 card, and Switch re-runs on the other harness", async () => {
  const h = googleChat({ buttons: true });
  assert.deepEqual(await h.ingest(h.message()), { skipped: "harness-switch-ask" });
  assert.equal(h.engine.seen[0].fallbackPolicy, "ask");
  assert.deepEqual(h.buttonsOf(h.cards[0].card).map(button => button.text), ["Switch to Codex", "Try Claude again"]);
  assert.equal(h.cards[0].card.header.title, HARNESS_SWITCH_CARD_TITLE, "the shared card, drawn by Chat's renderer");
  await h.click(h.buttonsOf(h.cards[0].card)[0], "bob@hs.example");
  assert.equal(h.updated.length, 0);
  assert.match(h.posted.at(-1).text, /belongs to the person who sent that message/);
  assert.ok(h.posted.at(-1).ephemeralTo, "a refusal goes only to the clicker");
  await h.click(h.buttonsOf(h.cards[0].card)[0]);
  assert.equal(h.updated[0].card, null, "the settled card keeps only its outcome line");
  assert.match(h.updated[0].text, /Switching this thread to Codex/);
  await until(() => h.engine.seen.length === 2 && h.edited.some(payload => /answer to summarise the plan/.test(payload.text || "")), "the re-run's answer");
  assert.equal(await getThreadEngine((await getChannelEntry(`gchat:${h.space}`)).slug, h.thread), "codex");
});

// Over Pub/Sub the choice is asked through private links (test/card-link-rung.test.ts); a
// connection with neither clicks nor links (links turned off) is never told to ask.
test("Google Chat with neither clicks nor card links cannot be asked, so failover stays automatic there", async () => {
  const h = googleChat({ buttons: false, cardLinks: false });
  const result = await h.ingest(h.message());
  assert.match(result.result.content, /answer to summarise the plan/);
  assert.equal(Object.hasOwn(h.engine.seen[0], "fallbackPolicy"), false, "the turn is never told to ask");
  assert.equal(h.cards.length, 0);
});

test("a choice is consumed only once its message is in the transport's durable intake", async () => {
  const choices = createHarnessSwitchChoices();
  const ask = harnessSwitchAsk(limitError());
  const message = { conversationId: "teams:19:intake@thread.tacv2", userId: "hs-ana" };
  const id = choices.create({ platform: "msteams", message, sessionKey: "t", ask, replay: { lane: "bot", payload: { n: 1 } } });
  const click = accept => answerHarnessSwitchChoice({ action: HARNESS_SWITCH_ACTION, data: { h: id }, conversationId: message.conversationId, actorId: "hs-ana", platform: "msteams", choices, accept });
  // A full or stopped intake: the card keeps its buttons and its record.
  assert.deepEqual(await click(() => { throw new Error("Inbound queue is full"); }), { text: HARNESS_RERUN_REFUSED_TEXT, final: false });
  assert.deepEqual(await click(null), { text: HARNESS_RERUN_REFUSED_TEXT, final: false });
  assert.ok(choices.get(id), "nothing was consumed");
  const runs = [];
  const answer = await click(run => { runs.push(run); assert.ok(choices.get(id), "the intake accepts before the record goes"); return { accepted: true }; });
  assert.deepEqual(runs, [{ choiceId: id, replay: { lane: "bot", payload: { n: 1 } }, choice: { engine: "codex", switch: true } }]);
  assert.deepEqual(answer.accepted, { engine: "codex", switch: true });
  assert.equal(choices.get(id), null);
  // The process died between the intake and the consume: the stale card's click finds the id used.
  const stale = choices.create({ platform: "msteams", message, sessionKey: "t", ask, replay: {} });
  const again = await answerHarnessSwitchChoice({ action: HARNESS_RETRY_ACTION, data: { h: stale }, conversationId: message.conversationId, actorId: "hs-ana", platform: "msteams", choices, accept: () => ({ duplicate: true }) });
  assert.deepEqual(again, { text: HARNESS_CHOICE_GONE_TEXT, final: true });
  assert.equal(choices.get(stale), null);
});

test("a message that arrived without a transport replay is never asked about", async () => {
  const h = teams();
  const seen = [];
  const ingest = createIngest({ connector: h.connector, log, harnessSwitch: h.harnessSwitch, queueMemoryReview: () => {},
    run: async args => { seen.push(args); return { content: "done", engine: "claude" }; } });
  await ingest(h.message());
  assert.equal(Object.hasOwn(seen[0], "fallbackPolicy"), false);
  delete h.connector.rerunTurn;
  assert.equal(h.harnessSwitch.available(), false, "nor on a connection with no durable intake for the answer");
});

test("/stop drops the session's waiting card, and Activity stops waiting on an expired one", async () => {
  const { getPlatformThread } = await import("../src/gateway/platform-threads.js");
  const { getDb } = await import("../src/db/index.js");
  const h = teams();
  await h.ingest(h.message());
  const status = () => getPlatformThread(`teams:${h.conversation}`, "1700000000001")?.status;
  assert.equal(status(), "waiting");
  const id = h.cards[0].card.actions[0].data.r;
  const row = JSON.parse(getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id).data);
  getDb().prepare("UPDATE active_runs SET data = ? WHERE id = ?").run(JSON.stringify({ ...row, expiresAt: Date.now() - 1 }), id);
  assert.notEqual(status(), "waiting", "an expired card no longer holds the thread, swept or not");
  getDb().prepare("UPDATE active_runs SET data = ? WHERE id = ?").run(JSON.stringify(row), id);
  assert.equal(status(), "waiting");
  await h.ingest(h.message({ text: "/stop" }));
  assert.match(h.posted.at(-1).text, /Stop requested/);
  assert.notEqual(status(), "waiting");
  assert.match(textOf(await h.click(h.cards[0].card.actions[0])), /already been used, stopped, or expired/);
  assert.equal(h.engine.seen.length, 1, "a stopped card runs nothing");
});
