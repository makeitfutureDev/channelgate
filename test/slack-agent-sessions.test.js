// Slack Agent Sessions: the native lifecycle (processing/active → the Stop button), the legacy
// bridge fallback, session renames, the `agent_session_stopped` handler and the 👍/👎 feedback
// controls (slack/agent-sessions.js, slack/agent-interface.js, slack/footer.js).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const {
  setAgentSessionStatus, renameAgentSession, resetAgentSessionsMode, agentSessionsMode, nativeSessionStatus, stoppedSessionTarget,
} = await import("../src/slack/agent-sessions.js");
const { registerAgentInterfaceHandlers, TABLE_ROW_ACTION_PATTERN, REPLY_LINK_ACTION_PATTERN } = await import("../src/slack/agent-interface.js");
const { footerBlocks, feedbackBlocks, parseFeedbackValue, REPLY_FEEDBACK_ACTION_ID } = await import("../src/slack/footer.js");
const { setAssistantStatus } = await import("../src/slack/progress.js");

beforeEach(() => resetAgentSessionsMode());

const slackError = (code) => Object.assign(new Error(`An API error occurred: ${code}`), { data: { error: code } });

test("native model names update immediately, stay per session, and do not repeat for tool phases", async () => {
  const calls = [];
  const client = { apiCall: async (method, payload) => calls.push([method, payload]) };
  await setAgentSessionStatus(client, { channel: "C_NAMES", threadTs: "1", phrase: "thinking", username: "Opus 1M" });
  await setAgentSessionStatus(client, { channel: "C_NAMES", threadTs: "1", phrase: "using a tool", username: "Opus 1M" });
  await setAgentSessionStatus(client, { channel: "C_NAMES", threadTs: "2", phrase: "thinking", username: "GPT-6.1 Sol" });
  await setAgentSessionStatus(client, { channel: "C_NAMES", threadTs: "1", phrase: "thinking", username: "GPT-6.1 Sol" });
  await setAgentSessionStatus(client, { channel: "C_NAMES", threadTs: "1", username: "GPT-6.1 Sol" });
  assert.deepEqual(calls.filter(([method]) => method === "agents.sessions.setStatus").map(([, p]) => [p.thread_ts, p.status, p.username]), [
    ["1", "processing", "Opus 1M"], ["2", "processing", "GPT-6.1 Sol"],
    ["1", "processing", "GPT-6.1 Sol"], ["1", "active", "GPT-6.1 Sol"],
  ]);
});

test("missing customize scope retries bare native status and recovers after reinstall without restart", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let missing = true;
  const calls = [];
  const client = { apiCall: async (method, payload) => {
    calls.push([method, payload]);
    if (method === "agents.sessions.setStatus" && payload.username && missing) throw slackError("missing_scope");
  } };
  assert.equal(await setAgentSessionStatus(client, { channel: "C_SCOPE", threadTs: "1", phrase: "thinking", username: "Opus" }), true);
  await setAgentSessionStatus(client, { channel: "C_SCOPE", threadTs: "1", phrase: "tool", username: "Opus" });
  assert.equal(agentSessionsMode().status, "native");
  assert.equal(nativeSessionStatus("C_SCOPE", "1"), "processing");
  assert.deepEqual(calls.filter(([m]) => m === "agents.sessions.setStatus").map(([, p]) => p.username), ["Opus", undefined]);
  missing = false;
  now += 60_001;
  await setAgentSessionStatus(client, { channel: "C_SCOPE", threadTs: "1", phrase: "tool", username: "Opus" });
  await setAgentSessionStatus(client, { channel: "C_SCOPE", threadTs: "1", username: "Opus" });
  assert.deepEqual(calls.filter(([m]) => m === "agents.sessions.setStatus").map(([, p]) => [p.status, p.username]), [
    ["processing", "Opus"], ["processing", undefined], ["processing", "Opus"], ["active", "Opus"],
  ]);
});

test("a refused display name does not disable Stop or poison another model", async () => {
  const calls = [];
  const client = { apiCall: async (method, payload) => {
    calls.push([method, payload]);
    if (method === "agents.sessions.setStatus" && payload.username === "Bad name") throw slackError("invalid_arguments");
  } };
  await setAgentSessionStatus(client, { channel: "C_BAD", threadTs: "1", phrase: "thinking", username: "Bad name" });
  await setAgentSessionStatus(client, { channel: "C_BAD", threadTs: "1", phrase: "tool", username: "Bad name" });
  assert.equal(nativeSessionStatus("C_BAD", "1"), "processing");
  assert.equal(agentSessionsMode().status, "native");
  await setAgentSessionStatus(client, { channel: "C_BAD", threadTs: "1", phrase: "thinking", username: "Opus" });
  assert.deepEqual(calls.filter(([m]) => m === "agents.sessions.setStatus").map(([, p]) => p.username), ["Bad name", undefined, "Opus"]);
});

test("a status write asserts the native lifecycle once per transition and carries the phrase on the legacy surface", async () => {
  const calls = [];
  const client = { apiCall: async (method, payload) => { calls.push([method, payload]); } };
  assert.equal(await setAgentSessionStatus(client, { channel: "C1", threadTs: "1.1", phrase: "is thinking…", loadingMessages: ["Thinking…"] }), true);
  assert.equal(await setAgentSessionStatus(client, { channel: "C1", threadTs: "1.1", phrase: "is using Bash…" }), true);
  assert.equal(await setAgentSessionStatus(client, { channel: "C1", threadTs: "1.1", phrase: "" }), true);
  assert.deepEqual(calls, [
    ["agents.sessions.setStatus", { channel_id: "C1", thread_ts: "1.1", status: "processing" }],
    ["assistant.threads.setStatus", { channel_id: "C1", thread_ts: "1.1", status: "is thinking…", loading_messages: ["Thinking…"] }],
    // Still processing: no second native write for a phrase change.
    ["assistant.threads.setStatus", { channel_id: "C1", thread_ts: "1.1", status: "is using Bash…" }],
    // The clear is the transition Slack never makes on its own.
    ["assistant.threads.setStatus", { channel_id: "C1", thread_ts: "1.1", status: "" }],
    ["agents.sessions.setStatus", { channel_id: "C1", thread_ts: "1.1", status: "active" }],
  ]);
  assert.equal(nativeSessionStatus("C1", "1.1"), "active");
  assert.equal(await setAgentSessionStatus(client, { channel: "C1", threadTs: "1.1", phrase: "" }), true);
  assert.equal(calls.filter(([method]) => method === "agents.sessions.setStatus").length, 2, "a steady active is never repeated");
});

test("a workspace without agent sessions falls back to the legacy method for the rest of the process", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => {
      calls.push([method, payload]);
      if (method === "agents.sessions.setStatus") throw slackError("feature_disabled");
      if (method === "agents.sessions.rename") throw slackError("unknown_method");
    },
  };
  assert.equal(await setAgentSessionStatus(client, { channel: "C1", threadTs: "1.1", phrase: "is thinking…" }), true);
  assert.equal(await setAgentSessionStatus(client, { channel: "C2", threadTs: "2.2", phrase: "is thinking…" }), true);
  assert.equal(await renameAgentSession(client, { channel: "C1", threadTs: "1.1", title: "Deploy plan" }), true);
  assert.equal(await renameAgentSession(client, { channel: "C2", threadTs: "2.2", title: "Second" }), true);
  assert.deepEqual(agentSessionsMode(), { status: "legacy", rename: "legacy" });
  assert.deepEqual(calls.map(([method]) => method), [
    "agents.sessions.setStatus", "assistant.threads.setStatus",
    "assistant.threads.setStatus", // learned: no second native attempt
    "agents.sessions.rename", "assistant.threads.setTitle",
    "assistant.threads.setTitle",
  ]);
  assert.deepEqual(calls[4][1], { channel_id: "C1", thread_ts: "1.1", title: "Deploy plan" });
});

test("a thread the native surface refuses keeps the legacy phrase, and a thread neither accepts is reported", async () => {
  const client = {
    apiCall: async (method, payload) => {
      if (method === "agents.sessions.setStatus" && payload.thread_ts === "9.9") throw slackError("not_authorized");
      if (method === "assistant.threads.setStatus" && payload.thread_ts === "8.8") throw slackError("invalid_thread");
      if (method === "agents.sessions.setStatus" && payload.thread_ts === "8.8") throw slackError("channel_not_found");
    },
  };
  assert.equal(await setAgentSessionStatus(client, { channel: "C1", threadTs: "9.9", phrase: "is thinking…" }), true);
  assert.equal(agentSessionsMode().status, "native", "a per-thread refusal does not flip the mode");
  assert.equal(await setAgentSessionStatus(client, { channel: "C1", threadTs: "8.8", phrase: "is thinking…" }), false);
  assert.equal(await setAgentSessionStatus(client, { channel: "C1", threadTs: "1.1", phrase: "" }), true);
});

test("an ordinary channel thread that only the native surface accepts still gets the Stop button lifecycle", async () => {
  const calls = [];
  const client = {
    apiCall: async (method, payload) => {
      calls.push([method, payload.status]);
      if (method === "assistant.threads.setStatus") throw slackError("invalid_thread");
    },
  };
  assert.equal(await setAssistantStatus(client, "C_CHANNEL", "3.3", "is thinking…"), true);
  assert.equal(await setAssistantStatus(client, "C_CHANNEL", "3.3", "is using Bash…"), true);
  assert.equal(await setAssistantStatus(client, "C_CHANNEL", "3.3", ""), true);
  assert.deepEqual(calls, [
    ["agents.sessions.setStatus", "processing"],
    ["assistant.threads.setStatus", "is thinking…"], // refused once, then never asked again
    ["agents.sessions.setStatus", "active"],
  ]);
});

test("a transient native failure never strands a processing session, and the clear is never gated", async () => {
  const calls = [];
  let fail = false;
  const client = {
    apiCall: async (method, payload) => {
      calls.push([method, payload.status]);
      if (method === "agents.sessions.setStatus" && fail) throw slackError("internal_error");
      if (method === "assistant.threads.setStatus") throw slackError("invalid_thread"); // an ordinary channel thread
    },
  };
  assert.equal(await setAssistantStatus(client, "C_T", "7.7", "is thinking…"), true);
  fail = true;
  // A transient failure while already processing is not a refusal of the thread…
  assert.equal(await setAgentSessionStatus(client, { channel: "C_T", threadTs: "7.7", phrase: "is using Bash…", status: "processing" }), true);
  assert.equal(nativeSessionStatus("C_T", "7.7"), "processing");
  // …and a clear always reaches Slack, even for a thread whose activity writes were refused.
  assert.equal(await setAssistantStatus(client, "C_T", "9.9", "is thinking…"), false); // refused on both surfaces
  fail = false;
  await setAssistantStatus(client, "C_T", "7.7", "");
  await setAssistantStatus(client, "C_T", "9.9", "");
  // 7.7's first processing, 9.9's failed processing attempt, then both clears — no native write for
  // 7.7's phrase change while it was already processing.
  assert.deepEqual(calls.filter(([method]) => method === "agents.sessions.setStatus").map(([, status]) => status),
    ["processing", "processing", "active", "active"]);
  assert.equal(nativeSessionStatus("C_T", "7.7"), "active");
});

test("renames go native with the 200-character title and empty titles are ignored", async () => {
  const calls = [];
  const client = { apiCall: async (method, payload) => { calls.push([method, payload]); } };
  assert.equal(await renameAgentSession(client, { channel: "C1", threadTs: "1.1", title: "" }), false);
  assert.equal(await renameAgentSession(client, { channel: "C1", threadTs: "", title: "x" }), false);
  assert.equal(await renameAgentSession(client, { channel: "C1", threadTs: "1.1", title: `  ${"t".repeat(250)} ` }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "agents.sessions.rename");
  assert.equal(calls[0][1].title.length, 200);
});

test("stoppedSessionTarget reads the agent_session_stopped payload and rejects malformed ones", () => {
  assert.deepEqual(stoppedSessionTarget({ channel: "C1", thread_ts: "1.1", user: "U1", streaming_message_ts: ["1.2", "1.3"] }),
    { channel: "C1", threadTs: "1.1", user: "U1", streamingMessageTs: ["1.2", "1.3"] });
  // No thread names a code channel's one session (the whole channel); the handler decides whether
  // the channel is one. Only a missing channel is malformed.
  assert.deepEqual(stoppedSessionTarget({ channel: "C1", user: "U1" }), { channel: "C1", threadTs: "", user: "U1", streamingMessageTs: [] });
  assert.equal(stoppedSessionTarget({ thread_ts: "1.1" }), null);
  assert.equal(stoppedSessionTarget(null), null);
});

// A minimal Bolt double: records event/action handlers so the test can dispatch to them.
function fakeApp() {
  const events = new Map();
  const actions = [];
  return {
    events,
    actions,
    event: (name, handler) => events.set(name, handler),
    action: (matcher, handler) => actions.push({ matcher, handler }),
    dispatchAction(actionId, args) {
      const entry = actions.find(({ matcher }) => (matcher instanceof RegExp ? matcher.test(actionId) : matcher === actionId));
      assert.ok(entry, `no handler for ${actionId}`);
      return entry.handler(args);
    },
  };
}

test("the native Stop button stops only that thread for an authorized user and clears a stale session", async () => {
  const app = fakeApp();
  const stops = [];
  const statuses = [];
  const seen = new Set();
  registerAgentInterfaceHandlers(app, {
    botUserId: "UBOT",
    seenEvents: { add: (key) => (seen.has(key) ? false : (seen.add(key), true)) },
    authorizedControlEntry: async (channel, user) => (user === "U_OK" ? { slug: `slug-${channel}` } : null),
    stopRunsInChannel: async (_client, channel, slug, user, threadKey) => { stops.push({ channel, slug, user, threadKey }); return threadKey === "1.1" ? 1 : 0; },
    setAssistantStatus: async (_client, channel, threadTs, status) => { statuses.push([channel, threadTs, status]); return true; },
  });
  const handler = app.events.get("agent_session_stopped");
  assert.ok(handler);
  const client = {};
  await handler({ event: { channel: "C1", thread_ts: "1.1", user: "U_OK", event_ts: "1.5", streaming_message_ts: ["1.2"] }, client, body: { event_id: "Ev1" } });
  assert.deepEqual(stops, [{ channel: "C1", slug: "slug-C1", user: "U_OK", threadKey: "1.1" }]);
  assert.deepEqual(statuses, [], "a stopped run already clears its own session status");
  // Redelivered envelope: no second stop.
  await handler({ event: { channel: "C1", thread_ts: "1.1", user: "U_OK", event_ts: "1.5" }, client, body: { event_id: "Ev1" } });
  assert.equal(stops.length, 1);
  // Nothing running any more: the session is still moved off `processing`, which Slack never does on its own.
  await handler({ event: { channel: "C1", thread_ts: "2.2", user: "U_OK", event_ts: "2.5" }, client, body: { event_id: "Ev2" } });
  assert.equal(stops.length, 2);
  assert.deepEqual(statuses, [["C1", "2.2", ""]]);
  // An unauthorized user stops nothing and does not touch the session the run still owns.
  await handler({ event: { channel: "C1", thread_ts: "3.3", user: "U_NOPE", event_ts: "3.5" }, client, body: { event_id: "Ev3" } });
  assert.equal(stops.length, 2);
  assert.equal(statuses.length, 1);
  // The bot's own events and malformed payloads are ignored.
  await handler({ event: { channel: "C1", thread_ts: "4.4", user: "UBOT", event_ts: "4.5" }, client, body: { event_id: "Ev4" } });
  await handler({ event: { channel: "C1" }, client, body: { event_id: "Ev5" } });
  assert.equal(stops.length, 2);
  assert.equal(statuses.length, 1);
  assert.ok(app.events.get("agent_session_title_changed"));
});

test("👍/👎 feedback is acknowledged, and a press that changed nothing says who can change it", async () => {
  const app = fakeApp();
  const presses = [];
  // The thread belongs to U_OWNER: nobody else's press changes it.
  const act = async ({ body, parsed }) => {
    presses.push([body.user.id, parsed.verdict]);
    return body.user.id === "U_OWNER" ? { changed: true } : { changed: false, reason: "not-owner", ownerId: "U_OWNER" };
  };
  registerAgentInterfaceHandlers(app, { seenEvents: { add: () => true }, authorizedControlEntry: async () => null, stopRunsInChannel: async () => 0,
    onPositiveFeedback: act, onNegativeFeedback: act });
  const ephemerals = [];
  const client = { chat: { postEphemeral: async (payload) => { ephemerals.push(payload); } } };
  let acked = 0;
  const [block] = feedbackBlocks({ channel: "C1", threadTs: "1.1", authorId: "U_REQ" });
  const element = block.elements[0];
  const press = (user, value) => app.dispatchAction(REPLY_FEEDBACK_ACTION_ID, {
    ack: async () => { acked += 1; },
    body: { user: { id: user }, channel: { id: "C1" }, message: { ts: "1.9", thread_ts: "1.1" } },
    action: { action_id: REPLY_FEEDBACK_ACTION_ID, value },
    client,
  });
  await press("U_READER", element.negative_button.value);
  assert.equal(acked, 1);
  assert.equal(ephemerals.length, 1);
  assert.deepEqual([ephemerals[0].channel, ephemerals[0].user, ephemerals[0].thread_ts], ["C1", "U_READER", "1.1"]);
  assert.equal(ephemerals[0].text, "🕒 Not moved to Later. Only <@U_OWNER>, who started this thread, can move it to Later.");
  await press("U_READER", element.positive_button.value);
  assert.equal(ephemerals[1].text, "✅ Not marked done. Only <@U_OWNER>, who started this thread, can mark it done.");
  await press("U_OWNER", element.negative_button.value);
  assert.match(ephemerals[2].text, /^🕒 Moved to Later\./);
  await press("U_OWNER", element.positive_button.value);
  assert.equal(acked, 4);
  assert.equal(ephemerals.length, 3, "the owner's 👍 shows on the thread and needs no reply");
  assert.deepEqual(presses, [["U_READER", "down"], ["U_READER", "up"], ["U_OWNER", "down"], ["U_OWNER", "up"]]);
  assert.ok(!ephemerals.some((e) => /what was off/.test(e.text)), "a press is never answered as an opinion of the answer");
  // With no Done or Later action wired, a press is acknowledged and nothing is said.
  const bare = fakeApp();
  registerAgentInterfaceHandlers(bare, { seenEvents: { add: () => true }, authorizedControlEntry: async () => null, stopRunsInChannel: async () => 0 });
  let bareAcked = 0;
  await bare.dispatchAction(REPLY_FEEDBACK_ACTION_ID, { ack: async () => { bareAcked += 1; }, client,
    body: { user: { id: "U_READER" }, channel: { id: "C1" }, message: { ts: "1.9", thread_ts: "1.1" } },
    action: { action_id: REPLY_FEEDBACK_ACTION_ID, value: element.negative_button.value } });
  assert.equal(bareAcked, 1);
  assert.equal(ephemerals.length, 3);
  assert.deepEqual(parseFeedbackValue(element.positive_button.value), { verdict: "up", channel: "C1", threadTs: "1.1", authorId: "U_REQ" });
  assert.equal(parseFeedbackValue("meh"), null);
  // Row buttons and composed-reply links are URL buttons: acknowledged, nothing else.
  let ackedUrl = 0;
  await app.dispatchAction("cg_table_row_3_1", { ack: async () => { ackedUrl += 1; } });
  await app.dispatchAction("cg_reply_link_0", { ack: async () => { ackedUrl += 1; } });
  assert.equal(ackedUrl, 2);
  assert.ok(TABLE_ROW_ACTION_PATTERN.test("cg_table_row_0_0") && !TABLE_ROW_ACTION_PATTERN.test("cg_table_rows"));
  assert.ok(REPLY_LINK_ACTION_PATTERN.test("cg_reply_link_2") && !REPLY_LINK_ACTION_PATTERN.test("cg_reply_feedback"));
});

test("the reply footer ends with the feedback controls unless asked for the plain form", () => {
  const result = { durationMs: 5, usage: { input_tokens: 1, output_tokens: 1 } };
  const context = { channel: "C1", threadTs: "1.1", authorId: "U1" };
  assert.deepEqual(footerBlocks(result, context).map((block) => block.type), ["context", "actions", "context_actions"]);
  assert.deepEqual(footerBlocks(result, context, { feedback: false }).map((block) => block.type), ["context", "actions"]);
  assert.deepEqual(footerBlocks(result, {}).map((block) => block.type), ["context"], "no channel, no controls at all");
  const [feedback] = feedbackBlocks(context);
  assert.equal(feedback.elements[0].type, "feedback_buttons");
  assert.equal(feedback.elements[0].positive_button.text.text, "Mark as done (thread owner only)");
  assert.equal(feedback.elements[0].negative_button.text.text, "Move to Later (thread owner only)");
  assert.equal(feedback.elements[0].positive_button.accessibility_label, "Mark conversation as done (thread owner only)");
  assert.equal(feedback.elements[0].negative_button.accessibility_label, "Move conversation to Later (thread owner only)");
});

test("the manifest subscribes to the agent session events and registers /model", () => {
  const manifest = JSON.parse(readFileSync(new URL("../slack-app-manifest.json", import.meta.url), "utf8"));
  const events = manifest.settings.event_subscriptions.bot_events;
  assert.ok(events.includes("agent_session_stopped"), "the Stop button needs this subscription");
  assert.ok(events.includes("agent_session_title_changed"));
  assert.ok(manifest.oauth_config.scopes.bot.includes("assistant:write"));
  assert.ok(manifest.oauth_config.scopes.bot.includes("chat:write"));
  assert.ok(manifest.oauth_config.scopes.bot.includes("chat:write.customize"));
  assert.ok(manifest.features.slash_commands.some((command) => command.command === "/model"));
});

test("terminal native active follows compatibility clear and can override delivery side effects", async () => {
  let actual = "processing";
  const calls = [];
  const client = { apiCall: async (method, payload) => {
    calls.push(method);
    actual = method === "agents.sessions.setStatus" ? payload.status : "processing";
  } };
  await setAgentSessionStatus(client, { channel: "C_FINAL", threadTs: "1", phrase: "working" });
  await setAgentSessionStatus(client, { channel: "C_FINAL", threadTs: "1" });
  assert.equal(actual, "active", "legacy clear cannot undo native completion");
  actual = "processing"; // failed stream attempt changed Slack after the pre-delivery clear
  await setAgentSessionStatus(client, { channel: "C_FINAL", threadTs: "1", force: true });
  assert.equal(actual, "active");
  assert.equal(calls.at(-1), "agents.sessions.setStatus");
});

test("an obsolete terminal clear cannot overwrite its successor after a slow legacy request", async () => {
  let owner = "old";
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const writes = [];
  const client = { apiCall: async (method, payload) => {
    writes.push([method, payload.status]);
    if (method === "assistant.threads.setStatus" && payload.status === "") await gate;
  } };
  const oldClear = setAgentSessionStatus(client, { channel: "C_OWNER", threadTs: "1", force: true, isCurrent: () => owner === "old" });
  owner = "new";
  const successor = setAgentSessionStatus(client, { channel: "C_OWNER", threadTs: "1", phrase: "working", isCurrent: () => owner === "new" });
  release();
  await Promise.all([oldClear, successor]);
  assert.deepEqual(writes.filter(([method]) => method === "agents.sessions.setStatus").map(([, status]) => status), ["processing"]);
});

test("an obsolete activity write cannot disable its healthy successor's status", async () => {
  const calls = [];
  const client = { apiCall: async (method, payload) => { calls.push([method, payload.status]); } };
  await setAssistantStatus(client, "C_OBSOLETE_ACTIVITY", "1", "working", [], { isCurrent: () => false });
  await setAssistantStatus(client, "C_OBSOLETE_ACTIVITY", "1", "working", [], { isCurrent: () => true });
  assert.ok(calls.some(([method, status]) => method === "agents.sessions.setStatus" && status === "processing"));
});
