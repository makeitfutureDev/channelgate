import { budgetRefusal } from "./channel-budget.js";
import { requireEnterpriseFeature } from "../ee/feature-entitlements.js";
// Orchestrates a single authorized message end-to-end: provision the gated folder, resolve
// the thread session, build the per-run MCP config, decide admin escalation, and run the
// headless Claude subprocess. Mention-gating and allowedUsers authorization happen upstream
// (the Slack layer) — by the time we're here, the message is cleared to run.
import {
  getChannelEntry,
  getChannelMeta,
} from "../config/store.js";
import { getQuestion } from "./questions.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { recordUsage, claudeTurnCostUSD } from "./usage.js";
import { resetSession, saveSession } from "./sessions.js";
import { abortPooled } from "../engines/session-pool.js";
import { mintsOwnSessionId, fallbackTargets, engineLabel } from "../engines/registry.js";
import {
  runPreAttemptStages,
  originGate, resolvePrincipal, resolveEffectiveSettings, recheckSudoAuthority, selectLicense, refuseUnauthorizedSudo,
  resolveCompactSession, substituteDisabledHarness, admitChannelHarness, checkChannelBudget, admitProductLicense,
  resolveRuntimeTarget, provisionChannelFolder, resolveThreadSession, resolveModel, resolveClaudeCredential,
  carryThreadHistory, resolveRunEnvironment, resolveIntegrations, resolvePosture, recordRunConfig,
  prepareGrantArtifacts, resolvePreambles,
} from "./run-stages/index.ts";
import {
  ownAttempt, runAttempt, decideLimitedAnswer, fallbackEndsTurn, assembleOwnResult, settleOwnSession, openTurn, failTurn,
  closeTurn, prepareOwnAttempt, runOwnAttempt, remintFreshSession, bringRuntimeUp as bringTurnRuntimeUp, walkFallbackQueue,
  transientRetryNote, withTransientRetry as retryTransient,
} from "./run-attempts/index.ts";
import {
  transientRetryAttempts, transientRetryDelayMs, transientProviderFailure, codexCapacityContinuation,
  isUsageLimited, replaySafeFallbackKind, replaySafeGatewayDefaultModel, gatewayDefaultModelNote, isEmptyResult,
  assertCompletedTurn, isAnswerlessResult, answerlessNotice, buildHealedPrompt, isSessionNotFound, isForkUnavailable,
  forkFallbackNote, pinnedNoFailoverNote, parseDurationMs, parseTimeoutMs,
  SKILL_SWAP_CONTINUATION_PROMPT,
} from "./run-attempts/classify.ts";
import { LIMIT_COOLDOWN_MS, resetEngineCooldowns, noteUsageLimit } from "./run-attempts/cooldowns.ts";
import { INTERACTIVE_RUN_ORIGINS, refreshRunSlots, resetRunSlots, runSlotStats, acquireRunSlot } from "./run-slots.ts";
import { isEngineEnabled } from "../config/settings.js";
import { resolveContainerClaudeToken } from "./claude-token-relay.js";
import { resolveRuntime } from "../runtimes/resolve.js";
import { setThreadSkillModel } from "./thread-engine.js";
import { decideSkillSwap, registerSkillSwapHandler, skillSwapKey, skillSwapReply } from "./skill-runtime.js";
import { isApiPrincipal } from "./modes.js";
import { containerClaudeCredential } from "./egress/grants.js";
import { logEvent } from "../util/logger.js";
import { getSkill } from "./skills/catalog.js";
import { isForceStopping } from "./shutdown.js";
import { isChannelEngineApproved } from "./channel-engines.js";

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
import { runTaskKindOf } from "./origins.ts";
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
  const {
    entry, nativeCompact, channelMeta, meta,
    engine, runtimeStampFor, runtimeSignal,
    sessionGen, effortForModel,
  } = ctx;
  // The turn as its attempts see it: the state they share, the redacted answer stream, the
  // gateway's notes, the MCP files, the failover plan (run-attempts/turn-shell.ts). Nothing is
  // acquired or minted there: the run slot, the lease, the liveness mark and the mint come below
  // (run-attempts/prepare.ts).
  const turn = openTurn(ctx, {
    channelId, authorId, threadKey, attachments, signal, onDelta, onEvent, onForkSessionResolved, getFallbackContext,
    progressReport, sudoScheduleId, seams: attemptSeams(),
  });
  const { state, failover, io: { announceAnswerNote }, shell: { healedPrompt } } = turn;
  const { runtimePinned, askEngine, fallbackEngine } = failover;
  // One attempt of the turn's own license (run-attempts/attempt.ts), and the same again after a
  // transient provider failure (run-attempts/transient-retry.ts).
  const runOnce = async (sid, fresh, promptOverride = null, modelOverride = state.model) => runAttempt(turn, ownAttempt(turn, { sessionId: sid, fresh, promptOverride, model: modelOverride }));
  const withTransientRetry = (engineName, attempt, options) => retryTransient(turn, engineName, attempt, options);
  // Walk the selection's other licenses and the other harness until something answers
  // (run-attempts/takeover.ts).
  const runFallbackEngine = (noteFor, failureContext, queue) => walkFallbackQueue(turn, noteFor, failureContext, queue);
  // Called once per turn, and again after a retry pause handed the lease back (run-attempts/runtime-up.ts).
  const bringRuntimeUp = () => bringTurnRuntimeUp(turn);

  try {
    // The run slot, the credential gate, the lease, the liveness mark, the runtime, the cooldown
    // reroute and the mint, in that order (run-attempts/prepare.ts). The selection's other licenses
    // or the fallback harness may already have answered; otherwise the turn's own license spawns.
    const ready = await prepareOwnAttempt(turn);
    if ("answeredBy" in ready) return ready.answeredBy;
    const { mcpDropNote } = ready;

    // ── Skill model swap (skill-runtime.js) ──────────────────────────────────────────────────
    // The `use_skill` tool reaches THIS turn through the daemon by its thread key. The handler
    // decides with the turn's own facts (its live engine/model, the person's pin, the channel's
    // CURRENT switch) and, for an inline swap, parks the request: the model is told to end its
    // turn, and the loop after the main attempt resumes the SAME session with the new model.
    let pendingSkillSwap = null;
    let skillSwapNote = "";
    let skillSwapped = false;
    turn.shell.unregisterSkillSwap = registerSkillSwapHandler(skillSwapKey(entry.slug, threadKey), async ({ name }) => {
      const skill = getSkill(name) || null;
      // The same ask repeated while its swap is pending gets the same answer: stop, the resume is coming.
      if (pendingSkillSwap && skill && pendingSkillSwap.slug === skill.slug) {
        return { ...pendingSkillSwap, reply: skillSwapReply(pendingSkillSwap, { engineLabel, currentModel: state.model }) };
      }
      const liveMeta = (await getChannelMeta(entry.slug).catch(() => null)) ?? channelMeta;
      const decision = decideSkillSwap({
        meta: { skillRuntimeSwap: Boolean(liveMeta?.skillRuntimeSwap ?? meta.skillRuntimeSwap) },
        engine, model: state.model, pinned: runtimePinned, skill, swapped: skillSwapped || Boolean(pendingSkillSwap),
        engineAvailable: (id) => isEngineEnabled(id) && isChannelEngineApproved(liveMeta || channelMeta, id),
      });
      if (decision.action === "inline" && !signal?.aborted) pendingSkillSwap = decision;
      await logEvent("run_skill_swap_decision", {
        channel: channelId, author: authorId, slug: entry.slug, threadKey, origin, engine,
        skill: decision.slug || String(name || ""), action: decision.action, reason: decision.reason,
        fromModel: state.model, toModel: decision.model || "", toEngine: decision.engine || "",
      });
      return { ...decision, reply: skillSwapReply(decision, { engineLabel, currentModel: state.model }) };
    });
    // The turn's own attempt, and the one recovery `decideFailureAction` picks when it fails
    // (run-attempts/recovery.ts): the same license again on another session, model or request, a
    // takeover, or the error. The session it ends on is `state.own`, the one place it lives.
    const { own } = state;
    const attempted = await runOwnAttempt(turn);
    if ("answeredBy" in attempted) return attempted.answeredBy;
    let { result } = attempted;

    assertCompletedTurn(result, engine, own.sessionId);
    if (state.forkSourceSessionId && (!result.sessionId || result.sessionId === state.forkSourceSessionId)) {
      throw new Error(`${engineLabel(engine)} did not return a distinct fork session id`);
    }

    // A skill asked for its preferred model and the model ended its turn as told: resume the SAME
    // session with that model and let it continue the user's request from the transcript. The
    // abandoned attempt's spend is banked on its own model first (for Claude that also seeds the
    // session's cumulative baseline, so the continuation is charged its delta). Bounded: a second
    // skill in the continuation is answered with the subagent advice, never another inline swap.
    if (pendingSkillSwap && !result.interrupted && !signal?.aborted) {
      const swap = pendingSkillSwap;
      pendingSkillSwap = null;
      skillSwapped = true;
      const fromModel = state.model;
      const resumeId = (mintsOwnSessionId(engine) && result.sessionId) || own.sessionId;
      const note = `🔁 _Switched this thread to ${swap.model} for the ${swap.slug} skill._\n\n`;
      console.log(`[gateway] skill ${swap.slug} switched ${entry.slug} from ${fromModel || "CLI default"} to ${swap.model} — resuming session ${resumeId}`);
      await logEvent("run_skill_swap", {
        channel: channelId, author: authorId, slug: entry.slug, threadKey, origin, engine,
        skill: swap.slug, fromModel, toModel: swap.model, toolUseCount: Number(result.toolUseCount) || 0,
      });
      // The abandoned attempt's share of the turn, read BEFORE it is banked below (banking moves the
      // session baseline): runMessage adds it to the continuation's share so the footer shows the
      // whole turn, as the two ledger rows do.
      const swapAttemptCostUSD = claudeTurnCostUSD({ ...result, engine });
      try {
        const taskKind = runTaskKindOf(origin);
        await recordUsage({ channelId, slug: entry.slug, authorId, engine, model: fromModel, taskKind, result: { ...result, engine, model: fromModel } });
      } catch { /* accounting must never block the swap */ }
      if (mintsOwnSessionId(engine) && result.sessionId && result.sessionId !== own.sessionId) {
        await saveSession(entry.slug, threadKey, result.sessionId, engine, sessionGen, runtimeStampFor(engine));
      }
      await setThreadSkillModel(entry.slug, threadKey, swap.model);
      try { onEvent?.({ kind: "notice", scope: "gateway", text: `Switching to ${swap.model} for the ${swap.slug} skill — resuming the same session` }); } catch { /* status only */ }
      try { onRuntimeResolved?.({ engine, model: swap.model, effort: effortForModel(swap.model), ...runtimeSignal }); } catch { /* display only */ }
      // This attempt's answer is superseded. Drop its redaction holdback as well, or the old
      // tail would leak into the continuation's first delta (or flush at the end of the turn).
      turn.io.resetAnswerStream();
      announceAnswerNote(note, { replace: true });
      try {
        result = await withTransientRetry(engine, () => runOnce(resumeId, false, SKILL_SWAP_CONTINUATION_PROMPT, swap.model));
      } catch (swapError) {
        swapError.details = { ...(swapError.details || {}), skillSwap: true, skill: swap.slug, fromModel, toModel: swap.model };
        throw swapError;
      }
      assertCompletedTurn(result, engine, resumeId);
      if (swapAttemptCostUSD !== undefined) result = { ...result, priorTurnCostUSD: swapAttemptCostUSD };
      own.sessionId = resumeId;
      own.fresh = false;
      state.model = swap.model;
      skillSwapNote = note;
    }

    // A RESUME that returns an empty result (0 tokens, no output) is a broken session state — most
    // often a turn SIGKILLed mid-write by a stop/restart, leaving a dangling tool_use in the
    // transcript. Functionally identical to isSessionNotFound: the old conversation is unusable.
    // Reset to a fresh session and re-run the same message ONCE, instead of hard-erroring (which
    // forces the user to /clear). Only when !fresh — a brand-new session returning empty is a real
    // failure the caller's own isEmptyResult check surfaces (and that check backstops a still-empty
    // fresh retry here, so there's no loop). abortPooled is required: the warm pool fingerprints on
    // cwd/token/config, NOT the session id, so without evicting it the retry would reuse the same
    // live process still bound to the old `-r <sid>` and ignore the fresh --session-id. It's a
    // harmless no-op for Codex (no warm pool).
    // …unless WE deliberately cut this turn short (interrupt-steer): the empty result is expected,
    // the session is healthy, and a newer message is already queued to resume it with this turn's
    // context. Healing it would needlessly evict the warm session and re-run the abandoned message.
    if (!own.fresh && !result.interrupted && isEmptyResult(result)) {
      if (nativeCompact) throw new Error("Compaction returned no output; the existing session was preserved. Try /compact again or send a normal message.");
      if (skillSwapNote) {
        // Same posture as the capacity continuation: the first attempt's work is in the session,
        // and a fresh-session heal would replay the request from scratch on top of it.
        throw Object.assign(new Error(`The ${state.model} continuation after the skill model swap returned no output; the earlier work remains in its session.`), {
          details: { engine, sessionId: own.sessionId, incompleteTurn: true, replaySafe: false, skillSwap: true },
        });
      }
      if (own.capacityNote) {
        // The original turn already ran tools. A broken resume must not fall through to the
        // ordinary fresh-session heal, which would replay the original request from scratch.
        throw Object.assign(new Error("Codex capacity continuation returned no output; the partial work remains in its session."), {
          details: { engine, sessionId: own.sessionId, incompleteTurn: true, replaySafe: false, capacityContinuation: true },
        });
      }
      console.warn(`[gateway] session ${own.sessionId} resumed empty in ${entry.slug} — resetting to a fresh session`);
      abortPooled(`${entry.slug}::${threadKey}`);
      own.sessionId = await resetSession(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
      own.fresh = true;
      const healed = await healedPrompt(); // once — see healMissingSession (run-attempts/recovery.ts)
      result = await withTransientRetry(engine, () => runOnce(own.sessionId, own.fresh, healed), { beforeRetry: () => remintFreshSession(turn) });
    }

    assertCompletedTurn(result, engine, own.sessionId);

    // Self-minting engines (Codex and its account variants) return their own thread_id
    // (result.sessionId) — persist it over the locally-minted UUID so the next turn's resume
    // actually finds the thread. Stamp the row with THIS run's engine: a literal here silently migrates any other
    // self-minting engine's thread onto that engine on its second turn.
    if ((mintsOwnSessionId(engine) || state.forkSourceSessionId) && result.sessionId && result.sessionId !== own.sessionId) {
      await saveSession(entry.slug, threadKey, result.sessionId, engine, sessionGen, runtimeStampFor(engine));
      if (state.forkSourceSessionId) onForkSessionResolved?.(result.sessionId);
    }
    // A fork that fell back to a fresh session still owes its caller the "source is free" signal:
    // the pipeline holds the source thread's queue until the child has its own session.
    if (own.forkFellBack) onForkSessionResolved?.(result.sessionId || own.sessionId);
    // The engine exited 0 but its "answer" is a usage-limit notice that did no work → switch to the
    // fallback harness (and remember it for this channel+engine cooldown).
    // Same situation, arriving as a zero-token "answer" instead of a thrown error: the engine
    // exited 0 and its reply IS the limit notice. A pinned thread keeps that notice (nothing was
    // switched), but must be told why, or the silence reads as the failover being broken.
    // Ask mode: the limit-as-answer takes the same card path as a thrown limit — as a replay-safe
    // error (0 tokens, no tool: the runner proved it did nothing).
    const limitedAnswer = decideLimitedAnswer({ limited: isUsageLimited(result), runtimePinned, plan: failover });
    if (limitedAnswer === "ask") {
      throw Object.assign(new Error(`${engineLabel(engine)} usage limit reached: ${String(result.content || "").replace(/\s+/g, " ").trim().slice(0, 300)}`), {
        details: { engine, providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, askFallback: { to: askEngine, kind: "usage_limit" } },
      });
    }
    if (limitedAnswer === "pinned-note") {
      result = {
        ...result,
        content: `${pinnedNoFailoverNote(engine, fallbackTargets(engine).find(id => isEngineEnabled(id) && isChannelEngineApproved(channelMeta, id)) || "")}${result.content || ""}`,
      };
    }
    if (limitedAnswer === "walk") {
      noteUsageLimit(engine, entry.slug);
      console.warn(`[gateway] ${engine} usage limit in ${entry.slug} — falling back to ${fallbackEngine} for ${LIMIT_COOLDOWN_MS / 60000}m`);
      try {
        return await runFallbackEngine((label) => `⚠️ _${engineLabel(engine)} hit its usage limit — answered with ${label}._\n\n`);
      } catch (e) {
        if (fallbackEndsTurn(e)) throw e;
        console.warn(`[gateway] ${fallbackEngine} fallback failed (${e.message}) — returning the limit notice`);
        // Ask mode kept the other harness out of the walk: every license of the selection is
        // limited, so the person watching now gets the choice.
        if (askEngine) {
          throw Object.assign(new Error(`${engineLabel(engine)} usage limit reached: ${String(result.content || "").replace(/\s+/g, " ").trim().slice(0, 300)}`), {
            details: { engine, providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, alsoFailed: (e?.fallbackTried || []).map((t) => t.engine), askFallback: { to: askEngine, kind: "usage_limit" } },
          });
        }
        // fall through to return the limited engine's own notice
      }
    }

    // Answerless turn: real work, no reply. Say so in the thread and record it, instead of letting
    // the delivery layer render a bare "(empty response)" that looks like the model chose silence.
    // Only clean terminal results reach this notice; explicit harness failures were rejected
    // above and their usage is retained by the shared error path.
    // Interrupt-steer is excluded — that empty result is one WE asked for.
    if (!result.interrupted && isAnswerlessResult(result)) {
      await logEvent("run_answerless", {
        channel: channelId,
        author: authorId,
        slug: entry.slug,
        threadKey,
        origin,
        engine,
        endReason: String(result.endReason || ""),
        engineError: Boolean(result.engineError),
        toolUseCount: Number(result.toolUseCount) || 0,
        durationMs: result.durationMs ?? null,
        // The CLI's stderr tail (already redacted + capped by the runner) — on an exit-0 abort
        // nothing else ever reads it, and it is usually the only statement of the real cause.
        diagnostic: String(result.diagnostic || ""),
      });
      result = { ...result, content: answerlessNotice(result), answerless: true };
    }

    // Say so when the provider needed more than one attempt — only now, after every check above
    // that judges the engine's OWN output (empty resume, limit-as-answer, answerless) has seen it
    // without this notice in front.
    result = transientRetryNote(turn, engine, result);
    if (own.capacityNote && !result.interrupted) {
      result = { ...result, content: `${own.capacityNote}${result.content || ""}` };
    }
    if (skillSwapNote && !result.interrupted) {
      result = { ...result, content: `${skillSwapNote}${result.content || ""}` };
    }

    // What the turn leaves and returns (run-attempts/post-run.ts): the session row on its own
    // license, then the result object.
    const finalSessionId = await settleOwnSession(turn, { result, sid: own.sessionId, fresh: own.fresh });
    return assembleOwnResult(turn, { result, sessionId: finalSessionId, fresh: own.fresh, mcpDropNote });
  } catch (error) {
    // What a failed turn records, and no connection notice (run-attempts/turn-shell.ts).
    await failTurn(turn, error);
    throw error;
  } finally {
    // The final sweep, in its fixed order, on every exit (run-attempts/turn-shell.ts `closeTurn`).
    await closeTurn(turn);
  }
}
