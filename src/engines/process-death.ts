// Whether a failed run can be recovered automatically, and how. Read by the shared turn lifecycle
// (gateway/turn-resume.ts) for its one bounded automatic resume, on every chat system, and by a
// failure notice that says "the session survived".
import { harnessOf } from "./registry.js";

export type DeathRecovery = "continue" | "retry";
type Failure = { message?: unknown; name?: unknown; details?: Record<string, unknown> | null } | null | undefined;

// Classify a run failure by how (if at all) the turn can recover automatically. A death mid-turn
// (stall watchdog, crashed/exited warm process) leaves the thread's session AND on-disk work
// intact → resume with a "continue" turn. A send that never started ("session is dead": the
// message raced into a dying warm process) lost nothing → retry the original text. Anything else
// (config errors, usage limits, aborts) is not auto-recoverable.
export function runDeathRecovery(err: Failure): DeathRecovery | null {
  const m = String(err?.message || "");
  const details = err?.details || {};
  if (details.explicitStop || err?.name === "AbortError") return null;
  // A hard kill can happen after an external write but before its tool result is saved.
  // Do not infer OOM or replay that ambiguous work automatically.
  if (String(details.signal || "").toUpperCase() === "SIGKILL" || Number(details.exitCode) === 137) return null;
  if (details.providerError === true) return null;
  // A runner that knows how its OWN session survives a process death says so on the failure
  // (Antigravity: resume the conversation it announced, else run the same text fresh). Read as a
  // declared fact, never by naming the harness; such a failure is also an incomplete turn, so its
  // partial usage is banked.
  const declared = String(details.deathRecovery || "");
  if (details.processEnded === true && (declared === "continue" || declared === "retry")) return declared;
  if (details.incompleteTurn) return null;
  // Every license of the Claude Code harness reports its OWN id here (a sign-in or custom-server
  // license is "claude-lic-…"/"claude-api-…"), and all of them resume the same way.
  const onClaudeCode = harnessOf(details.engine) === "claude";
  if (onClaudeCode && ["ENGINE_SILENCE_BUDGET", "ENGINE_PROCESS_GONE"].includes(String(details.errorCode))) return "continue";
  if (/session is dead/i.test(m)) return "retry";
  if (onClaudeCode && details.processEnded === true) return "continue";
  if (/stalled — no output|(?:warm )?claude(?: turn)? produced no output[^\n]*giving up|claude session ended|claude exited/i.test(m)) return "continue";
  return null;
}
