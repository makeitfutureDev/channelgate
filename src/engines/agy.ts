// Google's Antigravity CLI runner (`agy -p`), the headless counterpart of engines/codex.js. What the
// Antigravity adapter calls for every turn; this module registers nothing itself.
//
//   - One process per message. A later message resumes with `--conversation <id>`, the id the
//     CLI announced in its `init` event (onSessionResolved). No warm pool, no steer.
//   - The prompt rides stdin as one stream-json `user` event and stdin is closed (engines/agy-args.ts);
//     a prompt above the CLI's inline limit is handed over as a file in the run's scratch directory.
//     The per-attempt preambles are already part of the prompt: the CLI has no system-prompt flag.
//   - The spawn cwd is the workspace. The run-home launcher (`cg-agy <run-home> --`) comes from the
//     target; the CLI itself is the image's pinned binary unless the caller names another.
//   - stream-json on stdout is progress; stderr is commentary that records liveness only
//     (engines/watchdog.js). The stall watchdog is the only timer that can end a quiet turn.
//   - Stopping: SIGINT to the run's process group (cg-signal in a container), then SIGTERM and
//     SIGKILL if it outlives a grace period. The CLI answers an interrupt with its result event
//     (ERROR "interrupted") and keeps the conversation resumable (probe P6). After the exit, the
//     group is swept once more so no MCP server, hook or shell of the turn is left behind.
//   - Failures (engines/agy-stream.ts): the CLI's `AGY_ERROR` report is classified onto the
//     orchestrator's provider kinds; an interactive sign-in prompt on stderr ends the turn at once as
//     a replay-safe credential failure; a missing conversation is a lost session (fresh + transcript
//     replay, run-attempts/classify.ts isSessionNotFound); an unknown model names the model.
//   - Usage: tokens only (input, cache reads, output, thinking), never a cost.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { makeSharedTempDir, removeSharedPath, writeInSharedDir } from "../gateway/shared-files.ts";
import { gatewayRoot } from "../config/paths.js";
import { trackEngineChild } from "./process-registry.js";
import { isIsolatedTarget, probeEngineChild, runtimeTargetOr, signalEngineChild, spawnEngineChild } from "./runtime-target.js";
import { newRunId } from "../runtimes/contract.js";
import { createStallWatchdog, describeSilence, DEFAULT_SILENCE_WINDOWS, watchdogFailureDetails } from "./watchdog.js";
import { processFailureMessage } from "../util/process-outcome.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { agyPromptNeedsFile, agyStdinEvent, agyStdinMessage, buildAgyArgs, AGY_IMAGE_BIN } from "./agy-args.ts";
import { buildAgyEnv } from "./agy-env.ts";
import { agyCloseVerdict, createAgyStreamHandler, type AgyFailureKind, type AgyToolStep, type AgyUsage } from "./agy-stream.ts";
import type { TurnEventHandler } from "./events.ts";

const HARNESS = "agy";
const LABEL = "Antigravity";
/** How long a stopped turn gets to answer each signal before the next, harder one. */
export const AGY_STOP_GRACE_MS = 3_000;
/** Kinds the orchestrator may replay when nothing ran (the same set codex-events.ts declares). */
const REPLAY_SAFE_KINDS: readonly AgyFailureKind[] = Object.freeze(["model_rejected", "usage_limit", "authentication", "transient"]);

type Watchdog = { touch(): void; touchLiveness(): void; stop(): void };
type WatchdogFactory = (options: {
  timeoutMs: number;
  maxSilenceMs: number;
  isAlive: () => unknown;
  onQuiet: (info: { silentMs: number; livenessMs: number | null }) => void;
  onKill: (info: { reason: string; silentMs: number }) => void;
}) => Watchdog;

export type AgyRunOptions = {
  cwd: string;
  prompt: string;
  /** The engine id failures are stamped with (a license adapter restamps its own). */
  engine?: string;
  /** The conversation to resume; ignored for a new session. */
  sessionId?: string;
  isNewSession?: boolean;
  model?: string;
  /** The license's own `--settings` keys (e.g. `modelProvider`). */
  settings?: Record<string, unknown> | null;
  /** The run-home launcher prefix the target supplies (`cg-agy <run-home> --`). */
  launcher?: readonly string[] | null;
  /** The CLI; the image's pinned binary by default. */
  bin?: string;
  /** The channel's own secrets. */
  extraEnv?: Record<string, unknown> | null;
  /** The license's identity variables, gateway-owned. */
  identityEnv?: Record<string, unknown> | null;
  browserNamespace?: string;
  /** Where this turn runs (src/runtimes/); normally the channel container. */
  target?: any;
  /** The run's artifact directory (bind-mounted at the identical path in a container). */
  artifactDir?: string | null;
  runId?: string;
  timeoutMs?: number;
  maxSilenceMs?: number | null;
  stopGraceMs?: number;
  signal?: AbortSignal | null;
  onDelta?: ((delta: string) => unknown) | null;
  onEvent?: TurnEventHandler | null;
  onSessionResolved?: ((sessionId: string) => unknown) | null;
  /** Every tool step as it starts, for the approval guard (named by conversation and step index). */
  onToolStep?: ((step: AgyToolStep) => unknown) | null;
  /** TEST SEAM: the stall watchdog factory (createStallWatchdog). */
  deps?: { createWatchdog?: WatchdogFactory } | null;
};

export type AgyRunResult = {
  content: string;
  sessionId: string;
  usage: AgyUsage;
  runtimeModel: string;
  costUSD: null;
  durationMs: number;
  toolUseCount: number;
  raw: unknown;
};

function commandError(message: string, details: Record<string, unknown> = {}): Error & { details: Record<string, unknown> } {
  const error = new Error(message) as Error & { details: Record<string, unknown> };
  error.details = details;
  return error;
}

// The run's group, swept after the exit: a container run through its backend (cg-signal by run
// id), a host run by its process GROUP only — the leader's own pid may already name someone else.
function sweepGroup(child: any, isolated: boolean): void {
  if (isolated) {
    signalEngineChild(child, "SIGKILL");
    return;
  }
  if (!child?.pid) return;
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ }
}

export async function runAgy(options: AgyRunOptions): Promise<AgyRunResult> {
  const {
    cwd, prompt, engine = HARNESS, sessionId = "", isNewSession = false, model = "", settings = null,
    launcher = null, bin = AGY_IMAGE_BIN, extraEnv = {}, identityEnv = null, browserNamespace = "",
    target = null, artifactDir = null, runId = "", timeoutMs = 10 * 60 * 1000, maxSilenceMs = null,
    stopGraceMs = AGY_STOP_GRACE_MS, signal = null, onDelta = null, onEvent = null, onSessionResolved = null,
    onToolStep = null, deps = null,
  } = options;
  const runtime = runtimeTargetOr(target, cwd);
  const isolated = isIsolatedTarget(runtime);
  if (isolated && !artifactDir) {
    throw commandError(`${LABEL} container runs require an artifact directory`, { engine, providerError: false });
  }
  const conversationId = isNewSession ? "" : String(sessionId || "").trim();
  // Two gateway threads can name the same conversation; one turn at a time resumes it.
  const release = conversationId ? await acquireKeyedLock("agy-conversation", conversationId, { signal: signal as unknown as undefined }) : () => {};
  let scratch: ReturnType<typeof makeSharedTempDir> | null = null;
  const scratchRoot = artifactDir || gatewayRoot();
  try {
    // A prompt above the CLI's inline limit goes to a file the model is told to read. It lives in
    // a per-run scratch directory, created and pinned here, in the artifact dir a container sees at
    // the same path; removed with the run.
    let promptFile = "";
    if (agyPromptNeedsFile(prompt)) {
      scratch = makeSharedTempDir(scratchRoot, "tmp", "agy-");
      writeInSharedDir(scratch.dir, "message.md", String(prompt), { mode: 0o600 });
      promptFile = path.join(scratchRoot, "tmp", scratch.name, "message.md");
    }
    const removeRunFiles = () => {
      if (!scratch) return;
      try { removeSharedPath(scratchRoot, path.join(scratchRoot, "tmp", scratch.name)); } catch { /* the stale-file sweep is the backstop */ }
    };
    const argv = buildAgyArgs({ launcher, bin, model, conversationId, settings });
    const stdinLine = agyStdinEvent(agyStdinMessage(prompt, promptFile));

    return await new Promise<AgyRunResult>((resolve, reject) => {
      const child = trackEngineChild(spawnEngineChild(runtime, {
        cmd: argv[0],
        args: argv.slice(1),
        cwd,
        env: buildAgyEnv({ extraEnv, browserNamespace, target: runtime, identityEnv }),
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
        runId: runId || newRunId("run"),
        kind: "turn",
      }), { engine, kind: "cold" });
      const startedAt = Date.now();
      let closed = false;
      let timedOut = false;
      let watchdogReason = "";
      let silenceMs = 0;

      // The one stop: SIGINT, then SIGTERM, then SIGKILL, each after a grace period the process
      // did not use to exit. Not a turn timer — it runs only once a stop was decided.
      let stopTimer: ReturnType<typeof setTimeout> | null = null;
      let stopping = false;
      const stop = (first: "SIGINT" | "SIGKILL") => {
        if (closed) return;
        if (first === "SIGKILL") {
          signalEngineChild(child, "SIGKILL");
          return;
        }
        if (stopping) return;
        stopping = true;
        const ladder = ["SIGTERM", "SIGKILL"];
        signalEngineChild(child, "SIGINT");
        const next = () => {
          stopTimer = null;
          if (closed) return;
          const sig = ladder.shift();
          if (!sig) return;
          signalEngineChild(child, sig);
          stopTimer = setTimeout(next, stopGraceMs);
          stopTimer.unref?.();
        };
        stopTimer = setTimeout(next, stopGraceMs);
        stopTimer.unref?.();
      };
      const onAbort = () => stop("SIGINT");
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      const makeWatchdog: WatchdogFactory = deps?.createWatchdog || (createStallWatchdog as unknown as WatchdogFactory);
      const watchdog = makeWatchdog({
        timeoutMs,
        maxSilenceMs: maxSilenceMs ?? timeoutMs * DEFAULT_SILENCE_WINDOWS,
        isAlive: () => probeEngineChild(child),
        onQuiet: ({ silentMs, livenessMs }) => {
          try { onEvent?.({ kind: "quiet", silentMs, livenessMs: Number(livenessMs) || 0, source: "cold" }); } catch { /* status only */ }
        },
        onKill: ({ reason, silentMs }) => {
          timedOut = true;
          watchdogReason = reason;
          silenceMs = silentMs;
          stop("SIGINT");
        },
      });

      const stream = createAgyStreamHandler({
        onDelta, onEvent, onSessionResolved, onToolStep,
        // An interactive sign-in prompt: nothing can answer it, so the whole group goes now.
        abort: () => stop("SIGKILL"),
      });

      child.stdin?.on?.("error", () => { /* the CLI may exit before reading; the close tells why */ });
      child.stdin?.end?.(stdinLine);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        watchdog.touch();
        stream.readStdout(chunk);
      });
      child.stderr?.on("data", (chunk: string) => {
        // Liveness, NOT progress: a CLI that keeps logging a retry is not a turn that moves.
        watchdog.touchLiveness();
        stream.readStderr(chunk);
      });

      const finish = () => {
        closed = true;
        if (stopTimer) clearTimeout(stopTimer);
        signal?.removeEventListener?.("abort", onAbort);
        watchdog.stop();
        removeRunFiles();
      };

      child.on("error", (error: Error) => {
        finish();
        reject(commandError(processFailureMessage(LABEL, { spawnError: error, diagnostic: stream.stderr }), {
          engine, stderr: stream.stderr.slice(0, 4000), exitCode: null, signal: null, replaySafe: true, toolUseCount: 0,
        }));
      });

      child.on("close", (code: number | null, exitSignal: string | null) => {
        finish();
        stream.flush();
        sweepGroup(child, isolated);
        const durationMs = Date.now() - startedAt;
        const resolvedSession = stream.sessionId || conversationId;
        const usage = stream.usage;
        const runtimeModel = stream.model || model || "";
        const toolUseCount = stream.toolUseCount;
        const result = { sessionId: resolvedSession, usage, runtimeModel, costUSD: null, durationMs, toolUseCount, raw: stream.raw };
        const verdict = agyCloseVerdict(stream, { code, signal: exitSignal, aborted: Boolean(signal?.aborted), timedOut, model });
        if (verdict.outcome === "answer") {
          resolve({ content: verdict.text, ...result });
          return;
        }
        // Anything that ran a tool or streamed text may have changed something: never replayed.
        const didWork = toolUseCount > 0 || Boolean(stream.deltaText.trim());
        const partial = String(stream.result?.response || stream.deltaText || "");
        const base = {
          engine,
          partialContent: partial,
          // Banks the partial turn's tokens (run-attempts/post-run.ts) like every other failure.
          incompleteTurn: true,
          sessionId: resolvedSession,
          usage,
          result: { content: partial, ...result, engine },
          durationMs,
          toolUseCount,
          replaySafe: false,
          exitCode: code,
          signal: exitSignal || null,
          stderr: stream.stderr.slice(0, 4000),
          requestedModel: model,
          runtime: runtime.backend,
        };
        // A death the session survives: resume the announced conversation, or run the same text
        // fresh when none was announced (engines/process-death.ts reads `deathRecovery`).
        const death = { processEnded: true, deathRecovery: stream.sessionId ? "continue" : "retry" };
        switch (verdict.outcome) {
          case "stopped":
            if (signal?.aborted) {
              reject(Object.assign(commandError(`${LABEL} run was stopped before it finished.`, base), { name: "AbortError" }));
              return;
            }
            reject(commandError(`${LABEL} stopped this turn before it finished (${verdict.status.toLowerCase()}).`, { ...base, ...death }));
            return;
          case "interrupted":
            reject(commandError(`${LABEL} was interrupted before it finished.`, { ...base, ...death }));
            return;
          case "silence": {
            const gone = watchdogReason === "process-gone";
            reject(commandError(gone ? `${LABEL} process disappeared before it finished` : `${LABEL} produced no output for ${describeSilence(silenceMs || timeoutMs)} — giving up`, {
              ...base, ...watchdogFailureDetails({ engine, reason: watchdogReason || "silence-budget" }), ...death,
            }));
            return;
          }
          case "failure":
            break;
        }
        if (verdict.reason === "provider") {
          reject(commandError(verdict.message, {
            ...base,
            providerError: true,
            providerKind: verdict.kind,
            providerCode: stream.agyError ? String(stream.agyError.status || "") : "",
            providerStatus: stream.agyError?.errorCode || null,
            replaySafe: REPLAY_SAFE_KINDS.includes(verdict.kind) && !didWork,
          }));
          return;
        }
        if (verdict.reason === "session_lost") {
          reject(commandError(verdict.message, { ...base, sessionLost: true, replaySafe: !didWork }));
          return;
        }
        if (verdict.reason === "denied") {
          reject(commandError(verdict.message, { ...base, deniedActions: verdict.denied }));
          return;
        }
        if (verdict.reason === "state") {
          reject(commandError(verdict.message, { ...base, endState: verdict.status }));
          return;
        }
        reject(commandError(verdict.message || processFailureMessage(LABEL, { code, signal: exitSignal, diagnostic: stream.stderr, pendingToolNames: stream.pendingToolNames }), {
          ...base, ...death,
        }));
      });
    });
  } finally {
    scratch?.dir.close();
    release();
  }
}
