// Real `codex exec --json` streams of the pinned Codex CLI (test/fixtures/codex-recorded-streams.json,
// recorded from the CLI itself, not written by hand) through the runner's stream handler
// (src/engines/codex-stream.ts). The hand-written goldens in codex-event-streams cover every shape
// the mapping knows; this file holds the mapping to what the pinned CLI actually prints, so a pin
// bump that changes the stream shows here. The pin and the recording must move together: the first
// test fails when containers/versions.json names a Codex the fixture was not recorded with.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createCodexStreamHandler } from "../src/engines/codex-stream.ts";
import type { TurnEvent } from "../src/engines/events.ts";

const root = path.resolve(import.meta.dirname, "..");
const versions = JSON.parse(readFileSync(path.join(root, "containers", "versions.json"), "utf8"));
const fixture = JSON.parse(readFileSync(path.join(root, "test", "fixtures", "codex-recorded-streams.json"), "utf8"));
type Recorded = { cli: string; stdout: unknown[]; out: string; exit?: number };
const streams: Record<string, Recorded> = fixture.streams;
const pinned = versions.npm["@openai/codex"];

function replay(name: string, { stderr = "" } = {}) {
  const recorded = streams[name];
  assert.ok(recorded, `no recorded stream named "${name}"`);
  const log: ({ delta: string } | { event: TurnEvent })[] = [];
  let aborts = 0;
  const stream = createCodexStreamHandler({
    runtime: {},
    child: { pid: 1 },
    usageReader: { children: async () => [] },
    sessionId: "provisional",
    accountingStartedAt: Date.now(),
    resourceRecoveryMs: 60_000,
  }, {
    onDelta: (delta) => log.push({ delta }),
    onEvent: (event) => log.push({ event }),
    onSessionResolved: () => {},
    abort: () => { aborts += 1; },
  });
  if (stderr) stream.readStderr(stderr);
  stream.readStdout(recorded.stdout.map((line) => `${JSON.stringify(line)}\n`).join(""));
  stream.flush();
  // What a person keeps: the text streamed after the last answer_reset (a surface retires what
  // came before it).
  const lastReset = log.map((entry) => "event" in entry && entry.event.kind === "answer_reset").lastIndexOf(true);
  const kept = log.slice(lastReset + 1).flatMap((entry) => ("delta" in entry ? [entry.delta] : [])).join("");
  const kinds = log.flatMap((entry) => ("event" in entry ? [entry.event.kind] : []));
  return { recorded, stream, log, kept, kinds, aborts: () => aborts };
}

const PINNED_STREAMS = Object.keys(streams).filter((name) => streams[name].cli === pinned);

test("the recorded streams were recorded with the pinned Codex CLI", () => {
  assert.ok(PINNED_STREAMS.length >= 4, `re-record test/fixtures/codex-recorded-streams.json with codex ${pinned} (docs/COMPATIBILITY.md)`);
});

test("the pinned CLI names a phase on every agent message", () => {
  for (const name of PINNED_STREAMS) {
    for (const line of streams[name].stdout as { item?: { type?: string; phase?: string } }[]) {
      if (line.item?.type !== "agent_message") continue;
      assert.ok(["commentary", "final_answer"].includes(String(line.item.phase)), `${name}: an agent_message without a known phase`);
    }
  }
});

test("commentary streams live, then the final answer replaces it: the kept reply is the answer alone", () => {
  const name = `${pinned} commentary, a shell command, an MCP tool call and the final answer`;
  const { recorded, stream, log, kept, kinds } = replay(name);
  const commentary = (recorded.stdout as { item?: { type?: string; phase?: string; text?: string } }[])
    .find((line) => line.item?.type === "agent_message" && line.item.phase === "commentary")?.item?.text || "";
  assert.ok(commentary, "the recording holds a commentary message");
  assert.equal(("delta" in log[0]) && log[0].delta, commentary, "commentary is shown while the turn works");
  assert.ok(kinds.includes("answer_reset"), "the final answer supersedes the streamed commentary");
  assert.equal(kept, recorded.out, "the reply a person keeps is the final answer, without the commentary");
  assert.ok(!kept.includes(commentary));
  assert.equal(stream.answerContent(recorded.out), recorded.out);
  assert.equal(stream.answerContent(""), recorded.out, "without the -o file the final-phase text answers");
  assert.deepEqual(log.flatMap((entry) => ("event" in entry && entry.event.kind === "tool_use" ? [entry.event.name] : [])),
    ["/bin/bash -lc 'cat a.txt b.txt'", "mcp__fixture__plugin_echo"], "the shell command and the MCP call are each a tool row");
  assert.deepEqual(log.flatMap((entry) => ("event" in entry && entry.event.kind === "tool_result" ? [entry.event.status] : [])), ["completed", "completed"]);
  assert.equal(stream.toolUseCount, 2);
  assert.equal(stream.completed, true);
  assert.equal(stream.turnError, null);
  assert.equal(stream.sessionId, (recorded.stdout[0] as { thread_id: string }).thread_id);
  assert.equal(typeof (stream.usage as { input_tokens?: number }).input_tokens, "number");
});

test("a resumed session keeps its id and answers with the final phase only", () => {
  const first = replay(`${pinned} commentary, a shell command, an MCP tool call and the final answer`);
  const { recorded, stream, kept, kinds } = replay(`${pinned} resume of that session`);
  assert.equal(stream.sessionId, first.stream.sessionId, "resume reports the same thread id");
  assert.ok(!kinds.includes("answer_reset"), "nothing interim was streamed");
  assert.equal(kept, recorded.out);
  assert.equal(stream.answerContent(""), recorded.out);
  // The resumed turn's terminal usage is the session's running total; the runner subtracts the
  // rollout baseline it read before the turn (codex.js usageReader), so it must not shrink.
  const before = first.stream.usage as { input_tokens: number; output_tokens: number };
  const after = stream.usage as { input_tokens: number; output_tokens: number };
  assert.ok(after.input_tokens > before.input_tokens && after.output_tokens >= before.output_tokens, "resume usage is cumulative");
});

test("a failing turn ends with the provider's error and no answer", () => {
  const { stream, log } = replay(`${pinned} a failing turn (unknown model), ephemeral`);
  assert.equal(stream.completed, false);
  assert.match(String(stream.turnError?.message), /cg-no-such-model/);
  assert.equal(stream.answerContent(""), "");
  assert.deepEqual(log.filter((entry) => "delta" in entry), [], "the CLI's metadata warning item is not streamed as text");
});

test("a plain answer streams once and is the reply", () => {
  const { recorded, stream, kept, kinds } = replay(`${pinned} a plain answer, ephemeral`);
  assert.ok(!kinds.includes("answer_reset"));
  assert.equal(kept, recorded.out);
  assert.equal(stream.completed, true);
});

test("the pinned CLI's not-signed-in line stops the turn as a credential failure before anything ran", () => {
  // codex 0.177 prints this on stderr and exits 1 with no JSON at all (0.174 retried the 401).
  const { stream, aborts } = replay(`${pinned} a failing turn (unknown model), ephemeral`, { stderr: "Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n" });
  assert.equal(stream.liveFailure?.kind, "authentication");
  assert.equal(aborts(), 1);
});

test("an older CLI without phases still answers with its streamed text (why the image must match the host)", () => {
  const name = Object.keys(streams).find((key) => streams[key].cli === "0.174.0");
  assert.ok(name);
  const { recorded, stream, kept, kinds } = replay(name);
  assert.ok(!kinds.includes("answer_reset"), "0.174 gives no phase, so the commentary cannot be told apart");
  assert.notEqual(kept, recorded.out, "on 0.174 the streamed reply begins with the commentary sentence");
  assert.equal(stream.answerContent(recorded.out), recorded.out, "the -o file still holds the answer alone");
});
