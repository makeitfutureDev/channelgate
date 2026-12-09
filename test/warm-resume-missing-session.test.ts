// A warm (long-lived) Claude process asked to resume a session it does not hold answers with an
// is_error result instead of exiting, as print mode does. The turn must be rejected with the
// CLI's own sentence, the one the orchestrator reads as "start a fresh session".
import { writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();

const { PersistentClaudeSession, resumeTargetMissing } = await import("../src/engines/persistent-session.js");
const { isSessionNotFound } = await import("../src/gateway/run-attempts/classify.ts");

const SESSION = "a4dc3f92-21e7-466c-b256-58107ae01ca2";
// The terminal line Claude Code 2.1.339 writes for `-r <unknown id>` with stream-json input.
const MISSING = { type: "result", subtype: "error_during_execution", duration_ms: 0, is_error: true, num_turns: 0, stop_reason: null,
  session_id: SESSION, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 },
  errors: [`No conversation found with session ID: ${SESSION}`], startup_failure_reason: "resume_target_not_found" };
// A turn the CLI aborted for another reason: the same subtype, none of the missing-session facts.
const ABORTED = { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 3, session_id: SESSION,
  total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } };

function stubClaude(result: Record<string, unknown>) {
  const dir = tempDir("cg-warm-missing-");
  const file = path.join(dir, "claude");
  writeFileSync(path.join(dir, "result.json"), `${JSON.stringify(result)}\n`);
  // Answer the first message with the recorded line, then stay alive like the real process.
  writeFileSync(file, `#!/bin/sh\nread line\ncat "${path.join(dir, "result.json")}"\ncat > /dev/null\n`);
  chmodSync(file, 0o755);
  return { dir, env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH || ""}` } };
}

test("the CLI's missing-session result is read from its errors or its startup failure reason", () => {
  assert.match(resumeTargetMissing(MISSING), /No conversation found with session ID/);
  assert.match(resumeTargetMissing({ startup_failure_reason: "resume_target_not_found" }), /No conversation found/);
  assert.equal(resumeTargetMissing(ABORTED), "");
  assert.equal(resumeTargetMissing({ errors: ["something else"] }), "");
  assert.equal(resumeTargetMissing(null), "");
});

test("a warm resume of a session the CLI does not hold is rejected as a missing session", async () => {
  const { dir, env } = stubClaude(MISSING);
  const session = new PersistentClaudeSession({ cwd: dir, args: [], env: env as never });
  let evicted = 0;
  session.onDead = () => { evicted += 1; };
  session.start();
  await assert.rejects(session.send("say hi", {}), (error: Error) => {
    assert.match(error.message, /No conversation found with session ID/);
    assert.equal(isSessionNotFound(error), true, "the orchestrator starts a fresh session for this");
    return true;
  });
  assert.equal(session.alive, false, "the process bound to the missing session is retired");
  assert.equal(evicted, 1);
});

test("a turn the CLI aborted for another reason still comes back as an unfinished turn", async () => {
  const { dir, env } = stubClaude(ABORTED);
  const session = new PersistentClaudeSession({ cwd: dir, args: [], env: env as never });
  session.start();
  const result = await session.send("say hi", {});
  assert.equal(result.engineError, true);
  assert.equal(result.endReason, "error_during_execution");
  session.terminate();
});
