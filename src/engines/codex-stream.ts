// What a running `codex exec --json` turn's two output pipes mean to the gateway, line by line.
// The runner (engines/codex.js) owns the process: the spawn, the stall watchdog (stdout is progress,
// stderr only liveness — the runner touches the watchdog before handing a chunk here), the abort and
// the result. This module owns the state the two pipes build up between spawn and close: the
// session id, the answer text, the token usage, the tool count, the turn's failure evidence and the
// subagent rows. The per-line mapping itself is codex-events.ts; nothing here spawns or decides how
// the turn ends — it records the evidence, and asks the runner to stop the process (`abort`) only on
// a credential loss or an unrecovered resource failure caught live.
import { resourceSnapshotFacts } from "../runtimes/resource-snapshot.js";
import { appendTail } from "../util/tail.js";
import {
  classifyCodexLiveStderr, codexDiagnosticLine, codexIsCollabItem, codexItemKey, codexItemMayExecuteTool,
  codexTurnError, createCodexProgressState, isCodexResourceFailure, NODE_RUNTIME_NOISE_RE, progressFromCodexEvent,
} from "./codex-events.ts";
import type { CodexStreamEvent, CodexTurnError } from "./codex-events.ts";
import type { TurnEventHandler } from "./events.ts";

export const MAX_RETAINED = 64_000; // stdout/stderr/delta kept for error context — tail only, never unbounded
const NOTE_INTERVAL_MS = 15_000; // floor between stderr diagnostics shown to the user (see handleStderrLine)
// How often a turn with a child still running re-reads the children's rollouts. stdout says nothing
// when ONE child finishes while the parent waits on another, so this is the only way its row closes
// before the parent does. Read per run; CG_CODEX_CHILD_POLL_MS overrides (tests use a short one).
const CHILD_POLL_MS = 5_000;
function codexChildPollMs(): number {
  const value = Number(process.env.CG_CODEX_CHILD_POLL_MS);
  return Number.isFinite(value) && value >= 10 ? value : CHILD_POLL_MS;
}

function parseJsonLine(line: string): CodexStreamEvent | null {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** One child as the live rollout scan reports it (codex-usage.js listCodexChildThreads). */
interface CodexLiveChild {
  sessionId: string;
  name?: string;
  status?: string;
  tokens?: number;
  durationMs?: number;
}

/** One child as the parent-close accounting reports it (codex-usage.js collectCodexChildAccounting). */
export interface CodexAccountedChild {
  sessionId: string;
  name?: string;
  durationMs?: number;
  usage?: { total_tokens?: number } | null;
}

/** What the handler reads through the runner's usage reader (createCodexUsageReader). */
interface CodexChildReader {
  children(args: { rootSessionId: string; startedAtMs: number }): Promise<CodexLiveChild[]>;
}

/** Where the engine runs and the process itself, for the resource snapshot taken before a kill. */
interface CodexStreamRuntime {
  runtime?: { inspectResources?: (target: unknown, args: { pid: number | undefined; runId: string }) => unknown } | null;
}
interface CodexStreamChild {
  pid?: number;
  runtime?: { runId?: string } | null;
}

export interface CodexStreamState {
  runtime: CodexStreamRuntime;
  child: CodexStreamChild;
  usageReader: CodexChildReader;
  /** The id the turn starts with; thread.started replaces it with the native one. */
  sessionId: string;
  accountingStartedAt: number;
  resourceRecoveryMs: number;
  signal?: AbortSignal | null;
}

export interface CodexStreamCallbacks {
  onDelta?: ((delta: string) => unknown) | null;
  onEvent?: TurnEventHandler | null;
  onSessionResolved?: ((sessionId: string) => unknown) | null;
  /** End the process (the runner's own SIGTERM → SIGKILL). */
  abort: () => void;
}

/** A failure caught live, on purpose: the process was ended because of it. */
export interface CodexLiveFailure {
  kind: "authentication" | "runtime_resource";
  line?: string;
}

export function createCodexStreamHandler(state: CodexStreamState, callbacks: CodexStreamCallbacks) {
  const { runtime, child, usageReader, accountingStartedAt, resourceRecoveryMs, signal = null } = state;
  const { onDelta = null, onEvent = null, onSessionResolved = null, abort } = callbacks;

  let stdout = "";
  let stderr = "";
  let buffer = "";
  let deltaText = "";
  let answerText = "";
  let phasedAnswerText = "";
  let hasMessagePhase = false;
  // Text handed to onDelta since the last answer_reset that is not (yet) known to be the final
  // answer: commentary, or a message whose phase only its completion will name.
  let interimStreamed = false;
  const messagePhases = new Map<string, string>();
  let completed = false;
  const answerState = createCodexProgressState();
  const phasedAnswerState = createCodexProgressState();
  // Per-run, because the only cross-event state a mapping needs is where the previous assistant
  // message segment ended (see codexMessageDelta in codex-events.ts).
  const progressState = createCodexProgressState();
  let resolvedSessionId = state.sessionId;
  let usage: unknown = null;
  let raw: CodexStreamEvent | null = null;
  let turnError: CodexTurnError | null = null;
  let reconnectError: CodexTurnError | null = null;
  let toolUseCount = 0;
  const pendingTools = new Map<string, string | undefined>();
  let liveFailure: CodexLiveFailure | null = null;
  let resourceTimer: ReturnType<typeof setTimeout> | null = null;
  let resourceSnapshot: unknown = { unavailable: true };
  let resourceObserved = false;
  let resourceGeneration = 0;
  let lastSuccessfulCommandAt = 0;
  let closing = false;
  const clearResourceTimer = () => { if (resourceTimer) clearTimeout(resourceTimer); resourceTimer = null; };
  let stderrBuffer = "";
  let lastNote = "";
  let lastNoteAt = 0;
  // The state each child's card row was last given ("running" | "completed:<tokens>:<ms>"), by the child's own
  // thread id. `codex exec --json` reports collaboration as ONE anonymous `wait` item and nothing
  // when a child finishes, so both the identity and the lifecycle come from the children's
  // rollouts (see announceChildAgents). This map is what makes a repeated scan emit only CHANGES,
  // and what tells the parent-close pass which rows were already closed live.
  const childStates = new Map<string, string>();
  let childScan: Promise<void> = Promise.resolve();
  let childPollTimer: ReturnType<typeof setTimeout> | null = null;
  const childPollMs = codexChildPollMs();
  const clearChildPoll = () => { if (childPollTimer) clearTimeout(childPollTimer); childPollTimer = null; };
  let inspectionWarning = false;
  const warnInspection = () => {
    if (inspectionWarning) return;
    inspectionWarning = true;
    try { onEvent?.({ kind: "engine_note", source: "codex", text: "Codex usage inspection is unavailable; subagent details and accounting may be incomplete." }); } catch { /* status only */ }
  };

  // Open a row per spawned child, and close it the moment that child's own rollout says it
  // finished. Triggered by a collaboration item — the one signal stdout gives that children
  // exist — then re-polled while any child is still running, because a parent waiting on ALL of
  // its children prints nothing when the first one finishes. Serialized, so two triggers in a
  // row never scan the same rollouts twice and emit a change twice. Purely additive: a failed
  // scan leaves every row exactly as it was. Live closes carry no billing; the usage ledger
  // still comes only from the parent-close accounting in the runner.
  const announceChildAgents = () => {
    if (!resolvedSessionId || closing) return;
    clearChildPoll();
    childScan = childScan.then(async () => {
      const children = await usageReader.children({
        rootSessionId: resolvedSessionId,
        startedAtMs: accountingStartedAt,
      }).catch((): CodexLiveChild[] => { warnInspection(); return []; });
      for (const thread of children) {
        const status = thread.status === "completed" ? "completed" : "running";
        // A finished child can be handed more work (a later `task_started` in its own rollout),
        // so a closed row reopens, and closes again with its NEW metrics; only a change is emitted.
        const childState = status === "completed" ? `completed:${thread.tokens || 0}:${thread.durationMs || 0}` : "running";
        if (childStates.get(thread.sessionId) === childState) continue;
        childStates.set(thread.sessionId, childState);
        try {
          onEvent?.({
            kind: "agent_activity",
            id: thread.sessionId,
            engine: "codex",
            ...(thread.name ? { name: thread.name } : {}),
            status,
            ...(status === "completed" && thread.durationMs ? { elapsedMs: thread.durationMs } : {}),
            ...(status === "completed" && thread.tokens ? { tokens: thread.tokens } : {}),
          });
        } catch {
          /* a status callback must never end a live run */
        }
      }
      if (!closing && [...childStates.values()].includes("running")) {
        clearChildPoll();
        childPollTimer = setTimeout(() => { childPollTimer = null; announceChildAgents(); }, childPollMs);
        childPollTimer.unref?.();
      }
    }).catch(() => {});
  };

  const handleLine = (line: string) => {
    const p = parseJsonLine(line);
    if (!p) return;
    const messageId = p.item?.id || p.item_id || p.itemId;
    const explicitPhase = p.item?.phase ?? (p as { phase?: string }).phase;
    if (p.type === "turn.completed" || (p.type === "item.completed" && codexItemKey(p.item?.type) === "commandexecution" && p.item?.exit_code === 0)) {
      clearResourceTimer();
      resourceObserved = false;
      resourceGeneration += 1;
      lastSuccessfulCommandAt = Date.now();
    }
    if (messageId && explicitPhase) messagePhases.set(messageId, explicitPhase);
    if (codexItemMayExecuteTool(p.item || undefined)) {
      if (p.type === "item.started") {
        toolUseCount += 1;
        if (messageId) pendingTools.set(messageId, p.item?.type);
      } else if (p.type === "item.completed") {
        if (toolUseCount === 0) toolUseCount = 1;
        pendingTools.delete(messageId as string);
      }
    }
    const turn = (p as { turn?: { usage?: unknown } }).turn;
    switch (p.type) {
      case "thread.started":
        if (p.thread_id) {
          resolvedSessionId = p.thread_id;
          // A first turn can be stopped before any result exists. Publish the native id now
          // so the gateway's Stop/resume controls never retain its provisional UUID.
          onSessionResolved?.(resolvedSessionId);
        }
        break;
      case "turn.completed":
        completed = true;
        // Only an explicit successful turn recovers a preceding CLI retry notice. A terminal
        // failure stays authoritative even if the CLI later emits a completion event.
        reconnectError = null;
        // Token usage (best-effort across schema variants).
        usage = p.usage || turn?.usage || usage;
        raw = p;
        break;
      case "turn.failed":
        turnError = codexTurnError(p);
        usage = p.usage || turn?.usage || usage;
        break;
      case "error": {
        const failure = codexTurnError(p);
        // Codex emits reconnect progress as `error`, even when its retry succeeds. Keep only
        // that narrow notice separate: an arbitrary provider error is still a terminal verdict.
        if (failure.details.providerKind === "transient" && /^reconnecting\b/i.test(failure.message)) {
          reconnectError = failure;
        } else {
          turnError = failure;
        }
        usage = p.usage || turn?.usage || usage;
        break;
      }
      default: {
        // A collaboration item is stdout's ONLY sign that children exist: multi-agent v2 sends an
        // anonymous `wait` (no receivers, no `agents_states`), and the spawn call never reaches
        // this stream at all. Use it as the cue to go and read who those children are.
        if (codexIsCollabItem(p.item)) announceChildAgents();
        // Best-effort live progress for Slack; final answer content still comes from outFile.
        const phase = explicitPhase || (messageId ? messagePhases.get(messageId) : undefined);
        const finalPhase = phase === "final" || phase === "final_answer";
        // Commentary streams live as progress, but it is not the answer: the reply a person keeps
        // is the final answer alone (result content is final-phase only, see answerContent). So
        // when the final answer starts after interim text was streamed, the streamed text is
        // superseded — the same answer_reset a surface already honours for Claude's background
        // join (Slack retires the streamed message; the others never showed it). Reset the
        // paragraph state too, so the answer's first delta does not open with a separator.
        if (finalPhase && interimStreamed && codexItemKey(p.item?.type || "agent_message") === "agentmessage") {
          interimStreamed = false;
          progressState.messageItemId = "";
          progressState.messageTail = "";
          try { onEvent?.({ kind: "answer_reset" }); } catch { /* a status callback must never end a live run */ }
        }
        const progress = progressFromCodexEvent(p, progressState);
        if (progress?.delta || (phase && codexItemKey(p.item?.type) === "agentmessage")) {
          // Commentary remains live progress, never a final answer. Older CLI releases omit
          // phase entirely; their text stays compatible once turn.completed proves success.
          if (phase) hasMessagePhase = true;
          if (!phase || phase === "final" || phase === "final_answer") {
            const answer = progressFromCodexEvent(p, answerState);
            if (answer?.delta) answerText = appendTail(answerText, answer.delta, MAX_RETAINED);
          }
          if (phase === "final" || phase === "final_answer") {
            const answer = progressFromCodexEvent(p, phasedAnswerState);
            if (answer?.delta) phasedAnswerText = appendTail(phasedAnswerText, answer.delta, MAX_RETAINED);
          }
        }
        if (progress?.delta) {
          deltaText = appendTail(deltaText, progress.delta, MAX_RETAINED); // fallback content only — outFile is authoritative
          if (!finalPhase) interimStreamed = true;
          onDelta?.(progress.delta);
        }
        for (const event of [progress?.event, ...(progress?.events || [])]) {
          if (!event) continue;
          // A collaboration item that names a child (send_input, wait) can reopen its row; the
          // close pass below must then close it again rather than trust the earlier live close.
          if (event.kind === "agent_activity" && event.status === "running") {
            for (const id of [event.id, ...(event.aliasIds || [])].filter(Boolean).map(String)) {
              if (childStates.has(id)) childStates.set(id, "running");
            }
          }
          onEvent?.(event);
        }
      }
    }
  };

  // Codex talks about its own health on stderr. Two jobs here: keep the user's status row
  // honest about what a quiet turn is waiting on, and END a turn whose credential is gone
  // instead of letting it heartbeat "starting" until somebody presses stop.
  const handleStderrLine = (line: string) => {
    if (!line || NODE_RUNTIME_NOISE_RE.test(line)) return;
    const note = codexDiagnosticLine(line);
    // First one immediately (it is the one that explains a stall), then at most one per window:
    // a retry loop whose text changes every attempt would otherwise redraw the Slack row as
    // fast as the CLI can log.
    const now = Date.now();
    if (note && note !== lastNote && (lastNoteAt === 0 || now - lastNoteAt >= NOTE_INTERVAL_MS)) {
      lastNote = note;
      lastNoteAt = now;
      try {
        onEvent?.({ kind: "engine_note", source: "codex", text: note });
      } catch {
        /* a status callback must never end a live run */
      }
    }
    const diagnosticAt = Date.parse(/^\S+/.exec(line)?.[0] || "");
    // stdout/stderr are separate pipes. A successful command may arrive before an OLDER
    // timestamped failure log. Treat that as possible recovery, never kill on stale evidence.
    const recoveredDiagnostic = lastSuccessfulCommandAt > 0 && Number.isFinite(diagnosticAt) && diagnosticAt <= lastSuccessfulCommandAt;
    if (!completed && !resourceObserved && !recoveredDiagnostic && isCodexResourceFailure(line)) {
      resourceObserved = true;
      resourceSnapshot = { unavailable: true };
      const generation = ++resourceGeneration;
      // Capture where the engine runs, before killing it. A failed or slow probe never changes
      // the recovery deadline. Optional backends cannot leak arbitrary fields into the log.
      Promise.resolve().then(() => runtime.runtime?.inspectResources?.(runtime, {
        pid: child.pid, runId: child.runtime?.runId || "",
      })).then((value) => { if (generation === resourceGeneration) resourceSnapshot = resourceSnapshotFacts(value); }).catch(() => {});
      if (!closing) resourceTimer = setTimeout(() => {
        resourceTimer = null;
        if (closing || completed || signal?.aborted) return;
        liveFailure = { kind: "runtime_resource" };
        abort();
      }, Math.max(1, resourceRecoveryMs));
      resourceTimer?.unref?.();
    }
    if (liveFailure || classifyCodexLiveStderr(line) !== "authentication") return;
    // Only while the turn provably has nothing to lose. Once a tool ran or text streamed, a log
    // line never ends the run — and never makes it replayable on the other harness.
    if (toolUseCount > 0 || deltaText.trim()) return;
    liveFailure = { kind: "authentication", line: note };
    abort();
  };

  return {
    /** One stdout chunk: JSONL, split into lines. The runner has already counted it as progress. */
    readStdout(chunk: string) {
      stdout = appendTail(stdout, chunk, MAX_RETAINED);
      buffer += chunk;
      while (buffer.includes("\n")) {
        const i = buffer.indexOf("\n");
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (line) handleLine(line);
      }
    },
    /** One stderr chunk: the CLI's log. The runner has counted it as liveness only. */
    readStderr(chunk: string) {
      stderr = appendTail(stderr, chunk, MAX_RETAINED);
      stderrBuffer += chunk;
      let i = stderrBuffer.indexOf("\n");
      while (i !== -1) {
        handleStderrLine(stderrBuffer.slice(0, i).trim());
        stderrBuffer = stderrBuffer.slice(i + 1);
        i = stderrBuffer.indexOf("\n");
      }
      if (stderrBuffer.length > 4_000) { handleStderrLine(stderrBuffer.trim()); stderrBuffer = ""; }
      else if (isCodexResourceFailure(stderrBuffer)) handleStderrLine(stderrBuffer.trim());
    },
    /** The process is ending: no new child scan, no resource kill, no child re-poll. */
    stop() {
      closing = true;
      clearResourceTimer();
      clearChildPoll();
    },
    /** Read the unterminated last line of each pipe, once the process has closed. */
    flush() {
      if (buffer.trim()) handleLine(buffer.trim());
      if (stderrBuffer.trim()) { handleStderrLine(stderrBuffer.trim()); stderrBuffer = ""; }
    },
    warnInspection,
    // Close each child's row with what only the rollouts know: its name, how long it ran and what
    // it spent. A child announced live gets its own row updated (same thread id); one that only
    // the accounting pass found opens its row here rather than staying invisible. A child the live
    // scan already closed with exactly these metrics is not closed twice; one that was reopened
    // since (more work, or a stdout collaboration item naming it) or whose final numbers differ is
    // closed again here. Its spend is billed once, through the runner's accounting.
    async closeChildren(children: CodexAccountedChild[]) {
      // Let any in-flight live announcement land FIRST. A "running" row that arrived after the
      // terminal one below would reopen a child that has already finished.
      await childScan;
      for (const thread of children) {
        const finalState = `completed:${thread.usage?.total_tokens || 0}:${thread.durationMs || 0}`;
        if (childStates.get(thread.sessionId) === finalState) continue;
        try {
          onEvent?.({
            kind: "agent_activity",
            id: thread.sessionId,
            engine: "codex",
            ...(thread.name ? { name: thread.name } : {}),
            status: "completed",
            ...(thread.durationMs ? { elapsedMs: thread.durationMs } : {}),
            ...(thread.usage?.total_tokens ? { tokens: thread.usage.total_tokens } : {}),
          });
        } catch {
          /* a status callback must never fail a finished turn */
        }
      }
    },
    // The answer, given what the -o file holds. A stream whose messages carry a phase answers only
    // with a final-phase message (commentary is never an answer); an older CLI that omits phases
    // falls back to its streamed text.
    answerContent(finalText: string): string {
      return hasMessagePhase ? (phasedAnswerText ? finalText || phasedAnswerText : "") : (finalText || answerText || "");
    },
    get sessionId() { return resolvedSessionId; },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    get deltaText() { return deltaText; },
    get completed() { return completed; },
    get usage() { return usage; },
    get raw() { return raw; },
    get turnError() { return turnError; },
    get reconnectError() { return reconnectError; },
    get toolUseCount() { return toolUseCount; },
    get pendingToolNames() { return [...pendingTools.values()]; },
    get liveFailure() { return liveFailure; },
    get resourceObserved() { return resourceObserved; },
    get resourceSnapshot() { return resourceSnapshot; },
  };
}

export type CodexStreamHandler = ReturnType<typeof createCodexStreamHandler>;
