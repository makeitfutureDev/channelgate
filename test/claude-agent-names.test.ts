import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createStreamConsumer } = await import("../src/engines/stream.js");

type Activity = {
  kind: string;
  id?: string;
  name?: string;
  description?: string;
  status?: string;
  tokens?: number;
  elapsedMs?: number;
};

test("Claude parallel Agent/Task rows keep launch descriptions through aliased lifecycle updates", () => {
  const events: Activity[] = [];
  const stream = createStreamConsumer({ onEvent: (event: Activity) => events.push(event) });
  const fixture = readFileSync(new URL("./fixtures/claude-stream/named-parallel-agents.ndjson", import.meta.url), "utf8");
  for (const line of fixture.trim().split("\n")) stream.consume(JSON.parse(line));
  const rows = events.filter(event => event.kind === "agent_activity");
  assert.deepEqual([...new Set(rows.map(event => event.id))], ["toolu_file_one", "toolu_file_two"]);
  for (const name of ["file_one", "file_two"]) {
    const updates = rows.filter(event => event.id === `toolu_${name}`);
    assert.equal(updates[0]?.name, name, "the launch label is the task description, not its agent type");
    assert.ok(updates.every(event => event.name === undefined || event.name === name), "lifecycle metadata must not rename the row");
    assert.equal(updates.at(-1)?.status, "completed");
    assert.ok((updates.at(-1)?.tokens ?? 0) > 0);
    assert.ok((updates.at(-1)?.elapsedMs ?? 0) > 0);
  }
  const firstClose = rows.findIndex(event => event.id === "toolu_file_one" && event.status === "completed");
  assert.equal(rows[firstClose + 1]?.id, "toolu_file_two");
  assert.equal(rows[firstClose + 1]?.status, "running", "closing the first child leaves the second running");
  assert.equal(rows.some(event => event.description === "Still working"), true, "changing summaries remain row detail");
});

for (const [label, input, expected] of [
  ["explicit name", { name: "file_one", description: "Read one.txt", subagent_type: "general-purpose" }, "file_one"],
  ["description", { description: "  file_one  ", subagent_type: "general-purpose" }, "file_one"],
  ["legacy type fallback", { subagent_type: "researcher" }, "researcher"],
  ["invalid metadata", { name: {}, description: [], subagent_type: 1, prompt: "Private instructions" }, undefined],
] as const) {
  test(`Claude completed launch metadata: ${label}`, () => {
    const events: Activity[] = [];
    const stream = createStreamConsumer({ onEvent: (event: Activity) => events.push(event) });
    stream.consume({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_one", name: "Agent", input }] } });
    stream.consume({ type: "system", subtype: "task_started", task_id: "task-one", tool_use_id: "toolu_one", task_type: "local_agent" });
    stream.consume({ type: "system", subtype: "task_progress", task_id: "task-one", description: "Different progress summary" });
    assert.deepEqual(events.filter(event => event.kind === "agent_activity").map(event => event.name), [expected, expected]);
  });
}

test("Claude task-only streams upgrade type fallback once and keep progress text separate", () => {
  const events: Activity[] = [];
  const stream = createStreamConsumer({ onEvent: (event: Activity) => events.push(event) });
  stream.consume({ type: "system", subtype: "task_progress", taskId: "remote-one", subagentType: "general-purpose" });
  stream.consume({ type: "system", subtype: "task_started", taskId: "remote-one", taskType: "remote_agent", description: "file_one" });
  stream.consume({ type: "system", subtype: "task_progress", taskId: "remote-one", subagentType: "general-purpose", description: "Reading one.txt" });
  assert.deepEqual(events.map(event => event.name), ["general-purpose", "file_one", "file_one"]);
  assert.equal(events.at(-1)?.description, "Reading one.txt");
  const resumed: Activity[] = [];
  const next = createStreamConsumer({ onEvent: (event: Activity) => resumed.push(event) });
  next.consume({ type: "system", subtype: "task_started", taskId: "remote-one", description: "file_two" });
  assert.equal(resumed[0]?.name, "file_two", "labels belong to one consumer/turn");
});

type TaskRow = { type: string; id: string; title: string; status: string };
type TaskPayload = { chunks?: TaskRow[] };

test("Claude stream fixture renders two named Slack rows through independent completion", async (t) => {
  const { startProgress } = await import("../src/slack/progress.js");
  const rows: TaskRow[] = [];
  const capture = async (payload: TaskPayload) => {
    rows.push(...(payload.chunks || []).filter(row => row.type === "task_update" && row.id.startsWith("agent-")));
  };
  const client = {
    apiCall: async () => ({}),
    chatStream: () => ({ ts: "1720000000.000100", append: capture, stop: capture }),
    chat: { postMessage: async () => ({}), update: async () => ({}) },
  };
  const progress = startProgress("stream", client, "C_CLAUDE_NAMES", "111.222", { authorId: "U1", teamId: "T1" });
  t.after(() => progress.stop());
  await new Promise<void>(resolve => setImmediate(resolve));
  const stream = createStreamConsumer({ onEvent: event => progress.onEvent(event) });
  const fixture = readFileSync(new URL("./fixtures/claude-stream/named-parallel-agents.ndjson", import.meta.url), "utf8");
  for (const line of fixture.trim().split("\n")) {
    const frame = JSON.parse(line);
    stream.consume(frame);
    if (frame.subtype === "task_notification" && frame.task_id === "task-1") {
      await new Promise<void>(resolve => setImmediate(resolve));
      const current = new Map(rows.map(row => [row.id, row]));
      assert.equal(current.size, 2);
      assert.match(current.get("agent-1")?.title || "", /^🤖 file_one ·/);
      assert.equal(current.get("agent-1")?.status, "complete");
      assert.equal(current.get("agent-2")?.status, "in_progress");
    }
  }
  await progress.finalize({ content: "alpha and beta", durationMs: 18_000, usage: { input_tokens: 1, output_tokens: 1 } });
  const current = new Map(rows.map(row => [row.id, row]));
  assert.equal(current.size, 2);
  assert.match(current.get("agent-1")?.title || "", /^🤖 file_one · alpha · 13s · 16\.5k tokens/);
  assert.match(current.get("agent-2")?.title || "", /^🤖 file_two · beta · 18s · 18k tokens/);
  assert.ok([...current.values()].every(row => row.status === "complete"));
  assert.ok(rows.every(row => !row.title.startsWith("🤖 general-purpose")));
});
