// Orchestrates a single authorized message end-to-end: provision the gated folder, resolve
// the thread session, build the per-run MCP config, decide admin escalation, and run the
// headless Claude subprocess. Mention-gating and allowedUsers authorization happen upstream
// (the Slack layer) — by the time we're here, the message is cleared to run.
//
// This is the entry of a turn: `runMessage` takes a typed TurnRequest (./turn-request.ts). What a
// turn checks before its first attempt, and in which order, is the typed list of
// ./run-stages/order.ts; the attempt loop is ./run-attempts/. Callers still import
// gateway/run.js, which re-exports this module and holds no logic; the type checker resolves that
// specifier to this file, so every name the orchestrator exports is exported here.
import { finishHandoff, trackHandoffRead } from "./session-handoff.ts";
import { sessionGeneration as currentSessionGeneration } from "./sessions.js";
import { withSessionBinding } from "./session-audience.ts";
import { budgetRefusal } from "./channel-budget.js";
import { isNotApprovedRefusal, notApprovedResult } from "./run-attempts/revoked-harness.ts";
import { getChannelEntry } from "../config/store.js";
import { getQuestion } from "./questions.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { claudeTurnCostUSD } from "./usage.js";
import { runPreAttemptStages } from "./run-stages/index.ts";
import { PRE_ATTEMPT_STAGES } from "./run-stages/order.ts";
import {
  openTurn, failTurn, closeTurn, prepareOwnAttempt, registerTurnSkillSwap, runOwnAttempt, finishOwnAnswer,
} from "./run-attempts/index.ts";
import { resolveContainerClaudeToken } from "./claude-token-relay.js";
import { resolveRuntime } from "../runtimes/resolve.js";
import { isApiPrincipal } from "./modes.js";
import { containerClaudeCredential } from "./egress/grants.js";
import { assertRuntimeCanStart, holdFailureDuringShutdown } from "./run-start-gate.ts";
import { isBuiltinClaude } from "../engines/registry.js";
import type { TurnRequest } from "./turn-request.ts";
import type { RunSeams, RunTarget, Untyped } from "./run-stages/types.ts";
import type { AttemptSeams } from "./run-attempts/types.ts";

// Kept as an export for existing settings and tool callers.
export { effectiveMeta } from "./effective-meta.js";
// The classifiers, the cooldowns and the run slots live in their own modules (run-attempts/classify.ts,
// run-attempts/cooldowns.ts, run-slots.ts); every name the orchestrator exported before is still
// exported here, for the callers and tests that import it from the orchestrator.
export {
  transientRetryAttempts, transientRetryDelayMs, transientProviderFailure, codexCapacityContinuation, isUsageLimited,
  replaySafeFallbackKind, replaySafeGatewayDefaultModel, gatewayDefaultModelNote, isEmptyResult, assertCompletedTurn,
  isAnswerlessResult, answerlessNotice, buildHealedPrompt, isSessionNotFound, isForkUnavailable, forkFallbackNote,
  pinnedNoFailoverNote, parseDurationMs, parseTimeoutMs,
} from "./run-attempts/classify.ts";
export { resetEngineCooldowns } from "./run-attempts/cooldowns.ts";
export { INTERACTIVE_RUN_ORIGINS, refreshRunSlots, resetRunSlots, runSlotStats, acquireRunSlot } from "./run-slots.ts";
// The same for the helpers the pre-attempt stages import directly: the escalation rule
// (run-stages/escalation.ts), the run API's overrides (run-stages/overrides.ts), the thread-engine
// rule (run-stages/session.ts) and the event scoping (run-attempts/turn-events.ts), and for the
// ordered list of the stages (run-stages/order.ts).
export { ESCALATABLE_ORIGINS, originMayEscalate, mayEscalate, adminUnattendedTier, homeGuardRequired } from "./run-stages/escalation.ts";
export { applyRunOverrides } from "./run-stages/overrides.ts";
export { decideThreadEngine } from "./run-stages/session.ts";
export { progressReportIsVisible, createScopedRunEventHandler } from "./run-attempts/turn-events.ts";
export { PRE_ATTEMPT_STAGES };
export { resolveComposioConnections, resolveComposioRuntime } from "./run-integrations.js";

// ── Where a turn runs (src/runtimes/) ─────────────────────────────────────────────────────────
// resolveRuntime() is the ONE decision, taken once per turn, and every backend call downstream
// takes the RuntimeTarget it returns. This indirection is a test seam and nothing else:
// production always resolves for real, but a fake backend is the only way to prove the
// ensureUp/lease/credential contract without a container binary on the machine running the suite.
let runtimeResolver: Untyped = resolveRuntime;
export function setRuntimeResolver(resolver: Untyped | null = null): void {
  runtimeResolver = typeof resolver === "function" ? resolver : resolveRuntime;
}

// Where a turn's per-run, engine-facing files go (run-attempts/turn-shell.ts).
export { runArtifactRoot } from "./run-attempts/index.ts";

// A missing engine credential for an isolated runtime is a CONFIGURATION problem, not an engine
// outage: failing over to the other harness would answer a question the operator did not ask and
// hide the one thing they need to fix. Fail closed before the spawn, with the backend's own words.
function assertRuntimeCredentials(target: RunTarget, engine: string): void {
  // A backend may answer with an Error or with a plain sentence; both are the operator-facing text.
  const reported = target?.runtime?.credentialError?.(target, engine);
  const message = reported ? String(reported?.message || reported).trim() : "";
  if (!message) return;
  throw Object.assign(new Error(message), {
    details: { runtimeCredential: true, runtime: target.backend, engine },
  });
}

// How long a runtime cold start may take before the turn says so. A warm channel starts in well
// under this, and announcing that would be noise; anything slower is a wait the user can see.
const RUNTIME_WARMUP_NOTICE_MS = 2_000;

// Every run names its origin — the structural answer to "who set this turn in motion?"
// (the 2026-08 update plan (internal repo) A2). The old optional `unattended` boolean depended on every call site
// remembering to pass it; recovery, diagnosis, and both background paths forgot, and each of
// those could therefore inherit an admin's Full-mode escalation for a prompt no human was
// watching. Origin is mandatory: runMessage refuses to run without a known one. The list lives
// in ONE place (contract.js, frozen) — a divergent copy here once meant an origin admitted by
// this gate could still throw mid-turn at validateRunContext, after side effects.
export { RUN_ORIGINS } from "../engines/contract.js";

// Forms from schedules display in a Slack thread but resume the original per-fire session.
// Serialize the source run and its answers, including restart recovery, before resolving state.
/** @returns A runner's result with the orchestrator's additions: untyped, as before. */
export async function runMessage(request: TurnRequest): Promise<any> {
  let question: Record<string, any> | null = null;
  if (request.questionSubmissionId) {
    question = getQuestion(request.questionSubmissionId);
    if (!question || !(question.status === "submitted" || (question.status === "cancelled" && question.answeredInThread)) || question.authorId !== request.authorId ||
      question.channelId !== request.channelId || question.threadKey !== request.threadKey ||
      request.untrustedPrincipal || isApiPrincipal(request.authorId) ||
      question.slug !== (await getChannelEntry(request.channelId))?.slug) {
      throw new Error("Question continuation identity mismatch.");
    }
  }
  const sessionKey = question?.sessionThreadKey || request.threadKey;
  const release = request.origin === "schedule" || question?.sessionThreadKey
    ? await (acquireKeyedLock as Untyped)("scheduled-question-session", `${request.channelId}:${sessionKey}`, { signal: request.signal })
    : null;
  try {
    if (question?.sessionThreadKey) await request.verifyQuestionAccess?.();
    const result = await withSessionBinding(() => runMessageImpl({ ...request, threadKey: sessionKey,
      ...(typeof question?.privateAccess === "boolean" ? { privateAccess: question.privateAccess } : {}),
      admissionThreadKey: question?.threadKey ?? request.admissionThreadKey ?? request.threadKey,
      ...(question?.sessionThreadKey ? { questionThreadKey: question.threadKey, scheduledQuestion: question } : {}) }));
    // Every surface's footer shows THIS turn's cost. Stamped here, before any caller banks the run,
    // so the session baseline is still the previous turn's ledger row (QA FX-212).
    // A skill swap banked its abandoned attempt mid-turn; that share is added back here.
    const share = result && typeof result === "object" ? claudeTurnCostUSD(result) : undefined;
    if (share === undefined) return result;
    const prior = Number.isFinite(result.priorTurnCostUSD) ? result.priorTurnCostUSD : 0;
    return { ...result, turnCostUSD: share + prior };
  } catch (error: any) {
    if (error.code === "channel_spending_limit") {
      const entry = await getChannelEntry(request.channelId);
      return budgetRefusal(error.budget, { slug: entry?.slug, engine: error.engine || "", engineStarted: error.engineStarted === true });
    }
    // A harness the conversation stopped approving after admission (at an attempt's start, or
    // mid-turn): the same refusal result admission returns, never a failed run (./run-attempts/revoked-harness.ts).
    if (isNotApprovedRefusal(error)) return notApprovedResult(error, (await getChannelEntry(request.channelId))?.slug || "");
    throw error;
  } finally { release?.(); }
}

// The engine's own credential inside an isolated runtime: the container has no access to the
// daemon's Claude state dir, so a setup-token — or a relay of the resolved login's current access
// token, refreshed first — is what authenticates it (src/gateway/claude-token-relay.js).
// A third outcome carries no token at all: the daemon authenticates with its own ANTHROPIC_API_KEY.
// That name reaches the child through child-env.js's passthrough list — as the key itself where
// the proxy is not the container's only way out (the legacy bridge mode, a raw-network channel);
// otherwise buildClaudeEnv replaces it with the channel's relay placeholder
// (runtimes/container/engine-key-env.ts), swapped on api.anthropic.com like a relayed login.
//
// Resolved once per turn and memoized, because a cross-engine failover TO Claude needs the same
// token and must not pay for (or race) a second refresh. Built by the runtime stage
// (run-stages/runtime.ts) once the turn's target is known.
function claudeCredentialResolver({ target, isolatedRuntime, channelId }: Parameters<RunSeams["claudeCredentialResolver"]>[0]): ReturnType<RunSeams["claudeCredentialResolver"]> {
  let claudeRelayPromise = null;
  const claudeRelayOnce = () => (claudeRelayPromise ||= resolveContainerClaudeToken());
  // Fail closed: inside a container there is no other way in, so no token is a configuration
  // error the operator must see.
  const claudeCredentialFor = async (forEngine: string) => {
    if (!isBuiltinClaude(forEngine) || !isolatedRuntime) return null;
    const relay = await claudeRelayOnce();
    // With the egress proxy as this container's network, the container gets the channel's relay
    // PLACEHOLDER (swapped for the live access token only on api.anthropic.com), never the token.
    if (relay.token || relay.source === "api-key") return containerClaudeCredential({ target, relay, channelId });
    throw Object.assign(new Error(`This channel runs in a container, but ${relay.error}.`), {
      details: { runtimeCredential: true, runtime: target.backend, engine: forEngine },
    });
  };
  return { claudeRelayOnce, claudeCredentialFor };
}

// The orchestrator's own helpers the stages call. Handed over instead of imported there, so no
// stage file imports this module.
// `resolveRuntime` is read when the runtime stage calls it, not when the turn starts.
const runSeams = (signal: AbortSignal | null): RunSeams => ({
  assertRuntimeCanStart: () => assertRuntimeCanStart(signal), resolveRuntime: (...args) => runtimeResolver(...args),
  claudeCredentialResolver, warmupNoticeMs: RUNTIME_WARMUP_NOTICE_MS,
});

// The same for the attempt loop (run-attempts/types.ts `AttemptSeams`). The classifiers, the
// cooldowns and the run slot are imported there directly.
const attemptSeams = (signal: AbortSignal | null): AttemptSeams => ({
  assertRuntimeCanStart: () => assertRuntimeCanStart(signal), assertRuntimeCredentials,
  warmupNoticeMs: RUNTIME_WARMUP_NOTICE_MS,
});

// What `runMessage` hands on. The origin stays unchecked here: an untyped caller may leave it out,
// and the origin gate, the first stage, refuses anything that is not a known origin.
type TurnImplRequest = Omit<TurnRequest, "origin"> & { origin?: string };

async function runMessageImpl({ channelId, authorId, workspaceId = "", text, threadKey, privateAccess, messageTimeMs = 0, admissionThreadKey = threadKey, attachments = [], earlierAttachments = [], signal = null, onDelta, onEvent, onRuntimeResolved, onForkSessionResolved, sessionId: presetSessionId = "", forkSourceSessionId = "", getForkFallbackContext = null, overrides = null, getFallbackContext = null, preferCold = false, progressReport = false, untrustedPrincipal = false, origin = "", fallbackPolicy = "", sudoSourceThreadKey = "", sudoScheduleId = "", questionThreadKey, scheduledQuestion = null, toolset = "", settingsThreadKey = "" }: TurnImplRequest) {
  // Everything before the first attempt: PRE_ATTEMPT_STAGES (run-stages/order.ts), in that order.
  const prepared = await runPreAttemptStages(PRE_ATTEMPT_STAGES, {
    channelId, authorId, workspaceId, text, threadKey, privateAccess, admissionThreadKey, attachments, earlierAttachments, signal, onDelta, onEvent,
    onRuntimeResolved, onForkSessionResolved, presetSessionId, forkSourceSessionId, getForkFallbackContext, overrides,
    getFallbackContext, preferCold, progressReport, untrustedPrincipal, origin, fallbackPolicy, sudoSourceThreadKey,
    sudoScheduleId, questionThreadKey, scheduledQuestion, toolset, settingsThreadKey,
    seams: runSeams(signal),
  });
  if ("refused" in prepared) return prepared.refused;
  const ctx = prepared.context;
  // A queued turn can start long after messages were posted. Anchor catch-up at the provider event.
  const started = Number.isSafeInteger(messageTimeMs) && messageTimeMs > 0 && messageTimeMs <= Date.now() ? messageTimeMs : 0;
  const handoff = ctx.sessionAudience && getFallbackContext ? trackHandoffRead(getFallbackContext) : null;
  if (handoff) ctx.getFallbackContext = getFallbackContext = handoff.fetch;
  // The turn as its attempts see it: the state they share, the redacted answer stream, the
  // gateway's notes, the MCP files, the failover plan (run-attempts/turn-shell.ts). Nothing is
  // acquired or minted there: the run slot, the lease, the liveness mark and the mint come below
  // (run-attempts/prepare.ts).
  const turn = openTurn(ctx, {
    channelId, authorId, threadKey, attachments, signal, onDelta, onEvent, onForkSessionResolved, getFallbackContext,
    progressReport, sudoScheduleId, seams: attemptSeams(signal),
  });

  const settle = (result: any) => {
    if (ctx.target.audience && result.sessionId && !result.interrupted && !result.isError
      && currentSessionGeneration(ctx.entry.slug, threadKey) === ctx.sessionGen) {
      finishHandoff(ctx.entry.slug, threadKey, ctx.target.container.name, started, handoff?.retryFrom() ?? null);
    }
    return result;
  };

  try {
    // The run slot, the credential gate, the lease, the liveness mark, the runtime, the cooldown
    // reroute and the mint, in that order (run-attempts/prepare.ts). The selection's other licenses
    // or the fallback harness may already have answered; otherwise the turn's own license spawns.
    const ready = await prepareOwnAttempt(turn);
    if ("answeredBy" in ready) return settle(ready.answeredBy);
    // A skill's preferred model, asked for mid-turn through `use_skill` (run-attempts/skill-swap.ts):
    // an inline swap is parked and the turn resumes the SAME session on it once answered.
    registerTurnSkillSwap(turn);
    // The turn's own attempt, and the one recovery `decideFailureAction` picks when it fails
    // (run-attempts/recovery.ts): the same license again on another session, model or request, a
    // takeover, or the error. The session it ends on is `state.own`, the one place it lives.
    const attempted = await runOwnAttempt(turn);
    if ("answeredBy" in attempted) return settle(attempted.answeredBy);
    // The skill-swap continuation, the empty-resume heal, the returned session id, a limit that
    // came as the answer, the answerless notice, the notes, the session row and the result, in
    // that order (run-attempts/after-answer.ts).
    return settle(await finishOwnAnswer(turn, attempted.result, ready.mcpDropNote));
  } catch (error) {
    // A failure during the shutdown drain is the gateway's own exit: the turn waits and is
    // recovered by the next start; nothing is recorded as failed (run-start-gate.ts).
    await holdFailureDuringShutdown(error, signal);
    // What a failed turn records, and no connection notice (run-attempts/turn-shell.ts).
    await failTurn(turn, error);
    throw error;
  } finally {
    // The final sweep, in its fixed order, on every exit (run-attempts/turn-shell.ts `closeTurn`).
    await closeTurn(turn);
  }
}
