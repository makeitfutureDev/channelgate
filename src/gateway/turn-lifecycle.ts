// The lifecycle of one foreground chat turn around its run, written ONCE for every chat system and
// driven by `processTurn` (gateway/message-flow.ts): when the run audit events are written, what a
// failed run becomes (a steer, a stop, the daemon's forced exit, a refusal in words, a held
// message, the "ask before switching harness" card, or an error the person is told about), the
// one automatic resume after a harness process death, the empty-result rule, usage banking, the
// durable delivery of the answer (a failed send is retried by the outbox, never reported as a
// failed run), and what a delivered answer starts (session context, the quiet-thread nudge, the
// follow-up digest, the background memory review, loop arming).
//
// A chat system supplies PORTS, never the sequence: its progress surface, its durable record of
// the accepted message (`active_runs` on Slack, the durable inbox elsewhere), how it posts a
// notice, a card or the final answer, and the few facts in which the surfaces really differ. Those
// differences are each one named member below, so a step cannot go missing on one surface because
// nobody ported it. Nothing here imports a chat system.
import type { HarnessSwitchAsk } from "../platforms/harness-switch-choice.ts";
import { harnessSwitchAsk } from "../platforms/harness-switch-choice.ts";
import { answerSavedBefore, deliverTurnAnswer, type SavedAnswer } from "./turn-answer.ts";
import type { TurnHandle } from "./thread-turn-queue.ts";
import { diagnoseTurnRunError, logRunAskSwitch, logRunDone, logRunError, logRunStart, queueTurnMemoryReview, type TurnIdentity, type TurnMemoryReview } from "./turn-hooks.ts";
import { recordSessionContext } from "./session-context.ts";
import { isForceStopping } from "./shutdown.js";
import { TurnRefusal } from "./turn-refusal.ts";
import { noteBotReply } from "./nudges.js";
import { createUsageBank } from "./usage.js";
import { isEmptyResult } from "./run.js";
import { engineLabel, harnessOf } from "../engines/registry.js";
import type { TurnResume } from "./turn-resume.ts";
import type { Handled } from "./message-flow.ts";

type Awaitable<T> = T | Promise<T>;
type DeliveryOutcome = Awaited<ReturnType<typeof deliverTurnAnswer>>;
type NudgeOptions = { replyThreadKey?: string; userName?: string };
const noteReply = noteBotReply as (channelId: string, slug: string, threadKey: string, userId: string, options?: NudgeOptions) => void;

// What a run hands back, as far as the lifecycle reads it.
export interface TurnAnswer {
  privateAccess?: boolean;
  content?: unknown;
  engine?: string;
  costUSD?: unknown;
  durationMs?: unknown;
  loopWakeup?: unknown;
}

// The turn itself: who and where it is filed under (audit events, usage, hooks), the session it
// belongs to, and what the usage ledger calls it.
export interface TurnFacts extends TurnIdentity {
  // The session's thread key (never a flat chat's native reply address).
  sessionKey: string;
  // The usage ledger's task kind ("interactive", or an automated origin's own name).
  taskKind: string;
  // Nobody typed an automated turn: it is never reviewed for memory and its failure never
  // authors a self-diagnosis run.
  automated?: boolean;
}

// When a turn's `run_start` is written, and what it counts. Slack downloads attachments before
// the thread queue and has always audited the start there ("accepted"); the other surfaces
// download behind the queue and audit just before the run ("running").
export interface TurnStart<Before, Prepared> {
  when: "accepted" | "running";
  files: (before: Before, prepared?: Prepared) => { files?: number; carried?: number };
}

export function auditTurnStart<Before, Prepared>(facts: TurnFacts, start: TurnStart<Before, Prepared> | undefined, when: TurnStart<Before, Prepared>["when"], before: Before, prepared?: Prepared) {
  if (start?.when !== when) return undefined;
  return logRunStart(facts, start.files(before, prepared));
}

// How a turn that did not end on a delivered answer ended.
export type TurnEnd = "held" | "asked" | "failed";
// Why the durable record of the accepted message is closed. A surface whose record closes on its
// own when the turn returns (the durable inbox) acts on the ends that must not wait for that.
export type RecordEnd = "interrupted" | "refused" | TurnEnd | "undelivered" | "delivered";

// One usage row per turn, whichever branch banks it first.
export type TurnUsageBank<Answer> = (answer: Answer) => Promise<unknown>;
export function createTurnUsageBank<Answer extends TurnAnswer>(facts: TurnFacts, recorder?: ((row: Record<string, unknown>) => unknown) | null): TurnUsageBank<Answer> {
  const bank = (recorder ? (createUsageBank as (recorder: unknown) => unknown)(recorder) : createUsageBank()) as (payload: Record<string, unknown>) => Promise<boolean>;
  return answer => bank({ channelId: facts.channelId, slug: facts.slug, authorId: facts.authorId, engine: answer.engine, taskKind: facts.taskKind, result: answer });
}

// The delivery of one answer: what is saved before the send, how it is sent, and what this
// surface adds once it is out.
export interface TurnDelivery<Result> {
  // The answer as the durable outbox saves it (gateway/turn-answer.ts).
  saved: SavedAnswer;
  requestId?: string;
  options?: { signal?: AbortSignal; cancelled?: () => boolean; propagateError?: boolean };
  // The turn's handle in its thread's run queue. The answer is claimed on it just before the send
  // (thread-turn-queue.ts claimFinish): the one decision every stop door shares, so a stop that
  // was answered "Stopped" is never followed by this answer, and a later stop is told it finished.
  handle: TurnHandle;
  // A stop or a steer arrived while the answer was being prepared.
  cancelled: () => boolean;
  // The daemon is in the final phase of its exit: leave the saved answer to the outbox of the
  // next start instead of beginning a send the exit would cut short. Only a surface whose turn is
  // itself a replay after a restart supplies it (Slack's restart recovery); absent: always send.
  defer?: () => boolean;
  // Close the progress surface before the send (usage is banked first, by the lifecycle).
  closeProgress: () => Awaitable<unknown>;
  send: () => Awaitable<unknown>;
  // The answer did not go out now: cancelled, left to the outbox, or a duplicate.
  undelivered: (outcome: Exclude<DeliveryOutcome, "delivered">) => Awaitable<Result>;
  // The surface's own steps right after the send (answer images, its Activity row).
  delivered?: () => Awaitable<unknown>;
  result: () => Result;
  // How the quiet-thread nudge addresses the requester, where the session key is not the reply address.
  nudge?: NudgeOptions;
  // The gateway spoke last: the surface's follow-up digest record.
  followUp?: () => void;
  // What the background memory review needs from this surface; null when there is nothing to review.
  memoryReview?: () => Awaitable<Omit<TurnMemoryReview, keyof TurnIdentity | "client" | "threadKey"> | null>;
  // Adopt the harness's own `/loop` pacing durably for this session.
  armLoop?: (wakeup: unknown, privateAccess?: boolean) => Awaitable<unknown>;
}

// What a chat system supplies for one admitted turn, bound to its queue lane.
export interface TurnSurface<Prepared, Answer extends TurnAnswer, Result> {
  // What unattended notices of this turn are posted through (the memory review's notice, the
  // self-diagnosis card's link back): a connector or a Slack client.
  client: unknown;
  // The progress surface: the working line, status or stream of this turn.
  progress: { stop: () => Awaitable<unknown> };
  // The durable record of the accepted message.
  record: { settle: (end: RecordEnd) => void };
  // A stop or a steer ended the run, as this surface's queue owner knows it.
  interruption: () => "steered" | "stopped" | null;
  // A steered or stopped turn is not a failure. Slack's stop handler has already answered;
  // the other surfaces turn their working line into the notice here.
  interrupted: (kind: "steered" | "stopped", error: unknown) => Awaitable<Result>;
  // The final sweep of a daemon exit ended the run. The durable record decides what the next
  // start does with it: Slack leaves its row and stays quiet, the durable inbox needs the throw.
  forcedExit: (error: unknown) => Awaitable<Result>;
  // The run refused the turn with an answer in words (gateway/turn-refusal.ts): say the refusal's
  // message once, as an ordinary reply. Not a failure — nothing is audited or diagnosed after it.
  refused: (refusal: TurnRefusal) => Awaitable<Result>;
  // The message is held to run again later instead of failing (Slack's membership gate).
  hold?: (error: unknown) => Awaitable<boolean>;
  // A real failure: the surface's log line and Activity row.
  failed?: (error: unknown) => void;
  // Post the "ask before switching harness" card. Absent: this turn cannot ask and the failure
  // is reported. False: the card could not be posted and the failure is reported.
  askHarnessSwitch?: (ask: HarnessSwitchAsk, error: unknown) => Awaitable<boolean>;
  // The `platform` fact of the ask's audit event, where the surface has always recorded one.
  auditPlatform?: string;
  // Tell the person the run failed.
  reportFailure: (error: unknown) => Awaitable<unknown>;
  // What the turn returns after the last step of one of those ends.
  end: (end: TurnEnd, error: unknown) => Awaitable<Result>;
  // The one automatic resume after a harness process death (gateway/turn-resume.ts): whether
  // this turn may be resumed, and how the notice reaches the thread. Absent: never resumed.
  resume?: TurnResume;
  // The surface's own log line for something the lifecycle could not do (its logger, its name).
  warn?: (what: string, error: unknown) => void;
  // The answer's delivery, or a handled result when this surface has nothing to send.
  answer: (answer: Answer, prepared: Prepared, bankUsage: TurnUsageBank<Answer>) => Awaitable<TurnDelivery<Result> | Handled<Result>>;
  // Tests replace the background memory review's queue, the self-diagnosis and the usage ledger's write.
  recordUsage?: ((row: Record<string, unknown>) => unknown) | null;
  queueMemoryReview?: ((args: Record<string, unknown>) => unknown) | null;
  diagnoseRunError?: ((args: Record<string, unknown>) => unknown) | null;
}

// The run (or its preparation) threw. Decide what that is, in one order for every surface:
// a steer, a stop, the daemon's exit, a refusal in words, a held message, a question for the
// person, a failure.
export async function settleRunError<Prepared, Answer extends TurnAnswer, Result>(
  error: unknown, facts: TurnFacts, surface: TurnSurface<Prepared, Answer, Result>,
): Promise<Result> {
  await surface.progress.stop();
  const interruption = surface.interruption();
  if (interruption) {
    surface.record.settle("interrupted");
    return surface.interrupted(interruption, error);
  }
  // A transient shutdown error is not an answer, and neither is a harness-switch card for a
  // failure the exit caused: this branch comes before the ask.
  if (isForceStopping()) return surface.forcedExit(error);
  // The run declined the turn in words (a schedule's question form whose requester lost access
  // while the answers waited): an authorization answer, not a failed run. Nothing ran and nothing
  // will, so the record closes; no `run_error`, no root-cause thread, no harness-switch card.
  if (error instanceof TurnRefusal) {
    surface.record.settle("refused");
    return surface.refused(error);
  }
  if (await surface.hold?.(error)) {
    surface.record.settle("held");
    return surface.end("held", error);
  }
  surface.failed?.(error);
  // A replay-safe provider failure the run left to the PERSON: the thread gets the choice card
  // instead of the error line. Nothing ran for the message; a click runs it again.
  const ask = surface.askHarnessSwitch ? harnessSwitchAsk(error) : null;
  if (ask && await surface.askHarnessSwitch?.(ask, error)) {
    // A turn that ends on the card is finished, not interrupted: its record closes the moment the
    // card is up, so a restart leaves the card waiting and re-runs nothing.
    surface.record.settle("asked");
    await logRunAskSwitch(facts, { threadKey: facts.sessionKey, platform: surface.auditPlatform, ask, error });
    return surface.end("asked", error);
  }
  // A failure is audited, then said, in that order on every chat system: the Audit feed has the
  // error even when the notice itself cannot be posted. Only a reported failure may open a
  // root-cause thread (gateway/diagnosis.js): fire-and-forget, never for a turn nobody typed.
  await logRunError(facts, error);
  await surface.reportFailure(error);
  surface.record.settle("failed");
  if (!facts.automated) {
    diagnoseTurnRunError({ ...identityOf(facts), client: surface.client, err: error, threadKey: facts.sessionKey }, surface.diagnoseRunError);
  }
  return surface.end("failed", error);
}

const identityOf = ({ channelId, authorId, slug }: TurnFacts): TurnIdentity => ({ channelId, authorId, slug });

// A turn that ended with no output and zero tokens did no work: the harness exited cleanly on a
// broken session, or swallowed an API error into an empty result. On every chat system it is a
// failed run the person is told about, with what to do next, never an answer reading "(no
// output)" followed by the post-delivery hooks. `/clear` is a command every chat system serves
// (gateway/commands.ts). Usage is banked first: an empty result may still carry a cost.
//
// The one sentence the product has for it names the harness that really produced the result (the
// one that answered, after a takeover): its adapter's own name from the engine registry, whatever
// license of it ran. A result that names no harness this build knows says "The harness".
export function emptyResultText(engine: unknown): string {
  const harness = (harnessOf as (engine: unknown) => string)(engine);
  const name = harness ? (engineLabel as (engine: string) => string)(harness) : "";
  return `${name || "The harness"} returned an empty result — 0 tokens, no output; the thread's session may be in a bad state. Try again, or \`/clear\` to start fresh.`;
}
const emptyResult = isEmptyResult as (answer: unknown) => boolean;
export async function refuseEmptyResult<Answer extends TurnAnswer>(answer: Answer, bankUsage: TurnUsageBank<Answer>): Promise<void> {
  if (!emptyResult(answer)) return;
  await bankUsage(answer);
  throw new Error(emptyResultText(answer.engine));
}

// Save the answer, bank the run's usage, send, then start what a delivered answer starts.
//
// A failure while sending is NOT a failed run, on any chat system: once the answer is saved the
// durable outbox owns it and retries the send (gateway/turn-answer.ts), so no "failed run" notice
// is posted for an answer that can still arrive, and none is audited. The failure reaches the
// queue owner where the surface asked for that (`options.propagateError`); otherwise the turn
// ends quietly as undelivered. Only an answer that could not even be saved cannot arrive later:
// that one is reported as the failure it is. The outbox audits every failed send and the one it
// gives up on (`answer_delivery_retry`, `answer_delivery_abandoned`).
export async function deliverTurn<Prepared, Answer extends TurnAnswer, Result>(
  answer: Answer, delivery: TurnDelivery<Result>, facts: TurnFacts,
  surface: TurnSurface<Prepared, Answer, Result>, bankUsage: TurnUsageBank<Answer>,
): Promise<Result> {
  let outcome: DeliveryOutcome;
  try {
    const saved = answer.privateAccess === true ? { ...delivery.saved, privateAccess: true } : delivery.saved;
    outcome = await deliverTurnAnswer(saved, delivery.requestId, async () => {
      await bankUsage(answer);
      await delivery.closeProgress();
      return delivery.cancelled() ? "cancel" : delivery.defer?.() ? "defer" : "send";
    }, async () => {
      if (delivery.cancelled()) return false;
      await delivery.send();
    }, { ...delivery.options, handle: delivery.handle });
  } catch (error) {
    if (!answerSavedBefore(error)) return settleRunError(error, facts, surface);
    if (delivery.options?.propagateError) throw error;
    outcome = "pending";
  }
  if (outcome !== "delivered") {
    surface.record.settle("undelivered");
    return delivery.undelivered(outcome);
  }
  await delivery.delivered?.();
  // User-visible delivery is the durable terminal boundary: a restart that begins while the
  // bookkeeping below finishes must not replay an answer the person already received.
  surface.record.settle("delivered");
  await afterDelivered(answer, delivery, facts, surface);
  return delivery.result();
}

// What a delivered answer starts, on every surface. A stopped, steered, deferred or duplicate
// answer reaches none of it.
async function afterDelivered<Prepared, Answer extends TurnAnswer, Result>(
  answer: Answer, delivery: TurnDelivery<Result>, facts: TurnFacts, surface: TurnSurface<Prepared, Answer, Result>,
) {
  // `/context`: the latest request's input against the harness-reported window.
  recordSessionContext(facts.channelId, facts.sessionKey, answer as Record<string, unknown>);
  await logRunDone(facts, answer);
  // The gateway spoke last: the requester's quiet-thread nudge and the follow-up digest start here.
  noteReply(facts.channelId, facts.slug, facts.sessionKey, facts.authorId, delivery.nudge);
  delivery.followUp?.();
  // Background memory review: a reviewer pass that saves what the model did not. Fire-and-forget;
  // it never delays or fails the turn, and nobody typed an automated turn, so it teaches nothing.
  if (!facts.automated && !answer.privateAccess && delivery.memoryReview) {
    try {
      const review = await delivery.memoryReview();
      if (review) queueTurnMemoryReview({ ...identityOf(facts), client: surface.client, threadKey: facts.sessionKey, ...review }, surface.queueMemoryReview);
    } catch (error) {
      if (surface.warn) surface.warn("memory review not queued", error);
      else console.warn("[memory-review] not queued:", error && typeof error === "object" && "message" in error ? error.message : error);
    }
  }
  // Native `/loop`: the harness paced itself with ScheduleWakeup/CronCreate, whose timers died
  // with this turn. Adopt that decision durably (or clear the loop when the model stopped): only
  // a delivered, non-aborted, non-steered foreground turn reaches this line.
  if (answer.loopWakeup) await delivery.armLoop?.(answer.loopWakeup, answer.privateAccess);
}
