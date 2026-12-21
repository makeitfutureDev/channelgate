import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
const { useFakeRuntime, createFakeRuntimeBackend } = await import("./runtime-fake.js");
const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { resetEngineCooldowns } = await import("../src/gateway/run.js");
const { shutdownPool } = await import("../src/engines/session-pool.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");
const { getDb } = await import("../src/db/index.js");
const {
  invalidateSlackMembership, confirmSlackMembership, settleSlackMembership, slackMembershipEpoch, slackMembershipSettled,
} = await import("../src/gateway/channel-membership.js");
const {
  createSlackMembershipHold, installSlackMembershipHold, holdForMembership, holdBehindHeldMessages,
  MEMBERSHIP_WAIT_TEXT, MEMBERSHIP_BEHIND_TEXT,
} = await import("../src/slack/membership-hold.ts");

const USER = "U_HOLD", BOT = "BHOLD";
const prompts = [];
const backend = createFakeRuntimeBackend();
backend.spawn = (target, spec) => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  const prompt = spec.args[spec.args.indexOf("-p") + 1];
  prompts.push(prompt);
  queueMicrotask(() => {
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "held answer delivered",
      session_id: "hold-session", usage: { input_tokens: 3, output_tokens: 2 } }) + "\n");
    child.emit("close", 0, null);
  });
  return child;
};
await useFakeRuntime(backend);
test.after(() => shutdownPool());

const rows = (channel) => getDb().prepare("SELECT event_id, status FROM inbound_events WHERE namespace = 'slack-membership-hold' AND conversation_id = ? ORDER BY rowid").all(channel);
async function until(check, what) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

let sequence = 0;
async function fixture(t, { onReplies = null } = {}) {
  resetEngineCooldowns();
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true }, memoryReviewEvery: 0, composioMode: "personal" });
  await setUser(USER, { name: "Hold tester", approved: true, isAdmin: false });
  const channel = `C_HOLD_${++sequence}`;
  const posted = [];
  const ok = async () => ({ ok: true });
  const client = {
    chat: { postMessage: async (m) => { posted.push(m); return { ok: true, ts: `bot.${posted.length}` }; }, update: ok, delete: ok },
    apiCall: ok,
    reactions: { add: ok, remove: ok },
    users: { info: async () => ({ user: { real_name: "Hold tester" } }), list: async () => ({ members: [] }) },
    conversations: {
      info: async () => ({ channel: { id: channel, name: `hold-${sequence}`, is_channel: true } }),
      members: async () => ({ members: [USER, BOT] }),
      replies: async (args) => { await onReplies?.(); return { messages: [{ ts: args.ts, user: USER, text: "root" }] }; },
      history: async () => ({ messages: [] }),
    },
  };
  let connected = true;
  // The order the inbox hands held messages to the intake and their turns become durable.
  const replays = [];
  const hold = createSlackMembershipHold({
    slack: { getClient: () => (connected ? client : null), snapshot: () => ({ connected }) },
    replay: (event, replayClient, options) => {
      replays.push(`replay:${event.ts}`);
      return processMessageEvent(event, replayClient, { ...options, onHeldTurnAccepted: () => {
        replays.push(`accepted:${event.ts}`);
        options.onHeldTurnAccepted?.();
      } });
    },
    log: { log: () => {}, error: () => {} },
  });
  installSlackMembershipHold(hold);
  hold.start();
  t.after(() => { hold.stop(); installSlackMembershipHold(null); });
  const send = (ts, extra = {}) => processMessageEvent({ type: "message", channel, channel_type: "channel", user: USER,
    text: `<@${BOT}> please summarize`, ts, ...extra }, client, { botUserId: BOT, dedupeTrigger: true });
  return { channel, client, posted, hold, send, replays, setConnected: (next) => { connected = next; } };
}

test("a message that arrives before Slack membership is verified is held, the person is told to wait, and it runs once verified", async (t) => {
  invalidateSlackMembership();
  const f = await fixture(t);
  const before = prompts.length;
  await f.send("500.001");
  assert.equal(prompts.length, before, "nothing may run while the channel's membership is unknown");
  const notices = f.posted.filter((m) => m.text === MEMBERSHIP_WAIT_TEXT);
  assert.equal(notices.length, 1, "the person is told to wait, once");
  assert.equal(notices[0].thread_ts, "500.001");
  assert.deepEqual(rows(f.channel).map((r) => r.status), ["queued"]);

  // The message's app_mention companion is the same message: still one held row, one notice.
  await processMessageEvent({ type: "app_mention", channel: f.channel, user: USER, text: `<@${BOT}> please summarize`, ts: "500.001" },
    f.client, { botUserId: BOT, dedupeTrigger: true });
  assert.equal(rows(f.channel).length, 1);
  assert.equal(f.posted.filter((m) => m.text === MEMBERSHIP_WAIT_TEXT).length, 1);

  // Still unverified: waking does not release it.
  f.hold.wake();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(prompts.length, before);

  confirmSlackMembership(f.channel);
  f.hold.wake();
  await until(() => f.posted.some((m) => String(m.text || "").includes("held answer delivered")), "the held message's answer");
  assert.equal(prompts.length, before + 1, "the held message runs exactly once");
  assert.match(prompts.at(-1), /please summarize/);
  await until(() => rows(f.channel).every((r) => r.status === "done"), "the held row to complete");
  assert.ok(!f.posted.some((m) => m.text !== MEMBERSHIP_WAIT_TEXT && /send it again|try again/i.test(String(m.text || ""))), "the person is never asked to resend");
});

test("a run whose channel loses verification between intake and start is held instead of failing", async (t) => {
  confirmSlackMembership("C_HOLD_unused"); // leave the gate enabled from the previous test state
  let closeGate = false;
  const f = await fixture(t, { onReplies: async () => { if (closeGate) { closeGate = false; invalidateSlackMembership(); } } });
  confirmSlackMembership(f.channel);
  // Register the channel with a first, ordinary turn.
  await f.send("600.001");
  await until(() => f.posted.some((m) => String(m.text || "").includes("held answer delivered")), "the first answer");
  const before = prompts.length;
  const answersBefore = f.posted.filter((m) => String(m.text || "").includes("held answer delivered")).length;
  // A reply in the thread: the reconnect lands while its thread context is being read.
  closeGate = true;
  await f.send("600.002", { thread_ts: "600.001" });
  assert.equal(prompts.length, before, "the run must not reach the engine");
  assert.ok(f.posted.some((m) => m.text === MEMBERSHIP_WAIT_TEXT && m.thread_ts === "600.001"), "the wait notice goes into the thread");
  assert.ok(!f.posted.some((m) => /membership has not been verified/.test(String(m.text || ""))), "no raw error reaches the person");
  confirmSlackMembership(f.channel);
  f.hold.wake();
  await until(() => f.posted.filter((m) => String(m.text || "").includes("held answer delivered")).length > answersBefore, "the held reply's answer");
  assert.equal(prompts.length, before + 1);
});

test("only plain messages failing on the membership gate are held, and a re-hold stays quiet", async (t) => {
  invalidateSlackMembership();
  const f = await fixture(t);
  const gate = Object.assign(new Error("unverified"), { code: "channel_membership_unverified" });
  const event = { channel: f.channel, ts: "700.001", user: USER, text: "hi" };
  assert.equal(await holdForMembership(new Error("something else"), event, f.client, {}), false);
  assert.equal(await holdForMembership(gate, event, f.client, { busyChoice: "queue" }), false, "an interactive continuation keeps its own path");
  assert.equal(await holdForMembership(gate, event, f.client, { engineChoiceId: "x" }), false);
  assert.equal(await holdForMembership(gate, { channel: f.channel }, f.client, {}), false, "a message without a timestamp cannot be held");
  assert.equal(await holdForMembership(gate, event, f.client, { botUserId: BOT, heldReplay: 1 }), true);
  assert.equal(f.posted.filter((m) => m.text === MEMBERSHIP_WAIT_TEXT).length, 0, "a re-held message was already announced");
  assert.equal(await holdForMembership(gate, event, f.client, { heldReplay: 20 }), false, "the re-hold cap hands it back to the failure path");
  installSlackMembershipHold(null);
  assert.equal(await holdForMembership(gate, event, f.client, {}), false, "without an installed hold nothing changes");
});

// Per-channel order: a message that reaches the intake after the gate opened must not be accepted
// as a turn before a message of the same channel that is still held (queued or being replayed).
const ask = (text) => ({ text: `<@${BOT}> ${text}` });
const promptOrder = (from, ...words) => prompts.slice(from).map((p) => words.find((w) => p.includes(w)) || "?");

test("in the same thread, a message sent after the gate opened waits behind the held message", async (t) => {
  invalidateSlackMembership();
  const f = await fixture(t);
  const before = prompts.length;
  await f.send("800.001", ask("first-request"));
  assert.deepEqual(rows(f.channel).map((r) => r.status), ["queued"], "the first message is held");
  // The gate settles, and the second message reaches the intake before the inbox has replayed
  // the first (no wake yet: the pump runs on the next completed pass or the 5 s poll).
  confirmSlackMembership(f.channel);
  await f.send("800.002", { ...ask("second-request"), thread_ts: "800.001" });
  f.hold.wake();
  await until(() => prompts.length >= before + 2, "both turns");
  // One thread runs one turn at a time, so the order its turns start is the order they were accepted.
  assert.deepEqual(promptOrder(before, "first-request", "second-request"), ["first-request", "second-request"],
    "the earlier, held message must be accepted (and so start) first");
  assert.deepEqual(f.replays, ["replay:800.001", "accepted:800.001", "replay:800.002", "accepted:800.002"],
    "the later message was held behind the earlier one and replayed after it became a turn");
  assert.ok(f.posted.some((m) => m.text === MEMBERSHIP_BEHIND_TEXT && m.thread_ts === "800.001"), "the person is told why it waits");
  assert.equal(f.posted.filter((m) => m.text === MEMBERSHIP_WAIT_TEXT).length, 1,
    "the reconnect notice is not repeated for a message sent after the connection was back");
  await until(() => rows(f.channel).length === 2 && rows(f.channel).every((r) => r.status === "done"), "both held rows to complete");
});

test("in another thread of the channel, a message sent after the gate opened is accepted after the held one", async (t) => {
  invalidateSlackMembership();
  const f = await fixture(t);
  const before = prompts.length;
  await f.send("810.001", ask("first-request"));
  confirmSlackMembership(f.channel);
  await f.send("810.002", ask("second-request"));
  f.hold.wake();
  await until(() => prompts.length >= before + 2, "both turns");
  // Two threads run concurrently, so what is ordered is acceptance: the later message reaches the
  // intake only once the earlier one is a durable turn. (Before the fix it ran at once, ahead of it.)
  assert.deepEqual(f.replays, ["replay:810.001", "accepted:810.001", "replay:810.002", "accepted:810.002"],
    "the later top-level message is accepted after the held one");
  assert.ok(f.posted.some((m) => m.text === MEMBERSHIP_BEHIND_TEXT && m.thread_ts === "810.002"));
  await until(() => rows(f.channel).length === 2 && rows(f.channel).every((r) => r.status === "done"), "both held rows to complete");
});

test("a message arriving while a held message is being replayed is accepted after it", async (t) => {
  invalidateSlackMembership();
  let release = null;
  let blockNext = false;
  let blocked = false;
  const f = await fixture(t, { onReplies: async () => {
    if (!blockNext) return;
    blockNext = false;
    blocked = true;
    await new Promise((resolve) => { release = resolve; });
  } });
  const before = prompts.length;
  await f.send("820.002", { ...ask("first-request"), thread_ts: "820.001" });
  assert.equal(rows(f.channel).length, 1);
  confirmSlackMembership(f.channel);
  blockNext = true;
  f.hold.wake();
  // The replay is inside the intake (its thread context is being read) and not yet a turn.
  await until(() => blocked, "the replay to reach the thread context");
  assert.deepEqual(rows(f.channel).map((r) => r.status), ["running"]);
  const second = f.send("820.003", { ...ask("second-request"), thread_ts: "820.001" });
  // The replay stays blocked until the later message is held behind it. A fixed pause here let a
  // loaded machine release the replay first, and the later message then had nothing to wait behind.
  await until(() => rows(f.channel).length === 2, "the later message to be held behind the replay");
  release();
  await second;
  await until(() => prompts.length >= before + 2, "both turns");
  assert.deepEqual(promptOrder(before, "first-request", "second-request"), ["first-request", "second-request"],
    "the replay in progress keeps its place ahead of the later message in the thread");
  assert.deepEqual(f.replays, ["replay:820.002", "accepted:820.002", "replay:820.003", "accepted:820.003"]);
  await until(() => rows(f.channel).length === 2 && rows(f.channel).every((r) => r.status === "done"), "both held rows to complete");
});

test("a message held behind earlier ones keeps its place across a restart", async (t) => {
  invalidateSlackMembership();
  const f = await fixture(t);
  const before = prompts.length;
  await f.send("840.001", ask("first-request"));
  confirmSlackMembership(f.channel);
  // The connection drops again just as the second message comes in: neither can be replayed yet.
  f.setConnected(false);
  await f.send("840.002", { ...ask("second-request"), thread_ts: "840.001" });
  assert.deepEqual(rows(f.channel).map((r) => r.status), ["queued", "queued"]);
  // The daemon restarts: a new hold over the same durable queue picks both up, in order.
  f.hold.stop();
  const replays = [];
  const restarted = createSlackMembershipHold({
    slack: { getClient: () => f.client, snapshot: () => ({ connected: true }) },
    replay: (event, client, options) => {
      replays.push(event.ts);
      return processMessageEvent(event, client, options);
    },
    log: { log: () => {}, error: () => {} },
  });
  installSlackMembershipHold(restarted);
  restarted.start();
  t.after(() => restarted.stop());
  await until(() => prompts.length >= before + 2, "both turns after the restart");
  assert.deepEqual(replays, ["840.001", "840.002"]);
  assert.deepEqual(promptOrder(before, "first-request", "second-request"), ["first-request", "second-request"]);
});

test("holding behind earlier messages leaves interactive continuations, other channels and archived channels alone", async (t) => {
  const { getChannelEntry, patchChannelMeta } = await import("../src/config/store.js");
  invalidateSlackMembership();
  const f = await fixture(t);
  const other = await fixture(t);
  await f.send("830.001", ask("first-request"));
  assert.equal(rows(f.channel).length, 1);
  confirmSlackMembership(f.channel);
  confirmSlackMembership(other.channel);
  // A channel with no held message is not affected.
  const before = prompts.length;
  await other.send("830.101", ask("unrelated-request"));
  await until(() => prompts.length > before, "the other channel's turn");
  assert.equal(rows(other.channel).length, 0);
  // An interactive continuation keeps its own path (the hold refuses its options).
  assert.equal(await holdBehindHeldMessages({ channel: f.channel, ts: "830.002", user: USER }, f.client, { busyChoice: "queue" }), false);
  // A replay of a held message is the head of that queue, never held behind itself.
  assert.equal(await holdBehindHeldMessages({ channel: f.channel, ts: "830.001", user: USER }, f.client, { botUserId: BOT, heldReplay: 1 }), false);
  // A channel the pass decided is gone answers as archived, as before; nothing more is held.
  const entry = await getChannelEntry(f.channel);
  await patchChannelMeta(entry.slug, { archived: true, archivedReason: "bot_removed", botMembership: "absent" });
  await f.send("830.003", ask("late-request"));
  assert.equal(rows(f.channel).length, 1, "a message for an archived channel is not held");
  assert.ok(!f.posted.some((m) => m.text === MEMBERSHIP_BEHIND_TEXT), "and gets no wait notice");
});

test("a channel is settled once a complete pass finishes, even when the pass did not confirm it", () => {
  const epoch = invalidateSlackMembership();
  assert.equal(slackMembershipSettled("C_REMOVED_SOMEWHERE"), false);
  assert.equal(settleSlackMembership(epoch - 1), false, "a stale pass settles nothing");
  assert.equal(slackMembershipSettled("C_REMOVED_SOMEWHERE"), false);
  assert.equal(settleSlackMembership(slackMembershipEpoch()), true);
  assert.equal(slackMembershipSettled("C_REMOVED_SOMEWHERE"), true);
  invalidateSlackMembership();
  assert.equal(slackMembershipSettled("C_REMOVED_SOMEWHERE"), false, "a new reconnect unsettles every channel again");
});
