// Recorded Codex JSONL streams → the TurnEvents, deltas and outcome the runner produces for them.
//
// Written before the Codex event and failure mapping moved out of src/engines/codex.js
// (src/engines/codex-events.ts): the golden file was recorded against the unmoved code, and a move
// must leave every entry unchanged. Two layers:
//   1. Whole streams through the REAL runner: a generic stub `codex` replays a recorded stream
//      (stdout lines, stderr lines, the -o answer file, the exit code or a hang) and the test records
//      what runCodex emitted (onDelta, onEvent) and how it ended (content, or the error's message and
//      its classification facts, replaySafe included). Covers the stub streams of the e2e tests, a
//      collaboration/sub-agent stream and credential failures before and after a tool.
//   2. Single events through the pure mappers, one shared progress state per sequence — the shapes a
//      whole stream cannot reach deterministically (every collab envelope, provider error bodies).
//
// Regenerate ONLY when a behaviour change is intended and reviewed:
//   UPDATE_CODEX_EVENT_STREAMS=1 node scripts/run-tests.mjs test/codex-event-streams.test.js
import path from "node:path";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const goldenFile = path.join(projectRoot, "test", "fixtures", "codex-event-streams.json");
ensureTestEnv();

// The replaying stub. Its directory goes first on PATH, so it is the `codex` the runner spawns.
const stubBin = tempDir("cg-codex-streams-bin-");
writeFileSync(path.join(stubBin, "codex"), `#!/bin/sh
while [ "$1" = "-c" ]; do shift 2; done
if [ "$1" = "features" ] && [ "$2" = "list" ]; then
  printf '%s\\n' 'network_proxy experimental false'
  exit 0
fi
out=""
previous=""
dir=""
for arg in "$@"; do
  if [ "$previous" = "-o" ]; then out="$arg"; fi
  case "$arg" in *CG_STREAM_DIR=*) dir=$(printf '%s' "$arg" | sed -n 's/.*CG_STREAM_DIR=\\([^ ]*\\).*/\\1/p') ;; esac
  previous="$arg"
done
[ -f "$dir/stderr" ] && cat "$dir/stderr" >&2
[ -f "$dir/stdout" ] && cat "$dir/stdout"
[ -f "$dir/out" ] && [ -n "$out" ] && cp "$dir/out" "$out"
[ -f "$dir/hang" ] && exec sleep 30
exit "$(cat "$dir/exit" 2>/dev/null || echo 0)"
`);
chmodSync(path.join(stubBin, "codex"), 0o755);
process.env.PATH = `${stubBin}${path.delimiter}${process.env.PATH || ""}`;

const { useFakeRuntime, fakeTarget } = await import("./runtime-fake.js");
const fakeBackend = await useFakeRuntime();
const codex = await import("../src/engines/codex.js");
const { runCodex } = codex;
const events = await import("../src/engines/codex-events.ts");
const { classifyCodexFailure, codexTurnError, createCodexProgressState, progressFromCodexEvent } = events;
const { classifyCodexLiveStderr, codexDiagnosticLine, codexProcessFailureMessage, isCodexResourceFailure, withoutNodeRuntimeNoise } = events;

const line = (value) => JSON.stringify(value);
const SECTIONS = [{ type: "text", markdown: "**Spend** rose 12%." }, { type: "divider" }];
const PROGRESS = { title: "Release", steps: [{ id: "a", title: "Build", status: "complete" }, { id: "b", title: "Test", status: "in_progress" }] };

// ── 1. Whole streams ───────────────────────────────────────────────────────────

const STREAMS = [
  {
    name: "plain reply with a gateway tool (the e2e stub's default turn)",
    stdout: [
      { type: "thread.started", thread_id: "codex-stub-session" },
      { type: "item.started", item: { type: "mcp_tool_call", server: "gateway", tool: "slack_channel_history" } },
      { type: "item.completed", item: { id: "item_answer", type: "agent_message", text: "Codex stub reply" } },
      { type: "turn.completed", usage: { input_tokens: 9, output_tokens: 3 } },
    ],
    out: "Codex stub reply",
  },
  {
    name: "two message segments, reasoning, a shell command and a failed MCP call",
    stdout: [
      { type: "thread.started", thread_id: "codex-stub-segments" },
      { type: "item.started", item: { id: "r0", type: "reasoning" } },
      { type: "item.completed", item: { id: "r0", type: "reasoning", text: "**Checking the folder layout**\n\nI should list the files first." } },
      { type: "item.started", item: { id: "c0", type: "command_execution", command: "ls -la" } },
      { type: "item.completed", item: { id: "c0", type: "command_execution", command: "ls -la", exit_code: 0, status: "completed" } },
      { type: "item.started", item: { id: "m0", type: "mcp_tool_call", server: "composio", tool: "SEARCH" } },
      { type: "item.completed", item: { id: "m0", type: "mcp_tool_call", server: "composio", tool: "SEARCH", error: { message: "boom" } } },
      { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Each channel runs in its own container, which isolates conversations." } },
      { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "ChannelGate isolates each Slack channel in its own folder." } },
      { type: "turn.completed", usage: { input_tokens: 9, output_tokens: 3 } },
    ],
    out: "ChannelGate isolates each Slack channel in its own folder.",
  },
  {
    name: "commentary and final phases with streamed deltas",
    stdout: [
      { type: "thread.started", thread_id: "codex-stub-phases" },
      { type: "item.started", item: { id: "p0", type: "agent_message", phase: "commentary" } },
      { type: "item.delta", item_id: "p0", delta: { text: "Looking at the logs." } },
      { type: "item.completed", item: { id: "p0", type: "agent_message", text: "Looking at the logs.", phase: "commentary" } },
      { type: "item.delta", item: { id: "p1", type: "agent_message", phase: "final_answer" }, delta: { text: "The fix " } },
      { type: "item.delta", item: { id: "p1", type: "agent_message", phase: "final_answer" }, delta: { text: "is in." } },
      { type: "turn.completed", usage: { input_tokens: 4, output_tokens: 2 } },
    ],
  },
  {
    name: "progress report and composed reply tools become their own events",
    stdout: [
      { type: "thread.started", thread_id: "codex-stub-tools" },
      { type: "item.started", item: { id: "rp", type: "mcp_tool_call", server: "gateway", tool: "report_progress", arguments: PROGRESS } },
      { type: "item.completed", item: { id: "rp", type: "mcp_tool_call", server: "gateway", tool: "report_progress", status: "completed" } },
      { type: "item.started", item: { id: "rb", type: "mcp_tool_call", server: "gateway", tool: "slack_compose_reply", arguments: JSON.stringify({ sections: SECTIONS }) } },
      { type: "item.completed", item: { id: "rb", type: "mcp_tool_call", server: "gateway", tool: "slack_compose_reply", status: "completed" } },
      { type: "item.started", item: { id: "bad", type: "mcp_tool_call", server: "gateway", tool: "report_progress", arguments: "{not json" } },
      { type: "item.completed", item: { id: "a", type: "agent_message", text: "Done." } },
      { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 1 } },
    ],
    out: "Done.",
  },
  {
    name: "collaboration and sub-agent events",
    stdout: [
      { type: "thread.started", thread_id: "codex-stub-collab" },
      { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "I will ask both reviewers." } },
      { type: "item.started", item: { id: "spawn_1", type: "collab_tool_call", tool: "spawn_agent", arguments: line({ task_name: "reviewer-a", description: "Review the API" }), receiver_thread_ids: [], agents_states: {}, status: "in_progress" } },
      { type: "item.completed", item: { id: "spawn_1", type: "collab_tool_call", tool: "spawn_agent", arguments: line({ task_name: "reviewer-a" }), receiver_thread_ids: ["thr-a"], agents_states: { "thr-a": { status: "running" } }, status: "completed" } },
      { type: "item.started", item: { id: "spawn_2", type: "collab_tool_call", tool: "spawn", receiver_agents: [{ thread_id: "thr-b", agent_nickname: "Reviewer B" }], status: "in_progress" } },
      { type: "item.completed", item: { id: "spawn_2", type: "collab_tool_call", tool: "spawn", status: "failed", error: { message: "spawn refused" } } },
      { type: "item.started", item: { id: "wait_1", type: "collab_tool_call", tool: "wait", receiver_thread_ids: ["thr-a", "thr-b"], receiver_agents: [{ thread_id: "thr-b", agent_nickname: "Reviewer B" }], status: "in_progress" } },
      { type: "item.completed", item: { id: "wait_1", type: "collab_tool_call", tool: "wait", agents_states: { "thr-a": { status: "completed" }, "thr-b": { status: "errored", message: "crashed hard" } }, status: "completed" } },
      { type: "item.started", item: { id: "wait_2", type: "collab_tool_call", tool: "wait", receiver_thread_ids: [], agents_states: {}, status: "in_progress" } },
      { type: "item.completed", item: { id: "wait_2", type: "collab_tool_call", tool: "wait", receiver_thread_ids: [], agents_states: {}, status: "completed" } },
      { type: "item.completed", item: { id: "close_1", type: "collab_tool_call", tool: "close_agent", agents_states: { "thr-a": { status: "shutdown" } }, status: "completed" } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", id: "subagent-completed-1", agent_thread_id: "thr-c", call_id: "call-c", kind: "completed", agent_path: "/root/reviewer-c", description: "Checked the docs" } } },
      { type: "response_item", payload: { type: "function_call", namespace: "collaboration", name: "spawn_agent", call_id: "call-d", arguments: line({ agent_type: "explorer", description: "Map the repo", message: "ENCRYPTED" }) } },
      { type: "response_item", payload: { type: "function_call", namespace: "collaboration", name: "wait_agent", call_id: "call-e", arguments: "{}" } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "CollabAgentToolCall", id: "send_1", tool: "send_input", receiverThreadIds: ["thr-a"], status: "inProgress" } } },
      { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "Both reviews are in." } },
      { type: "turn.completed", usage: { input_tokens: 90, output_tokens: 12 } },
    ],
    out: "Both reviews are in.",
  },
  {
    name: "credential lost before any tool, said on stderr while the process hangs",
    stderr: ["ERROR: not logged in. Run `codex login` to authenticate."],
    hang: true,
  },
  {
    name: "credential refused as a JSON event before any tool",
    stdout: [
      { type: "thread.started", thread_id: "codex-stub-auth" },
      { type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: token expired", type: "unauthorized" } },
    ],
    exit: 1,
  },
  {
    name: "credential refused as a JSON event after a tool ran",
    stdout: [
      { type: "thread.started", thread_id: "codex-stub-auth-tool" },
      { type: "item.started", item: { id: "tool-before-auth", type: "command_execution", command: "already-ran" } },
      { type: "error", status: 401, error: { message: "Your authentication token has expired. Please sign in again." } },
    ],
    exit: 1,
  },
  {
    name: "usage limit as a JSON error event",
    stdout: [{ type: "error", error: { type: "usage_limit_reached", message: "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 20th, 2026 6:35 AM." } }],
    exit: 1,
  },
  {
    name: "usage limit printed on stderr with a nonzero exit",
    stderr: ["You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 20th, 2026 6:35 AM."],
    exit: 1,
  },
  {
    name: "model rejection carried as a provider response body",
    stdout: [{ type: "turn.failed", error: { message: line({ type: "error", status: 400, error: { type: "invalid_request_error", message: "The 'gpt-5.6' model is not supported when using Codex with a ChatGPT account." } }) } }],
    exit: 1,
  },
  {
    name: "native ChatGPT model refusal after streamed output",
    stdout: [
      { type: "item.completed", item: { id: "answer-before", type: "agent_message", text: "Partial answer" } },
      { type: "turn.failed", error: { message: "The 'gpt-5.6' model is not supported when using Codex with a ChatGPT account.", codex_error_info: "model_not_found" } },
    ],
    exit: 1,
  },
  {
    name: "capacity refusal as a plain string",
    stdout: [{ type: "turn.failed", error: "Selected model is at capacity. Please try a different model." }],
    exit: 1,
  },
  {
    name: "transient 404 outage",
    stdout: [{ type: "error", message: "unexpected status 404 Not Found: Unknown error, url: https://chatgpt.com/backend-api/codex/responses, cf-ray: stub" }],
    exit: 1,
  },
  {
    name: "reconnect notice recovered by a completed turn",
    stdout: [
      { type: "thread.started", thread_id: "codex-stub-reconnect" },
      { type: "error", message: "Reconnecting... 2/5 (unexpected status 429 Too Many Requests)" },
      { type: "item.completed", item: { id: "ok", type: "agent_message", text: "Recovered." } },
      { type: "turn.completed", usage: { input_tokens: 3, output_tokens: 1 } },
    ],
    out: "Recovered.",
  },
  {
    name: "reconnect notice that never recovers",
    stdout: [{ type: "error", message: "Reconnecting... 5/5 (stream disconnected before completion)" }],
    exit: 1,
  },
  {
    name: "unclassified failure after a tool, with node runtime noise on stderr",
    stdout: [{ type: "item.started", item: { id: "t", type: "command_execution", command: "make" } }],
    stderr: [
      "(node:1822) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental, expect them to change at any time.",
      "Reading additional input from stdin...",
      "fatal: something unexpected happened",
    ],
    exit: 2,
  },
];

const ERROR_FACTS = ["engine", "providerError", "providerCode", "providerStatus", "providerKind", "replaySafe", "toolUseCount", "errorCode", "exitCode", "partialContent"];

async function play(stream, index) {
  const dir = tempDir("cg-codex-stream-");
  if (stream.stdout) writeFileSync(path.join(dir, "stdout"), `${stream.stdout.map((value) => (typeof value === "string" ? value : line(value))).join("\n")}\n`);
  if (stream.stderr) writeFileSync(path.join(dir, "stderr"), `${stream.stderr.join("\n")}\n`);
  if (stream.out) writeFileSync(path.join(dir, "out"), stream.out);
  if (stream.hang) writeFileSync(path.join(dir, "hang"), "");
  writeFileSync(path.join(dir, "exit"), String(stream.exit ?? 0));
  const target = fakeTarget(fakeBackend, `codex-streams-${index}`, { platform: "slack", channelId: `D_CODEX_STREAMS_${index}` });
  mkdirSync(target.artifactDir, { recursive: true });
  const emitted = [];
  const notes = [];
  const outcome = await runCodex({
    cwd: projectRoot,
    prompt: `replay CG_STREAM_DIR=${dir}`,
    sessionId: "",
    isNewSession: true,
    clean: true,
    timeoutMs: 20_000,
    maxSilenceMs: 20_000,
    target,
    artifactDir: target.artifactDir,
    onDelta: (delta) => emitted.push({ delta }),
    onEvent: (event) => {
      // Liveness and stderr notes ride a separate pipe and a timer: their position relative to the
      // stdout events is not part of what the mapping decides, so they are kept apart.
      if (event.kind === "quiet") return;
      if (event.kind === "engine_note") notes.push(event);
      else emitted.push({ event });
    },
  }).then(
    (result) => ({ content: result.content, sessionId: result.sessionId, toolUseCount: result.toolUseCount }),
    (error) => ({
      error: error.message,
      ...(error.name === "AbortError" ? { name: error.name } : {}),
      details: Object.fromEntries(ERROR_FACTS.filter((key) => error.details?.[key] !== undefined).map((key) => [key, error.details[key]])),
    }),
  );
  return { emitted, notes, outcome };
}

// ── 2. Single events through the pure mappers ──────────────────────────────────

const SEQUENCES = {
  "exec envelope items": [
    { type: "item.started", item: { id: "c1", type: "command_execution" } },
    { type: "item.completed", item: { id: "c1", type: "command_execution", status: "failed" } },
    { type: "item.completed", item: { id: "c2", type: "command_execution", command: "npm test", status: "declined" } },
    { type: "item.started", item: { id: "m1", type: "mcp_tool_call", tool_name: "lonely" } },
    { type: "item.started", item: { id: "m2", type: "mcp_tool_call", server: "only-server" } },
    { type: "item.started", item: { type: "mcp_tool_call" } },
    { type: "item.completed", item: { id: "m3", type: "mcp_tool_call", server: "gateway", tool: "x", status: "Interrupted" } },
    { type: "item.started", item: { type: "thinking" } },
    { type: "item.completed", item: { type: "reasoning" } },
    { type: "item.completed", item: { type: "reasoning", text: "Plain reasoning without a heading that goes on for a while." } },
    { type: "item.completed", item: { id: "web", type: "web_search", query: "x" } },
    { type: "item.completed", item: { id: "fc", type: "file_change" } },
    { type: "turn.started" },
    { type: "agent_message_delta", text: "loose " },
    { type: "agent_message_delta", text: "delta" },
    { type: "item.completed", item: { id: "after", type: "agent_message", text: "\n\nNext paragraph." } },
    { type: "item.completed", item: { id: "empty", type: "agent_message", text: "" } },
    { type: "item.updated", item: { id: "u1", type: "agent_message", text: "updated text" } },
    { type: "unrelated", text: "ignored" },
    null,
    {},
  ],
  "message segment boundaries": [
    { type: "item.delta", item_id: "s1", delta: { text: "First line\n" } },
    { type: "item.delta", item_id: "s1", delta: { text: "continues" } },
    { type: "item.delta", item_id: "s2", delta: { text: "second segment\n" } },
    { type: "item.completed", item: { id: "s3", type: "agent_message", text: "third" } },
    { type: "item.delta", itemId: "s4", delta: { text: "\n\nfourth" } },
  ],
  "collaboration envelopes": [
    { type: "item.started", item: { id: "sp0", type: "collab_tool_call", tool: "spawn_agent" } },
    { type: "item.completed", item: { id: "sp0", type: "collab_tool_call", tool: "spawn_agent", receiver_thread_id: "thr-x", agents_states: { "thr-x": { status: "pending_init" } } } },
    { type: "item.completed", item: { type: "collab_tool_call", tool: "spawn_agent" } },
    { type: "item.started", item: { id: "si", type: "CollabAgentToolCall", name: "Send-Input", receiverAgents: [{ threadId: "thr-x", nickname: "X" }, { threadId: "thr-y", agent_role: "worker" }] } },
    { type: "item.completed", item: { id: "si", type: "collab_tool_call", tool: "send_input", receiverThreadIds: ["thr-x"] } },
    { type: "item.completed", item: { id: "ra", type: "collab_tool_call", tool: "resume_agent", agentsStates: { "thr-x": { status: "not_found", message: "gone" }, "thr-y": { status: "Completed", message: "kept quiet" } } } },
    { type: "item.completed", item: { id: "odd", type: "collab_tool_call", tool: "mystery", status: "completed" } },
    { type: "item.updated", item: { id: "upd", type: "collab_tool_call", tool: "wait" } },
    { type: "item.started", item: { id: "args", type: "collab_tool_call", tool: "spawn_agent", arguments: { name: "named-by-object" } } },
    { type: "item.started", item: { id: "badargs", type: "collab_tool_call", tool: "spawn_agent", arguments: "[1,2]" } },
    { type: "event_msg", payload: { type: "SubAgentActivity", id: "sa-start", newThreadId: "thr-z", callId: "call-z", agentStatus: "running", taskName: "zed" } },
    { type: "event_msg", payload: { type: "SubAgentActivity" } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", eventId: "only-item", status: "Cancelled", summary: "stopped early" } } },
    { type: "event_msg", payload: { type: "function_call", namespace: "Collaboration", name: "spawn", id: "fc-id", arguments: { task_name: "obj" } } },
    { type: "event_msg", payload: { type: "function_call", namespace: "collaboration", name: "spawn_agent", arguments: "" } },
    { type: "event_msg", payload: { type: "function_call", namespace: "other", name: "spawn_agent", call_id: "nope" } },
  ],
};

const ERROR_EVENTS = [
  { type: "error", message: "unexpected status 404 Not Found: Unknown error" },
  { type: "error", message: "Reconnecting... 3/5 (unexpected status 503 Service Unavailable)" },
  { type: "error", error: { type: "usage_limit_reached", message: "You've hit your usage limit." } },
  { type: "turn.failed", error: "Selected model is at capacity. Please try a different model." },
  { type: "turn.failed", error: { message: "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.", codex_error_info: "model_not_found" } },
  { type: "turn.failed", error: { message: line({ type: "error", status: 400, error: { type: "invalid_request_error", message: "The 'gpt-x' model does not exist" } }) } },
  { type: "turn.failed", error: { message: line({ type: "error", error: { codex_error_info: "usage_limit_exceeded", message: "quota" } }) } },
  { type: "error", status: 403, error: { code: "forbidden", message: "Forbidden" } },
  { type: "error", error: { message: "internal_server_error" } },
  { type: "error", status: 400, error: { type: "invalid_request_error", message: "bad parameter" } },
  { type: "turn.failed" },
  { type: "item.completed", message: "plain message without a provider shape" },
  {},
];

const FAILURE_INPUTS = [
  { message: "unexpected status 429 Too Many Requests" },
  { message: "unexpected status 404 Not Found: model gpt-x not found" },
  { message: "x", providerType: "model_not_found" },
  { message: "The model gpt-x does not exist", status: 404 },
  { message: "Reconnecting... 1/5 (unexpected status 401 Unauthorized)" },
  { message: "stream disconnected before completion" },
  { message: "socket hang up" },
  { message: "x", status: 502 },
  { message: "x", status: 409 },
  { message: "x", status: 400 },
  { message: "run `codex login` to continue" },
  { message: "x", providerType: "insufficient_quota" },
  { message: "x", providerType: "response_stream_disconnected" },
  { message: "The 'gpt-x' model is not supported when using Codex with a ChatGPT account." },
  { message: "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.", source: "stderr" },
  { message: "stream error: unexpected status 401 Unauthorized; retrying 1/5", source: "stderr" },
  { message: "ERROR: not logged in. Run `codex login`", source: "stderr" },
  { message: "You've hit your usage limit.", source: "stderr" },
  { message: "connection reset by peer; retrying", source: "stderr" },
  {},
];

const STDERR_LINES = [
  "ERROR: not logged in. Run `codex login` to authenticate.",
  "token refresh failed: 400",
  "Your refresh token has expired",
  "mcp server said 401 Unauthorized",
  "2026-12-06T10:00:00.000Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: \"Rejected(\\\"Failed to create unified exec process: Resource temporarily unavailable (os error 11)\\\")\" }",
  "exec_command failed: CreateProcess Failed to create unified exec process: Resource temporarily unavailable",
  "(node:9) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental\nWARN retrying request with token sk-abcdefghijklmnopqrstuvwx\nplain trailing line",
  "Untrusted project-local configuration is disabled. Run `codex exec --trust`\njust a line",
  "",
];

function mapSequence(sequence) {
  const state = createCodexProgressState();
  return sequence.map((event) => progressFromCodexEvent(event, state));
}

function recordPure() {
  return {
    sequences: Object.fromEntries(Object.entries(SEQUENCES).map(([name, sequence]) => [name, mapSequence(sequence)])),
    stateless: SEQUENCES["message segment boundaries"].map((event) => progressFromCodexEvent(event)),
    turnErrors: ERROR_EVENTS.map((event) => codexTurnError(event)),
    failures: FAILURE_INPUTS.map((input) => classifyCodexFailure(input)),
    stderr: STDERR_LINES.map((text) => ({
      live: classifyCodexLiveStderr(text),
      resource: isCodexResourceFailure(text),
      diagnostic: codexDiagnosticLine(text),
      clean: withoutNodeRuntimeNoise(text),
    })),
    processMessages: ["usage_limit", "authentication", "other"].map((kind) => codexProcessFailureMessage(kind, STDERR_LINES[6])),
  };
}

// ── The comparison ─────────────────────────────────────────────────────────────

const update = process.env.UPDATE_CODEX_EVENT_STREAMS === "1";
const golden = update ? { streams: {} } : JSON.parse(readFileSync(goldenFile, "utf8"));
const recorded = { streams: {} };

for (const [index, stream] of STREAMS.entries()) {
  test(`codex stream: ${stream.name}`, async () => {
    const played = await play(stream, index + 1);
    recorded.streams[stream.name] = played;
    if (!update) assert.deepEqual(played, golden.streams[stream.name], "the events or outcome for a recorded Codex stream changed");
  });
}

test("codex single-event mappings", () => {
  recorded.pure = recordPure();
  if (!update) assert.deepEqual(recorded.pure, golden.pure, "a Codex event or failure mapping changed");
});

test("a pre-tool credential failure stays replay-safe; one after a tool does not", () => {
  const pick = (name) => (recorded.streams[name] || golden.streams[name]).outcome.details;
  const live = pick("credential lost before any tool, said on stderr while the process hangs");
  assert.equal(live.providerKind, "authentication");
  assert.equal(live.replaySafe, true);
  const event = pick("credential refused as a JSON event before any tool");
  assert.equal(event.providerKind, "authentication");
  assert.equal(event.replaySafe, true);
  const afterTool = pick("credential refused as a JSON event after a tool ran");
  assert.equal(afterTool.providerKind, "authentication");
  assert.equal(afterTool.replaySafe, false);
});

test("the recorded stream set is complete", () => {
  if (update) {
    writeFileSync(goldenFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.deepEqual(Object.keys(golden.streams).sort(), STREAMS.map((stream) => stream.name).sort());
});
