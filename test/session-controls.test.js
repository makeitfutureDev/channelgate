// The session controls Teams and Google Chat share (src/platforms/session-controls.ts): /tasks,
// /context, /compact, /loop [status|stop], loop arming from a delivered turn, loop cleanup on
// /stop and /clear — any admitted participant may stop a loop (Slack's rule), while another
// person's request keeps the non-Slack author rule — and a scheduled loop tick serialized in the
// same session lane as people's turns.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { makeInbound } = await import("../src/platforms/inbound.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { createConversationControls } = await import("../src/platforms/conversation-controls.js");
const { sessionControlCommand, SESSION_CONTROL_COMMAND, LOOP_STOP_HINT, recordSessionContext, sessionContextText, enterConversationLane } = await import("../src/platforms/session-controls.ts");
const { armLoop, threadLoops, stopThreadLoops } = await import("../src/gateway/loops.js");
const { setUser, getChannelEntry } = await import("../src/config/store.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { runSchedule, resetSchedulerState } = await import("../src/gateway/scheduler.js");
const { GOOGLE_CHAT_CONTROL_COMMAND } = await import("../src/platforms/googlechat/events.js");
const { sessionKeyForMessage } = await import("../src/platforms/reply-sessions.js");

await setUser("29:creator", { name: "Creator", approved: true });
await setUser("29:other", { name: "Other", approved: true });
await setUser("29:admin", { name: "Admin", approved: true, isAdmin: true });

const wakeup = { kind: "loop_wakeup", mode: "dynamic", delaySeconds: 300, prompt: "check the deploy", reason: "watching the deploy", noop: false };
const arm = (channelId, threadTs, authorId = "29:creator") => armLoop({ channelId, slug: "loops", threadTs, authorId, wakeup }).schedule;

function teamsConnector() {
  const posted = [];
  return {
    platform: "msteams", capabilities: teamsAdapter.capabilities, posted, loopStopHint: LOOP_STOP_HINT,
    async post(payload) { posted.push(payload); return { messageId: `m${posted.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async edit() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
}
const teamsMessage = (over = {}) => makeInbound({ platform: "msteams", conversationId: "19:loops@thread.v2", kind: "group",
  userId: "29:creator", userName: "Creator", text: "hello", mentionsBot: true, messageId: `msg-${Math.random()}`, ...over });

test("session control routing: bare and stop forms are controls, a loop request is a turn", () => {
  for (const text of ["/tasks", "/context", "/loop", "/loop status", "/LOOP stop", "/loop stop  "]) {
    assert.ok(SESSION_CONTROL_COMMAND.test(text), text);
    assert.ok(GOOGLE_CHAT_CONTROL_COMMAND.test(text), `Google Chat routes ${text} as a control`);
  }
  for (const text of ["/loop 5m check the deploy", "/loop stop the server every hour", "/compact", "/looping", "/contexts"]) {
    assert.equal(SESSION_CONTROL_COMMAND.test(text), false, text);
    assert.equal(GOOGLE_CHAT_CONTROL_COMMAND.test(text), false, text);
  }
});

test("a quoted /tasks or /loop stop in an unthreaded Google Chat space reaches the quoted session", () => {
  const base = { platform: "googlechat", conversationId: "spaces/QUOTED", kind: "group", userId: "a@example.com", mentionsBot: true };
  const root = makeInbound({ ...base, messageId: "spaces/QUOTED/messages/root", threadKey: "spaces/QUOTED/threads/root", text: "work" });
  const key = sessionKeyForMessage(root);
  for (const text of ["/tasks", "/loop stop", "/context"]) {
    const control = makeInbound({ ...base, messageId: `spaces/QUOTED/messages/${text.length}${Math.random()}`, threadKey: "spaces/QUOTED/threads/other",
      replyToId: "spaces/QUOTED/messages/root", text, raw: { message: { threadReply: false } } });
    assert.equal(sessionKeyForMessage(control), key, text);
  }
});

test("/context reports the last delivered turn of this session only", async () => {
  const replies = [];
  const args = (sessionKey) => ({ message: { conversationId: "teams:ctx", userId: "29:creator", text: "/context" }, sessionKey, slug: "ctx", meta: {}, authorIsAdmin: false, reply: async text => replies.push(text) });
  assert.equal(await sessionControlCommand(args("s1")), true);
  assert.match(replies.at(-1), /No context figure/);
  recordSessionContext("teams:ctx", "s1", { contextTokens: 42_000, contextWindow: 200_000, model: "claude-test" });
  await sessionControlCommand(args("s1"));
  assert.match(replies.at(-1), /~42,000 tokens/);
  assert.match(replies.at(-1), /claude-test/);
  await sessionControlCommand(args("s2"));
  assert.match(replies.at(-1), /No context figure/, "another session never sees this one's figure");
  assert.match(sessionContextText("teams:ctx", "s1"), /\/compact/);
});

test("/compact is a turn on Claude Code and a named refusal on Codex", async () => {
  const replies = [];
  const base = { message: { conversationId: "teams:compact", userId: "29:creator", text: "/compact" }, sessionKey: "s", slug: "compact", authorIsAdmin: false, reply: async text => replies.push(text) };
  assert.equal(await sessionControlCommand({ ...base, meta: { engine: "claude" } }), false, "Claude compacts natively: the text runs as a turn");
  assert.equal(replies.length, 0);
  assert.equal(await sessionControlCommand({ ...base, meta: { engine: "codex" } }), true);
  assert.match(replies[0], /Codex doesn’t support \/compact.*\/clear/);
  assert.equal(await sessionControlCommand({ ...base, message: { ...base.message, trigger: "reaction" }, meta: { engine: "codex" } }), false, "reaction content is never a command");
});

test("/loop shows the session's loop and any participant's /loop stop ends it, as on Slack", async () => {
  const channel = "teams:19:loopcmd@thread.v2", session = "group:loop-root";
  const replies = [];
  const run = (userId, text, authorIsAdmin = false) => sessionControlCommand({ message: { conversationId: channel, userId, text }, sessionKey: session, slug: "loops", meta: {}, authorIsAdmin, reply: async value => replies.push(value) });
  await run("29:creator", "/loop");
  assert.match(replies.at(-1), /No loop is running.*\/loop 5m/);
  arm(channel, session);
  arm("teams:19:loopcmd@thread.v2", "group:another-session");
  await run("29:creator", "/loop status");
  assert.match(replies.at(-1), /🔁 Loop \(self-paced\): next tick .* · 24 ticks left · started by you — “watching the deploy”/);
  assert.match(replies.at(-1), /\/loop stop/);
  await run("29:other", "/loop");
  assert.match(replies.at(-1), /started by another participant/);
  await run("29:other", "/loop stop");
  assert.match(replies.at(-1), /Loop stopped — removed 1 pending loop tick/, "another admitted participant stops it, like Slack's stop");
  assert.equal(threadLoops(channel, session).length, 0);
  await run("29:creator", "/loop stop");
  assert.match(replies.at(-1), /No loop is running in this session/);
  assert.equal(threadLoops(channel, "group:another-session").length, 1, "another session's loop is untouched");
  await run("29:admin", "/loop stop", true);
  assert.match(replies.at(-1), /No loop is running in this session/);
  stopThreadLoops(channel, "group:another-session");
});

test("/stop, /cancel and /clear drop the session's loop for any admitted participant, as on Slack", async () => {
  const controls = createConversationControls();
  const channel = "teams:19:stoploop@thread.v2", session = "group:stop-root";
  const replies = [];
  const command = (userId, text, authorIsAdmin = false) => controls.command({ message: { conversationId: channel, userId, text, trigger: "message" }, sessionKey: session, slug: "stoploop", meta: {}, authorIsAdmin, reply: async value => replies.push(value) });
  for (const text of ["/stop", "/cancel"]) {
    arm(channel, session);
    await command("29:other", text);
    assert.match(replies.at(-1), /Loop stopped — removed 1 pending loop tick/, `${text} by a non-admin who did not start the loop`);
    assert.equal(threadLoops(channel, session).length, 0);
  }
  arm(channel, session);
  await command("29:other", "/clear");
  assert.match(replies.at(-1), /Session cleared.*Its loop was stopped too/);
  assert.equal(threadLoops(channel, session).length, 0);

  // Another person's REQUEST still needs its author or an admin; the loop stays until then.
  const hold = Promise.withResolvers(), started = Promise.withResolvers();
  const running = controls.execute({ message: { conversationId: channel, userId: "29:creator" }, sessionKey: session, queued: async () => {}, work: async () => { started.resolve(); await hold.promise; } });
  await started.promise;
  arm(channel, session);
  await command("29:other", "/stop");
  assert.match(replies.at(-1), /Only the run author or an administrator/);
  assert.equal(threadLoops(channel, session).length, 1);
  await command("29:admin", "/stop", true);
  assert.match(replies.at(-1), /Stop requested.*Loop stopped/);
  assert.equal(threadLoops(channel, session).length, 0);
  hold.resolve(); await running;
});

test("/tasks lists running and queued work and the loop of this session", async () => {
  const controls = createConversationControls();
  const channel = "teams:19:tasks@thread.v2", session = "group:tasks-root";
  const hold = Promise.withResolvers(), started = Promise.withResolvers();
  const running = controls.execute({ message: { conversationId: channel, userId: "29:other" }, sessionKey: session, queued: async () => {}, work: async () => { started.resolve(); await hold.promise; } });
  await started.promise;
  arm(channel, session);
  const replies = [];
  await sessionControlCommand({ message: { conversationId: channel, userId: "29:creator", text: "/tasks" }, sessionKey: session, slug: "tasks", meta: {}, authorIsAdmin: false,
    reply: async value => replies.push(value), lanes: controls, pendingForSession: async () => ({ count: 2, authors: ["29:creator"] }) });
  const text = replies[0];
  assert.match(text, /Running: 1 request \(including another person’s\)/);
  assert.match(text, /Queued: 2 requests \(yours\)/);
  assert.match(text, /🔁 Loop \(self-paced\).*started by you/);
  assert.match(text, /`\/loop stop` ends only the loop/);
  hold.resolve(); await running;
  stopThreadLoops(channel, session);
});

test("Teams ingest arms a delivered turn's loop in its session and announces the Teams stop control", async () => {
  const connector = teamsConnector();
  const ingest = createIngest({ connector, log: { info() {}, warn() {}, error() {} },
    run: async () => ({ content: "Checked; next check in 5 minutes.", engine: "claude", contextTokens: 9_000, contextWindow: 200_000, loopWakeup: wakeup }) });
  const message = teamsMessage({ text: "/loop 5m check the deploy", messageId: "loop-root" });
  const out = await ingest(message);
  assert.equal(out.result.content, "Checked; next check in 5 minutes.");
  const sessionKey = "group:loop-root";
  const rows = threadLoops(message.conversationId, sessionKey);
  assert.equal(rows.length, 1, "the loop is bound to the message's own session");
  assert.equal(rows[0].createdBy, "29:creator");
  const notice = connector.posted.find(item => /Next loop tick in ~5 min/.test(item.text));
  assert.ok(notice, "the loop announces itself");
  assert.ok(notice.text.includes(LOOP_STOP_HINT));
  assert.doesNotMatch(notice.text, /Say `stop`/);
  assert.match(sessionContextText(message.conversationId, sessionKey), /~9,000 tokens/);
  // A stopped or failed turn never arms anything.
  const failing = createIngest({ connector, log: { info() {}, warn() {}, error() {} }, run: async () => { throw new Error("boom"); } });
  await failing(teamsMessage({ text: "loop again", messageId: "failed-root" }));
  assert.equal(threadLoops(message.conversationId, "group:failed-root").length, 0);
  stopThreadLoops(message.conversationId, sessionKey);
});

test("session controls answer before the engine on Teams and Google Chat ingest", async () => {
  for (const [adapter, conversationId, userId] of [[teamsAdapter, "19:ctl@thread.v2", "29:creator"], [googleChatAdapter, "spaces/CTL", "29:creator"]]) {
    const connector = { ...teamsConnector(), platform: adapter.id, capabilities: adapter.capabilities };
    const ingest = createIngest({ connector, log: { info() {}, warn() {} }, run: async () => assert.fail("a control must not start an engine") });
    for (const text of ["/tasks", "/context", "/loop", "/loop stop"]) {
      const result = await ingest(makeInbound({ platform: adapter.id, conversationId, kind: "dm", userId, text, messageId: `${text}-${adapter.id}` }));
      assert.deepEqual(result, { command: true }, `${adapter.id} ${text}`);
    }
    assert.ok(await getChannelEntry(`${adapter.id === "msteams" ? "teams" : "gchat"}:${conversationId}`));
  }
});

test("a scheduled loop tick waits in the session lane and the creator's /stop reaches it", async t => {
  const controls = createConversationControls();
  const channel = "teams:19:lanetick@thread.v2", session = "group:lane-root";
  const connector = { ...teamsConnector(), conversationLanes: controls, ready: () => true };
  registerTransport("msteams", { getConnector: () => connector, snapshot: () => ({ connected: true }) });
  t.after(() => { unregisterTransport("msteams"); resetSchedulerState(); stopThreadLoops(channel, session); });

  // A person's turn holds the lane: the tick must not resume the session at the same time.
  const hold = Promise.withResolvers(), started = Promise.withResolvers();
  const turn = controls.execute({ message: { conversationId: channel, userId: "29:other" }, sessionKey: session, queued: async () => {}, work: async () => { started.resolve(); await hold.promise; } });
  await started.promise;
  let ran = 0;
  const first = runSchedule(arm(channel, session), { runner: async ({ threadKey }) => { ran += 1; assert.equal(threadKey, session); return { engine: "claude", content: "tick 1", loopWakeup: wakeup }; }, deliver: async () => {} });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(ran, 0, "the tick waits for the running turn");
  assert.deepEqual(controls.sessionWork(channel, session).active.map(job => job.kind), ["turn", "loop"]);
  hold.resolve(); await turn; await first;
  assert.equal(ran, 1);
  assert.ok(connector.posted.some(item => item.text.includes(LOOP_STOP_HINT)), "a re-armed Teams loop names the Teams stop control");

  // A tick in progress: any admitted participant may stop it (Slack's rule for loops).
  const entered = Promise.withResolvers();
  const second = runSchedule(threadLoops(channel, session)[0], { runner: async ({ signal }) => {
    entered.resolve();
    await new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("stopped"), { details: { explicitStop: true } })), { once: true }));
  }, deliver: async () => assert.fail("a stopped tick is never delivered") });
  await entered.promise;
  const replies = [];
  const stop = (userId) => controls.command({ message: { conversationId: channel, userId, text: "/stop", trigger: "message" }, sessionKey: session, slug: "loops", meta: {}, authorIsAdmin: false, reply: async value => replies.push(value) });
  await stop("29:other");
  await second;
  assert.match(replies.at(-1), /Stop requested.*Loop stopped/);
  assert.equal(threadLoops(channel, session).length, 0);
});

test("a lane that refuses a tick (session being cleared) marks it aborted instead of running", async () => {
  const fakeLanes = { execute: async ({ queued }) => { await queued("This session is being cleared; send the message again after it finishes."); return { skipped: "clearing" }; } };
  const handle = { aborted: false, controller: new AbortController() };
  const leave = await enterConversationLane(fakeLanes, { conversationId: "teams:x", sessionKey: "s", authorId: "29:creator", handle });
  assert.equal(handle.aborted, true);
  leave();
});
