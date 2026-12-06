import { budgetRefusal } from "./channel-budget.js";
import { requireEnterpriseFeature } from "../ee/feature-entitlements.js";
// Orchestrates a single authorized message end-to-end: provision the gated folder, resolve
// the thread session, build the per-run MCP config, decide admin escalation, and run the
// headless Claude subprocess. Mention-gating and allowedUsers authorization happen upstream
// (the Slack layer) — by the time we're here, the message is cleared to run.
import {
  getChannelEntry,
} from "../config/store.js";
import { getQuestion } from "./questions.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { claudeTurnCostUSD } from "./usage.js";
import {
  runPreAttemptStages,
  originGate, resolvePrincipal, resolveEffectiveSettings, recheckSudoAuthority, selectLicense, refuseUnauthorizedSudo,
  resolveCompactSession, substituteDisabledHarness, admitChannelHarness, checkChannelBudget, admitProductLicense,
  resolveRuntimeTarget, provisionChannelFolder, resolveThreadSession, resolveModel, resolveClaudeCredential,
  carryThreadHistory, resolveRunEnvironment, resolveIntegrations, resolvePosture, recordRunConfig,
  prepareGrantArtifacts, resolvePreambles,
} from "./run-stages/index.ts";
import {
  openTurn, failTurn, closeTurn, prepareOwnAttempt, registerTurnSkillSwap, runOwnAttempt, finishOwnAnswer,
} from "./run-attempts/index.ts";
import {
  transientRetryAttempts, transientRetryDelayMs, transientProviderFailure, codexCapacityContinuation,
  isUsageLimited, replaySafeFallbackKind, replaySafeGatewayDefaultModel, gatewayDefaultModelNote, isEmptyResult,
  assertCompletedTurn, isAnswerlessResult, answerlessNotice, buildHealedPrompt, isSessionNotFound, isForkUnavailable,
  forkFallbackNote, pinnedNoFailoverNote, parseDurationMs, parseTimeoutMs,
} from "./run-attempts/classify.ts";
import { resetEngineCooldowns } from "./run-attempts/cooldowns.ts";
import { INTERACTIVE_RUN_ORIGINS, refreshRunSlots, resetRunSlots, runSlotStats, acquireRunSlot } from "./run-slots.ts";
import { resolveContainerClaudeToken } from "./claude-token-relay.js";
import { resolveRuntime } from "../runtimes/resolve.js";
import { isApiPrincipal } from "./modes.js";
import { containerClaudeCredential } from "./egress/grants.js";
import { isForceStopping } from "./shutdown.js";

// Kept as an export for existing settings and tool callers.
export { effectiveMeta } from "./effective-meta.js";
// The classifiers, the cooldowns and the run slots live in their own modules (run-attempts/classify.ts,
// run-attempts/cooldowns.ts, run-slots.ts); every name this module exported before is still exported
// here, for the callers and tests that import it from the orchestrator.
export {
  transientRetryAttempts, transientRetryDelayMs, transientProviderFailure, codexCapacityContinuation, isUsageLimited,
  replaySafeFallbackKind, replaySafeGatewayDefaultModel, gatewayDefaultModelNote, isEmptyResult, assertCompletedTurn,
  isAnswerlessResult, answerlessNotice, buildHealedPrompt, isSessionNotFound, isForkUnavailable, forkFallbackNote,
  pinnedNoFailoverNote, parseDurationMs, parseTimeoutMs,
  resetEngineCooldowns,
  INTERACTIVE_RUN_ORIGINS, refreshRunSlots, resetRunSlots, runSlotStats, acquireRunSlot,
};
// The same for the helpers the pre-attempt stages import directly: the escalation rule
// (run-stages/escalation.ts), the run API's overrides (run-stages/overrides.ts), the thread-engine
// rule (run-stages/session.ts) and the event scoping (run-attempts/turn-events.ts).
export { ESCALATABLE_ORIGINS, originMayEscalate, mayEscalate, adminUnattendedTier, homeGuardRequired } from "./run-stages/escalation.ts";
export { applyRunOverrides } from "./run-stages/overrides.ts";
export { decideThreadEngine } from "./run-stages/session.ts";
export { progressReportIsVisible, createScopedRunEventHandler } from "./run-attempts/turn-events.ts";

// ── Where a turn runs (src/runtimes/) ─────────────────────────────────────────────────────────
// resolveRuntime() is the ONE decision, taken once per turn, and every backend call downstream
// takes the RuntimeTarget it returns. This indirection is a test seam and nothing else:
// production always resolves for real, but a fake backend is the only way to prove the
// ensureUp/lease/credential contract without a container binary on the machine running the suite.
let runtimeResolver = resolveRuntime;
export function setRuntimeResolver(resolver = null) {
  runtimeResolver = typeof resolver === "function" ? resolver : resolveRuntime;
}

// Where a turn's per-run, engine-facing files go (run-attempts/turn-shell.ts).
export { runArtifactRoot } from "./run-attempts/index.ts";

// A missing engine credential for an isolated runtime is a CONFIGURATION problem, not an engine
// outage: failing over to the other harness would answer a question the operator did not ask and
// hide the one thing they need to fix. Fail closed before the spawn, with the backend's own words.
function assertRuntimeCredentials(target, engine) {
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

export { resolveComposioConnections, resolveComposioRuntime } from "./run-integrations.js";

// Every run names its origin — the structural answer to "who set this turn in motion?"
// (the 2026-08 update plan (internal repo) A2). The old optional `unattended` boolean depended on every call site
// remembering to pass it; recovery, diagnosis, and both background paths forgot, and each of
// those could therefore inherit an admin's Full-mode escalation for a prompt no human was
// watching. Origin is mandatory: runMessage refuses to run without a known one. The list lives
// in ONE place (contract.js, frozen) — a divergent copy here once meant an origin admitted by
// this gate could still throw mid-turn at validateRunContext, after side effects.
import { RUN_ORIGINS } from "../engines/contract.js";
export { RUN_ORIGINS };

function assertRuntimeCanStart() {
  if (isForceStopping()) {
    throw Object.assign(new Error("Gateway is completing a forced shutdown"), { name: "AbortError" });
  }
}

// Forms from schedules display in a Slack thread but resume the original per-fire session.
// Serialize the source run and its answers, including restart recovery, before resolving state.
/** @returns {Promise<any>} A runner's result with the orchestrator's additions: untyped, as before. */
export async function runMessage(args) {
  let question = null;
  if (args.questionSubmissionId) {
    question = getQuestion(args.questionSubmissionId);
    if (!question || !(question.status === "submitted" || (question.status === "cancelled" && question.answeredInThread)) || question.authorId !== args.authorId ||
      question.channelId !== args.channelId || question.threadKey !== args.threadKey ||
      args.untrustedPrincipal || isApiPrincipal(args.authorId) ||
      question.slug !== (await getChannelEntry(args.channelId))?.slug) {
      throw new Error("Question continuation identity mismatch.");
    }
  }
  const sessionKey = question?.sessionThreadKey || args.threadKey;
  const release = args.origin === "schedule" || question?.sessionThreadKey
    ? await acquireKeyedLock("scheduled-question-session", `${args.channelId}:${sessionKey}`, { signal: args.signal })
    : null;
  try {
    if (question?.sessionThreadKey) await args.verifyQuestionAccess?.();
    const result = await runMessageImpl({ ...args, threadKey: sessionKey,
      admissionThreadKey: question?.threadKey ?? args.admissionThreadKey ?? args.threadKey,
      ...(question?.sessionThreadKey ? { questionThreadKey: question.threadKey, scheduledQuestion: question } : {}) });
    // Every surface's footer shows THIS turn's cost. Stamped here, before any caller banks the run,
    // so the session baseline is still the previous turn's ledger row (QA FX-212).
    // A skill swap banked its abandoned attempt mid-turn; that share is added back here.
    const share = result && typeof result === "object" ? claudeTurnCostUSD(result) : undefined;
    if (share === undefined) return result;
    const prior = Number.isFinite(result.priorTurnCostUSD) ? result.priorTurnCostUSD : 0;
    return { ...result, turnCostUSD: share + prior };
  } catch (error) {
    if (error.code === "channel_spending_limit") {
      const entry = await getChannelEntry(args.channelId);
      return budgetRefusal(error.budget, { slug: entry?.slug, engine: error.engine || "", engineStarted: error.engineStarted === true });
    }
    throw error;
  } finally { release?.(); }
}

// ── What a turn decides before its first attempt, in order ──────────────────────────────────────
// Each entry is one stage of src/gateway/run-stages/: it takes the context the stages before it
// built, adds its own facts, and may end the turn (a refusal result, or a throw). The ORDER of
// this list is the order of a turn's checks and is safety-relevant: nothing is provisioned, minted,
// spawned or billed before the product license admitted the turn, and the license is asked only
// about a turn that passed the origin gate, the live authority re-check, the harness approval and
// the channel's own budget. test/run-stages.test.ts pins the list; test/run-pre-attempt-refusals
// pins what each refusal returns. The run slot is acquired after the last stage, by
// run-attempts/prepare.ts, which runMessageImpl calls once the turn is opened.
export const PRE_ATTEMPT_STAGES = Object.freeze([
  originGate,                // a known origin and a settings thread that is the run's own, or throw
  resolvePrincipal,          // the API principal, a daemon that may start runs, the channel entry
  resolveEffectiveSettings,  // channel + template + grants + thread settings + per-run overrides; the author's CURRENT admin role
  recheckSudoAuthority,      // the thread's, schedule's or question's sudo flag, honoured for a current admin only
  selectLicense,             // the license and its pool: per-run override, thread pin, channel, gateway default
  refuseUnauthorizedSudo,    // a sudo thread or schedule whose author is not (or no longer) authorized
  resolveCompactSession,     // `/compact`: the existing session and its own license, or a refusal
  substituteDisabledHarness, // a switched-off license: another one of its harness, another harness, or a refusal
  admitChannelHarness,       // the channel's approved harnesses, asked about the thread's actual license
  checkChannelBudget,        // the channel's monthly spending limit (asked again before every attempt)
  admitProductLicense,       // REQUIRED: the product license (src/ee/limits.js); the last gate before any side effect
  resolveRuntimeTarget,      // where the turn runs, and how a container run gets its Claude credential
  provisionChannelFolder,    // the channel folder and its lockdown settings
  resolveThreadSession,      // resume, mint or reset the session; settles which license runs
  resolveModel,              // model and effort; tells the caller what the turn resolved to
  resolveClaudeCredential,   // the Claude credential of the license that will run, or the remedy
  carryThreadHistory,        // bring the thread's native history to the runtime this turn runs in
  resolveRunEnvironment,     // environment secrets across the three scopes, behind the egress proxy
  resolveIntegrations,       // Composio identities, the Make toolbox, custom MCP connections
  resolvePosture,            // escalation, the admin unattended tier, the home guard, compiled confinement
  recordRunConfig,           // the `run_config` event
  prepareGrantArtifacts,     // the run's skills and its private settings copy
  resolvePreambles,          // the memory catalog and the linked-workspace guide
]);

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
function claudeCredentialResolver({ target, isolatedRuntime, channelId }) {
  let claudeRelayPromise = null;
  const claudeRelayOnce = () => (claudeRelayPromise ||= resolveContainerClaudeToken());
  // Fail closed: inside a container there is no other way in, so no token is a configuration
  // error the operator must see.
  const claudeCredentialFor = async (forEngine) => {
    if (forEngine !== "claude" || !isolatedRuntime) return null;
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
const runSeams = () => ({
  assertRuntimeCanStart, resolveRuntime: (...args) => runtimeResolver(...args),
  claudeCredentialResolver, warmupNoticeMs: RUNTIME_WARMUP_NOTICE_MS,
});

// The same for the attempt loop (run-attempts/types.ts `AttemptSeams`). The classifiers, the
// cooldowns and the run slot are imported there directly.
const attemptSeams = () => ({
  assertRuntimeCanStart, assertRuntimeCredentials,
  warmupNoticeMs: RUNTIME_WARMUP_NOTICE_MS,
});

async function runMessageImpl({ channelId, authorId, workspaceId = "", text, threadKey, admissionThreadKey = threadKey, attachments = [], signal = null, onDelta, onEvent, onRuntimeResolved, onForkSessionResolved, sessionId: presetSessionId = "", forkSourceSessionId = "", getForkFallbackContext = null, overrides = null, getFallbackContext = null, preferCold = false, progressReport = false, untrustedPrincipal = false, origin = "", fallbackPolicy = "", sudoSourceThreadKey = "", sudoScheduleId = "", questionThreadKey, scheduledQuestion = null, toolset = "", settingsThreadKey = "" }) {
  // Everything before the first attempt: PRE_ATTEMPT_STAGES above, in that order.
  const prepared = await runPreAttemptStages(PRE_ATTEMPT_STAGES, {
    channelId, authorId, workspaceId, text, threadKey, admissionThreadKey, attachments, signal, onDelta, onEvent,
    onRuntimeResolved, onForkSessionResolved, presetSessionId, forkSourceSessionId, getForkFallbackContext, overrides,
    getFallbackContext, preferCold, progressReport, untrustedPrincipal, origin, fallbackPolicy, sudoSourceThreadKey,
    sudoScheduleId, questionThreadKey, scheduledQuestion, toolset, settingsThreadKey,
    seams: runSeams(),
  });
  if ("refused" in prepared) return prepared.refused;
  const ctx = prepared.context;
  // The turn as its attempts see it: the state they share, the redacted answer stream, the
  // gateway's notes, the MCP files, the failover plan (run-attempts/turn-shell.ts). Nothing is
  // acquired or minted there: the run slot, the lease, the liveness mark and the mint come below
  // (run-attempts/prepare.ts).
  const turn = openTurn(ctx, {
    channelId, authorId, threadKey, attachments, signal, onDelta, onEvent, onForkSessionResolved, getFallbackContext,
    progressReport, sudoScheduleId, seams: attemptSeams(),
  });

  try {
    // The run slot, the credential gate, the lease, the liveness mark, the runtime, the cooldown
    // reroute and the mint, in that order (run-attempts/prepare.ts). The selection's other licenses
    // or the fallback harness may already have answered; otherwise the turn's own license spawns.
    const ready = await prepareOwnAttempt(turn);
    if ("answeredBy" in ready) return ready.answeredBy;
    // A skill's preferred model, asked for mid-turn through `use_skill` (run-attempts/skill-swap.ts):
    // an inline swap is parked and the turn resumes the SAME session on it once answered.
    registerTurnSkillSwap(turn);
    // The turn's own attempt, and the one recovery `decideFailureAction` picks when it fails
    // (run-attempts/recovery.ts): the same license again on another session, model or request, a
    // takeover, or the error. The session it ends on is `state.own`, the one place it lives.
    const attempted = await runOwnAttempt(turn);
    if ("answeredBy" in attempted) return attempted.answeredBy;
    // The skill-swap continuation, the empty-resume heal, the returned session id, a limit that
    // came as the answer, the answerless notice, the notes, the session row and the result, in
    // that order (run-attempts/after-answer.ts).
    return await finishOwnAnswer(turn, attempted.result, ready.mcpDropNote);
  } catch (error) {
    // What a failed turn records, and no connection notice (run-attempts/turn-shell.ts).
    await failTurn(turn, error);
    throw error;
  } finally {
    // The final sweep, in its fixed order, on every exit (run-attempts/turn-shell.ts `closeTurn`).
    await closeTurn(turn);
  }
}
