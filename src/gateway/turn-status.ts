// The one event-to-status reducer: what a turn's events say the agent is doing right now.
//
// Three places used to interpret engine events for the person watching a turn — Slack's status
// line, the liveness row of Slack's task card, and the Teams / Google Chat heartbeat — each with
// its own copy of the mapping. The LOGIC lives here once (which events are a status at all, when
// a tool call counts as failed, when a quiet harness is "still logging", how many subagents are
// running under which aliases); every surface keeps its own WORDING by mapping the neutral status
// below to its strings (slack/progress.js, platforms/conversation-progress.js). A new event kind
// is taught here, and a surface that has no words for the new status shows nothing new instead of
// silently missing it on one chat system only.
//
// Pure: no clock, no I/O, no chat system. The state is only what the mapping itself needs to
// remember between events; rate limiting, heartbeats and rendering stay with the surfaces.
import type { TurnEvent } from "../engines/events.ts";
import { NO_SUBAGENTS, tallySubagent, type RunningSubagents } from "../platforms/running-subagents.ts";

/** A run's answer text arriving (`onDelta`), offered to the reducer beside its events. */
export interface AnswerDelta {
  kind: "delta";
  text: string;
}

export type TurnStatusInput = TurnEvent | AnswerDelta;

// Every field is the event's own value, untouched, so a surface words it exactly as it did.
export type TurnStatus =
  /** Parked on the gateway's run slots; `position` as the queue reported it. */
  | { kind: "queued"; position: number }
  /** Reasoning; `summary` is undefined when the harness gave none. */
  | { kind: "thinking"; summary: string | undefined }
  /** A tool call: started, or ended (`failed` only when its status says so). */
  | { kind: "tool"; phase: "running" | "finished" | "failed"; name: string; target: string | undefined }
  /** A subagent changed state: this child's facts, and how many children are running now. */
  | { kind: "subagents"; running: number; name: string | undefined; status: string | undefined }
  /** No output for `silentMs`; `stillLogging` when the harness wrote diagnostics more recently. */
  | { kind: "quiet"; silentMs: number; stillLogging: boolean }
  /** The harness's own diagnostic line. */
  | { kind: "engine_note"; text: string }
  /** A line written for the reader by a hook or the gateway. */
  | { kind: "notice"; text: string }
  /** The answer is being written; `blank` for a whitespace-only piece. */
  | { kind: "composing"; blank: boolean }
  /** The agent staged sections for its final answer. */
  | { kind: "reply_composed"; summary: string; blocks: number };

export interface TurnStatusState {
  readonly subagents: RunningSubagents;
}

export const INITIAL_TURN_STATUS: TurnStatusState = Object.freeze({ subagents: NO_SUBAGENTS });

export interface TurnStatusStep {
  state: TurnStatusState;
  /** What this input says the agent is doing, or null when it is not a status at all. */
  status: TurnStatus | null;
}

export function statusFor(input: TurnStatusInput | null | undefined, previous: TurnStatusState = INITIAL_TURN_STATUS): TurnStatusStep {
  const unchanged = (status: TurnStatus | null): TurnStatusStep => ({ state: previous, status });
  switch (input?.kind) {
    case "delta":
      return unchanged({ kind: "composing", blank: !(typeof input.text === "string" && input.text.trim()) });
    case "tool_use":
      return unchanged({ kind: "tool", phase: "running", name: input.name, target: input.target });
    case "tool_result":
      // Anything but an explicit failure reads as finished (a stopped call included).
      return unchanged({ kind: "tool", phase: input.status === "failed" ? "failed" : "finished", name: input.name, target: input.target });
    case "thinking":
      return unchanged({ kind: "thinking", summary: input.summary });
    case "agent_activity": {
      const subagents = tallySubagent(previous.subagents, input);
      return { state: { ...previous, subagents }, status: { kind: "subagents", running: subagents.size, name: input.name, status: input.status } };
    }
    case "run_queued":
      return unchanged({ kind: "queued", position: input.position });
    case "quiet":
      // Two different silences: the model is simply thinking (or the provider is slow), versus
      // the harness still logging to standard error without making progress — a retry loop.
      return unchanged({ kind: "quiet", silentMs: input.silentMs, stillLogging: typeof input.livenessMs === "number" && input.livenessMs < input.silentMs });
    case "engine_note":
      return unchanged({ kind: "engine_note", text: input.text });
    case "notice":
      return unchanged({ kind: "notice", text: input.text });
    case "reply_blocks":
      return unchanged(Array.isArray(input.blocks) ? { kind: "reply_composed", summary: input.summary, blocks: input.blocks.length } : null);
    // Not a status: plan and progress rows, the answer's own bookkeeping, runtime facts, the
    // loop intent and a direct permission ask are rendered (or consumed) by their own handlers.
    case "todos":
    case "report_progress":
    case "answer_note":
    case "answer_reset":
    case "runtime_model":
    case "compaction":
    case "loop_wakeup":
    case "permission_prompt_direct":
    case undefined:
      return unchanged(null);
    default: {
      // A new event kind fails compilation here until it is given a status or listed above.
      const unhandled: never = input;
      void unhandled;
      return unchanged(null);
    }
  }
}
