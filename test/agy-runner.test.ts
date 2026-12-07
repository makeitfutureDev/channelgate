// The Antigravity runner (src/engines/agy.ts) end to end against a fake CLI (test/fixtures/agy):
// the conversation is announced, the prompt rides stdin (a long one as a file), a sign-in prompt
// ends the turn at once as a credential failure, a stop is a stop and leaves no process of the
// turn behind, a soft-deny is a named error, and the stall watchdog is the only timer that can end
// a quiet turn.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { runAgy } = await import("../src/engines/agy.ts");
const { runDeathRecovery } = await import("../src/engines/process-death.ts");
const { createStallWatchdog } = await import("../src/engines/watchdog.js");
const { isSessionNotFound, transientProviderFailure, replaySafeFallbackKind } = await import("../src/gateway/run-attempts/classify.ts");

const FAKE = fileURLToPath(new URL("./fixtures/agy", import.meta.url));
const SOURCE = (name: string) => readFileSync(fileURLToPath(new URL(`../src/engines/${name}`, import.meta.url)), "utf8");

function setup(scenario: string, extra: Record<string, string> = {}) {
  const cwd = tempDir("cg-agy-ws-");
  const dir = path.join(cwd, ".fake");
  mkdirSync(dir, { recursive: true });
  return { cwd, dir, extraEnv: { FAKE_AGY_SCENARIO: scenario, FAKE_AGY_DIR: dir, ...extra } };
}

const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a fresh turn: the conversation is announced, text streams, the answer and usage come back", async () => {
  const { cwd, dir, extraEnv } = setup("text");
  const sessions: string[] = [];
  const deltas: string[] = [];
  const result = await runAgy({ cwd, prompt: "hello there", bin: FAKE, extraEnv, isNewSession: true, onSessionResolved: (id) => sessions.push(id), onDelta: (d) => deltas.push(d) });
  assert.deepEqual(sessions, ["c0ffee00-0000-4000-8000-0000000000f1"]);
  assert.equal(result.content, "Got 11 bytes");
  assert.equal(deltas.join(""), "Got 11 bytes");
  assert.equal(result.sessionId, "c0ffee00-0000-4000-8000-0000000000f1");
  assert.equal(result.runtimeModel, "gemini-fake-high");
  assert.equal(result.costUSD, null);
  assert.deepEqual(result.usage, { input_tokens: 100, output_tokens: 10, thinking_tokens: 5, cache_read_tokens: 20, total_tokens: 135 });
  const argv = JSON.parse(readFileSync(path.join(dir, "argv.json"), "utf8"));
  assert.deepEqual(argv.slice(0, 5), ["-p=", "--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.ok(!argv.includes("hello there"), "the prompt is not on the command line");
  assert.equal(readFileSync(path.join(dir, "stdin-lines.json"), "utf8"), "1", "one stdin event");
});

test("a resumed turn passes the conversation, the model and the license settings", async () => {
  const { cwd, dir, extraEnv } = setup("text");
  const result = await runAgy({ cwd, prompt: "again", bin: FAKE, extraEnv, sessionId: "conv-7", model: "gemini-4-neon-high", settings: { modelProvider: "gemini" } });
  assert.equal(result.sessionId, "conv-7");
  const argv = JSON.parse(readFileSync(path.join(dir, "argv.json"), "utf8"));
  assert.deepEqual(argv.slice(5), ["--model=gemini-4-neon-high", "--conversation=conv-7", `--settings=${JSON.stringify({ modelProvider: "gemini", enableTerminalSandbox: false })}`]);
});

test("a 200 KiB prompt succeeds on the stdin path: handed over as a file, removed after the run", async () => {
  const { cwd, dir, extraEnv } = setup("text");
  const prompt = "x".repeat(200 * 1024);
  const artifactDir = tempDir("cg-agy-art-");
  const result = await runAgy({ cwd, prompt, bin: FAKE, extraEnv, isNewSession: true, artifactDir });
  assert.equal(result.content, `Got ${200 * 1024} bytes`, "the CLI read the whole prompt");
  assert.equal(readFileSync(path.join(dir, "prompt-bytes"), "utf8"), String(200 * 1024));
  const { readdirSync } = await import("node:fs");
  assert.deepEqual(readdirSync(path.join(artifactDir, "tmp")), [], "the hand-over file is gone");
});

test("the tool step reaches onToolStep and the event rows; an MCP call is Server/Tool", async () => {
  const { cwd, extraEnv } = setup("mcp");
  const steps: unknown[] = [];
  const events: { kind: string; name?: string }[] = [];
  const result = await runAgy({ cwd, prompt: "use a tool", bin: FAKE, extraEnv, onToolStep: (s) => steps.push(s), onEvent: (e) => events.push(e as { kind: string }) });
  assert.equal(result.toolUseCount, 1);
  assert.deepEqual(steps, [{ id: "c0ffee00-0000-4000-8000-0000000000f1:1", conversationId: "c0ffee00-0000-4000-8000-0000000000f1", stepIndex: 1, name: "call_mcp_tool", args: { ServerName: "gateway", ToolName: "list_settings", Arguments: {} } }]);
  assert.deepEqual(events.filter((e) => e.kind === "tool_use").map((e) => e.name), ["gateway/list_settings"]);
});

test("an interactive sign-in prompt is killed within 2 s as a replay-safe credential failure", async () => {
  const { cwd, extraEnv } = setup("auth");
  const started = Date.now();
  await assert.rejects(runAgy({ cwd, prompt: "hi", bin: FAKE, extraEnv, engine: "agy-api-12345678" }), (error: any) => {
    assert.ok(Date.now() - started < 2_000, `ended in ${Date.now() - started} ms`);
    assert.match(error.message, /not signed in for this license/);
    assert.doesNotMatch(error.message, /accounts\.google\.com/);
    assert.doesNotMatch(error.details.stderr, /accounts\.google\.com/);
    assert.equal(error.details.providerError, true);
    assert.equal(error.details.providerKind, "authentication");
    assert.equal(error.details.replaySafe, true);
    assert.equal(error.details.engine, "agy-api-12345678");
    assert.equal(replaySafeFallbackKind(error, "agy-api-12345678"), "authentication");
    assert.equal(runDeathRecovery(error), null, "a credential failure is not resumed");
    return true;
  });
});

test("a stop sends SIGINT: the turn is stopped, its usage kept, and no process of its group survives", async () => {
  const { cwd, dir, extraEnv } = setup("hang");
  const controller = new AbortController();
  const run = runAgy({ cwd, prompt: "long job", bin: FAKE, extraEnv, signal: controller.signal, onDelta: () => controller.abort() });
  await assert.rejects(run, (error: any) => {
    assert.equal(error.name, "AbortError");
    assert.equal(error.details.incompleteTurn, true, "the partial turn's usage is banked");
    assert.equal(error.details.sessionId, "c0ffee00-0000-4000-8000-0000000000f1", "resumable by its conversation");
    assert.equal(runDeathRecovery(error), null);
    return true;
  });
  const child = Number(readFileSync(path.join(dir, "child.pid"), "utf8"));
  for (let i = 0; i < 20 && pidAlive(child); i += 1) await settle(50);
  assert.equal(pidAlive(child), false, "the SIGINT-ignoring child of the group was swept after the exit");
});

test("a stop status the gateway did not send is a process death the session survives", async () => {
  const { cwd, dir, extraEnv } = setup("hang", { FAKE_AGY_STOP_STATUS: "CANCELED" });
  const run = runAgy({ cwd, prompt: "long job", bin: FAKE, extraEnv });
  for (let i = 0; i < 100; i += 1) {
    try { readFileSync(path.join(dir, "child.pid")); break; } catch { await settle(20); }
  }
  // Not the gateway's stop: something else interrupts the CLI (a shutdown sweep, say).
  process.kill(Number(readFileSync(path.join(dir, "self.pid"), "utf8")), "SIGINT");
  await assert.rejects(run, (error: any) => {
    assert.match(error.message, /stopped this turn before it finished \(canceled\)/);
    assert.equal(error.details.processEnded, true);
    assert.equal(runDeathRecovery(error), "continue", "resumed by the announced conversation");
    return true;
  });
});

test("a soft-deny is a named error, never an empty success", async () => {
  const { cwd, extraEnv } = setup("soft-deny");
  await assert.rejects(runAgy({ cwd, prompt: "run it", bin: FAKE, extraEnv }), (error: any) => {
    assert.match(error.message, /not allowed to use `Bash \(command\)`/);
    assert.deepEqual(error.details.deniedActions, ["Bash (command)"]);
    assert.equal(error.details.replaySafe, false, "a tool ran");
    return true;
  });
});

test("AGY_ERROR is classified; a missing conversation is a lost session", async () => {
  const quota = setup("agy-error");
  await assert.rejects(runAgy({ cwd: quota.cwd, prompt: "hi", bin: FAKE, extraEnv: quota.extraEnv }), (error: any) => {
    assert.equal(error.details.providerKind, "usage_limit");
    assert.equal(error.details.providerCode, "RESOURCE_EXHAUSTED");
    assert.equal(error.details.providerStatus, 429);
    assert.equal(error.details.replaySafe, true);
    assert.equal(transientProviderFailure(error, "agy"), "", "a quota is not retried in place");
    return true;
  });
  const lost = setup("not-found");
  await assert.rejects(runAgy({ cwd: lost.cwd, prompt: "hi", bin: FAKE, extraEnv: lost.extraEnv, sessionId: "gone-1" }), (error: any) => {
    assert.equal(error.details.sessionLost, true);
    assert.equal(isSessionNotFound(error), true, "the orchestrator starts fresh with the transcript");
    return true;
  });
});

test("the stall watchdog is the only timer: it gets stdout as progress and stderr as liveness, and its kill ends the turn", async () => {
  const { cwd, dir, extraEnv } = setup("quiet");
  const made: { timeoutMs: number; maxSilenceMs: number }[] = [];
  const touches = { touch: 0, liveness: 0 };
  const quiet: unknown[] = [];
  const createWatchdog = (options: any) => {
    made.push({ timeoutMs: options.timeoutMs, maxSilenceMs: options.maxSilenceMs });
    const real = createStallWatchdog(options);
    return {
      touch() { touches.touch += 1; real.touch(); },
      touchLiveness() { touches.liveness += 1; real.touchLiveness(); },
      stop() { real.stop(); },
    };
  };
  await assert.rejects(runAgy({ cwd, prompt: "think", bin: FAKE, extraEnv, timeoutMs: 150, maxSilenceMs: 400, stopGraceMs: 500, onEvent: (e) => quiet.push(e), deps: { createWatchdog } }), (error: any) => {
    assert.match(error.message, /produced no output for .* giving up/);
    assert.equal(error.details.errorCode, "ENGINE_SILENCE_BUDGET");
    assert.equal(runDeathRecovery(error), "continue");
    return true;
  });
  assert.deepEqual(made, [{ timeoutMs: 150, maxSilenceMs: 400 }]);
  assert.ok(touches.touch >= 1, "stdout touched the watchdog");
  assert.ok(quiet.some((e: any) => e.kind === "quiet"), "a quiet stretch was reported before the kill");
  const child = Number(readFileSync(path.join(dir, "child.pid"), "utf8"));
  for (let i = 0; i < 20 && pidAlive(child); i += 1) await settle(50);
  assert.equal(pidAlive(child), false);
  // No timer of the runner's own can end a turn: the only setTimeout is the stop ladder that runs
  // after a stop was decided, and nothing polls.
  const runner = SOURCE("agy.ts");
  assert.doesNotMatch(runner, /setInterval\(/);
  assert.equal(runner.match(/setTimeout\(/g)?.length, 2);
  assert.equal(runner.match(/stopTimer = setTimeout\(next, stopGraceMs\)/g)?.length, 2);
  assert.doesNotMatch(SOURCE("agy-stream.ts"), /setTimeout\(|setInterval\(/);
});

test("process death: resume by the announced conversation, else run the same text fresh", () => {
  const died = (details: Record<string, unknown>) => Object.assign(new Error("x"), { details });
  assert.equal(runDeathRecovery(died({ engine: "agy", incompleteTurn: true, processEnded: true, deathRecovery: "continue" })), "continue");
  assert.equal(runDeathRecovery(died({ engine: "agy", incompleteTurn: true, processEnded: true, deathRecovery: "retry" })), "retry");
  assert.equal(runDeathRecovery(died({ engine: "agy", incompleteTurn: true, processEnded: true, deathRecovery: "continue", signal: "SIGKILL" })), null);
  assert.equal(runDeathRecovery(died({ engine: "agy", incompleteTurn: true, processEnded: true, deathRecovery: "continue", providerError: true })), null);
  assert.equal(runDeathRecovery(died({ engine: "agy", incompleteTurn: true, deathRecovery: "continue" })), null, "only a process that ended");
  assert.equal(runDeathRecovery(died({ engine: "codex", incompleteTurn: true, processEnded: true })), null, "unchanged without the declaration");
});

test("the orchestrator's classifiers read Antigravity's wording: a missing conversation and Google's quota answer", async () => {
  const { isUsageLimited } = await import("../src/gateway/run-attempts/classify.ts");
  const lost = Object.assign(new Error("Antigravity failed."), { details: { stderr: 'error: conversation "c0ffee00-1" not found\n' } });
  assert.equal(isSessionNotFound(lost), true);
  assert.equal(isSessionNotFound(Object.assign(new Error("x"), { details: { stderr: "conversation summary written" } })), false);
  const none = { input_tokens: 0, output_tokens: 0 };
  for (const content of ["You exceeded your current quota, please check your plan and billing details.", "429 RESOURCE_EXHAUSTED", "You have exhausted your capacity on this model.", "Quota exceeded for metric generate_content"]) {
    assert.equal(isUsageLimited({ content, usage: none }), true, content);
    assert.equal(isUsageLimited({ content, usage: { input_tokens: 10, output_tokens: 3 } }), false, "an answer that did work is never a limit");
  }
  assert.equal(isUsageLimited({ content: "The quota table has three rows.", usage: none }), false);
});

test("usage is tokens only, in Google's shape: cache reads apart and on the input side, thinking on the output side", async () => {
  const { googleTokenFigures } = await import("../src/engines/harness-usage.ts");
  assert.deepEqual(googleTokenFigures({ input_tokens: 1200, output_tokens: 40, thinking_tokens: 300, cache_read_tokens: 800, total_tokens: 2340 }), { inTok: 2000, outTok: 340, cachedTok: 800, cacheWriteTok: 0 });
  assert.deepEqual(googleTokenFigures({}), { inTok: 0, outTok: 0, cachedTok: 0, cacheWriteTok: 0 });
  assert.deepEqual(googleTokenFigures(null as never), { inTok: 0, outTok: 0, cachedTok: 0, cacheWriteTok: 0 });
});
