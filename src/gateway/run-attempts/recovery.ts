// The turn's own attempt, and what happens when it fails: one action per decision of the ladder.
//
// WHICH recovery a failed attempt gets is decided in one place, the pure `decideFailureAction`
// (./failover.ts, test/run-failover-ladder.test.ts): its order is the precedence, and the rule
// that a model a person picked is never changed is `mayRunOnModel` there. This file only carries
// each decision out. `RECOVERY_ACTIONS` names one action per decision kind, so a kind added to
// `FailureDecision` without an action here fails `npm run check:types`.
//
// The session the turn's own license runs on, and whether it is fresh, live in one place:
// `state.own` (./types.ts `OwnAttemptCursor`). Every action that moves to another session moves
// the cursor, and every retry reads it at the moment it spawns, so a fresh session re-minted
// between two retries (`remintFreshSession`) is the one the next retry runs on, and the one the
// turn saves at the end.
import { handoffCursor } from "../session-handoff.ts";
import { abortPooled } from "../../engines/session-pool.js";
import { engineLabel, mintsOwnSessionId } from "../../engines/registry.js";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformLabel } from "../../platforms/registry.js";
import { logEvent } from "../../util/logger.js";
import { redactSecretValues } from "../../util/redact.js";
import type { Untyped } from "../run-stages/types.ts";
import { resetSession } from "../sessions.js";
import { ownAttempt, runAttempt } from "./attempt.ts";
import {
  CAPACITY_CONTINUATION_PROMPT, FAILURE_CLASSIFIERS, capacityAlternativeModel, forkFallbackNote, gatewayDefaultModelNote,
  sleepUnlessAborted, transientRetryDelayMs,
} from "./classify.ts";
import { noteCooldown } from "./cooldowns.ts";
import { askAfterFailedWalk, capacityContinuationModel, decideFailureAction, failoverWording, fallbackEndsTurn, labelList, pinnedFailureDetails } from "./failover.ts";
import type { FailureDecision } from "./failover.ts";
import { revokedHarnessRefusal } from "./revoked-harness.ts";
import { walkFallbackQueue } from "./takeover.ts";
import { parkForRetry, resumeFromRetry, withTransientRetry } from "./transient-retry.ts";
import type { AttemptLoopTurn, AttemptResult, ShellTurn, TurnError } from "./types.ts";

/**
 * What the turn's own attempt and its recovery ended with: the answer of the turn's own license
 * (`result`, on the session `state.own` names), or the answer of a license that took the turn over.
 */
export type OwnAttemptOutcome = { result: AttemptResult } | { answeredBy: AttemptResult };

/** One attempt of the turn's own license, on a session, with an optional replaced request and model. */
function runOwn(turn: AttemptLoopTurn, sessionId: string, fresh: boolean, promptOverride: string | null = null, model = turn.state.model): Promise<AttemptResult> {
  return runAttempt(turn, ownAttempt(turn, { sessionId, fresh, promptOverride, model }));
}

/**
 * The turn's own attempt on the session in `state.own`, retried in place after a transient failure.
 * The session is read when each retry spawns: `remintFreshSession` may have moved it in between.
 */
function retryOwn(turn: AttemptLoopTurn, promptOverride: string | null, model?: string): Promise<AttemptResult> {
  const { ctx: { engine }, state: { own } } = turn;
  return withTransientRetry(turn, engine, () => runOwn(turn, own.sessionId, own.fresh, promptOverride, model), { beforeRetry: () => remintFreshSession(turn) });
}

/**
 * A FRESH session is created by its id (`claude --session-id <sid>`), and the attempt that just
 * failed already wrote that id's transcript — the CLI refuses to create it twice ("Session ID …
 * is already in use"), so a retried fresh turn runs under a new id (persisted, so a concurrent
 * reply resumes the live one, not the dead file). A resume replays as-is, and a self-minting
 * engine (Codex) ignores the id on a fresh run. The warm process, if any, is bound to the old
 * id and is retired with it.
 */
export async function remintFreshSession(turn: AttemptLoopTurn): Promise<void> {
  const { ctx: { engine, entry, threadKey, sessionGen, runtimeStampFor }, state: { own } } = turn;
  if (!own.fresh || mintsOwnSessionId(engine)) return;
  abortPooled(`${entry.slug}::${threadKey}`);
  own.sessionId = await (resetSession as Untyped)(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
}

/**
 * The turn's own attempt. Resume by default; when it fails, `decideFailureAction` picks the one
 * recovery, and its action below runs it: the same license again (another session, model or
 * request), a takeover, or the end of the turn with the error.
 */
export async function runOwnAttempt(turn: ShellTurn): Promise<OwnAttemptOutcome> {
  const { ctx: { engine, nativeCompact, switchedEngine }, state: { own }, shell: { healedPrompt } } = turn;
  // An explicit engine switch starts a fresh session that can't carry the old conversation —
  // replay the thread transcript into it (same treatment as a session heal) so the new engine
  // continues the conversation instead of starting amnesiac.
  let initialPromptOverride = switchedEngine ? await healedPrompt() : null;
  const { entry, threadKey, target, getFallbackContext, turnText } = turn.ctx;
  if (!initialPromptOverride && !nativeCompact && target.audience && getFallbackContext) {
    const after = handoffCursor(entry.slug, threadKey, target.container.name, target.audience.kind === "private");
    if (after != null) {
      const excerpt = await getFallbackContext(after).catch(() => "");
      if (excerpt) initialPromptOverride = excerpt + turnText;
    }
  }
  try {
    return {
      result: nativeCompact
        ? await runOwn(turn, own.sessionId, false)
        : await retryOwn(turn, initialPromptOverride),
    };
  } catch (caught) {
    return recover(turn, caught as TurnError, initialPromptOverride);
  }
}

/** What every recovery action is handed: the turn, the failure, its decision. */
interface RecoveryStep<D extends FailureDecision> {
  turn: ShellTurn;
  err: TurnError;
  decision: D;
  /** The request the turn's own attempt ran with (the healed thread after an engine switch), or null. */
  initialPromptOverride: string | null;
}

/** The decision kinds: `retry-same` by how the same license runs again, every other by its action. */
type DecisionKey<D> = D extends { how: infer H extends string } ? H : D extends { action: infer A extends string } ? A : never;
type RecoveryKey = DecisionKey<FailureDecision>;
type DecisionFor<K extends RecoveryKey> = FailureDecision extends infer D ? D extends FailureDecision ? (K extends DecisionKey<D> ? D : never) : never : never;
type RecoveryAction<D extends FailureDecision> = (step: RecoveryStep<D>) => Promise<OwnAttemptOutcome>;

const decisionKey = (decision: FailureDecision): RecoveryKey => ("how" in decision ? decision.how : decision.action);

async function recover(turn: ShellTurn, err: TurnError, initialPromptOverride: string | null): Promise<OwnAttemptOutcome> {
  const { ctx: { engine, entry, channelMeta, gatewayDefaultModel, nativeCompact, signal }, state, failover } = turn;
  // Taken off the approved list mid-turn: the proxy stopped its login for this conversation only.
  // Not a broken credential — no recovery, no cooldown, the refusal in words (./revoked-harness.ts).
  const revoked = await revokedHarnessRefusal(err, { engine, slug: entry.slug, fallbackMeta: channelMeta });
  if (revoked) throw revoked;
  const { modelPinnedByUser, runtimePinned, poolEngines } = failover;
  // What happens next is decided in one place, in the order these checks have always run
  // (./failover.ts `decideFailureAction`); the actions follow.
  const decision = decideFailureAction(err, {
    engine, model: state.model, gatewayDefaultModel, nativeCompact, aborted: Boolean(signal?.aborted),
    fresh: state.own.fresh, forking: Boolean(state.forkSourceSessionId), modelPinnedByUser, runtimePinned,
    hasPool: poolEngines.length > 0, plan: failover,
  }, FAILURE_CLASSIFIERS);
  // A pinned provider failure still needs the manual move/repin remedy when it is not
  // replay-safe. This is diagnostic metadata only: it must not authorize a fallback.
  if (decision.markPinned) {
    err.details = { ...(err.details || {}), ...pinnedFailureDetails({ runtimePinned, engine, model: state.model }) };
  }
  const act = RECOVERY_ACTIONS[decisionKey(decision)] as RecoveryAction<FailureDecision>;
  return act({ turn, err, decision, initialPromptOverride });
}

/** The turn ends with the attempt's own error. */
async function fail({ err }: RecoveryStep<DecisionFor<"fail">>): Promise<never> {
  throw err;
}

/**
 * Ask mode: hand the decision to the person watching the thread. No cooldown is written —
 * "try again" must be a real re-probe, not a pre-decided switch.
 */
async function ask({ err, decision }: RecoveryStep<DecisionFor<"ask">>): Promise<never> {
  err.details = { ...(err.details || {}), askFallback: { to: decision.to, kind: decision.kind } };
  throw err;
}

/** The selection's next license, or the other harness, takes the turn over. */
async function handOver({ turn, err, decision }: RecoveryStep<DecisionFor<"next-license" | "take-over">>): Promise<OwnAttemptOutcome> {
  const { ctx: { engine, entry }, failover, io: { providerFailureSummary } } = turn;
  const { fallbackEngine } = failover;
  const fallbackKind = decision.kind;
  const retries = Number(err?.details?.transientRetries) || 0;
  // An auth failure is a broken CREDENTIAL — shared by every channel on that engine, so its
  // cooldown is gateway-wide. A usage limit is a quota the daemon can't scope any better
  // than the channel that hit it. An outage gets the short cooldown.
  await noteCooldown(engine, entry.slug, decision.cooldown);
  console.warn(`[gateway] replay-safe ${engine} ${fallbackKind} failure in ${entry.slug} — falling back to ${fallbackEngine}`);
  const wording = failoverWording(fallbackKind, { failed: () => engineLabel(engine), retries });
  try {
    return { answeredBy: await walkFallbackQueue(turn, wording.noteFor, wording.failureContext) };
  } catch (caught) {
    const fallbackError = caught as TurnError;
    if (fallbackEndsTurn(fallbackError)) throw fallbackError;
    // Everything that could take over failed too. Keep the original error authoritative
    // (its details drive every consumer), but say the whole story in one sentence, and —
    // when a person is watching — hand it back as a choice instead of a dead end: the
    // other harness when ask mode kept it out of the walk, else "try either again".
    const tried = fallbackError?.fallbackTried?.length ? fallbackError.fallbackTried : [{ engine: fallbackEngine, label: engineLabel(fallbackEngine) }];
    const diagnostic = providerFailureSummary(fallbackError.message);
    console.warn(`[gateway] ${tried.map((t) => t.engine).join(", ")} could not take over either (${diagnostic.slice(0, 300)}) — preserving the original ${engine} provider error`);
    err.details = {
      ...(err.details || {}),
      fallbackError: diagnostic,
      alsoFailed: tried.map((t) => t.engine),
      ...askAfterFailedWalk(failover, fallbackKind),
    };
    err.message = `${providerFailureSummary(err.message)} — ${labelList(tried.map((t) => t.label))} could not answer either: ${diagnostic}`;
    throw err;
  }
}

/**
 * This is a new turn in the SAME Codex session, not a replay of the user message. Its
 * transcript contains the completed tools, so the model can continue from their results.
 * A user-pinned model stays pinned; otherwise try a different catalog model as the
 * provider's capacity verdict requests. Bound recovery to one continuation.
 */
async function continueAfterCapacity({ turn, err }: RecoveryStep<DecisionFor<"continue-session">>): Promise<OwnAttemptOutcome> {
  const { ctx: { engine, entry, channelId, authorId, threadKey, origin, signal, onEvent, onRuntimeResolved, effortForModel, runtimeSignal }, state, failover: { modelPinnedByUser }, io: { announceAnswerNote } } = turn;
  const { own } = state;
  const details = err.details as Record<string, any>;
  const continuationId = details.sessionId;
  const continuationModel = capacityContinuationModel({ modelPinnedByUser, model: state.model }, capacityAlternativeModel(state.model));
  const delayMs = transientRetryDelayMs();
  const note = continuationModel === state.model
    ? `⚠️ _Codex's selected model was at capacity; continuing the same session._\n\n`
    : `⚠️ _Codex's selected model was at capacity; continuing the same session with ${continuationModel}._\n\n`;
  console.warn(`[gateway] Codex capacity after partial work in ${entry.slug} — continuing session ${continuationId} with ${continuationModel || "CLI default"}`);
  await logEvent("run_capacity_continuation", {
    channel: channelId, author: authorId, slug: entry.slug, threadKey, origin,
    engine, fromModel: state.model, toModel: continuationModel,
    toolUseCount: Number(details.toolUseCount) || 0,
  });
  const delayLabel = delayMs >= 1000 ? `${Math.round(delayMs / 1000)}s` : `${delayMs}ms`;
  try { onEvent?.({ kind: "notice", scope: "gateway", text: `Codex model at capacity — continuing the existing session${delayMs ? ` in ${delayLabel}` : ""}` }); } catch { /* status only */ }
  const yielded = delayMs > 0 && Boolean(state.releaseRunSlot);
  if (yielded) parkForRetry(turn);
  await sleepUnlessAborted(delayMs, signal);
  if (signal?.aborted) throw err;
  if (yielded) await resumeFromRetry(turn);
  try { onRuntimeResolved?.({ engine, model: continuationModel, effort: effortForModel(continuationModel), ...runtimeSignal }); } catch { /* display only */ }
  announceAnswerNote(note);
  let result: AttemptResult;
  try {
    result = await runOwn(turn, continuationId, false, CAPACITY_CONTINUATION_PROMPT, continuationModel);
  } catch (caught) {
    const continuationError = caught as TurnError;
    continuationError.details = {
      ...(continuationError.details || {}),
      capacityContinuation: true,
      priorCapacityError: err.message,
    };
    throw continuationError;
  }
  own.sessionId = continuationId;
  own.fresh = false;
  state.model = continuationModel;
  own.capacityNote = note;
  return { result };
}

/** The harness rejected the model before execution: the same turn once more on the gateway default. */
async function retryOnGatewayDefault({ turn, err, decision, initialPromptOverride }: RecoveryStep<DecisionFor<"default-model">>): Promise<OwnAttemptOutcome> {
  const { ctx: { engine, entry, channelId, authorId, threadKey, origin, onRuntimeResolved, effortForModel, runtimeSignal }, state, io: { announceAnswerNote } } = turn;
  const { defaultModel } = decision;
  const rejectedModel = state.model;
  console.warn(`[gateway] ${engine} rejected model ${rejectedModel} before execution in ${entry.slug} — retrying with gateway default ${defaultModel}`);
  await logEvent("run_model_fallback", {
    channel: channelId,
    author: authorId,
    slug: entry.slug,
    threadKey,
    origin,
    engine,
    fromModel: rejectedModel,
    toModel: defaultModel,
  });
  try { onRuntimeResolved?.({ engine, model: defaultModel, effort: effortForModel(defaultModel), ...runtimeSignal }); } catch { /* non-fatal */ }
  // Same reason as a takeover's note: the answer the reader gets is STREAMED, so the
  // substitution has to be announced before the retry writes its first token — a prefix
  // on the finished content is only ever seen by a surface that renders that content.
  announceAnswerNote(gatewayDefaultModelNote(rejectedModel, defaultModel));
  try {
    // The rejected attempt already consumed a FRESH session's id (see remintFreshSession).
    await remintFreshSession(turn);
    const result = await retryOwn(turn, initialPromptOverride, defaultModel);
    state.model = defaultModel;
    return {
      result: {
        ...result,
        content: `${gatewayDefaultModelNote(rejectedModel, defaultModel)}${result.content || ""}`,
      },
    };
  } catch (caught) {
    const defaultModelError = caught as TurnError;
    if (defaultModelError?.code === "channel_spending_limit" || (defaultModelError?.details?.incompleteTurn && !defaultModelError.details.replaySafe)) throw defaultModelError;
    console.warn(`[gateway] gateway-default model ${defaultModel} also failed (${defaultModelError.message}) — preserving the original model error`);
    err.details = { ...(err.details || {}), defaultModel, defaultModelError: defaultModelError.message };
    throw err;
  }
}

/**
 * A native fork the engine refused before any tool ran. The prompt already carries the
 * source thread's Slack history (the pipeline builds every fork that way); drop the native
 * source and run the same turn as a fresh session on the SAME harness, saying so in the
 * thread. Without this the person got a dead-end error and a blank retry.
 */
async function retryWithoutFork({ turn, err, initialPromptOverride }: RecoveryStep<DecisionFor<"fresh-without-fork">>): Promise<OwnAttemptOutcome> {
  const { ctx: { engine, entry, channelId, authorId, threadKey, origin, outputSecrets, getForkFallbackContext, turnText }, state, io: { announceAnswerNote } } = turn;
  const note = forkFallbackNote(engine, platformLabel(platformOfConversation(channelId)) || "Slack");
  console.warn(`[gateway] ${engine} could not fork session ${state.forkSourceSessionId} in ${entry.slug} (${redactSecretValues(err.message, outputSecrets)}) — continuing from the Slack history copy`);
  await logEvent("run_fork_fallback", { channel: channelId, author: authorId, slug: entry.slug, threadKey, origin, engine, sourceSessionId: state.forkSourceSessionId, error: redactSecretValues(err.message, outputSecrets) });
  state.forkSourceSessionId = "";
  state.own.forkFellBack = true;
  announceAnswerNote(note);
  await remintFreshSession(turn);
  // The pipeline recorded where the source thread's Slack history is for exactly this
  // case; it is read now, lazily, with the fork's own cutoffs. A fork that has none (clean
  // source) continues on the request alone — what a plain new thread would get.
  const fallbackContext = getForkFallbackContext ? await getForkFallbackContext().catch(() => "") : "";
  const fallbackPrompt = initialPromptOverride ?? (fallbackContext ? `${fallbackContext}${turnText}` : null);
  const result = await retryOwn(turn, fallbackPrompt);
  return { result: { ...result, content: `${note}${result.content || ""}` } };
}

/** The stored session no longer exists: a fresh one, on the thread's transcript. */
async function healMissingSession({ turn }: RecoveryStep<DecisionFor<"fresh-session">>): Promise<OwnAttemptOutcome> {
  const { ctx: { engine, entry, threadKey, sessionGen, runtimeStampFor }, state: { own }, shell: { healedPrompt } } = turn;
  console.warn(`[gateway] session ${own.sessionId} not resumable in ${entry.slug} — starting a fresh session`);
  own.sessionId = await (resetSession as Untyped)(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
  own.fresh = true;
  // Built once: every attempt replays the SAME turn (a re-fetch could come back empty and
  // silently run the bare text, context-blind).
  const healed = await healedPrompt();
  return { result: await retryOwn(turn, healed) };
}

/** One action per decision kind of `decideFailureAction`. */
const RECOVERY_ACTIONS = {
  "fail": fail,
  "ask": ask,
  "next-license": handOver,
  "take-over": handOver,
  "continue-session": continueAfterCapacity,
  "default-model": retryOnGatewayDefault,
  "fresh-without-fork": retryWithoutFork,
  "fresh-session": healMissingSession,
} satisfies { [K in RecoveryKey]: RecoveryAction<DecisionFor<K>> };
