// What a turn records once its attempts are over: the session row it leaves, the result object
// its caller receives, and (for a turn that failed) the usage that would otherwise be lost.
//
// A caller banks the usage of a result it received; a turn that threw has no result to bank, so
// its usage is recorded here, once, for every origin.
import { getDefaultModel } from "../../config/settings.js";
import { isBuiltinCodex, mintsOwnSessionId } from "../../engines/registry.js";
import { redactSecretFields, redactSecretValues } from "../../util/redact.js";
import { resolveCurrentModel } from "../model-info.js";
import { runTaskKindOf } from "../origins.ts";
import { dropMintedTurnSession } from "../run-stages/session.ts";
import type { Untyped } from "../run-stages/types.ts";
import { discardFallbackSessions, saveSession, sessionGeneration } from "../sessions.js";
import { recordUsage } from "../usage.js";
import type { AttemptLoopState, AttemptLoopTurn, AttemptResult, TurnFacts } from "./types.ts";
import { pinnedFailureDetails } from "./failover.ts";
import { isEmptyResult } from "./classify.ts";

/**
 * What an answer leads with (a run warning, why the turn moved, a dropped connection, a
 * substituted model) goes in front of an ANSWER only. A result that did no work stays empty:
 * with a note in front of it the caller's empty-result check (`isEmptyResult`, asked by the turn
 * lifecycle) would see text and deliver the note as the answer, instead of the failed run that
 * names the harness which really returned nothing. An interrupted turn is not that case.
 */
function withLead(lead: string, result: AttemptResult): string {
  if (!result.interrupted && isEmptyResult(result)) return "";
  return lead + (result.content || "");
}

/** The facts every result of the turn carries. Built once, before the first attempt. */
export function baseResultFacts(ctx: TurnFacts, state: AttemptLoopState): Record<string, unknown> {
  const { entry, cwd, target, isolatedRuntime, runtimeSignal, dangerouslySkip, composio, composioUserToken, composioUserEndpoint, composioToken, composioEndpoint, makeToolboxUrl, makeToolboxKey } = ctx;
  return {
    slug: entry.slug,
    cwd,
    model: state.model, // configured cascade: thread → channel/DM → gateway default ("" = engine default)
    // WHERE the turn ran, for the reply footer and any delivery surface that renders a result
    // without access to the target. A plain record on purpose: results cross the unattended
    // delivery boundary (platforms/deliver.ts) and must stay serializable.
    runtime: { backend: target.backend, isolated: isolatedRuntime, container: runtimeSignal.container, image: runtimeSignal.image },
    dangerouslySkip,
    composioMode: composio.mode,
    hasUserComposio: Boolean(composioUserToken || composioUserEndpoint),
    composioUserSource: composio.user.source,
    hasComposio: Boolean(composioToken || composioEndpoint),
    composioSource: composio.shared.source,
    usedChannelComposio: composio.shared.source === "channel", // a DM refuses it even when one is stored
    hasMakeToolbox: Boolean(makeToolboxUrl && makeToolboxKey),
  };
}

/**
 * The session row an answered turn leaves on its own license, and the session id its result
 * names. `sid` and `fresh` are the session the answering attempt ran on.
 */
export async function settleOwnSession(turn: AttemptLoopTurn, { result, sid, fresh }: { result: AttemptResult; sid: string; fresh: boolean }): Promise<string> {
  const { ctx, state } = turn;
  const { engine, entry, threadKey, sessionEngine, sessionGen, sharesChannelHistory, runtimeStampFor } = ctx;
  const finalSessionId: string = mintsOwnSessionId(engine) || state.forkSourceSessionId ? result.sessionId ?? sid : sid;
  // Back-fill the owning engine on a pre-v4/legacy session row (engine ''), so the NEXT harness
  // switch is caught by the clean reset-before-spawn path instead of a failed cross-engine
  // resume. Only when the row was unlabeled AND we resumed it as-is this turn (a fresh mint/reset
  // already stamped `engine`); Codex's own id is persisted earlier only when it changed, so this
  // also labels a legacy Codex thread whose id round-tripped unchanged. Shared-history turns
  // additionally stamp the current credential lane even when the native session id stays put.
  if (finalSessionId && ((sessionEngine === "" && !fresh)
    || sharesChannelHistory(engine))) {
    await (saveSession as Untyped)(entry.slug, threadKey, finalSessionId, engine, sessionGen, runtimeStampFor(engine));
  }
  // A completed turn on the chosen engine supersedes any old fallback-only session. In
  // particular, this prevents a legacy fallback from being adopted after a user clears a
  // thread-scoped model choice that kept this turn on the original engine.
  if (sessionGeneration(entry.slug, threadKey) === sessionGen) {
    await discardFallbackSessions(entry.slug, threadKey);
  }
  return finalSessionId;
}

/** The result of a turn its own license answered. */
export function assembleOwnResult(turn: AttemptLoopTurn, { result, sessionId, fresh, mcpDropNote }: { result: AttemptResult; sessionId: string; fresh: boolean; mcpDropNote: string }): AttemptResult {
  const { ctx, state, baseResult } = turn;
  const { channelEnv, engine, outputSecrets } = ctx;
  const finalResult: AttemptResult = {
    ...baseResult,
    ...result,
    // Count only — it drives whether the reply footer offers the 🔑 secrets button. Never names,
    // never values: this object is what gets rendered into Slack.
    channelSecretCount: Object.keys(channelEnv).length,
    sessionId,
    engine,
    isNew: fresh,
  };
  // `model` on the result is what the reply footer shows: the configured cascade that governed
  // this turn — thread override → channel/DM model → gateway default — and only when nothing is
  // configured anywhere, the CLI-reported model (the engine's own default). `runtimeModel` keeps
  // the CLI-reported truth for context-window math and Codex cost rates.
  return {
    ...redactSecretFields(finalResult, outputSecrets),
    content: redactSecretValues(withLead(state.runWarning + mcpDropNote, finalResult), outputSecrets),
    loopWakeup: state.loopWakeup,
    runtimeModel: resolveCurrentModel(finalResult),
    model: state.model || resolveCurrentModel(finalResult),
  };
}

/** The result of a turn another license or harness answered. */
export function assembleTakeoverResult(turn: AttemptLoopTurn, { result, engine: fallbackEngine, model: fallbackModel, isNew, note, mcpDropNote, modelNote, licenseSwitched }: {
  result: AttemptResult; engine: string; model: string; isNew: boolean;
  /** What the answer leads with: why the turn moved, what the license dropped, a substituted model. */
  note: string; mcpDropNote: string; modelNote: string;
  /** The same harness on another of the selection's licenses, as opposed to another harness. */
  licenseSwitched: boolean;
}): AttemptResult {
  const { ctx, state, baseResult } = turn;
  const { outputSecrets, engine } = ctx;
  // `fellBack`/`fallbackFrom` are the engine-agnostic truth; `fellBackToCodex` is the original
  // Claude→Codex-only flag, still emitted so existing consumers keep working.
  const fallbackResult: AttemptResult = {
    ...baseResult, ...result,
    content: redactSecretValues(withLead(state.runWarning + (note || "") + mcpDropNote + modelNote, result), outputSecrets),
    sessionId: result.sessionId ?? null,
    engine: fallbackEngine,
    isNew,
    fellBack: true,
    fallbackFrom: engine,
    licenseSwitched,
    fellBackToCodex: isBuiltinCodex(fallbackEngine),
  };
  // `model` = the configured pick that governed the fallback (shown in the footer);
  // `runtimeModel` keeps the CLI-reported model for context-window/cost internals.
  return { ...redactSecretFields(fallbackResult, outputSecrets), loopWakeup: state.loopWakeup, runtimeModel: resolveCurrentModel(fallbackResult), model: fallbackModel || resolveCurrentModel(fallbackResult) };
}

/**
 * A turn that dies before its engine process ever starts must not leave the session row it
 * minted behind (run-stages/session.ts), so the next message is a true first turn again.
 */
export async function dropUnusedSession(turn: AttemptLoopTurn): Promise<void> {
  const { ctx, state } = turn;
  if (!ctx.mintedThisTurn || state.engineStarted) return;
  await dropMintedTurnSession({ slug: ctx.entry.slug, threadKey: ctx.threadKey, sessionId: ctx.sessionId, engine: ctx.engine });
}

/** What a turn that threw leaves behind, in this order, before the error reaches its caller. */
export async function recordFailedTurn(turn: AttemptLoopTurn, error: any): Promise<void> {
  const { ctx, state, failover } = turn;
  const { engine, outputSecrets, origin, channelId, entry, authorId } = ctx;
  // Credential gates and license-pool failures can bypass the primary provider catch. Preserve
  // diagnostic pin facts for their terminal error too, without authorizing any new replay.
  if ((failover.runtimePinned || failover.outsideFallback) && (error?.details?.runtimeCredential || error?.details?.providerError === true)) {
    error.details = { ...error.details, ...pinnedFailureDetails({ runtimePinned: failover.runtimePinned, engine, model: state.model }) };
  }
  // A retry/fallback can hit a newly exhausted cap after a primary attempt. Preserve that
  // fact when the outer admission wrapper turns the exception into a deliverable notice.
  // The same for the approved-harness refusal, which run.ts turns into the refusal result.
  if (error?.code === "channel_spending_limit" || error?.code === "channel_engine_not_approved") {
    error.engineStarted = state.engineStarted;
    error.engine = engine;
  }
  // Died before the engine started (credential gate, lease, warm-up): the row minted for this
  // turn is dropped.
  await dropUnusedSession(turn);
  // A provider/CLI can echo a credential in its failure, which callers may post to the thread.
  // Preserve error identity and classification while making its public text safe.
  if (error && typeof error === "object") {
    if (typeof error.message === "string") error.message = redactSecretValues(error.message, outputSecrets);
    if (typeof error.stack === "string") error.stack = redactSecretValues(error.stack, outputSecrets);
    if (error.details) error.details = redactSecretFields(error.details, outputSecrets);
  }
  // Failed terminal results never reach callers' success-only usage bankers. Bank once here
  // for every origin, after redaction; downstream failure handlers can observe usageRecorded.
  if (error?.details?.incompleteTurn && !error.details.usageRecorded) {
    const details = error.details;
    const failedEngine = details.engine || engine;
    const failedResult = details.result || { usage: details.usage, costUSD: details.costUSD, durationMs: details.durationMs, engine: failedEngine };
    const taskKind = runTaskKindOf(origin);
    await (recordUsage as Untyped)({ channelId, slug: entry.slug, authorId, engine: failedEngine, model: failedResult.model || (failedEngine === engine ? state.model : getDefaultModel(failedEngine)), taskKind, result: failedResult });
    details.usageRecorded = true;
  }
}
