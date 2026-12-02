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
  createSlackMembershipHold, installSlackMembershipHold, holdForMembership, MEMBERSHIP_WAIT_TEXT,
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
  const hold = createSlackMembershipHold({
    slack: { getClient: () => (connected ? client : null), snapshot: () => ({ connected }) },
    replay: processMessageEvent,
    log: { log: () => {}, error: () => {} },
  });
  installSlackMembershipHold(hold);
  hold.start();
  t.after(() => { hold.stop(); installSlackMembershipHold(null); });
  const send = (ts, extra = {}) => processMessageEvent({ type: "message", channel, channel_type: "channel", user: USER,
    text: `<@${BOT}> please summarize`, ts, ...extra }, client, { botUserId: BOT, dedupeTrigger: true });
  return { channel, client, posted, hold, send, setConnected: (next) => { connected = next; } };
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
