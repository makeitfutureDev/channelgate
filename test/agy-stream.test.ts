// The Antigravity stream reader (src/engines/agy-stream.ts) over recorded `agy -p` shapes.
//
// test/fixtures/agy-event-streams.json holds the stdout lines and stderr of real probe runs (agy
// 1.5.25) and of documented shapes the probes never produced (marked synthetic). Each entry is fed
// through the handler and the close verdict; what comes out (events, streamed text, tool steps,
// usage, verdict) is compared with the entry's recorded `expect`. The table below pins the verdict
// of every entry by hand as well, so a re-recording cannot quietly change what a stream MEANS.
//   UPDATE_AGY_EVENT_STREAMS=1 node scripts/run-tests.mjs test/agy-stream.test.ts
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  agyCloseVerdict, agyErrorText, agyToolName, classifyAgyFailure, createAgyStreamHandler, parseAgyErrorLine,
  type AgyToolStep, type AgyVerdict,
} from "../src/engines/agy-stream.ts";
import type { TurnEvent } from "../src/engines/events.ts";

const fixtureFile = fileURLToPath(new URL("./fixtures/agy-event-streams.json", import.meta.url));
type Entry = {
  name: string;
  source: string;
  stdout: string[];
  stderr: string;
  close: { code: number | null; signal?: string | null; aborted?: boolean };
  model?: string;
  expect?: unknown;
};
const fixture = JSON.parse(readFileSync(fixtureFile, "utf8")) as { _comment: string; entries: Entry[] };

function replay(entry: Entry, { chunk = 0 } = {}) {
  const events: TurnEvent[] = [];
  const deltas: string[] = [];
  const sessions: string[] = [];
  const toolSteps: AgyToolStep[] = [];
  const aborts: string[] = [];
  const stream = createAgyStreamHandler({
    onDelta: (delta) => deltas.push(delta),
    onEvent: (event) => events.push(event),
    onSessionResolved: (id) => sessions.push(id),
    onToolStep: (step) => toolSteps.push(step),
    abort: (reason) => aborts.push(reason),
  });
  const stdout = entry.stdout.map((line) => `${line}\n`).join("");
  if (chunk) for (let i = 0; i < stdout.length; i += chunk) stream.readStdout(stdout.slice(i, i + chunk));
  else stream.readStdout(stdout);
  stream.readStderr(entry.stderr);
  stream.flush();
  const verdict = agyCloseVerdict(stream, { ...entry.close, model: entry.model || "" });
  return {
    sessions, model: stream.model, text: deltas.join(""), events, toolSteps, aborts,
    toolUseCount: stream.toolUseCount, usage: stream.usage, verdict,
  };
}

// Each entry's meaning, written by hand: [outcome, reason/kind].
const MEANING: Record<string, [AgyVerdict["outcome"], string?]> = {
  "text deltas then SUCCESS": ["answer"],
  "model reported in init": ["answer"],
  "tool denied by the pre-tool hook, turn continues": ["answer"],
  "soft-deny ends the turn with denied_actions and no answer": ["failure", "denied"],
  "call_mcp_tool and every tool class": ["answer"],
  "subagent rows": ["answer"],
  "interrupt by the gateway: ERROR interrupted": ["stopped"],
  "interrupt not sent by the gateway mid-tool": ["interrupted"],
  "stdin prompt answered": ["answer"],
  "TLS failure: error_message step, ERROR result, AGY_ERROR": ["failure", "provider:"],
  "API key not valid": ["failure", "provider:authentication"],
  "egress refusal 403 without a result": ["failure", "provider:authentication"],
  "interactive sign-in prompt on stderr": ["failure", "provider:authentication"],
  "quota exhausted (429)": ["failure", "provider:usage_limit"],
  "model service unavailable, retryable": ["failure", "provider:transient"],
  "conversation not found": ["failure", "session_lost"],
  "unknown model": ["failure", "provider:model_rejected"],
  "ended in state WAITING": ["failure", "state"],
  "ended in state INVALID": ["failure", "state"],
  "CANCELED is a stop": ["stopped"],
  "no result, exit 0": ["failure", "process"],
  "no result, crashed": ["failure", "process"],
  "thinking and cache tokens": ["answer"],
};

function meaningOf(verdict: AgyVerdict): [string, string?] {
  if (verdict.outcome !== "failure") return [verdict.outcome];
  return [verdict.outcome, verdict.reason === "provider" ? `provider:${verdict.kind}` : verdict.reason];
}

test("every recorded stream means what the table says, and matches its recording", () => {
  const update = process.env.UPDATE_AGY_EVENT_STREAMS === "1";
  assert.deepEqual(fixture.entries.map((e) => e.name).sort(), Object.keys(MEANING).sort(), "one meaning per entry");
  for (const entry of fixture.entries) {
    const actual = replay(entry);
    assert.deepEqual(meaningOf(actual.verdict), MEANING[entry.name].filter(Boolean), entry.name);
    // Chunking never changes the reading: lines split across reads resolve the same way.
    assert.deepEqual(replay(entry, { chunk: 37 }), actual, `${entry.name} (chunked)`);
    const recorded = JSON.parse(JSON.stringify(actual));
    if (update) entry.expect = recorded;
    else assert.deepEqual(recorded, entry.expect, entry.name);
  }
  if (update) writeFileSync(fixtureFile, `${JSON.stringify(fixture, null, 1)}\n`);
});

const entry = (name: string) => {
  const found = fixture.entries.find((e) => e.name === name);
  assert.ok(found, name);
  return found;
};

test("text deltas stream live, DONE closes the segment, and the result's response is the answer", () => {
  const r = replay(entry("text deltas then SUCCESS"));
  assert.deepEqual(r.sessions, ["e1e4d534-9a78-4c81-a4a3-8e6ef729772a"]);
  assert.equal(r.text, "P1 DONE\n");
  assert.deepEqual(r.verdict, { outcome: "answer", text: "P1 DONE\n" });
  assert.deepEqual(r.usage, { input_tokens: 200, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 220 });
  assert.deepEqual(r.events.map((e) => e.kind), ["tool_use", "tool_result"]);
});

test("a second answer segment after a tool starts on its own paragraph in the live text", () => {
  const r = replay(entry("subagent rows"));
  assert.equal(r.text, "MAIN WAITING\n\nMAIN WAITING\n");
  const rows = r.events.filter((e) => e.kind === "agent_activity");
  assert.deepEqual(rows.map((e) => e.kind === "agent_activity" && [e.status, e.name, e.engine]), [["running", "probesub", "agy"], ["completed", "probesub", "agy"]]);
  const done = rows[1];
  assert.ok(done.kind === "agent_activity" && done.aliasIds?.[0] === "44169a83-7e8b-45f5-afa1-c2221134f7a4", "the child's own conversation id is an alias");
});

test("the model the CLI reports is announced once", () => {
  const r = replay(entry("model reported in init"));
  assert.equal(r.model, "gemini-4-neon-high");
  assert.deepEqual(r.events.filter((e) => e.kind === "runtime_model"), [{ kind: "runtime_model", model: "gemini-4-neon-high" }]);
});

test("tool steps: rows by name and target, MCP calls as Server/Tool, a hook deny is a failed row", () => {
  const mcp = replay(entry("call_mcp_tool and every tool class"));
  const uses = mcp.events.filter((e) => e.kind === "tool_use");
  assert.ok(uses.some((e) => e.kind === "tool_use" && e.name === "probeg/probe_echo"), "MCP call named Server/Tool");
  assert.equal(mcp.toolUseCount, uses.length);
  const denied = replay(entry("tool denied by the pre-tool hook, turn continues"));
  const result = denied.events.find((e) => e.kind === "tool_result");
  assert.deepEqual(result, { kind: "tool_result", id: "b642f9f4-ff90-49a4-b44f-2b64a9754977:2", name: "run_command", target: "echo P1RAN > p1_out.txt; echo ran", status: "failed" });
  assert.equal(agyToolName({ name: "call_mcp_tool", parameters: { ServerName: "gateway", ToolName: "change_setting" } }), "gateway/change_setting");
});

test("onToolStep names each step by conversation and step index, with the stream's parameters", () => {
  const r = replay(entry("tool denied by the pre-tool hook, turn continues"));
  assert.deepEqual(r.toolSteps, [{
    id: "b642f9f4-ff90-49a4-b44f-2b64a9754977:2", conversationId: "b642f9f4-ff90-49a4-b44f-2b64a9754977", stepIndex: 2,
    name: "run_command", args: { CommandLine: "echo P1RAN > p1_out.txt; echo ran" },
  }]);
  const mcp = replay(entry("call_mcp_tool and every tool class"));
  const call = mcp.toolSteps.find((s) => s.name === "call_mcp_tool");
  assert.deepEqual(call?.args, { Arguments: { text: "hello-mcp" }, ServerName: "probeg", ToolName: "probe_echo" });
  assert.equal(mcp.toolSteps.length, mcp.toolUseCount, "one guard call per tool step");
});

test("denied_actions with an empty response is a named error, never an empty success", () => {
  const r = replay(entry("soft-deny ends the turn with denied_actions and no answer"));
  assert.equal(r.verdict.outcome, "failure");
  assert.ok(r.verdict.outcome === "failure" && r.verdict.reason === "denied");
  assert.match(r.verdict.outcome === "failure" ? r.verdict.message : "", /not allowed to use `Bash \(command\)`/);
});

test("WAITING and INVALID are named failures; CANCELED is a stop", () => {
  for (const status of ["WAITING", "INVALID"]) {
    const r = replay(entry(`ended in state ${status}`));
    assert.deepEqual(r.verdict, { outcome: "failure", reason: "state", status, message: `Antigravity ended in state ${status}.` });
  }
  assert.deepEqual(replay(entry("CANCELED is a stop")).verdict, { outcome: "stopped", status: "CANCELED" });
});

test("an interrupt is a stop when the gateway sent it and a process death otherwise", () => {
  assert.deepEqual(replay(entry("interrupt by the gateway: ERROR interrupted")).verdict, { outcome: "stopped", status: "ERROR" });
  const external = replay(entry("interrupt not sent by the gateway mid-tool"));
  assert.deepEqual(external.verdict, { outcome: "interrupted" });
  assert.deepEqual(external.usage, { input_tokens: 100, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 110 });
});

test("usage keeps input, cache reads, output and thinking apart", () => {
  const r = replay(entry("thinking and cache tokens"));
  assert.deepEqual(r.usage, { input_tokens: 1200, output_tokens: 40, thinking_tokens: 300, cache_read_tokens: 800, total_tokens: 2340 });
});

test("the sign-in prompt asks for the stop once, and its link is withheld from what is kept", () => {
  const r = replay(entry("interactive sign-in prompt on stderr"));
  assert.deepEqual(r.aborts, ["authentication"]);
  const stream = createAgyStreamHandler({});
  stream.readStderr(entry("interactive sign-in prompt on stderr").stderr);
  assert.doesNotMatch(stream.stderr, /accounts\.google\.com|oauth2/);
  assert.match(stream.stderr, /<sign-in link withheld>/);
  // Only the CLI's own line start counts: a tool or the model mentioning a sign-in does not.
  const quiet = createAgyStreamHandler({ abort: () => assert.fail("not a sign-in prompt") });
  quiet.readStderr("mcp server foo: tool says please sign in to continue\n");
  quiet.readStdout(`${JSON.stringify({ event: "step_update", step_update: { conversation_id: "c", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Authentication required. Please sign in" } })}\n`);
  assert.equal(quiet.liveFailure, null);
});

test("AGY_ERROR reports are parsed and classified by status first", () => {
  const report = parseAgyErrorLine('AGY_ERROR: {"short_error":"x","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":false,"error_id":"e"}');
  assert.deepEqual(report, { shortError: "x", status: "RESOURCE_EXHAUSTED", errorCode: 429, codeKind: "http", retryable: false, errorId: "e" });
  assert.equal(parseAgyErrorLine("AGY_ERROR: not json"), null);
  assert.equal(parseAgyErrorLine("plain line"), null);
  const cases: [Parameters<typeof classifyAgyFailure>[0], string][] = [
    [{ status: "UNAUTHENTICATED" }, "authentication"],
    [{ errorCode: 401, codeKind: "http" }, "authentication"],
    [{ status: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key." }, "authentication"],
    [{ status: "PERMISSION_DENIED", message: "ChannelGate egress refused this destination" }, ""],
    [{ status: "RESOURCE_EXHAUSTED" }, "usage_limit"],
    [{ errorCode: 429, codeKind: "http" }, "usage_limit"],
    [{ message: "You have exhausted your capacity on this model" }, "usage_limit"],
    [{ status: "UNAVAILABLE" }, "transient"],
    [{ retryable: true, message: "stream reset" }, "transient"],
    [{ errorCode: 502, codeKind: "http" }, "transient"],
    [{ errorCode: 502, codeKind: "grpc" }, ""],
    [{ message: 'invalid model "x" (valid choices: a)' }, "model_rejected"],
    [{ status: "NOT_FOUND", message: "models/gemini-x is not found" }, "model_rejected"],
    [{ status: "UNKNOWN", message: "tls: failed to verify certificate" }, ""],
    // The structured facts decide before the wording: a busy or rationed model is not a rejected one.
    [{ status: "UNAVAILABLE", errorCode: 503, codeKind: "http", message: "model gemini-4-neon is not available right now" }, "transient"],
    [{ errorCode: 503, codeKind: "http", message: "The model gemini-4-neon is not available" }, "transient"],
    [{ errorCode: 429, codeKind: "http", message: "model gemini-4-neon is not available for this project" }, "usage_limit"],
    [{ status: "RESOURCE_EXHAUSTED", message: "model not available" }, "usage_limit"],
  ];
  for (const [input, kind] of cases) assert.equal(classifyAgyFailure(input), kind, JSON.stringify(input));
  assert.equal(agyErrorText("error: agent executor error: generating and executing: Error 400, Message: bad, Status: X, Details: [map[a:b]]"), "Error 400, Message: bad, Status: X");
});

test("the unknown model and the lost conversation are named", () => {
  const model = replay(entry("unknown model"));
  assert.match(model.verdict.outcome === "failure" ? model.verdict.message : "", /does not offer the model gemini-9-nope/);
  const lost = replay(entry("conversation not found"));
  assert.match(lost.verdict.outcome === "failure" ? lost.verdict.message : "", /conversation not found \(c0ffee00-0000-4000-8000-00000000dead\)/);
});
