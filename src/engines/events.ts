// The typed model of a turn's events: every object a run hands to its `onEvent` callback.
//
// Each harness's output is normalized into these by the runners (stream.js for Claude Code's
// stream-json, codex.js for `codex exec --json`, the stall watchdog's reports in claude.js,
// persistent-session.js and codex.js) and the orchestrator adds its own (the run queue, notices,
// answer notes: gateway/run.js). Until this file the shape was a convention; the fields below are
// exactly the ones the emitting code writes today, optional where an emitter omits them. Text is
// not an event: it arrives through `onDelta`.
//
// A consumer narrows on `kind`. A new kind is added here first, so the one status reducer
// (gateway/turn-status.ts) and every typed consumer see it.

/** A tool call started. `target` is a short readable argument (Codex: its MCP calls only; a shell row is the command). */
export interface ToolUseEvent {
  kind: "tool_use";
  id?: string;
  name: string;
  target?: string;
  /** The full path of a file tool's argument (Claude Code), for skill-usage capture. */
  path?: string;
}

/** How a tool call or a subagent ended, in the runners' one vocabulary. */
export type EndedStatus = "completed" | "failed" | "stopped";

/** A tool call ended. Lifecycle only: never its output. */
export interface ToolResultEvent {
  kind: "tool_result";
  id?: string;
  name: string;
  target?: string;
  status: EndedStatus;
}

/** The model is reasoning; `summary` is the latest readable line when the harness exposes one. */
export interface ThinkingEvent {
  kind: "thinking";
  summary?: string;
}

/** A harness id: one of license-state.js HARNESS_IDS (Claude Code, Codex, Antigravity). */
export type HarnessId = "claude" | "codex" | "agy";

/** One native subagent's lifecycle. A child can be reported under several ids (`aliasIds`). */
export interface AgentActivityEvent {
  kind: "agent_activity";
  id: string;
  /** The harness that reported it. */
  engine: HarnessId;
  status: "running" | EndedStatus;
  name?: string;
  description?: string;
  aliasIds?: string[];
  elapsedMs?: number;
  tokens?: number;
  toolUses?: number;
  lastTool?: string;
}

/** Claude Code's TodoWrite plan, as written. */
export interface TodosEvent {
  kind: "todos";
  items: { content: string; status: string }[];
}

/** The model the CLI reports it actually runs. */
export interface RuntimeModelEvent {
  kind: "runtime_model";
  model: string;
}

/** The harness compacted its context (`trigger` is its own word: "manual", "auto" or ""). */
export interface CompactionEvent {
  kind: "compaction";
  trigger: string;
}

/** Text written for the reader: a hook's system message, or the gateway's own (`scope`). */
export interface NoticeEvent {
  kind: "notice";
  text: string;
  scope?: "gateway";
}

/** The stall watchdog: no standard output for `silentMs`, the process is alive. */
export interface QuietEvent {
  kind: "quiet";
  silentMs: number;
  /** Time since the harness last wrote anything at all (standard error included). */
  livenessMs: number;
  source: "cold" | "warm" | "codex";
}

/** The harness's own diagnostic (retry, backoff, sign-in), or the gateway waiting to resume. */
export interface EngineNoteEvent {
  kind: "engine_note";
  text: string;
  source?: "codex";
}

/** The turn is parked on the gateway's run slots. */
export interface RunQueuedEvent {
  kind: "run_queued";
  scope: "gateway";
  position: number;
  queuedForMs: number;
}

/**
 * The answer written so far is abandoned and a new one follows: a native background join, or
 * Codex's final answer starting after its streamed commentary (progress, never the reply).
 */
export interface AnswerResetEvent {
  kind: "answer_reset";
}

/** The gateway's own line at the head of the answer; `replace` also drops the answer so far. */
export interface AnswerNoteEvent {
  kind: "answer_note";
  scope: "gateway";
  text: string;
  replace?: true;
}

export interface ProgressReportStep {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "complete" | "error";
  details: string;
  output: string;
  sources: { url: string; text: string }[];
}

/** The agent's own staged progress snapshot (the report_progress control tool). */
export interface ReportProgressEvent {
  kind: "report_progress";
  title: string;
  steps: ProgressReportStep[];
}

/** Sections the agent staged for its final answer, already rendered for the chat system. */
export interface ReplyBlocksEvent {
  kind: "reply_blocks";
  blocks: unknown[];
  summary: string;
}

/** The harness's own loop tools; the orchestrator consumes it and never forwards it. */
export type LoopWakeupEvent =
  | { kind: "loop_wakeup"; mode: "stop" }
  | { kind: "loop_wakeup"; mode: "dynamic"; delaySeconds: number; prompt: string; reason: string; noop: boolean }
  | { kind: "loop_wakeup"; mode: "interval"; cron: string; recurring: boolean; prompt: string; reason: string; noop: boolean };

/**
 * The model called the permission tool itself, naming a tool (Claude Code's stream). Control data
 * for the daemon: the orchestrator consumes it and never forwards it, so no surface shows it.
 */
export interface PermissionPromptDirectEvent {
  kind: "permission_prompt_direct";
  toolName: string;
}

export type TurnEvent =
  | ToolUseEvent
  | ToolResultEvent
  | ThinkingEvent
  | AgentActivityEvent
  | TodosEvent
  | RuntimeModelEvent
  | CompactionEvent
  | NoticeEvent
  | QuietEvent
  | EngineNoteEvent
  | RunQueuedEvent
  | AnswerResetEvent
  | AnswerNoteEvent
  | ReportProgressEvent
  | ReplyBlocksEvent
  | LoopWakeupEvent
  | PermissionPromptDirectEvent;

export type TurnEventKind = TurnEvent["kind"];
export type TurnEventOf<K extends TurnEventKind> = Extract<TurnEvent, { kind: K }>;

/** What a run's `onEvent` callback receives. */
export type TurnEventHandler = (event: TurnEvent) => unknown;

// `satisfies` keeps this list and the union the same set: a kind missing here fails compilation.
const KINDS = {
  tool_use: true, tool_result: true, thinking: true, agent_activity: true, todos: true,
  runtime_model: true, compaction: true, notice: true, quiet: true, engine_note: true,
  run_queued: true, answer_reset: true, answer_note: true, report_progress: true,
  reply_blocks: true, loop_wakeup: true, permission_prompt_direct: true,
} as const satisfies Record<TurnEventKind, true>;

export const TURN_EVENT_KINDS: readonly TurnEventKind[] = Object.freeze(Object.keys(KINDS) as TurnEventKind[]);

/** True for an object whose `kind` is one of the event kinds. Fields are the runners' contract, not re-validated. */
export function isTurnEvent(value: unknown): value is TurnEvent {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return typeof kind === "string" && Object.hasOwn(KINDS, kind);
}

/** Narrow an unknown value to one event kind: `isTurnEventOf(event, "tool_use")`. */
export function isTurnEventOf<K extends TurnEventKind>(value: unknown, kind: K): value is TurnEventOf<K> {
  return isTurnEvent(value) && value.kind === kind;
}
