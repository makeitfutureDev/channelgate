// The session controls Teams and Google Chat share (the registry's commands, src/gateway/commands.ts,
// reached through src/platforms/conversation-controls.js, and src/platforms/session-controls.ts): /tasks,
// /context, /compact, /loop [status|stop], loop arming from a delivered turn, loop cleanup on
// /stop and /clear — any admitted participant may stop the session's loop AND another person's
// running or queued request (Slack's stopRunsInChannel rule), while an unapproved person is refused
// before any command — and a scheduled loop tick serialized in the same session lane as people's turns.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { makeInbound } = await import("../src/platforms/inbound.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { createConversationControls } = await import("../src/platforms/conversation-controls.js");
const { LOOP_STOP_HINT, enterConversationLane } = await import("../src/platforms/session-controls.ts");
const { COMMANDS } = await import("../src/gateway/commands.ts");
// The typed session commands as ingest reaches them: through the registry, over the session's lane.
const sessionControlCommand = ({ lanes = createConversationControls(), ...input }) => lanes.command(input);
// What the shared ingest answers as /tasks or /loop [status|stop].
const SESSION_CONTROL_COMMAND = { test: (text) => ["tasks", "loop"].includes(COMMANDS.parse(text, "platform-ingest")?.name) };
const { recordSessionContext, readSessionContext } = await import("../src/gateway/session-context.ts");
const { sessionCommandReplyText } = await import("../src/platforms/command-replies.ts");
const { CONTROL_COMMAND } = await import("../src/gateway/command-names.ts");
const sessionContextText = (conversationId, sessionKey) => sessionCommandReplyText({ kind: "context", figure: readSessionContext(conversationId, sessionKey) });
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
    assert.equal(SESSION_CONTROL_COMMAND.test(text), text !== "/context", text);
    assert.ok(CONTROL_COMMAND.test(text), `Microsoft Teams routes ${text} as a control`);
    assert.ok(GOOGLE_CHAT_CONTROL_COMMAND.test(text), `Google Chat routes ${text} as a control`);
  }
  for (const text of ["/loop 5m check the deploy", "/loop stop the server every hour", "/compact", "/looping", "/contexts"]) {
    assert.equal(SESSION_CONTROL_COMMAND.test(text), false, text);
    assert.equal(CONTROL_COMMAND.test(text), false, text);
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
  const controls = createConversationControls();
  const context = (sessionKey) => controls.command({ message: { conversationId: "teams:ctx", userId: "29:creator", text: "/context" }, sessionKey, slug: "ctx", meta: {}, authorIsAdmin: false, reply: async text => replies.push(text) });
  assert.equal(await context("s1"), true);
  assert.match(replies.at(-1), /No context figure/);
  recordSessionContext("teams:ctx", "s1", { contextTokens: 42_000, contextWindow: 200_000, model: "claude-test" });
  await context("s1");
  assert.match(replies.at(-1), /~42,000 tokens/);
  assert.match(replies.at(-1), /claude-test/);
  await context("s2");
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

test("/stop, /cancel, /clear and 🛑 stop another person's requests and the loop for any admitted participant, as on Slack", async () => {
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

  // Another person's REQUEST too (Slack's stopRunsInChannel rule): any admitted participant stops
  // the running request, the queued ones and the loop, no admin needed.
  const hold = Promise.withResolvers(), started = Promise.withResolvers();
  let signal = null;
  const running = controls.execute({ message: { conversationId: channel, userId: "29:creator" }, sessionKey: session, queued: async () => {}, work: async (s) => { signal = s; started.resolve(); await hold.promise; } });
  await started.promise;
  const queuedOutcome = controls.execute({ message: { conversationId: channel, userId: "29:third" }, sessionKey: session, queued: async () => {}, work: async () => "ran" });
  arm(channel, session);
  const cancelledScopes = [];
  await controls.command({ message: { conversationId: channel, userId: "29:other", text: "/stop", trigger: "message" }, sessionKey: session, slug: "stoploop", meta: {}, authorIsAdmin: false,
    reply: async value => replies.push(value),
    pendingForSession: async () => ({ count: 1, authors: ["29:third"] }),
    cancelPendingForSession: async scope => { cancelledScopes.push(scope); return { allowed: true, cancelled: 1 }; } });
  assert.match(replies.at(-1), /Stop requested.*Loop stopped/);
  assert.equal(signal.aborted, true, "the other person's running request is interrupted");
  assert.deepEqual(await queuedOutcome, { skipped: "cancelled" }, "a request queued in the lane never starts");
  assert.deepEqual(cancelledScopes, [{ conversationId: channel, sessionKey: session }], "the durable queue is cancelled whoever sent it");
  assert.equal(threadLoops(channel, session).length, 0);
  hold.resolve(); await running;

  // A 🛑 reaction from a non-author is the same stop.
  const hold2 = Promise.withResolvers(), started2 = Promise.withResolvers();
  let signal2 = null;
  const running2 = controls.execute({ message: { conversationId: channel, userId: "29:creator" }, sessionKey: session, queued: async () => {}, work: async (s) => { signal2 = s; started2.resolve(); await hold2.promise; } });
  await started2.promise;
  await controls.command({ message: { conversationId: channel, userId: "29:other", text: "", trigger: "reaction", reactionAction: "stop" }, sessionKey: session, slug: "stoploop", meta: {}, authorIsAdmin: false, reply: async value => replies.push(value) });
  assert.match(replies.at(-1), /Stop requested/);
  assert.equal(signal2.aborted, true);
  hold2.resolve(); await running2;

  // /clear by a non-author stops the other person's request and clears the session.
  const hold3 = Promise.withResolvers(), started3 = Promise.withResolvers();
  const running3 = controls.execute({ message: { conversationId: channel, userId: "29:creator" }, sessionKey: session, queued: async () => {}, work: async (s) => { started3.resolve(); await new Promise(r => { s.addEventListener("abort", r, { once: true }); hold3.promise.then(r); }); } });
  await started3.promise;
  await command("29:other", "/clear");
  assert.match(replies.at(-1), /Session cleared/);
  hold3.resolve(); await running3;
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

test("Teams and Google Chat ingest: an admitted participant stops another person's running request; an unapproved person is refused", async () => {
  await setUser("29:stranger", { name: "Stranger", approved: false });
  for (const adapter of [teamsAdapter, googleChatAdapter]) {
    const connector = { ...teamsConnector(), platform: adapter.id, capabilities: adapter.capabilities };
    const controls = createConversationControls();
    const started = Promise.withResolvers();
    let signal = null;
    const ingest = createIngest({ connector, controls, log: { info() {}, warn() {}, error() {} },
      run: async (args) => { signal = args.signal; started.resolve(); await new Promise(resolve => args.signal.addEventListener("abort", resolve, { once: true })); return { content: "stopped" }; } });
    const conversationId = adapter.id === "msteams" ? "19:stopany@thread.v2" : "spaces/STOPANY";
    const threadKey = adapter.id === "msteams" ? "stopany-root" : "spaces/STOPANY/threads/T";
    const base = { platform: adapter.id, conversationId, kind: "channel", threadKey, mentionsBot: true };
    const turn = ingest(makeInbound({ ...base, userId: "29:creator", userName: "Creator", text: "long work", messageId: `work-${adapter.id}` }));
    await started.promise;
    const refused = await ingest(makeInbound({ ...base, userId: "29:stranger", userName: "Stranger", text: "/stop", messageId: `stranger-${adapter.id}` }));
    assert.equal(refused.skipped, "unauthorized", `${adapter.id}: an unapproved person never reaches the stop`);
    assert.equal(signal.aborted, false, `${adapter.id}: the request keeps running`);
    const stopped = await ingest(makeInbound({ ...base, userId: "29:other", userName: "Other", text: "/stop", messageId: `other-${adapter.id}` }));
    assert.deepEqual(stopped, { command: true });
    assert.equal(signal.aborted, true, `${adapter.id}: an admitted non-author stops the request, no admin needed`);
    assert.ok(connector.posted.some(item => /Stop requested for this session/.test(item.text)));
    await turn;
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
