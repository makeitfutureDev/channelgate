import assert from "node:assert/strict";
import test from "node:test";
import { createStreamConsumer } from "../src/engines/stream.js";

test("streamed and completed Claude replies preserve the boundary between assistant messages", () => {
  const chunks = [];
  const stream = createStreamConsumer({ onDelta: text => chunks.push(text) });
  const emit = event => stream.consume({ type: "stream_event", event });
  const start = () => emit({ type: "message_start", message: { role: "assistant" } });
  const text = value => emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } });
  start();
  text("I will ");
  text("check.");
  start(); // A tool-only request contributes no answer text.
  start();
  text("Found ");
  text("one.");
  start();
  text("\n\nExisting break.");
  start();
  assert.equal(stream.text, "I will check.\n\nFound one.\n\nExisting break.");
  assert.equal(chunks.join(""), stream.text);
});

test("duplicate message starts and child text do not split a parent's word", () => {
  const chunks = [];
  const stream = createStreamConsumer({ onDelta: text => chunks.push(text) });
  const start = (id, parent = null) => stream.consume({
    type: "stream_event", parent_tool_use_id: parent, event: { type: "message_start", message: { id } },
  });
  const text = (value, parent = null) => stream.consume({
    type: "stream_event", parent_tool_use_id: parent, event: {
      type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value },
    },
  });
  start("child-a", "tool-id");
  text("Child only", "tool-id");
  start("main-a");
  text("incom");
  start("main-a");
  text("plete");
  start("main-b");
  start("child-b", "tool-id");
  text("another child", "tool-id");
  text("Next.");
  assert.equal(stream.text, "incomplete\n\nNext.");
  assert.equal(chunks.join(""), stream.text);
});

// A provider message ends BEFORE Stop hooks run. These attempted finals must never reach a
// delivery callback, even briefly; deleting them after a hook blocks is already too late.
for (const name of ["Agent", "Task"]) {
  test(`${name}: background joins publish only the accepted answer, after terminal success`, () => {
    const chunks = [], events = [];
    const stream = createStreamConsumer({ onDelta: t => chunks.push(t), onEvent: e => events.push(e) });
    const emit = event => stream.consume({ type: "stream_event", event });
    const message = (id, value) => {
      emit({ type: "message_start", message: { id } });
      emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } });
      emit({ type: "message_delta", delta: { stop_reason: "end_turn" } });
    };
    emit({ type: "message_start", message: { id: "launch" } });
    emit({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "agent-1", name } });
    emit({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"run_in_background":true,"description":"Research"}' } });
    emit({ type: "content_block_stop", index: 1 });
    stream.consume({ type: "system", subtype: "task_started", task_id: "child", tool_use_id: "agent-1", task_type: "local_agent", is_backgrounded: true });
    message("attempt-1", "Result unavailable when I finished this answer.");
    message("attempt-2", "Still waiting for the child.");
    assert.equal(chunks.join(""), "", "attempted finals are not visible while the child runs");
    assert.equal(stream.text, "", "a process failure cannot recover an abandoned final as content");
    assert.ok(events.some(e => e.kind === "agent_activity" && e.status === "running"), "progress remains live");
    stream.consume({ type: "system", subtype: "task_notification", task_id: "child", status: "completed" });
    assert.equal(chunks.join(""), "", "completion does not release the stale pre-join candidate");
    message("joined", "The child returned JOIN-OK.");
    assert.equal(chunks.join(""), "", "the final Stop decision is still pending");
    stream.consume({ type: "result", subtype: "success", result: "The child returned JOIN-OK." });
    assert.equal(chunks.join(""), "The child returned JOIN-OK.");
    assert.equal(stream.text, chunks.join(""));
  });
}

test("background lifecycle and completed launch frames defer answers without partial tool input", () => {
  for (const launch of [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Agent", input: { run_in_background: true } }] } },
    { type: "system", subtype: "task_started", task_id: "a", task_type: "local_agent", is_backgrounded: true },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "w", name: "Workflow", input: {} }] } },
  ]) {
    const chunks = [];
    const stream = createStreamConsumer({ onDelta: t => chunks.push(t) });
    stream.consume(launch);
    stream.consume({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Abandoned answer" } } });
    assert.deepEqual(chunks, []);
    stream.consume({ type: "result", subtype: "error_during_execution", is_error: true });
    assert.equal(stream.text, "");
    assert.deepEqual(chunks, [], "errors do not release a Stop-blocked candidate");
  }
});

test("ordinary tools and foreground agents retain incremental text delivery", () => {
  for (const [name, input] of [["Bash", { run_in_background: true }], ["Agent", {}], ["mcp__gateway__run_agent_in_background", {}]]) {
    const chunks = [];
    const stream = createStreamConsumer({ onDelta: t => chunks.push(t) });
    stream.consume({ type: "assistant", message: { content: [{ type: "tool_use", id: "tool", name, input }] } });
    stream.consume({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Incremental" } } });
    assert.deepEqual(chunks, ["Incremental"]);
  }
});

test("a foreground agent becoming background defers text, while a background shell does not", () => {
  for (const taskType of ["local_agent", "local_bash"]) {
    const chunks = [];
    const stream = createStreamConsumer({ onDelta: t => chunks.push(t) });
    stream.consume({ type: "system", subtype: "task_started", task_id: "task", task_type: taskType, is_backgrounded: false });
    stream.consume({ type: "system", subtype: "task_updated", task_id: "task", patch: { is_backgrounded: true } });
    stream.consume({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Candidate" } } });
    assert.deepEqual(chunks, taskType === "local_agent" ? [] : ["Candidate"]);
  }
});

test("a child's background launch and result cannot reset or finalize the parent answer", () => {
  const chunks = [], events = [];
  const stream = createStreamConsumer({ onDelta: t => chunks.push(t), onEvent: e => events.push(e) });
  stream.consume({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Parent" } } });
  stream.consume({ type: "assistant", parent_tool_use_id: "child", message: {
    content: [{ type: "tool_use", id: "grandchild", name: "Agent", input: { run_in_background: true } }],
  } });
  stream.consume({ type: "result", parent_tool_use_id: "child", subtype: "success", result: "Child only" });
  assert.equal(stream.text, "Parent");
  assert.deepEqual(chunks, ["Parent"]);
  assert.ok(events.every(e => e.kind !== "answer_reset"));
});
