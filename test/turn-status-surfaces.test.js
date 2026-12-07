// Characterization of the three progress surfaces: for one recorded turn of each harness, the
// exact status texts Slack's assistant status line, Slack's task card (its liveness row carries
// the last activity) and the Teams / Google Chat heartbeat produce, step by step.
//
// The recordings under test/fixtures/turn-events/ are harness standard output (Claude Code
// stream-json lines, `codex exec --json` lines) run through the real normalizers, plus the events
// that never come from standard output (the run queue, the stall watchdog, gateway notices) as
// `{"gateway_event": …}` lines at the point they would arrive. expected-status.json was captured
// from the surfaces BEFORE they shared src/gateway/turn-status.ts and must stay byte-identical:
// regenerate it (UPDATE_TURN_STATUS_TEXTS=1) only for an intended, reviewed wording change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { startProgress } = await import("../src/slack/app.js");
const { createConversationProgress } = await import("../src/platforms/conversation-progress.js");
const { createStreamConsumer } = await import("../src/engines/stream.js");
const { progressFromCodexEvent, createCodexProgressState } = await import("../src/engines/codex.js");
const { isTurnEvent } = await import("../src/engines/events.ts");

const fixture = (name) => new URL(`./fixtures/turn-events/${name}`, import.meta.url);
const lines = (name) => readFileSync(fixture(name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const expectedFile = fixture("expected-status.json");

// One recording → the ordered callbacks a runner would have made: { delta } or { event }.
function recordedTurn(harness) {
  const steps = [];
  const onDelta = (delta) => steps.push({ delta });
  const onEvent = (event) => steps.push({ event });
  if (harness === "claude") {
    const stream = createStreamConsumer({ onDelta, onEvent });
    for (const line of lines("claude-turn.ndjson")) {
      if (line.gateway_event) onEvent(line.gateway_event);
      else stream.consume(line);
    }
  } else {
    const state = createCodexProgressState();
    for (const line of lines("codex-turn.ndjson")) {
      if (line.gateway_event) { onEvent(line.gateway_event); continue; }
      const progress = progressFromCodexEvent(line, state);
      if (progress?.delta) onDelta(progress.delta);
      for (const event of [progress?.event, ...(progress?.events || [])]) if (event) onEvent(event);
    }
  }
  return steps;
}

const stepName = (step) => (step.event ? `event:${step.event.kind}` : "delta");
const drain = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

let channelSeq = 0;

// Slack: every status write and every task-card row, per step. Each step is followed by one
// 20-second liveness tick, which is what puts the card's last activity on the screen.
async function slackTexts(t, steps, runtime) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const status = [];
  const rows = [];
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => { for (const chunk of payload?.chunks || []) if (chunk.type === "task_update") rows.push(chunk); },
    stop: async () => {},
  };
  const client = {
    apiCall: async (method, payload) => {
      if (method === "assistant.threads.setStatus") status.push({ status: payload.status, loading: payload.loading_messages?.[0] ?? null });
      else if (method === "agents.sessions.setStatus") status.push({ native: payload.username ?? null });
    },
    chatStream: () => streamer,
    chat: { postMessage: async () => ({ ts: "1720000000.000200" }), update: async () => {}, delete: async () => {} },
  };
  const progress = startProgress("stream", client, `C_TURN_STATUS_${++channelSeq}`, "1720000000.000000", { authorId: "U123", teamId: "T123", dir: null });
  await drain();
  const out = [];
  const capture = async (input, apply) => {
    const statusAt = status.length, rowsAt = rows.length;
    apply();
    await drain();
    t.mock.timers.tick(20_000);
    await drain();
    out.push({
      input,
      status: status.slice(statusAt),
      rows: rows.slice(rowsAt).map((row) => ({ id: row.id, title: row.title ?? null, status: row.status ?? null })),
    });
  };
  await capture("runtime", () => progress.onRuntimeResolved(runtime));
  for (const step of steps) {
    await capture(stepName(step), () => (step.event ? progress.onEvent(step.event) : progress.onDelta(step.delta)));
  }
  t.mock.timers.reset();
  return out;
}

// Teams / Google Chat: every heartbeat text written, per step, five seconds apart.
async function conversationTexts(t, steps, runtime, { working }) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const writes = [];
  const record = async ({ text }) => { writes.push(text); };
  const connector = { ...(working ? { progressStyle: "working" } : {}), edit: record, post: record };
  const adapter = { id: "fixture", capabilities: { editsPerSecond: 1, messageEdit: true }, formatOutbound: (text) => ({ chunks: [{ text }] }) };
  const progress = createConversationProgress({
    connector, adapter, log: { warn() {} },
    message: { rawConversationId: "conversation-1", threadKey: "thread-1" },
    placeholder: { messageId: "placeholder-1", conversationId: "conversation-1", threadKey: "thread-1" },
  });
  const out = [];
  const capture = async (input, apply) => {
    const at = writes.length;
    t.mock.timers.tick(5_000);
    await drain();
    apply();
    await drain();
    out.push({ input, text: writes.slice(at) });
  };
  await capture("runtime", () => progress.runtime(runtime));
  for (const step of steps) {
    // conversation-turn.ts reports a streamed delta as plain activity.
    await capture(stepName(step), () => (step.event ? progress.event(step.event) : progress.activity()));
  }
  await progress.stop();
  t.mock.timers.reset();
  return out;
}

const RUNTIMES = {
  claude: { engine: "claude", model: "claude-opus-4-8", effort: "high" },
  codex: { engine: "codex", model: "gpt-5.5", effort: "medium" },
};
const expected = process.env.UPDATE_TURN_STATUS_TEXTS ? {} : JSON.parse(readFileSync(expectedFile, "utf8"));
const captured = {};

for (const harness of ["claude", "codex"]) {
  test(`${harness}: the recording normalizes into typed turn events`, () => {
    const events = recordedTurn(harness).filter((step) => step.event).map((step) => step.event);
    assert.ok(events.length > 10, "the recording produces a real turn's worth of events");
    for (const event of events) assert.ok(isTurnEvent(event), `not a TurnEvent: ${JSON.stringify(event)}`);
  });

  for (const [surface, run] of [
    ["slack", (t, steps) => slackTexts(t, steps, RUNTIMES[harness])],
    ["conversationWorking", (t, steps) => conversationTexts(t, steps, RUNTIMES[harness], { working: true })],
    ["conversationPlain", (t, steps) => conversationTexts(t, steps, RUNTIMES[harness], { working: false })],
  ]) {
    test(`${harness}: ${surface} shows exactly the recorded status texts`, async (t) => {
      const got = await run(t, recordedTurn(harness));
      (captured[harness] ||= {})[surface] = got;
      if (process.env.UPDATE_TURN_STATUS_TEXTS) return;
      assert.deepEqual(got, expected[harness][surface]);
      assert.equal(JSON.stringify(got), JSON.stringify(expected[harness][surface]), "byte-identical status texts");
    });
  }
}

test("the recorded status texts cover every status wording of each surface", { skip: Boolean(process.env.UPDATE_TURN_STATUS_TEXTS) }, () => {
  const all = JSON.stringify(expected);
  for (const phrase of [
    // Slack status line
    "is using Bash(npm test)…", "hit an error in Read(parser.ts)…", "finished gateway · search_channel_memory(deploy steps)…",
    "is thinking…", "is thinking — ", "is waiting — quiet for", "is waiting — the harness has been logging without progress for",
    "is waiting — waiting to resume after gateway restart", "⚠️ ", "is queued — 3 runs ahead…", "is queued — every run slot is busy…",
    "is coordinating 2 agents…", "is coordinating 1 agent…", "is gathering information…", "is putting it all together…",
    // Slack card liveness row
    "waiting for a free run slot — 3 ahead of this one", "waiting for a free run slot", "Read(parser.ts) failed", "finished Bash(npm test)",
    "launched audit tests", "subagent failed", "test_auditor completed", "thinking — ", "the harness is still logging", "still connected", "composed the reply (",
    "subagents running · ", "1 subagent running · ",
    // Teams / Google Chat heartbeat
    "Using Bash", "Error in Read", "Finished gateway · search_channel_memory", "Thinking", "Waiting for a gateway run slot (position 3)",
    "Working; waiting for the engine", "subagent(s) running",
  ]) assert.ok(all.includes(JSON.stringify(phrase).slice(1, -1)), `no recorded step shows: ${phrase}`);
});

test("write the recorded status texts", { skip: !process.env.UPDATE_TURN_STATUS_TEXTS }, () => {
  writeFileSync(expectedFile, `${JSON.stringify(captured, null, 1)}\n`);
});
