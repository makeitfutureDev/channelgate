// What every foreground chat turn records and starts around its run, written ONCE for every chat
// system: the run audit events the admin Audit feed reads (`run_start`, `run_done`, `run_error`),
// the `unauthorized_message` event of a refused message, and the background memory review a
// delivered answer may queue. Slack's pipeline (src/slack/message-pipeline.js) and the Teams and
// Google Chat turn (src/platforms/conversation-turn.ts) both call in here, so a surface cannot
// drift from the others by forgetting one of them.
//
// Nothing here knows a chat system: the caller hands in its own ids, the connector (or Slack
// client) the review's notice is posted through, and how to read the thread back as a transcript.
import { logEvent } from "../util/logger.js";
import { runFailureDiagnostics } from "../util/process-outcome.js";
import { maybeQueueMemoryReview } from "./memory-review.js";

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
