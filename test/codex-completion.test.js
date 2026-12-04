import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readdir, readFile, rename, symlink } from "node:fs/promises";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { createFakeRuntime } from "./fixtures/fake-runtime-backend.js";

ensureTestEnv();
const { runCodex } = await import("../src/engines/codex.js");
const message = (text, phase) => ({ type: "item.completed", item: { id: text, type: "agent_message", text, ...(phase ? { phase } : {}) } });
const completed = { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 4 } };

async function simulate({ events = [], output, code = 0, signal = null, stderr = "", setup } = {}) {
  const runtime = createFakeRuntime();
  const artifactDir = tempDir("cg-codex-completion-");
  const target = runtime.target({ artifactDir });
  let streamed = "";
  // Attach the rejection handler immediately: the fake close event can reject synchronously.
  const pending = runCodex({ cwd: artifactDir, prompt: "synthetic completion fixture", sessionId: "", isNewSession: true, clean: true, target, artifactDir, timeoutMs: 60_000, onDelta: (delta) => { streamed += delta; } })
    .then((result) => ({ result }), (error) => ({ error }));
  for (let attempt = 0; !runtime.spawns.length && attempt < 200; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(runtime.spawns.length, 1, "only the fake backend spawns");
  if (setup) await setup(runtime, artifactDir);
  const args = runtime.spawns[0].args;
  if (output !== undefined) await writeFile(args[args.indexOf("-o") + 1], output);
  const child = runtime.children[0];
  child.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "completion-fixture" })}\n`);
  for (const event of events) child.stdout.write(`${JSON.stringify(event)}\n`);
  if (stderr) child.stderr.write(`${stderr}\n`);
  child.emit("close", code, signal);
  const outcome = await pending;
  assert.deepEqual(await readdir(path.join(artifactDir, "tmp")), [], "scratch output is removed on every outcome");
  return { ...outcome, streamed, runtime };
}

test("Codex explicit terminal failures beat output-file text and retain partial evidence", async () => {
  for (const type of ["turn.failed", "error"]) {
    const { error, result } = await simulate({ output: "Partial answer", events: [completed, { type, error: { message: "synthetic terminal failure" } }] });
    assert.equal(result, undefined);
    assert.match(error.message, /synthetic terminal failure/);
    assert.equal(error.details.partialContent, "Partial answer");
    assert.equal(error.details.sessionId, "completion-fixture");
    assert.equal(error.details.usage.output_tokens, 4);
    assert.equal(error.details.replaySafe, false);
  }
});

test("Codex nonzero and signalled exits beat a completed event and populated output file", async () => {
  for (const exit of [{ code: 1 }, { code: null, signal: "SIGTERM" }]) {
    const { error } = await simulate({ ...exit, events: [completed], output: "Partial answer" });
    assert.ok(error);
    assert.equal(error.details.partialContent, "Partial answer");
    assert.equal(error.details.exitCode, exit.code);
    assert.equal(error.details.signal, exit.signal || null);
    assert.equal(error.details.replaySafe, false);
  }
});

test("Codex output-file-only provider failure is never replay safe", async () => {
  const { error } = await simulate({ code: 1, output: "Some work already happened", stderr: "Your usage limit has been reached" });
  assert.ok(error);
  assert.equal(error.details.replaySafe, false);
});

test("Codex clean exits without terminal completion reject commentary, final text and output files", async () => {
  for (const fixture of [
    { events: [message("I will finish the checks now.", "commentary")] },
    { events: [message("A claimed answer", "final_answer")] },
    { output: "A saved answer" },
    {},
  ]) {
    const { error, result } = await simulate(fixture);
    assert.equal(result, undefined);
    assert.match(error.message, /before reporting.*completed/);
    assert.equal(error.details.incompleteTurn, true);
    assert.equal(error.details.replaySafe, false);
  }
});

test("Codex completed commentary stays live progress and yields an empty answer", async () => {
  const { result, streamed } = await simulate({ events: [message("Checking remaining items.", "commentary"), completed], output: "Checking remaining items." });
  assert.equal(streamed, "Checking remaining items.");
  assert.equal(result.content, "");
});

test("Codex phase-aware final fallback excludes commentary while legacy messages remain supported", async () => {
  for (const phase of ["final", "final_answer"]) {
    const { result, streamed } = await simulate({ events: [message("Working…", "commentary"), message("Done.", phase), completed] });
    assert.equal(result.content, "Done.");
    assert.match(streamed, /Working…/);
    assert.match(streamed, /Done\./);
  }
  const legacy = await simulate({ events: [message("Legacy answer"), completed] });
  assert.equal(legacy.result.content, "Legacy answer");
  const nestedUsage = await simulate({ events: [message("Legacy nested usage"), { type: "turn.completed", turn: { usage: { input_tokens: 8, output_tokens: 3 } } }] });
  assert.equal(nestedUsage.result.usage.output_tokens, 3);
  const output = await simulate({ output: "Authoritative answer", events: [message("Streamed answer", "final_answer"), completed] });
  assert.equal(output.result.content, "Authoritative answer");
});

test("Codex phase carried only by the message start still separates streamed final text", async () => {
  const events = [];
  for (const [id, phase, text] of [["progress", "commentary", "Still checking"], ["answer", "final_answer", "All checked"]]) {
    events.push({ type: "item.started", item: { id, type: "agent_message", phase } });
    events.push({ type: "agent_message_delta", item_id: id, delta: { text } });
  }
  events.push(completed);
  const { result, streamed } = await simulate({ events });
  assert.equal(result.content, "All checked");
  assert.match(streamed, /Still checking/);
});


test("Codex phase arriving at completed-message time classifies already streamed text", async () => {
  const { result } = await simulate({ events: [
    { type: "agent_message_delta", item_id: "progress", delta: { text: "Still checking" } },
    { type: "item.completed", item: { id: "progress", type: "agent_message", phase: "commentary", text: "Still checking" } },
    { type: "agent_message_delta", item_id: "answer", delta: { text: "Done" } },
    { type: "item.completed", item: { id: "answer", type: "agent_message", phase: "final_answer", text: "Done" } },
    completed,
  ] });
  assert.equal(result.content, "Done");
});


test("Codex failure without terminal usage preserves root and child rollout accounting", async () => {
  const { reduceCodexUsage } = await import("../src/engines/codex-usage.js");
  const { error } = await simulate({
    code: 1,
    events: [message("Checks are running", "commentary"), { type: "turn.failed", error: { message: "synthetic execution failure" } }],
    async setup(runtime, artifactDir) {
      const stateDir = path.join(artifactDir, "state");
      const day = path.join(stateDir, "sessions", "2026", "09", "08");
      await mkdir(day, { recursive: true });
      const timestamp = new Date().toISOString();
      const rollout = (id, tokens, parent) => [
        { timestamp, type: "session_meta", payload: { id, timestamp, ...(parent ? { parent_thread_id: parent, agent_path: "/root/reviewer" } : {}) } },
        { timestamp, type: "turn_context", payload: { model: "gpt-5.6-codex" } },
        { timestamp, type: "event_msg", payload: { type: "task_started", started_at: Math.floor(Date.now() / 1000) } },
        { timestamp, type: "event_msg", payload: { type: "token_count", info: { total_token_usage: tokens, last_token_usage: tokens } } },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n";
      await writeFile(path.join(day, "rollout-2026-09-08-completion-fixture.jsonl"), rollout("completion-fixture", { input_tokens: 120, output_tokens: 35 }));
      await writeFile(path.join(day, "rollout-2026-09-08-child-reviewer.jsonl"), rollout("child-reviewer", { input_tokens: 80, output_tokens: 20 }, "completion-fixture"));
      runtime.backend.inspectUsage = (_target, { args }) => reduceCodexUsage({ ...args, stateDir });
    },
  });
  assert.match(error.message, /synthetic execution failure/);
  assert.equal(error.details.usage.output_tokens, 35);
  const result = error.details.result;
  assert.equal(result.runtimeModel, "gpt-5.6-codex");
  assert.equal(result.usageRequests.length, 1);
  assert.equal(result.usageRequests[0].usage.output_tokens, 35);
  assert.equal(result.usageAccounting.children.length, 1);
  assert.equal(result.usageAccounting.children[0].usage.output_tokens, 20);
  assert.equal(result.usageAccounting.children[0].sessionId, "child-reviewer");
  assert.equal(error.details.replaySafe, false);
});

const reconnect = { type: "error", message: "Reconnecting... 5/5 (stream disconnected before completion: websocket closed by server before response.completed)" };

test("Codex accepts a recovered reconnect notice only after clean terminal completion", async () => {
  const { result, error } = await simulate({ events: [reconnect, message("Recovered answer", "final_answer"), completed] });
  assert.equal(error, undefined);
  assert.equal(result.content, "Recovered answer");
  assert.equal(result.usage.output_tokens, 4);
});

test("Codex unrecovered retries and terminal failures remain failures after work", async () => {
  for (const events of [
    [reconnect],
    [reconnect, { type: "turn.failed", error: { message: reconnect.message } }, completed],
    [{ type: "error", message: "unexpected status 503 Service Unavailable" }, completed],
    [completed, reconnect],
  ]) {
    const { error, result } = await simulate({ events: [message("Partial answer", "final_answer"), ...events] });
    assert.equal(result, undefined);
    assert.ok(error);
    assert.equal(error.details.replaySafe, false);
    assert.equal(error.details.partialContent, "Partial answer");
  }
  for (const exit of [{ code: 1 }, { code: null, signal: "SIGKILL" }]) {
    const { error } = await simulate({ ...exit, events: [reconnect, message("Partial answer"), completed] });
    assert.ok(error);
    assert.equal(error.details.replaySafe, false);
  }
});

// Security review 2026-12-05: the answer file sits in the artifact dir, which the container can
// write as the daemon's own uid. The daemon read it by path, so a link planted there came back as
// the turn's reply — any host file the daemon can read, posted into the thread.
test("Codex never returns what a link planted on its answer file, or on its run directory, points at", async () => {
  const outside = tempDir("cg-codex-operator-home-");
  const hostFile = path.join(outside, "id_ed25519");
  await writeFile(hostFile, "HOST PRIVATE KEY");
  const outFileOf = (runtime) => runtime.spawns[0].args[runtime.spawns[0].args.indexOf("-o") + 1];

  // The answer file itself is a link to a host file.
  const linked = await simulate({ events: [message("Streamed answer"), completed], setup: (runtime) => symlink(hostFile, outFileOf(runtime)) });
  assert.equal(linked.result.content, "Streamed answer", "the link is not read; the streamed answer stands");

  // The run directory is moved away and its name is a link to a host directory that holds a file
  // of exactly the answer file's name.
  const swapped = await simulate({
    events: [message("Streamed answer"), completed],
    setup: async (runtime, artifactDir) => {
      const outFile = outFileOf(runtime);
      await rename(path.dirname(outFile), path.join(artifactDir, "moved-run"));
      await symlink(outside, path.dirname(outFile));
      await writeFile(path.join(outside, path.basename(outFile)), "HOST DIRECTORY CONTENT");
    },
  });
  assert.equal(swapped.result.content, "Streamed answer", "the directory is read through the descriptor pinned at creation, not by name");

  // A failed turn's partial content takes the same path.
  const failed = await simulate({ code: 1, events: [completed], setup: (runtime) => symlink(hostFile, outFileOf(runtime)) });
  assert.ok(failed.error);
  assert.doesNotMatch(String(failed.error.details.partialContent || ""), /HOST/);

  assert.equal(await readFile(hostFile, "utf8"), "HOST PRIVATE KEY", "and cleanup removes the planted link, never its target");
  assert.deepEqual((await readdir(outside)).filter((name) => name === "id_ed25519"), ["id_ed25519"]);
});
