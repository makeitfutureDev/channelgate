// What every foreground chat turn records and starts around its run, written ONCE for every chat
// system: the run audit events the admin Audit feed reads (`run_start`, `run_done`, `run_error`,
// `run_auto_resume`, `run_ask_switch`), the `unauthorized_message` event of a refused message, the background memory
// review a delivered answer may queue, and the self-diagnosis a failed run may open. The shared
// turn lifecycle (gateway/turn-lifecycle.ts) calls in here for every chat system, so a surface
// cannot drift from the others by forgetting one of them.
//
// Nothing here knows a chat system: the caller hands in its own ids, the connector (or Slack
// client) the review's notice is posted through, and how to read the thread back as a transcript.
import { logEvent } from "../util/logger.js";
import { runFailureDiagnostics } from "../util/process-outcome.js";
import { maybeQueueMemoryReview } from "./memory-review.js";
import { maybeDiagnoseRunError } from "./diagnosis.js";
import type { HarnessSwitchAsk } from "../platforms/harness-switch-choice.ts";

// The conversation, person and folder every event of a turn is filed under. `channelId` is the
// stored conversation id (bare on Slack, namespaced elsewhere).
export interface TurnIdentity {
  channelId: string;
  authorId: string;
  slug: string;
}

type EventLog = (event: string, fields: Record<string, unknown>) => Promise<unknown>;
const where = ({ channelId, authorId, slug }: TurnIdentity) => ({ channel: channelId, author: authorId, slug });

// A turn is about to run. `files` is what the turn actually receives; `carried` how many of those
// were carried in from the thread root rather than attached to this message (omitted when zero).
export function logRunStart(turn: TurnIdentity, { files = 0, carried = 0 }: { files?: number; carried?: number } = {}, log: EventLog = logEvent) {
  return log("run_start", { ...where(turn), files, ...(carried ? { carried } : {}) });
}

// The answer was delivered.
export function logRunDone(turn: TurnIdentity, result: { costUSD?: unknown; durationMs?: unknown } | null | undefined, log: EventLog = logEvent) {
  return log("run_done", { ...where(turn), costUSD: result?.costUSD, durationMs: result?.durationMs });
}

// The run failed and the person was told. Carries the bounded, named outcome facts only.
export function logRunError(turn: TurnIdentity, error: unknown, log: EventLog = logEvent) {
  const message = error && typeof error === "object" && "message" in error ? error.message : undefined;
  return log("run_error", { ...where(turn), error: message, ...runFailureDiagnostics(error) });
}

// The harness process died recoverably and the turn is resumed once, automatically
// (gateway/turn-resume.ts). `mode`: "continue" where it left off, or "retry" the same message.
export function logRunAutoResume(turn: TurnIdentity, error: unknown, mode: string, log: EventLog = logEvent) {
  const message = error && typeof error === "object" && "message" in error ? error.message : undefined;
  return log("run_auto_resume", { ...where(turn), error: message, ...runFailureDiagnostics(error), mode });
}

// The run failed on something a person must decide: the "ask before switching harness" card is
// up and nothing ran. `platform` is recorded where a surface has always recorded one.
export function logRunAskSwitch(turn: TurnIdentity, { threadKey, platform, ask, error }: { threadKey: string; platform?: string; ask: HarnessSwitchAsk; error: unknown }, log: EventLog = logEvent) {
  const message = error && typeof error === "object" && "message" in error ? error.message : "";
  return log("run_ask_switch", { ...where(turn), threadKey, ...(platform ? { platform } : {}), engine: ask.failedEngine, to: ask.otherEngine, kind: ask.kind,
    transientRetries: ask.transientRetries, bothFailed: ask.bothFailed, error: String(message || "").slice(0, 300) });
}

// A message from someone who may not talk here was refused before anything ran.
export function logUnauthorizedMessage(turn: TurnIdentity, platform: string, log: EventLog = logEvent) {
  return log("unauthorized_message", { ...where(turn), platform });
}

export interface TurnMemoryReview extends TurnIdentity {
  // What the review's "Memory updated" notice is posted through: a connector or a Slack client.
  client: unknown;
  // The session's thread key: the run capability the reviewer's save tool is bound to.
  threadKey: string;
  // The native thread the person reads the answer in, when it is not the session key (a flat
  // chat's session root is never a reply address). Omitted: the notice goes to `threadKey`.
  noticeThreadKey?: string;
  meta: Record<string, unknown>;
  // A `/clean` thread runs with Lean semantics, and Lean means memory off.
  threadClean?: boolean;
  // A code channel is ONE session for the whole conversation, so there is a thread to read back
  // only when the person wrote in one (`replyThreadKey`).
  codeChannel?: boolean;
  replyThreadKey?: string;
  userText: string;
  savedInTurn: boolean;
  fetchTranscript: () => unknown;
}

// After a delivered foreground answer: decide whether the thread deserves a reviewer pass that
// saves what the model itself did not (gateway/memory-review.js). Fire-and-forget — it never
// delays or fails the turn, and the module rate-limits itself. Returns the review promise when
// one was queued (tests await it), null otherwise.
export function queueTurnMemoryReview(
  { client, channelId, slug, threadKey, noticeThreadKey, authorId, meta, threadClean = false, codeChannel = false, replyThreadKey = "", userText, savedInTurn, fetchTranscript }: TurnMemoryReview,
  queue?: ((args: Record<string, unknown>) => unknown) | null,
) {
  if (codeChannel && !replyThreadKey) return null;
  return (queue ?? maybeQueueMemoryReview)({
    client,
    channelId,
    slug,
    threadKey,
    authorId,
    // Clean = memory off, as run.js resolves it, so such a thread must not be reviewed either.
    meta: threadClean ? { ...meta, cleanMode: true } : meta,
    userText,
    savedInTurn,
    fetchTranscript,
    ...(noticeThreadKey !== undefined && noticeThreadKey !== threadKey ? { noticeThreadKey } : {}),
  });
}

export interface TurnRunFailure extends TurnIdentity {
  // The failed conversation's connector or Slack client: where the link to the failed thread
  // comes from, and what the card is posted through when the dev channel is on the same chat system.
  client: unknown;
  // The failed turn's session key. A failure inside a diagnosis thread is never diagnosed again.
  threadKey: string;
  err: unknown;
}

// After a failed foreground run the person was TOLD about: maybe open a root-cause thread in the
// admin-configured dev channel (gateway/diagnosis.js, Settings → errorDiagnosisChannel). The
// caller decides that this was a real, reported failure — never a stopped or steered turn, the
// daemon's forced exit, or a turn that ended on a harness-switch card. Fire-and-forget: it never
// delays or fails the error path, and the module rate-limits itself, refuses recursion and skips
// provider account state. Returns the diagnosis promise (tests await it); it never rejects.
export function diagnoseTurnRunError(
  { client, err, channelId, slug, threadKey, authorId }: TurnRunFailure,
  diagnose?: ((args: Record<string, unknown>) => unknown) | null,
): Promise<void> {
  return Promise.resolve()
    .then(() => (diagnose ?? maybeDiagnoseRunError)({ client, err, channelId, slug, threadKey, authorId }))
    .then(() => undefined, (e: unknown) => console.warn("[diagnosis] failed:", e && typeof e === "object" && "message" in e ? e.message : e));
}
