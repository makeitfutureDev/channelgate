// Native adapters register the conversation and verify the event before entering this flow.
// Resolve the session only after channel admission: quoted replies can persist a session mapping.
import { authorStanding } from "./stored-author.ts";
import { getThreadSudo } from "./thread-engine.js";
import { auditTurnStart, createTurnUsageBank, deliverTurn, refuseEmptyResult, settleRunError, type TurnAnswer, type TurnFacts, type TurnStart, type TurnSurface } from "./turn-lifecycle.ts";
import { runWithAutoResume } from "./turn-resume.ts";
import { markTurnStarted } from "./preturn-failure.ts";
import type { DeathRecovery } from "../engines/process-death.ts";

type Awaitable<T> = T | Promise<T>;
type Denial = "unauthorized" | "sudo-admin-only";

interface MessageScope {
  actorId: string;
  isDM: boolean;
  meta: Record<string, unknown>;
  slug: string;
  threadKey: string | (() => string);
}

interface Admission {
  authorIsAdmin: boolean;
  authorApproved: boolean;
  denial: Denial | null;
  threadKey: string;
}

export async function checkMessageAdmission(scope: MessageScope): Promise<Admission> {
  const { actorId, isDM, meta, slug } = scope;
  // The rank lookup and the rule are shared with unattended work, which asks them again for its
  // stored author before it starts (stored-author.ts).
  const { authorIsAdmin, authorApproved, authorized } = await authorStanding(meta, actorId, isDM);
  const identity = { authorIsAdmin, authorApproved };
  if (!authorized) return { ...identity, denial: "unauthorized", threadKey: "" };
  const threadKey = typeof scope.threadKey === "function" ? scope.threadKey() : scope.threadKey;
  const denial = await getThreadSudo(slug, threadKey) && !authorIsAdmin ? "sudo-admin-only" : null;
  return { ...identity, denial, threadKey };
}

// A preparation stage can answer directly, for example when transcription produced no usable
// prompt. A tagged result distinguishes that case from ordinary (including empty) stage data.
const handled = Symbol("handled message");
export interface Handled<T> { [handled]: true; value: T }
export function handledMessage(): Handled<undefined>;
export function handledMessage<T>(value: T): Handled<T>;
export function handledMessage<T>(value?: T): Handled<T | undefined> {
  return { [handled]: true, value };
}
function wasHandled<T, R>(value: T | Handled<R>): value is Handled<R> {
  return typeof value === "object" && value !== null && handled in value;
}

// One admitted turn, as a chat system describes it. The stages are the surface's own intake:
// Slack snapshots downloaded inputs in its durable queue row, the other connectors download
// under the queue owner's cancellation signal, and in either case ownership spans execution and
// final delivery. Everything AROUND the run is the shared lifecycle (turn-lifecycle.ts), which
// this flow drives through the ports `surface` returns for the turn's queue lane: the run audit
// events, the one automatic resume after a process death, what a failed run or an empty result
// becomes, usage, the durable delivery and what a delivered answer starts.
export interface MessageTurn<Before, Lane, Prepared, Answer extends TurnAnswer, Result> {
  // Who and where the turn is filed under; fixed before anything is queued.
  facts: TurnFacts;
  // When this surface audits `run_start`, and what it counts.
  start?: TurnStart<Before, Prepared>;
  prepareForQueue?: () => Awaitable<Before | Handled<Result>>;
  withQueue: (before: Before, start: (lane: Lane) => Promise<Result>) => Awaitable<Result>;
  prepareForRun?: (before: Before, lane: Lane) => Awaitable<Prepared | Handled<Result>>;
  // `resumed`: this is the one automatic resume after a harness process death; the surface hands
  // its request through `resumedTurnRequest` (gateway/turn-resume.ts).
  run: (prepared: Prepared, lane: Lane, before: Before, resumed?: DeathRecovery) => Awaitable<Answer>;
  surface: (lane: Lane, before: Before) => TurnSurface<Prepared, Answer, Result>;
}

async function processTurn<Before = undefined, Lane = undefined, Prepared = undefined, Answer extends TurnAnswer = TurnAnswer, Result = unknown>(
  turn: MessageTurn<Before, Lane, Prepared, Answer, Result>,
): Promise<Result> {
  const before = await turn.prepareForQueue?.();
  if (wasHandled(before)) return before.value;
  await auditTurnStart(turn.facts, turn.start, "accepted", before as Before);
  // From here the lifecycle owns the turn: whatever still escapes (a daemon exit's rethrow, a
  // delivery the durable inbox retries) was reported or is rethrown on purpose, so the intake's
  // pre-turn report (preturn-failure.ts) must not say a second thing about it.
  try {
    return await queuedTurn(turn, before as Before);
  } catch (error) {
    markTurnStarted(error);
    throw error;
  }
}

function queuedTurn<Before, Lane, Prepared, Answer extends TurnAnswer, Result>(
  turn: MessageTurn<Before, Lane, Prepared, Answer, Result>, before: Before,
): Awaitable<Result> {
  return turn.withQueue(before as Before, async lane => {
    const surface = turn.surface(lane, before as Before);
    const bankUsage = createTurnUsageBank<Answer>(turn.facts, surface.recordUsage);
    let answer;
    let delivery;
    try {
      const prepared = await turn.prepareForRun?.(before as Before, lane);
      if (wasHandled(prepared)) return prepared.value;
      await auditTurnStart(turn.facts, turn.start, "running", before as Before, prepared as Prepared);
      answer = await runWithAutoResume(turn.facts, surface.resume, resumed => turn.run(prepared as Prepared, lane, before as Before, resumed));
      delivery = await surface.answer(answer, prepared as Prepared, bankUsage);
      // The surface has had its say on a turn it ends quietly (a steered turn's leftover).
      if (wasHandled(delivery)) return delivery.value;
      await refuseEmptyResult(answer, bankUsage);
    } catch (error) {
      return settleRunError(error, turn.facts, surface);
    }
    // A transport failure while posting a final answer is never passed through the error path:
    // the durable outbox retries the send, and a "failed run" notice beside an answer that still
    // arrives would be a second, misleading answer (deliverTurn).
    return deliverTurn(answer, delivery, turn.facts, surface, bankUsage);
  });
}

// A turn that was admitted BEFORE a gateway restart interrupted it, run again from its durable
// record instead of a fresh event (Slack's restart recovery, slack/run-recovery.ts). It enters the
// same lifecycle as a fresh message; only the admission gate above is not asked a second time by
// this function. Whatever the replay must check again about the stored author, its caller checks
// before or inside the turn and says so there: this is not a way around `dispatchIncomingMessage`
// for a message that was never admitted.
export function resumeAdmittedTurn<Before = undefined, Lane = undefined, Prepared = undefined, Answer extends TurnAnswer = TurnAnswer, Result = unknown>(
  turn: MessageTurn<Before, Lane, Prepared, Answer, Result>,
): Promise<Result> {
  return processTurn(turn);
}

interface IncomingMessage<Result> extends MessageScope {
  denied: (reason: Denial, identity: Admission) => Awaitable<Result>;
  admitted: (identity: Admission, execute: typeof processTurn) => Awaitable<Result>;
}

export async function dispatchIncomingMessage<Result>(message: IncomingMessage<Result>): Promise<Result> {
  const identity = await checkMessageAdmission(message);
  if (identity.denial) return message.denied(identity.denial, identity);
  return message.admitted(identity, processTurn);
}
