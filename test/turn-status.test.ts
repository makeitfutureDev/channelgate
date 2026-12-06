// The one event-to-status reducer (src/gateway/turn-status.ts) and the typed event model it
// reads (src/engines/events.ts). The texts each chat surface makes of a status are pinned,
// byte for byte, in turn-status-surfaces.test.js.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { isTurnEvent, isTurnEventOf, TURN_EVENT_KINDS, type TurnEvent } from "../src/engines/events.ts";
import { INITIAL_TURN_STATUS, statusFor, type TurnStatusInput } from "../src/gateway/turn-status.ts";
import { NO_SUBAGENTS, tallySubagent } from "../src/platforms/running-subagents.ts";

const status = (input: TurnStatusInput) => statusFor(input, INITIAL_TURN_STATUS).status;

test("an object is a turn event by its kind, and narrows to one kind", () => {
  assert.equal(TURN_EVENT_KINDS.length, new Set(TURN_EVENT_KINDS).size);
  for (const kind of TURN_EVENT_KINDS) assert.ok(isTurnEvent({ kind }));
  for (const value of [null, undefined, "tool_use", {}, { kind: "delta" }, { kind: "toString" }, { kind: 7 }]) {
    assert.equal(isTurnEvent(value), false);
  }
  const event: unknown = { kind: "tool_use", name: "Bash", target: "npm test" };
  assert.ok(isTurnEventOf(event, "tool_use"));
  assert.equal(isTurnEventOf(event, "tool_result"), false);
  if (isTurnEventOf(event, "tool_use")) assert.equal(event.name, "Bash");
});

test("each event kind maps to one neutral status carrying the event's own facts", () => {
  assert.deepEqual(status({ kind: "tool_use", id: "t1", name: "Read", target: "app.ts" }),
    { kind: "tool", phase: "running", name: "Read", target: "app.ts" });
  assert.deepEqual(status({ kind: "tool_result", name: "Read", target: "app.ts", status: "completed" }),
    { kind: "tool", phase: "finished", name: "Read", target: "app.ts" });
  assert.deepEqual(status({ kind: "tool_result", name: "shell", status: "failed" }),
    { kind: "tool", phase: "failed", name: "shell", target: undefined });
  // Only an explicit failure is an error: a stopped call reads as finished on every surface.
  assert.equal((status({ kind: "tool_result", name: "shell", status: "stopped" }) as { phase: string }).phase, "finished");
  assert.deepEqual(status({ kind: "thinking" }), { kind: "thinking", summary: undefined });
  assert.deepEqual(status({ kind: "thinking", summary: "weighing two schemas" }), { kind: "thinking", summary: "weighing two schemas" });
  assert.deepEqual(status({ kind: "run_queued", scope: "gateway", position: 3, queuedForMs: 0 }), { kind: "queued", position: 3 });
  assert.deepEqual(status({ kind: "engine_note", source: "codex", text: "reconnecting" }), { kind: "engine_note", text: "reconnecting" });
  assert.deepEqual(status({ kind: "notice", scope: "gateway", text: "retrying" }), { kind: "notice", text: "retrying" });
  assert.deepEqual(status({ kind: "reply_blocks", blocks: [{}, {}], summary: "1 chart, 1 text" }),
    { kind: "reply_composed", summary: "1 chart, 1 text", blocks: 2 });
});

test("a quiet harness is 'still logging' only when it wrote diagnostics more recently than output", () => {
  assert.deepEqual(status({ kind: "quiet", silentMs: 600_000, livenessMs: 600_000, source: "cold" }),
    { kind: "quiet", silentMs: 600_000, stillLogging: false });
  assert.deepEqual(status({ kind: "quiet", silentMs: 600_000, livenessMs: 4_000, source: "codex" }),
    { kind: "quiet", silentMs: 600_000, stillLogging: true });
});

test("answer text is 'composing'; a whitespace-only piece is marked blank", () => {
  assert.deepEqual(status({ kind: "delta", text: "The parser" }), { kind: "composing", blank: false });
  assert.deepEqual(status({ kind: "delta", text: " \n" }), { kind: "composing", blank: true });
});

test("events that are not a status leave status and state alone", () => {
  const events: TurnEvent[] = [
    { kind: "todos", items: [] },
    { kind: "report_progress", title: "Plan", steps: [] },
    { kind: "answer_note", scope: "gateway", text: "note" },
    { kind: "answer_reset" },
    { kind: "runtime_model", model: "example-model" },
    { kind: "compaction", trigger: "auto" },
    { kind: "loop_wakeup", mode: "stop" },
    { kind: "permission_prompt_direct", toolName: "Write" },
  ];
  for (const event of events) {
    const step = statusFor(event, INITIAL_TURN_STATUS);
    assert.equal(step.status, null, event.kind);
    assert.equal(step.state, INITIAL_TURN_STATUS);
  }
  assert.equal(statusFor(null).status, null);
  assert.equal(statusFor(undefined).status, null);
  // An unknown kind from a newer runner is not a status either, and never throws.
  assert.equal(statusFor({ kind: "from_the_future" } as unknown as TurnEvent).status, null);
  assert.equal(status({ kind: "reply_blocks", blocks: null as unknown as unknown[], summary: "" }), null);
});

test("subagents are counted across events, merged by alias, without mutating earlier state", () => {
  const spawn = statusFor({ kind: "agent_activity", id: "call-1", engine: "codex", name: "auditor", status: "running", aliasIds: ["thread-1"] });
  assert.deepEqual(spawn.status, { kind: "subagents", running: 1, name: "auditor", status: "running" });
  const second = statusFor({ kind: "agent_activity", id: "call-2", engine: "codex", status: "running" }, spawn.state);
  assert.equal(second.state.subagents.size, 2);
  // The first child finishes under its THREAD id alone: it must stop counting.
  const done = statusFor({ kind: "agent_activity", id: "thread-1", engine: "codex", status: "completed" }, second.state);
  assert.deepEqual(done.status, { kind: "subagents", running: 1, name: undefined, status: "completed" });
  assert.deepEqual([...done.state.subagents.running], ["call-2"]);
  // Pure: the states handed in are unchanged, and a non-agent event keeps the same state object.
  assert.equal(INITIAL_TURN_STATUS.subagents.size, 0);
  assert.equal(spawn.state.subagents.size, 1);
  assert.equal(second.state.subagents.size, 2);
  assert.equal(statusFor({ kind: "thinking" }, second.state).state, second.state);
});

test("the subagent tally keys a child without any id by its name", () => {
  const named = tallySubagent(NO_SUBAGENTS, { name: "explorer", status: "running" });
  assert.deepEqual([...named.running], ["explorer"]);
  assert.equal(tallySubagent(named, { name: "explorer", status: "failed" }).size, 0);
  assert.deepEqual([...tallySubagent(NO_SUBAGENTS, { status: "running" }).running], ["agent"]);
  assert.equal(NO_SUBAGENTS.size, 0);
});

// The emitters are unchecked JavaScript, so nothing but this scan stops a runner from writing a
// kind the typed union does not know (`permission_prompt_direct` arrived that way). Every
// `kind: "…"` literal in an emitting file is either an event kind or named below with what it is.
const EMITTERS = [
  "src/engines/stream.js", "src/engines/claude.js", "src/engines/persistent-session.js", "src/engines/codex.js", "src/engines/codex-events.ts", "src/engines/codex-stream.ts",
  "src/engines/qwen.js", "src/engines/watchdog.js", "src/engines/loop-wakeup.js", "src/gateway/run.js", "src/gateway/run-slots.ts",
  ...readdirSync(new URL("../src/gateway/run-attempts/", import.meta.url)).map((name) => `src/gateway/run-attempts/${name}`),
];
const NOT_EVENTS: Record<string, string> = {
  turn: "a runtime lease or a liveness mark",
  run: "a runtime lease",
  cold: "a runner's process registration",
  warm: "a runner's process registration",
  runtime_resource: "Codex's live failure classification",
  authentication: "Codex's live failure classification",
  usage_limit: "an ask-before-switching failure kind",
  own: "an attempt plan: the turn's own license",
  takeover: "an attempt plan: a license or harness taking the turn over",
};

test("every event kind the runners and the orchestrator emit is in the typed union", () => {
  const known = new Set<string>(TURN_EVENT_KINDS);
  const emitted = new Set<string>();
  for (const file of EMITTERS) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    for (const [, kind] of source.matchAll(/\bkind: ["'`]([A-Za-z_]+)["'`]/g)) {
      if (Object.hasOwn(NOT_EVENTS, kind)) continue;
      assert.ok(known.has(kind), `${file} emits kind "${kind}", which src/engines/events.ts does not declare`);
      emitted.add(kind);
    }
  }
  // The scan really reads emissions: the kinds only these files write were all found.
  for (const kind of ["tool_use", "tool_result", "thinking", "agent_activity", "todos", "runtime_model", "compaction", "quiet",
    "engine_note", "run_queued", "answer_reset", "answer_note", "loop_wakeup", "permission_prompt_direct"]) {
    assert.ok(emitted.has(kind), `no emitter of "${kind}" was found: the scan's file list or pattern is stale`);
  }
});
