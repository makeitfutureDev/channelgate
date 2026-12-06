// The Codex runner's per-turn stream state (src/engines/codex-stream.ts), driven directly. The
// whole-process behaviour (spawn, watchdog, outcome) is pinned by codex-event-streams,
// codex-auth, codex-resource and codex-failover-e2e; this file covers what the handler does with
// chunks on its own: line splitting across chunks, the live credential stop only while nothing
// ran, the phase rule for the answer, and the subagent close pass emitting only changes.
import assert from "node:assert/strict";
import test from "node:test";
import { createCodexStreamHandler } from "../src/engines/codex-stream.ts";
import type { TurnEvent } from "../src/engines/events.ts";

function handler({ children = [] as { sessionId: string; status?: string; tokens?: number; durationMs?: number; name?: string }[] } = {}) {
  const events: TurnEvent[] = [];
  const deltas: string[] = [];
  const sessions: string[] = [];
  let aborts = 0;
  const stream = createCodexStreamHandler({
    runtime: {},
    child: { pid: 1 },
    usageReader: { children: async () => children },
    sessionId: "provisional",
    accountingStartedAt: Date.now(),
    resourceRecoveryMs: 60_000,
  }, {
    onDelta: (delta) => deltas.push(delta),
    onEvent: (event) => events.push(event),
    onSessionResolved: (id) => sessions.push(id),
    abort: () => { aborts += 1; },
  });
  return { stream, events, deltas, sessions, aborts: () => aborts };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

test("stdout lines split across chunks resolve the session, the answer and the usage", () => {
  const h = handler();
  const text = line({ type: "thread.started", thread_id: "thread-1" })
    + line({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Hello there" } })
    + line({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } });
  for (let i = 0; i < text.length; i += 7) h.stream.readStdout(text.slice(i, i + 7));
  assert.equal(h.stream.sessionId, "thread-1");
  assert.deepEqual(h.sessions, ["thread-1"]);
  assert.equal(h.stream.completed, true);
  assert.deepEqual(h.stream.usage, { input_tokens: 3, output_tokens: 2 });
  assert.equal(h.deltas.join(""), "Hello there");
  assert.equal(h.stream.answerContent(""), "Hello there", "no phase: the streamed text answers");
  assert.equal(h.stream.answerContent("From the file"), "From the file", "the -o file wins");
});

test("an unterminated last line is read only on flush", () => {
  const h = handler();
  h.stream.readStdout(JSON.stringify({ type: "thread.started", thread_id: "thread-2" }));
  assert.equal(h.stream.sessionId, "provisional");
  h.stream.flush();
  assert.equal(h.stream.sessionId, "thread-2");
});

test("commentary is never the answer when the stream carries phases", () => {
  const h = handler();
  h.stream.readStdout(line({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "Looking around" } }));
  assert.equal(h.stream.answerContent(""), "", "commentary alone answers nothing");
  h.stream.readStdout(line({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "Done." } }));
  assert.equal(h.stream.answerContent(""), "Done.");
});

test("a credential loss on stderr stops the process only while nothing ran", () => {
  const quiet = handler();
  quiet.stream.readStderr("ERROR: Not logged in. Run `codex login`\n");
  assert.equal(quiet.aborts(), 1);
  assert.equal(quiet.stream.liveFailure?.kind, "authentication");
  assert.ok(quiet.stream.stderr.includes("Not logged in"), "the stderr tail is kept for the verdict");

  const busy = handler();
  busy.stream.readStdout(line({ type: "item.started", item: { id: "cmd1", type: "command_execution", command: "ls" } }));
  assert.equal(busy.stream.toolUseCount, 1);
  assert.deepEqual(busy.stream.pendingToolNames, ["command_execution"]);
  busy.stream.readStderr("ERROR: Not logged in. Run `codex login`\n");
  assert.equal(busy.aborts(), 0, "once a tool ran, a log line never ends the turn");
  assert.equal(busy.stream.liveFailure, null);
});

test("a reconnect notice is kept apart from a terminal error, and a completion clears it", () => {
  const h = handler();
  h.stream.readStdout(line({ type: "error", message: "Reconnecting... 1/5 (stream disconnected before completion)" }));
  assert.equal(h.stream.turnError, null);
  assert.ok(h.stream.reconnectError);
  h.stream.readStdout(line({ type: "turn.completed", usage: {} }));
  assert.equal(h.stream.reconnectError, null);
});

test("the subagent close pass emits only rows whose final state changed", async () => {
  const h = handler({ children: [{ sessionId: "child-1", status: "completed", tokens: 10, durationMs: 50, name: "scout" }] });
  // A collaboration item is the cue to scan the children's rollouts.
  h.stream.readStdout(line({ type: "item.completed", item: { id: "w1", type: "collab_tool_call", tool: "wait" } }));
  await h.stream.closeChildren([]);
  const live = h.events.filter((event) => event.kind === "agent_activity" && event.id === "child-1");
  assert.equal(live.length, 1);
  assert.equal(live[0].kind === "agent_activity" && live[0].status, "completed");
  await h.stream.closeChildren([
    { sessionId: "child-1", name: "scout", durationMs: 50, usage: { total_tokens: 10 } },
    { sessionId: "child-2", durationMs: 5, usage: { total_tokens: 1 } },
  ]);
  const closed = h.events.filter((event) => event.kind === "agent_activity");
  assert.deepEqual(closed.map((event) => event.kind === "agent_activity" && event.id), ["child-1", "child-2"], "child-1 was closed live with the same metrics");
  h.stream.stop();
});
