// A turn that the stall watchdog ends is resumed once, automatically, only where the harness's
// session survives the death: Claude Code (every license of it) resumes with a "continue" turn;
// Codex reports the same silence as its error and is not resumed. The failures below are built
// exactly as the runners build them (src/engines/claude.js and codex.js on `timedOut`), so a
// change to either side of that link fails here.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { runDeathRecovery } = await import("../src/engines/process-death.ts");
const { watchdogFailureDetails, describeSilence } = await import("../src/engines/watchdog.js");

const THIRTY_MINUTES = 30 * 60 * 1000;

// src/engines/claude.js, `if (timedOut)`: the watchdog's verdict on the failure's details.
function claudeWatchdogFailure(engine: string, reason: "silence-budget" | "process-gone") {
  const message = reason === "process-gone"
    ? "Claude process disappeared before it finished"
    : `Claude produced no output for ${describeSilence(THIRTY_MINUTES)} — giving up`;
  return { message, details: { ...watchdogFailureDetails({ engine, reason }), stdout: "", stderr: "", exitCode: null } };
}

test("a Claude watchdog silence (ENGINE_SILENCE_BUDGET) is resumed with a continue turn, on every Claude Code license", () => {
  for (const engine of ["claude", "claude-lic-0a1b2c3d", "claude-api-0a1b2c3d"]) {
    const silence = claudeWatchdogFailure(engine, "silence-budget");
    assert.equal(silence.details.errorCode, "ENGINE_SILENCE_BUDGET", engine);
    assert.equal(runDeathRecovery(silence), "continue", `${engine}: silence`);
    const gone = claudeWatchdogFailure(engine, "process-gone");
    assert.equal(gone.details.errorCode, "ENGINE_PROCESS_GONE", engine);
    assert.equal(runDeathRecovery(gone), "continue", `${engine}: process gone`);
  }
  // The verdict alone decides, not the sentence: the same code under another wording still resumes.
  assert.equal(runDeathRecovery({ message: "turn ended", details: { engine: "claude", errorCode: "ENGINE_SILENCE_BUDGET" } }), "continue");
  // An explicit stop is never resumed, whatever the code says.
  assert.equal(runDeathRecovery({ message: "x", details: { engine: "claude", errorCode: "ENGINE_SILENCE_BUDGET", explicitStop: true } }), null);
});

test("a Codex watchdog silence is reported as its error and not resumed", () => {
  // src/engines/codex.js, `if (timedOut)`: the run's failure details mark an incomplete turn.
  const codexSilence = {
    message: `Codex produced no output for ${describeSilence(THIRTY_MINUTES)} — giving up`,
    details: { incompleteTurn: true, replaySafe: false, exitCode: null, signal: null, stderr: "" },
  };
  assert.equal(runDeathRecovery(codexSilence), null);
  // Even carrying the watchdog's own verdict, a Codex license is not resumed.
  for (const engine of ["codex", "codex-lic-0a1b2c3d"]) {
    for (const reason of ["silence-budget", "process-gone"] as const) {
      const details = watchdogFailureDetails({ engine, reason });
      assert.equal(runDeathRecovery({ message: codexSilence.message, details }), null, `${engine}: ${reason}`);
    }
  }
});
