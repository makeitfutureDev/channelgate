import { sessionRuntimeStamp, sharesChannelHistory as targetSharesChannelHistory } from "./session-runtime.js";
import { takeFollowDefault } from "./default-license.ts";
import { assertChannelBudget, budgetRefusal } from "./channel-budget.js";
import { requireEnterpriseFeature } from "../ee/feature-entitlements.js";
import { effectiveMeta } from "./effective-meta.js";
// Orchestrates a single authorized message end-to-end: provision the gated folder, resolve
// the thread session, build the per-run MCP config, decide admin escalation, and run the
// headless Claude subprocess. Mention-gating and allowedUsers authorization happen upstream
// (the Slack layer) — by the time we're here, the message is cleared to run.
import {
  getChannelEntry,
  getChannelMeta,
  defaultChannelMeta,
  getUser,
  isAdmin,
} from "../config/store.js";
import { ensureChannelFolder, operatorHomeDirectories } from "./folders.js";
import { getQuestion } from "./questions.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { memorySnapshotPrefix } from "./channel-memory.js";
import { recordUsage, claudeTurnCostUSD } from "./usage.js";
import { createSkillUsageRecorder } from "./skills/usage.js";
import { withTemplateSkills } from "./skills/templates.js";
import { resolveSession, resetSession, getSession, getSessionEngine, getSessionRuntime, saveSession, promoteFallbackSession, discardFallbackSessions, sessionGeneration, dropMintedSession } from "./sessions.js";
import { carrySession } from "./session-carry.js";
import { buildEngineMcpRuntime } from "./run-engine-mcp.js";
import { approvalPostureFor } from "./approval-posture.ts";
import { noteDirectPermissionRequest } from "./direct-permission-requests.ts";
import { releaseRemoteMcps } from "../mcp/remote-mcp-registry.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformLabel } from "../platforms/registry.js";
import { abortPooled } from "../engines/session-pool.js";
import { DEFAULT_SILENCE_WINDOWS } from "../engines/watchdog.js";
import { adapterFor, mintsOwnSessionId, usesMcpConfigFile, engineSupports, requireAdapter, fallbackTargets, engineLabel, engineCredentialState, engineTransientKinds, modelsForEngine, sameHarness, harnessOf } from "../engines/registry.js";
import { harnessLabel, isLicenseShapedId } from "../engines/license-state.js";
import { validateRunContext } from "../engines/contract.js";
import { getRunConcurrency, getEngine, getEnginePool, getDefaultModel, storedDefaultModel, getDefaultEffort, getEngineFallback, isEngineEnabled, getEnabledEngines, ENGINES, getOrgAccessGrants } from "../config/settings.js";
import { claudeTokenFingerprint, resolveContainerClaudeToken } from "./claude-token-relay.js";
import { installNestedClaudeLogin } from "./nested-claude-login.js";
import { installPerplexityResearchLogin, perplexityResearchPreamble } from "./perplexity-research.js";
import { getPerplexityResearchConfig } from "../config/settings.js";
import { resolveRuntime } from "../runtimes/resolve.js";
import { newRunId, runtimeSupports } from "../runtimes/contract.js";
import { writeComposioExecGrant } from "./composio-exec-grant.js";
import { getThreadEngine, getThreadLicensePool, getThreadClean, getThreadModel, getThreadEffort, getThreadSudo, getThreadSkillModel, setThreadSkillModel, markRetiredModelNoted, storedChannelModel, storedThreadModels } from "./thread-engine.js";
import { decideSkillSwap, registerSkillSwapHandler, skillSwapKey, skillSwapReply } from "./skill-runtime.js";
import { authorizedSudoSchedule } from "./schedule-sudo.js";
import { hasSudoRuntimeAuthority } from "../runtimes/sudo-authority.js";
import { PROFILE_FLAGS, authorModeMeta, sudoModeMeta, isApiPrincipal } from "./modes.js";
import { networkEnforcedFor } from "../engines/network-policy.js";
import { containerClaudeCredential, resolveEgressRunEnv } from "./egress/grants.js";
import { markLive } from "./egress/liveness.js";
import { mcpConfigUrls, noteChannelMcpHosts } from "./egress/service.js";
import { resolveCurrentModel } from "./model-info.js";
import { linkedWorkspaceGuidePreamble } from "./guide.js";
import { threadLoopPreamble } from "./loops.js";
import { runtimeIdentityPreamble } from "./runtime-identity.js";
import { runtimeAccessPreamble } from "./runtime-access.js";
import { annotateProcessLimit, containerProcessNotice, containerProcessNoticeKind } from "./process-limit.js";
import { describePidsUse } from "../runtimes/container/pids-pressure.js";
import { channelCredentialsPreamble } from "./channel-credentials.js";
import { codeChannelPreamble, syncCodeChannelMeta } from "./code-channels.js";
import { resolveRunIntegrations } from "./run-integrations.js";
import { customMcpTokens } from "./custom-mcps.js";
import { currentModelFor, modelBelongsToEngine, unservedModelReason, effortBelongsToModel, fallbackEffortFor } from "../engines/registry.js";
import { codexHarnessFor } from "./channel-codex-paths.js";
import { engineRuntimeTarget } from "./engine-target.js";
import { LICENSE_POOL_ANY, licensePoolCandidates, readLicensePool, selectableLicenses } from "./license-pool.js";
import { poolAfterSessionMove, recordSelectionMove, selectionSessionLicense } from "./selection-session.ts";
import { removeSharedPath, writeSharedFile } from "./shared-files.ts";
import path from "node:path";
import { gatewayRoot, runTmpDir, workspaceRoot } from "../config/paths.js";
import { randomUUID } from "node:crypto";
import { createSemaphore } from "../util/semaphore.js";
import { logEvent } from "../util/logger.js";
import { plainFailureText } from "../util/process-outcome.js";
import { resolveRunAccessGrants, skippedSkillGrantsWarning, userOnlySkillGrants } from "./access-grants.js";
import { threadConnectionMeta, threadGrantTier, threadSettingsForRun } from "./thread-settings.js";
import { getSkill } from "./skills/catalog.js";
import { assertUserSkillOverlaySupported, createRunGrantArtifacts, refreshRuntimeReadPaths } from "./run-grant-artifacts.js";
import { isForceStopping } from "./shutdown.js";
import { allowedFsRoot } from "../web/security.js";
import { licenseAdmission } from "../ee/limits.js";
import { assertChannelEngineApproved, isChannelEngineApproved } from "./channel-engines.js";
import { channelEnvFingerprint, safeSpawnEnv } from "../config/channel-env.js";
// The other two credential scopes (organization-wide, and the author's own) merged with the
// channel's at one place, so every spawn site gets the same three-scope answer.
import { browserNamespaceFor } from "./browser-env.js";
import { serviceSecretValues } from "../engines/child-env.js";
import { createSecretRedactor, redactSecretValues, redactSecretFields } from "../util/redact.js";

// Kept as an export for existing settings and tool callers.
export { effectiveMeta } from "./effective-meta.js";

// True when an engine error means "the session you tried to resume no longer exists" (vs. a real
// failure) — so we can transparently start a fresh session instead of erroring out. Claude prints
// "No conversation found with session ID: …"; Codex's `exec resume` prints "no rollout found for
// thread id …"; we also match generic thread/session wording.
// When the engine driving a turn is at a usage/session/spend limit, the run comes back as a short
// limit notice that did zero work (no tokens). Detect that so we can transparently fall back to the
// OTHER harness. After a hit we route straight to the fallback for a cooldown window instead of
// re-probing the limited engine on every message.
// The cooldown is PER CHANNEL AND PER ENGINE (keyed `engine::slug`): one channel tripping the
// detector must not reroute every other channel for 15 minutes, and Claude being limited says
// nothing about Codex's quota.
// The wording varies by limit kind: a plan/rate limit says "…hit your session/usage/weekly limit",
// while a billing/credit exhaustion says "You've hit your monthly SPEND limit · raise it at
// claude.ai/settings/usage" (seen live), and Codex says "…purchase more credits". Match all of
// them — the 0-in/0-out token guard below is the real safety against a false positive (a genuine
// answer always does work).
const LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
// A provider that stayed unavailable through the in-place retries is an OUTAGE, not a quota: the
// channel's next turns go straight to the other harness for a few minutes, then try the primary
// again — long enough to ride out the blip, short enough that the thread comes home.
const TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000;

// Transient provider failures — a 5xx, "overloaded", a connection reset, or an unexplained 404 from
// the Codex backend (2026-09-03) — are retried IN PLACE: same engine, same prompt, a short pause in
// between. Two rules keep this safe: the failure must be replay-safe (the runner proved nothing of
// the turn reached anyone — no tool ran, no text streamed; the engines already retry mid-turn
// themselves, and a gateway replay after a tool call could repeat a side effect), and
// authentication / usage-limit failures are excluded (they have their own cross-engine failover,
// and repeating them only burns the pause). Both knobs are read PER TURN, like COMMAND_TIMEOUT and
// CG_MAX_SILENCE below: `.env` and settings.json reach process.env only after this module's import
// graph has evaluated (src/server.js), so an import-time read would see neither.
function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
export function transientRetryAttempts() { return clampInt(process.env.CG_TRANSIENT_RETRY_ATTEMPTS, 2, 0, 5); }
// Milliseconds, or a duration the other knobs accept ("10s", "1m"); an unparseable value keeps the default.
export function transientRetryDelayMs() { return Math.min(120_000, Math.max(0, parseDurationMs(process.env.CG_TRANSIENT_RETRY_DELAY_MS, 10_000))); }

// The kind when this error is a transient, replay-safe provider failure of the engine that ran the
// turn — "" otherwise (including every authentication / usage-limit / model-rejection case, which
// belong to the failover and model-retry paths, and any error raised after a tool ran). Which kinds
// count is the engine's own fact (`transientKinds` in src/engines/adapters.js).
export function transientProviderFailure(error, engine = "") {
  const details = error?.details || {};
  const ran = String(engine || "");
  if (!ran || details.engine !== ran || details.providerError !== true || details.replaySafe !== true) return "";
  const kind = String(details.providerKind || "");
  return engineTransientKinds(ran).includes(kind) ? kind : "";
}

// A capacity refusal after Codex has used tools cannot replay the original prompt. The CLI has
// already saved those tool results in its session, so a NEW turn in that same session can continue
// from them. Keep this narrow: an arbitrary transient error, an absent session id, or a refusal
// before any work still follows the existing replay-safe retry/failover path.
export function codexCapacityContinuation(error) {
  const details = error?.details || {};
  return (adapterFor(details.engine)?.modelFamily || details.engine) === "codex" && details.providerError === true
    && details.providerKind === "transient" && details.replaySafe === false
    && Boolean(details.sessionId) && (Number(details.toolUseCount) > 0 || Boolean(details.partialContent))
    && /selected model is at capacity/i.test(String(error.message || ""));
}

function capacityContinuationModel(current, pinned) {
  if (pinned) return current;
  const alternatives = modelsForEngine("codex")
    .map((entry) => String(entry.value || ""))
    .filter((value) => value && value !== "codex" && value !== current);
  return alternatives[0] || current;
}

// The turn the orchestrator starts after a skill's preferred model took over (skill-runtime.js):
// the previous attempt in this SAME session stopped on purpose when `use_skill` answered "swap".
const SKILL_SWAP_CONTINUATION_PROMPT =
  "This session was just switched to you, the model the skill in use prefers; the previous attempt stopped on purpose right after calling use_skill. Continue the latest user request from the work already recorded in this session: do not start over, do not call use_skill again for the same skill, and do not repeat completed tool actions. Check the current state before any action that might have side effects. If the recorded work already contains the complete final answer, give that answer as your reply.";
const CAPACITY_CONTINUATION_PROMPT =
  "The previous turn in this same session stopped because its selected model was at capacity. " +
  "Continue the latest user request from the work already recorded in this session. " +
  "Do not start the request over or repeat completed tool actions. Check the current state before " +
  "any action that might have side effects, then finish the remaining work and reply to the user.";

// A pause that ends early when the run is cancelled, so a stop button never waits out a retry.
function sleepUnlessAborted(ms, signal) {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    // Deliberately NOT unref'd: the pause is live work for a turn that is still running, and an
    // unreferenced timer lets an otherwise idle process exit before the retry fires.
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener?.("abort", done); resolve(); }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}
const engineLimitedUntil = new Map(); // `${engine}::${slug}` -> epoch ms the cooldown ends
const engineAuthFailedUntil = new Map(); // engine -> epoch ms; a shared daemon credential is gateway-wide
// engine -> the credential fingerprint that FAILED. A cooldown remembers a broken credential, not
// a broken engine: once the operator replaces it (`codex login`), the fingerprint changes and the
// cooldown is dropped on the next turn instead of stranding every channel for the full window.
const engineAuthFailedFingerprint = new Map();

// ── Where a turn runs (src/runtimes/) ─────────────────────────────────────────────────────────
// resolveRuntime() is the ONE decision, taken once per turn, and every backend call downstream
// takes the RuntimeTarget it returns. This indirection is a test seam and nothing else:
// production always resolves for real, but a fake backend is the only way to prove the
// ensureUp/lease/credential contract without a container binary on the machine running the suite.
let runtimeResolver = resolveRuntime;
export function setRuntimeResolver(resolver = null) {
  runtimeResolver = typeof resolver === "function" ? resolver : resolveRuntime;
}

// The directory this turn's per-run, ENGINE-FACING files go in (the --mcp-config file today; the
// grant artifacts resolve the same way in run-grant-artifacts.js). Every channel turn gets its
// channel's artifact dir, which the backend bind-mounts at the identical absolute path — nothing under gatewayRoot() may be handed
// to a containerized engine, because that tree is never mounted.
export function runArtifactRoot(target = null) {
  return target?.artifactDir || runTmpDir();
}

// A missing engine credential for an isolated runtime is a CONFIGURATION problem, not an engine
// outage: failing over to the other harness would answer a question the operator did not ask and
// hide the one thing they need to fix. Fail closed before the spawn, with the backend's own words.
// How this turn's container reached the network, for `run_config`: "proxy" (the egress proxy is its
// only network), "proxy+raw" (the proxy plus an admin-granted raw bridge), "bridge" (the legacy
// egress mode), "unavailable" (proxy mode with the service down — the turn fails closed) or "host".
function egressLabel(target, isolated) {
  if (!isolated) return "host";
  const plan = target?.container?.egress;
  if (plan?.active) return plan.rawNetwork ? "proxy+raw" : "proxy";
  return plan?.mode === "bridge" ? "bridge" : "unavailable";
}

function assertRuntimeCredentials(target, engine) {
  // A backend may answer with an Error or with a plain sentence; both are the operator-facing text.
  const reported = target?.runtime?.credentialError?.(target, engine);
  const message = reported ? String(reported?.message || reported).trim() : "";
  if (!message) return;
  throw Object.assign(new Error(message), {
    details: { runtimeCredential: true, runtime: target.backend, engine },
  });
}

// Test seam: the cooldown maps are module state that would otherwise leak between cases.
export function resetEngineCooldowns() {
  engineLimitedUntil.clear();
  engineAuthFailedUntil.clear();
  engineAuthFailedFingerprint.clear();
}

// Does the engine's credential differ from the one that failed? Only a POSITIVE answer — the
// adapter can read the credential, calls it usable, and it is not the failed one — releases the
// cooldown. An engine with no probe, an unreadable credential, or the same bytes keeps waiting.
async function engineCredentialReplaced(engine) {
  const state = await engineCredentialState(engine).catch(() => null);
  if (!state?.known || !state.authenticated || !state.fingerprint) return false;
  return state.fingerprint !== (engineAuthFailedFingerprint.get(engine) || "");
}

async function rememberAuthFailure(engine) {
  const state = await engineCredentialState(engine).catch(() => null);
  // Independently authenticated channel CLIs have no shared service credential. One channel's
  // sign-in failure must never suppress that engine in every other conversation.
  if (!state?.known || !state.fingerprint) return;
  engineAuthFailedUntil.set(engine, Date.now() + LIMIT_COOLDOWN_MS);
  engineAuthFailedFingerprint.set(engine, state.fingerprint);
}

// One line for a turn the user pinned: nothing was switched, and here is how to switch it. Kept
// next to the failover state it explains — the Slack layer renders the same fact for a THROWN
// failure through engineSwitchHint (message-pipeline.js).
export function pinnedNoFailoverNote(engine, other = "") {
  const move = other ? ` — say \`${other}\` in this thread to move it` : "";
  return `⚠️ _This thread is pinned to ${engineLabel(engine)}, so it was not switched to another harness${move}._\n\n`;
}

export function isUsageLimited(result) {
  const t = `${result?.content || ""}`;
  if (!/(hit|reached)[^.\n]{0,40}(session|usage|weekly|account|spend|monthly|credit)\s+limit|usage limit reached|claude ai usage limit|spend limit|claude\.ai\/settings\/usage|codex\/settings\/usage|purchase more credits|out of (credit|credits)|insufficient (funds|credit|credits|balance)/i.test(t)) return false;
  const u = result?.usage || {};
  const inT = (u.input_tokens ?? u.prompt_tokens ?? 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const outT = u.output_tokens ?? u.completion_tokens ?? 0;
  return inT === 0 && outT === 0; // a real limit rejection does no work
}

// A thrown provider failure is eligible for automatic cross-engine replay only when the runner
// proved the engine emitted NO tool call. This is deliberately conservative: even a read-looking
// tool may hide a mutation behind MCP, so any attempted tool disables replay. Availability/network/
// generic provider errors remain ordinary failures; only the operator-authorized authentication
// and usage-limit cases enter fallback.
// Engine-agnostic on purpose: the error must come from the engine that actually ran this turn,
// whichever that is — Claude and Codex fail over to each other through the same code path.
export function replaySafeFallbackKind(error, engine = "") {
  const details = error?.details || {};
  const ran = String(engine || "");
  if (!ran || details.engine !== ran || details.providerError !== true || details.replaySafe !== true) return "";
  return details.providerKind === "authentication" || details.providerKind === "usage_limit"
    ? details.providerKind
    : "";
}

// A provider may reject a syntactically valid default model before generation
// starts (for example, a model unavailable to the authenticated Codex account). Retry once with
// the gateway default only when the runner positively classified that pre-work rejection. The
// requested model must match the failed spawn, and the default must be distinct and engine-valid;
// generic failures, partial output, and any tool attempt remain non-replayable.
export function replaySafeGatewayDefaultModel(error, { engine = "", model = "", defaultModel = "" } = {}) {
  const details = error?.details || {};
  const current = String(model || "").trim();
  const fallback = String(defaultModel || "").trim();
  if (!current || !fallback || current === fallback || !modelBelongsToEngine(fallback, engine)) return "";
  if (details.engine !== engine || details.providerError !== true || details.providerKind !== "model_rejected" || details.replaySafe !== true) return "";
  if (String(details.requestedModel || "").trim() !== current) return "";
  return fallback;
}

// The one sentence a substituted model gets — the primary retry and the cross-engine retry say it
// the same way. A silent substitution is the failure mode this exists to prevent: the channel's
// configured model is gone, every later turn will be answered by a different one, and only the
// person who can fix the setting is in a position to notice.
export function gatewayDefaultModelNote(rejectedModel, defaultModel) {
  return `⚠️ _${rejectedModel} was rejected before the turn started — using gateway default ${defaultModel}._\n\n`;
}

// A result that did literally NO work — empty content AND zero tokens in/out. The CLI can exit 0
// with such a result when a resume lands in a broken session state (e.g. a turn killed mid-write)
// or an API error gets swallowed into an empty result line. Callers must treat it as a FAILURE:
// posting "(no output)" as success hides a real problem (and starves the error/diagnosis path).
export function isEmptyResult(result) {
  if (`${result?.content || ""}`.trim()) return false;
  const u = result?.usage || {};
  const inT = (u.input_tokens ?? u.prompt_tokens ?? 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const outT = u.output_tokens ?? u.completion_tokens ?? 0;
  return inT === 0 && outT === 0;
}

// A harness verdict is authoritative even after text or tools. Keep the partial result for
// diagnostics/accounting, but never let delivery mark it complete or replay unknown side effects.
export function assertCompletedTurn(result, engine, sessionId = "") {
  if (!result || result.interrupted || (!result.engineError && result.completed !== false)) return result;
  const endReason = String(result.endReason || "incomplete_turn");
  const error = new Error(`${engineLabel(engine)} did not finish this turn (${endReason}). Reply here to continue in the same session and verify what already ran.`);
  error.details = {
    incompleteTurn: true, replaySafe: false, engine, endReason,
    partialContent: String(result.content || ""), usage: result.usage ?? null,
    costUSD: result.costUSD ?? null, durationMs: result.durationMs ?? null,
    sessionId: result.sessionId || sessionId, toolUseCount: result.toolUseCount || 0,
    result: { ...result, engine, sessionId: result.sessionId || sessionId },
  };
  throw error;
}

// A turn that DID work but ended with no final message: tool calls ran, tokens were spent, and
// the engine still produced zero text. That is not an answer — it is a turn that was cut short
// (the harness aborted mid-turn, hit its own step ceiling, or dropped the reply), and delivering
// it as "(empty response)" hides both the fact and the reason. Distinct from isEmptyResult, which
// is the 0-token broken-session shape the resume-heal above repairs.
export function isAnswerlessResult(result) {
  if (`${result?.content || ""}`.trim()) return false;
  return !isEmptyResult(result);
}

// What to tell the person when a turn comes back answerless. The engine's OWN verdict leads
// (`endReason` is the CLI's result subtype — "error_during_execution", "error_max_turns", …), so
// the second occurrence is diagnosable from the thread instead of only from a server log. Two
// endings, two tones: a turn the harness ABORTED is a warning, while a turn that ended cleanly and
// simply never wrote a reply (the model's last act was a tool call — a posted chart, a saved file)
// is a fact, not an alarm. Both say the session is intact, because it is.
export function answerlessNotice(result) {
  const reason = String(result?.endReason || "").trim();
  const steps = Number(result?.toolUseCount) || 0;
  const ran = steps ? `${steps} tool call${steps === 1 ? "" : "s"} ran` : "no tools ran";
  const aborted = Boolean(result?.engineError) || (reason !== "" && reason !== "success");
  if (aborted) {
    // The harness's last words, when it left any. Already redacted and capped by the runner; kept
    // short here because this is a chat message, and quoted so it reads as the CLI's voice, not ours.
    const said = String(result?.diagnostic || "").trim().slice(0, 240);
    return (
      `⚠️ _The harness ended this turn without a final message${reason ? ` (\`${reason}\`)` : ""} — ${ran}. ` +
      "Whatever it did is kept in the session: reply here to continue it, or `/clear` to start fresh._" +
      (said ? `\n_Last output from the harness: \`${said}\`_` : "")
    );
  }
  return `_The turn finished without writing a reply — ${ran}. Reply here to continue in the same session._`;
}

// The prompt a session-heal retry runs with: the Slack thread transcript, a session-was-lost note,
// then the original turn text. Returns null when there's no transcript to inject (no fetcher was
// provided or the fetch came back empty) — the caller then retries with the bare turn text, which
// is today's behavior for non-Slack callers (background replays, schedules).
export function buildHealedPrompt(ctx, turnText) {
  if (!ctx) return null;
  return (
    ctx +
    "[Your previous session for this thread was lost (broken/expired session state) and a fresh " +
    "one was started. The transcript above is the conversation so far — treat it as your own " +
    "prior context, continue the SAME conversation, and handle the latest request below.]\n\n" +
    turnText
  );
}

// Which engine does an EXISTING thread's turn actually run on? A thread sticks to the engine that
// owns its session: flipping the channel/global harness must not force-reset a live conversation
// (a session id can't resume cross-engine, so a "switch" means a fresh session and losing the
// thread's context). Only an EXPLICIT ask for this thread/run — a "claude"/"codex" directive, the
// /model wizard's thread scope, or a per-run API engine override — switches it; the caller then
// starts the fresh session (and replays the thread transcript into it, like a session heal). The
// A successful automatic failover re-stamps the thread with the answering engine, so it too
// continues on that engine. New or unlabeled (pre-v4) sessions have nothing to stick to.
export function decideThreadEngine({ requested, sessionEngine, isNew, explicit }) {
  if (isNew || !sessionEngine || sessionEngine === requested) return { engine: requested, switch: false };
  // A row stamped by a harness this build does not ship (a retired engine, engines/retired.js)
  // has nothing to stick to: no adapter can open its session id. The thread moves onto the
  // requested engine exactly like an explicit switch — fresh session, transcript replayed —
  // instead of ending every later turn on an engine that no longer exists.
  if (!adapterFor(sessionEngine)) return { engine: requested, switch: true };
  return explicit ? { engine: requested, switch: true } : { engine: sessionEngine, switch: false };
}

export function isSessionNotFound(err) {
  // message + stderr only (not stdout) so the agent's own text can't trigger a false reset.
  const hay = `${err?.message || ""}\n${err?.details?.stderr || ""}`.toLowerCase();
  // Last two alternatives: Claude rejects a resume id it didn't mint — a MISSING uuid prints "No
  // conversation found…", but a MALFORMED one (e.g. a Codex thread_id fed to `claude -r` after a
  // harness switch) prints "--resume requires a valid session ID …/… is not a UUID". Treat both as
  // "unresumable" so the caller starts a fresh session instead of surfacing the error.
  // The last alternative: Codex resumes a forked (paginated) thread by walking its rollout lineage
  // and refuses when a source rollout is absent or shorter than the fork's cutoff — a history that
  // only exists on the other runtime backend. The carry brings sources along (session-carry.js);
  // when it could not, the thread is unresumable here and heals like any other missing session.
  return /no conversation found|conversation not found|session not found|no such (session|thread|conversation)|(session|thread)[^\n]*\bnot found|could not (find|resume)[^\n]*(session|thread|conversation)|unknown (session|thread)|no rollout found|rollout not found|failed to resolve rollout path[^\n]*file does not exist|--resume requires a valid session|is not a uuid|thread\/resume failed:\s*list_turns is not supported yet|thread\/resume failed:[^\n]*(invalid paginated history lineage|source rollout|lineage)/.test(hay);
}

// The engine refused to FORK the source session before running anything. Codex reports this for a
// thread whose rollout lineage it cannot resolve (`thread/fork failed: invalid paginated history
// lineage … missing source rollout`, seen on 0.162.1 for a long compacted thread whose rollout
// file and index row both exist). The child's prompt already carries the Slack history copy, so
// the right answer is a fresh session with that copy — not a failed turn, and not a switch of
// harness. Same message + stderr rule as isSessionNotFound.
export function isForkUnavailable(err) {
  const hay = `${err?.message || ""}\n${err?.details?.stderr || ""}`.toLowerCase();
  return /thread\/fork failed|invalid paginated history lineage|missing source rollout|source rollout (is not paginated|belongs to another thread)|cannot fork[^\n]*(session|thread)|--fork-session[^\n]*(not found|no conversation)/.test(hay);
}

export function forkFallbackNote(engine, surface = "Slack") {
  return `⚠️ _${engineLabel(engine)} could not fork the source thread's native session — continuing from the ${surface} history copy in a fresh session._\n\n`;
}

export function parseDurationMs(value, fallback = 10 * 60 * 1000) {
  if (!value) return fallback;
  const m = /^(\d+)(ms|s|m)?$/i.exec(String(value).trim());
  if (!m) return fallback;
  const n = Number(m[1]);
  const unit = (m[2] ?? "ms").toLowerCase();
  return unit === "m" ? n * 60_000 : unit === "s" ? n * 1_000 : n;
}
export const parseTimeoutMs = parseDurationMs;

export function progressReportIsVisible({ progressReport = false, clean = false } = {}) {
  return Boolean(progressReport) && !clean;
}

export function createScopedRunEventHandler(onEvent, options = {}) {
  const progressReportEnabled = progressReportIsVisible(options);
  return (event) => {
    if (!progressReportEnabled && (event?.kind === "report_progress" || event?.kind === "reply_blocks")) return;
    return onEvent?.(event);
  };
}

// Warm-session keep-alive: how long a thread's Claude process stays alive idle before it is
// terminated (default 10 min, per the user's request for fast follow-ups). Set to 0 to disable
// warm sessions entirely (every message spawns a fresh one-shot process).
function keepAliveMs() {
  return parseDurationMs(process.env.SESSION_KEEPALIVE, 10 * 60 * 1000);
}

// Global cap on concurrent runs through runMessage (interactive turns plus background/schedule
// continuations — bg jobs and schedules have their own upstream caps, but they all funnel here).
// Without it a message burst spawns unbounded `claude`/`codex` processes. Configurable via
// Admin settings override MAX_CONCURRENT_RUNS (default 8). Existing pools resize live;
// excess runs queue FIFO rather than failing (the C4/H4 watchdogs keep slots from leaking).
//
// Two lanes, one pool: background-origin runs (schedules, background agents, continuations,
// recovery, diagnosis) can legitimately hold a slot for hours, so a deep queue of them used to
// starve live users — enough agent jobs took all the slots and every Slack turn parked behind
// work that might run for days. Background runs now clear a SECOND, smaller semaphore first
// (total − RESERVED_INTERACTIVE_RUNS, floor 1), so at most that many ever hold OR wait for a
// global slot; the reserved remainder is reachable only by interactive turns. FIFO within each
// class, and the starvation guarantee is structural: a background run can only be queued on the
// GLOBAL semaphore while it holds a lane slot, so at most `background` of them can ever sit ahead
// of an interactive turn — never the unbounded background backlog. Each of those is granted (and
// leaves the queue) as a slot frees, so an interactive turn's position strictly decreases and it
// always eventually runs.
const INTERACTIVE_RUN_ORIGINS = new Set(["slack_foreground", "googlechat_foreground", "msteams_foreground", "api_foreground", "voice_call", "dm_request"]);
let runSemaphore = null;
let backgroundRunSemaphore = null;

function runSlotCaps() {
  const { maxConcurrentRuns, reservedInteractiveRuns } = getRunConcurrency();
  return { total: maxConcurrentRuns, background: maxConcurrentRuns - reservedInteractiveRuns };
}

export function refreshRunSlots() {
  const caps = runSlotCaps();
  if (!runSemaphore) {
    runSemaphore = createSemaphore(caps.total);
    backgroundRunSemaphore = createSemaphore(caps.background);
  } else {
    // Keep holders and waiters in the SAME pools. Resetting here would over-admit running work.
    backgroundRunSemaphore.resize(caps.background);
    runSemaphore.resize(caps.total);
  }
}

function ensureRunSemaphores() {
  refreshRunSlots();
}

// Test seam: the semaphores are lazy module state sized from env on first use.
export function resetRunSlots() {
  runSemaphore = null;
  backgroundRunSemaphore = null;
}

// Observability (and a test seam): how many slots are held and how many runs are parked, per lane.
export function runSlotStats() {
  ensureRunSemaphores();
  return {
    active: runSemaphore.active,
    pending: runSemaphore.pending + backgroundRunSemaphore.pending,
    backgroundActive: backgroundRunSemaphore.active,
    backgroundPending: backgroundRunSemaphore.pending,
  };
}

// How many runs are still parked in the lane a waiter of this origin queues in — recomputed by the
// ticker below as that queue drains. An interactive turn never counts the background backlog,
// because it never sits behind it.
function pendingRunsFor(origin) {
  if (INTERACTIVE_RUN_ORIGINS.has(origin)) return runSemaphore?.pending ?? 0;
  return (runSemaphore?.pending ?? 0) + (backgroundRunSemaphore?.pending ?? 0);
}

export async function acquireRunSlot({ signal = null, onWait = null, origin = "" } = {}) {
  ensureRunSemaphores();
  if (INTERACTIVE_RUN_ORIGINS.has(origin)) return runSemaphore.acquire({ signal, onWait });
  // Background lane: clear the lane cap first, then take a global slot. Report the wait once,
  // from whichever stage actually queues first.
  let reported = false;
  const onWaitOnce = onWait
    ? (info) => {
        if (reported) return;
        reported = true;
        onWait(info);
      }
    : null;
  const releaseLane = await backgroundRunSemaphore.acquire({ signal, onWait: onWaitOnce });
  try {
    const releaseRun = await runSemaphore.acquire({ signal, onWait: onWaitOnce });
    return () => {
      releaseRun();
      releaseLane();
    };
  } catch (error) {
    releaseLane(); // aborted between stages — never strand the lane slot
    throw error;
  }
}

// How often a still-queued turn repeats its position, so a long wait keeps moving on screen
// instead of freezing on the first notice.
const QUEUE_REPORT_MS = 20_000;

// How long a runtime cold start may take before the turn says so. A warm channel starts in well
// under this, and announcing that would be noise; anything slower is a wait the user can see.
const RUNTIME_WARMUP_NOTICE_MS = 2_000;

// Park on the global run slot, keeping the user informed the whole time.
//
// The report comes from INSIDE acquire() — a turn that starts immediately never claims it queued,
// and one that does queue reports its real position. While it waits, the position is re-reported
// on a timer (the queue ahead of it shrinks, which is the useful signal), and the wait is
// cancellable: a stop leaves the queue instead of consuming a slot later just to throw.
async function acquireRunSlotWithStatus({ signal, onEvent, origin }) {
  let ticker = null;
  const report = (position, queuedForMs) => {
    try {
      onEvent?.({ kind: "run_queued", scope: "gateway", position, queuedForMs });
    } catch {
      /* a status callback must never block a run */
    }
  };
  try {
    const release = await acquireRunSlot({
      signal,
      origin,
      onWait: ({ position }) => {
        const startedAt = Date.now();
        report(position, 0);
        ticker = setInterval(() => {
          // `pending` shrinks as runs ahead finish, so recompute rather than repeating the
          // position we were given when we joined — from the lane this run actually waits in, so a
          // Slack turn never reports the background backlog it is not queued behind.
          const ahead = Math.min(position, pendingRunsFor(origin) + 1);
          report(ahead, Date.now() - startedAt);
        }, QUEUE_REPORT_MS);
        ticker.unref?.();
      },
    });
    return release;
  } finally {
    if (ticker) clearInterval(ticker);
  }
}

export { resolveComposioConnections, resolveComposioRuntime } from "./run-integrations.js";

// Merge the HTTP run API's per-request overrides into the channel meta. An override may only
// REDUCE capability, never introduce adminMode: an API run, like an admin's message, works within
// the channel's configured mode, and only the channel's own settings change that mode. A channel
// that is ALREADY adminMode keeps its own setting.
//
// It also never picks a runtime BACKEND or the container's mounts. Which machine boundary a
// channel's turns run behind, and what that container can see, is durable configuration; letting a
// request body change either would be an API caller choosing its own confinement (and would force
// a container rebuild). So `runtime` is not copied here, and runMessage resolves the runtime target
// with the CHANNEL's adminMode rather than this overridden view's.
export function applyRunOverrides(meta, overrides) {
  if (!overrides) return meta;
  const o = {};
  if (overrides.model) o.model = String(overrides.model);
  if (overrides.effort) o.effort = String(overrides.effort);
  if (overrides.engine && ENGINES.includes(overrides.engine)) o.engine = overrides.engine;
  if (overrides.mode && PROFILE_FLAGS[overrides.mode]) {
    const requested = PROFILE_FLAGS[overrides.mode];
    // Modes express capabilities, not independent booleans: Full and Auto also permit shell
    // tools. Intersect with the stored maximum, and keep clean mode sticky because disabling it
    // would restore connectors/skills that the channel deliberately removed.
    o.adminMode = Boolean(requested.adminMode && meta.adminMode);
    o.allowBash = Boolean(requested.allowBash && (meta.allowBash || meta.autoMode || meta.adminMode));
    o.autoMode = Boolean(requested.autoMode && (meta.autoMode || meta.adminMode));
    o.cleanMode = Boolean(meta.cleanMode || requested.cleanMode);
    o.profile = Object.entries(PROFILE_FLAGS).find(([, flags]) =>
      Object.keys(flags).every((key) => Boolean(o[key]) === flags[key]))?.[0] || "custom";
  }
  delete o.runtime; // a mode profile must never carry a backend pin into a run
  return { ...meta, ...o };
}

// Every run names its origin — the structural answer to "who set this turn in motion?"
// (the 2026-08 update plan (internal repo) A2). The old optional `unattended` boolean depended on every call site
// remembering to pass it; recovery, diagnosis, and both background paths forgot, and each of
// those could therefore inherit an admin's Full-mode escalation for a prompt no human was
// watching. Origin is mandatory: runMessage refuses to run without a known one. The list lives
// in ONE place (contract.js, frozen) — a divergent copy here once meant an origin admitted by
// this gate could still throw mid-turn at validateRunContext, after side effects.
import { RUN_ORIGINS, PRINCIPAL_KIND_BY_ORIGIN } from "../engines/contract.js";
export { RUN_ORIGINS };

// The origins that may escalate: a live Slack turn, authored by a Slack-authenticated human who is
// watching it run, and a live HTTP run API turn, whose key is an admin credential (it escalates only
// as the API principal — never as an author the request names; see runMessage). Everything
// daemon-triggered (schedule/background/continuation/recovery/diagnosis) fires a prompt persisted
// earlier — injected content during an admin's turn must not become a silent full-machine run later.
// Google Chat and Teams turns are deliberately NOT here. Both are authored by an authenticated
// human, but escalation's other half is an interactive permission prompt the author can answer, and
// neither surface has one wired yet (src/platforms/ingest.js). An admin-mode channel on those
// surfaces therefore runs at the folder's allowlist like everyone else, which fails closed. This
// set gains a platform when that platform gains an approval UI — never before.
const ESCALATABLE_ORIGINS = new Set(["slack_foreground", "api_foreground"]);

// Escalation (--dangerously-skip-permissions + the bypass-allowing settings variant) requires a
// foreground origin (or separately validated explicit sudo schedule), adminMode and an admin
// author. An ordinary unattended run never gains bypass from a stored sudoMode field. Refused for
// untrustedPrincipal: we never authenticated the author's rank. Slack does that for us; the HTTP
// run API authenticates its admin KEY, which ranks as the API principal, never as the `author` the
// request body names.
//
// Refused runs still work — they use the folder's permission allowlist like every other run.
// Unknown/missing origin fails closed here as a second layer even though runMessage already threw.
export function mayEscalate({ meta = {}, isAdminAuthor = false, untrustedPrincipal = false, origin = "", sudoSchedule = false } = {}) {
  const eligibleOrigin = ESCALATABLE_ORIGINS.has(origin) || (origin === "schedule" && sudoSchedule && hasSudoRuntimeAuthority(meta));
  return eligibleOrigin && Boolean(meta.adminMode) && Boolean(isAdminAuthor) && !untrustedPrincipal;
}

// Admin outranks auto. A run that may NOT escalate (any daemon origin, or a foreground turn that
// failed mayEscalate) but whose stored author is an admin in an adminMode channel is upgraded to
// the AUTO tier: writable work folder + auto-approved permission prompts. It is a tier, not an
// escalation — the permission bypass remains foreground-only (A2), untrusted principals never
// qualify, and a non-admin author in the same channel stays at the read floor.
export function adminUnattendedTier({ meta = {}, isAdminAuthor = false, untrustedPrincipal = false, dangerouslySkip = false } = {}) {
  return !dangerouslySkip && Boolean(meta.adminMode) && Boolean(isAdminAuthor) && !untrustedPrincipal;
}

// Does this run need the home guard? Only when the resolved container mounts the operator home
// AND the run is not an admin author's (escalated live turn, or the admin unattended tier).
export function homeGuardRequired({ target = null, dangerouslySkip = false, adminUnattended = false } = {}) {
  return !dangerouslySkip && !adminUnattended && operatorHomeDirectories(target).length > 0;
}

function assertRuntimeCanStart() {
  if (isForceStopping()) {
    throw Object.assign(new Error("Gateway is completing a forced shutdown"), { name: "AbortError" });
  }
}

// Forms from schedules display in a Slack thread but resume the original per-fire session.
// Serialize the source run and its answers, including restart recovery, before resolving state.
// The one sentence a thread gets when the model it would have run on was retired
// (engines/retired-models.ts) and its successor answers instead: said once per thread and retired
// model, whichever layer named it (the thread's pin, its skill model, the conversation's default or
// a per-run API override, the gateway default). "" when the chosen model was stored as it runs.
function retiredModelNoteFor({ slug, threadKey, engine, layer, model, apiModel }) {
  if (!slug || !threadKey) return "";
  const stored = storedThreadModels(slug, threadKey);
  const raw = [apiModel ? "" : stored.model, stored.skillModel, apiModel || storedChannelModel(slug), storedDefaultModel(engine)][layer] || "";
  if (!raw || raw === model || currentModelFor(raw, engine) !== model || stored.noted === raw) return "";
  markRetiredModelNoted(slug, threadKey, raw);
  return `ℹ️ _${raw} was retired — this thread now runs on ${model}._\n\n`;
}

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

async function runMessageImpl({ channelId, authorId, workspaceId = "", text, threadKey, admissionThreadKey = threadKey, attachments = [], signal = null, onDelta, onEvent, onRuntimeResolved, onForkSessionResolved, sessionId: presetSessionId = "", forkSourceSessionId = "", getForkFallbackContext = null, overrides = null, getFallbackContext = null, preferCold = false, progressReport = false, untrustedPrincipal = false, origin = "", fallbackPolicy = "", sudoSourceThreadKey = "", sudoScheduleId = "", questionThreadKey, scheduledQuestion = null, toolset = "", settingsThreadKey = "" }) {
  // Fail closed before anything else: a run with no declared origin is a programming error, not a
  // default-to-interactive.
  if (!RUN_ORIGINS.includes(origin)) throw new Error(`runMessage requires a valid origin (got ${JSON.stringify(origin)}); one of: ${RUN_ORIGINS.join(", ")}`);
  // The thread whose own settings (gateway/thread-settings.js) this run uses: its own, or — for a
  // background agent and its continuation, which run on a synthetic `<thread>::agent-<id>` key —
  // the source thread the daemon recorded. Never an unrelated thread.
  const settingsKey = String(settingsThreadKey || threadKey || "");
  if (settingsThreadKey && settingsThreadKey !== threadKey && !String(threadKey || "").startsWith(`${settingsThreadKey}::`)) {
    throw new Error("A run's settings thread must be its own thread or the thread that launched it.");
  }
  // The HTTP run API principal (config/api-principal.js): its key is an ADMIN credential, but no
  // person stands behind it. So it ranks as an admin (`rankUntrusted` stays false) while every
  // PERSONAL lookup — grants, secrets, Composio tokens, the capability's principal — is
  // withheld exactly as for an unauthenticated author. The same holds for the schedules and
  // background work it owns, whose later runs carry it as their author.
  const apiKeyPrincipal = isApiPrincipal(authorId);
  const rankUntrusted = Boolean(untrustedPrincipal) && !apiKeyPrincipal;
  if (apiKeyPrincipal) untrustedPrincipal = true;
  assertRuntimeCanStart();
  const entry = await getChannelEntry(channelId);
  if (!entry) throw new Error(`channel ${channelId} is not registered`);

  // Subagent completion is enforced mechanically, not by instruction: the per-channel lockdown
  // installs a Stop hook (folders.js → hooks/stop-subagents.mjs) that blocks a Claude turn from
  // ending while background Agent/Task subagents are running; Codex's own orchestrator already
  // joins subagents before a turn completes. Work meant to OUTLIVE the turn goes through the
  // daemon's run_in_background / run_agent_in_background tools, which re-invoke the thread.
  const turnText = String(text ?? "");
  // Native commands must remain the entire prompt, including after durable boot recovery.
  const nativeCompact = /^\/compact(?:\s|$)/.test(turnText);

  // The channel tier is the assigned skill template's CURRENT skills plus the conversation's own
  // additions (skills/templates.js) — resolved live, so a template edit reaches every follower.
  // A code channel's policy, secrets, skills and folder are its ORIGIN channel's, re-projected
  // at every spawn so a change there (a rotated secret, a narrowed access) reaches this run.
  const channelMeta = withTemplateSkills(effectiveMeta(await syncCodeChannelMeta(entry.slug,
    (await getChannelMeta(entry.slug)) ??
      defaultChannelMeta({ channelId, name: entry.name, type: entry.type, isDM: entry.isDM })
  )));

  // Resolve the durable org+channel baseline separately from this run's trusted user tier. The
  // HTTP run API authenticates only its API key; its caller-supplied Slack author id must never
  // read a stored user record or inherit that person's grants.
  // This thread's own settings: variables, MCP connections and skill/MCP additions. They never
  // touch channelMeta (folder provisioning, mounts and policy keep reading the channel's).
  const threadSettings = threadSettingsForRun(entry.slug, settingsKey);
  const runGrants = await resolveRunAccessGrants({
    organization: getOrgAccessGrants(),
    channel: channelMeta,
    thread: threadGrantTier(threadSettings),
    authorId,
    untrustedPrincipal,
    loadUser: getUser,
    lookupSkill: getSkill,
  });
  let meta = threadConnectionMeta({ ...channelMeta, ...runGrants.effective }, threadSettings.mcp);

  // Per-run overrides (the HTTP run API can pass engine/model/effort/mode per request). Applied
  // after effectiveMeta so they win over the channel/DM-template config, and before folder
  // provisioning + the clean check so `mode:lean`→cleanMode is honored everywhere. `mode` expands
  // to the capability flags.
  //
  // An override may only REDUCE capability, never introduce adminMode: like an admin's message, an
  // API run works within the channel's configured mode, which only the channel's settings change.
  const trustedAdminAuthor = apiKeyPrincipal || (!rankUntrusted && await isAdmin(authorId));
  meta = authorModeMeta(meta, { isAdminAuthor: trustedAdminAuthor, untrustedPrincipal: rankUntrusted });
  // What the channel's container is built from is the CHANNEL's posture, not this run's: a per-run
  // `mode` only narrows tools. Resolving mounts from the overridden view dropped an Admin channel's
  // operator-home grant for one API run, which changed the container's mounts — so it waited for
  // every run inside, rebuilt it (killing detached jobs), and the next ordinary turn rebuilt it
  // back. See the runtime resolution below.
  const channelAdminMode = Boolean(meta.adminMode);
  meta = applyRunOverrides(meta, overrides);

  // Per-thread clean override (the "/clean" directive): this thread runs with channel-cleanMode
  // semantics regardless of the channel's own mode. Resolved here (not just in the Slack layer)
  // so folder provisioning, MCP config, and skills all see the same effective meta — and so
  // scheduler/background/recovery turns that land in a clean thread stay clean too.
  if (!meta.cleanMode && (await getThreadClean(entry.slug, threadKey))) meta = { ...meta, cleanMode: true };

  // `/sudo` is sticky to one thread but authority is deliberately NOT sticky: an organization
  // admin must still be an admin on every turn. Background agents may inherit the launching
  // thread's flag through sudoSourceThreadKey, but the same author check applies.
  const sudoKey = sudoSourceThreadKey || threadKey;
  const sudoThread = Boolean(sudoKey && await getThreadSudo(entry.slug, sudoKey));
  const sudoSchedule = Boolean(sudoScheduleId && await authorizedSudoSchedule({ id: sudoScheduleId, channelId, authorId, origin, untrustedPrincipal }));
  const sudoQuestion = scheduledQuestion?.sourceSudo === true;
  if ((sudoThread || sudoSchedule || sudoQuestion) && trustedAdminAuthor) meta = sudoModeMeta(meta);

  // Engine: an explicit per-run API override is the most specific ask and beats everything
  // (matching the model/effort override precedence below); otherwise the per-thread override (a
  // "claude"/"codex" directive or the /model wizard's thread scope) wins, then the channel's
  // engine, then the global default. For an EXISTING thread this is only the requested engine:
  // the session's own engine can still outrank a channel/global value (see decideThreadEngine).
  const threadEngine = overrides?.engine && ENGINES.includes(overrides.engine) ? "" : await getThreadEngine(entry.slug, threadKey);
  const channelEngine = ENGINES.includes(meta.engine) ? meta.engine : "";
  let engine = threadEngine || channelEngine || getEngine();
  // The MORE licenses of that harness this turn may move to when the license fails
  // (license-pool.js). A selection is one thing — a license and its alternatives — so the pool
  // comes from the same level that named the license, never mixed across levels.
  // A selection that names no further licenses moves through EVERY license of its harness this
  // conversation may use ("any"): the enabled, approved, conversation-available ones, filtered live
  // by licensePoolCandidates. An explicit list keeps its own order.
  let licensePool = (overrides?.engine && ENGINES.includes(overrides.engine) ? readLicensePool(overrides.licensePool)
    : threadEngine ? await getThreadLicensePool(entry.slug, threadKey)
      : channelEngine ? readLicensePool(meta.licensePool) : getEnginePool()) || LICENSE_POOL_ANY;
  // The harness that selection was made for. A turn that ends up on the OTHER harness (a thread
  // continuing on the harness its session was born under, a switched-off harness substituted)
  // runs without the pool: "any" would otherwise become every license of a harness nobody chose.
  const selectionHarness = harnessOf(engine);
  // Explicit = the ask names an engine for THIS thread/run specifically (per-run API override or
  // per-thread directive/wizard). Channel/global values are defaults, not asks — an existing
  // thread outranks them and keeps running on the engine its session was born under (see
  // decideThreadEngine below).
  let engineExplicit = Boolean(threadEngine || (overrides?.engine && ENGINES.includes(overrides.engine)));
  // The same fact, captured BEFORE the disabled-harness substitution below can set the flag for
  // its own reasons: did a PERSON name this harness for this thread/run? It decides whether
  // automatic cross-engine failover is allowed to answer as the other harness (see below).
  const enginePinnedByUser = engineExplicit;
  // The selection a person pinned, before a resume below re-points the turn: a move this turn makes
  // within it is recorded against THIS pin, so a later re-pick never inherits it.
  const pinnedSelection = enginePinnedByUser ? { engine, pool: licensePool } : null;
  // A pinned selection whose last turn MOVED to another of its licenses keeps that license's
  // session: the harness did not change, so this is a resume, not a switch. Only a move recorded
  // under this same pin counts; a person's re-pick starts on the license they picked
  // (selection-session.ts).
  if (engineExplicit && !presetSessionId && !forkSourceSessionId) {
    const pinnedModel = [overrides?.model, await getThreadModel(entry.slug, threadKey)].find((m) => m && modelBelongsToEngine(m, engine)) || "";
    const held = selectionSessionLicense({ slug: entry.slug, threadKey, engine, pool: licensePool, sessionEngine: await getSessionEngine(entry.slug, threadKey), meta: channelMeta, model: pinnedModel });
    if (held) {
      console.log(`[gateway] ${entry.slug}/${threadKey}: this thread's session belongs to ${held}, another license of its selection — continuing on ${held}`);
      licensePool = poolAfterSessionMove({ engine, pool: licensePool, held, meta: channelMeta, model: pinnedModel });
      engine = held;
    }
  }
  const requestedEngine = engine;

  // A sudo thread is admin-only even if the channel itself admits this author. Return a normal
  // result instead of throwing: unattended delivery and non-Slack surfaces can present the same
  // explicit denial without starting diagnosis or provisioning any runtime state.
  if ((sudoThread && !trustedAdminAuthor) || (sudoScheduleId && !sudoSchedule) || (sudoQuestion && !trustedAdminAuthor)) {
    await logEvent(sudoScheduleId ? "schedule_sudo_rejected" : "sudo_thread_message_rejected", {
      channel: channelId, slug: entry.slug, author: authorId, threadKey: sudoKey, origin,
      ...(sudoScheduleId ? { scheduleId: sudoScheduleId } : {}),
    });
    return {
      slug: entry.slug,
      cwd: "",
      model: "",
      engine,
      content: sudoScheduleId ? "⛔ This sudo schedule is no longer authorized. Its creator must still be an organization admin and the task must remain enabled with sudo selected." : "⛔ This is a sudo thread. Only organization admins can send messages or run work here.",
      accessRefused: true,
      sudoThread,
      sudoSchedule: Boolean(sudoScheduleId),
      sessionId: null,
      isNew: false,
      usage: {},
      costUSD: 0,
      durationMs: 0,
    };
  }

  // /compact operates only on the existing native history and exact login. Do this before
  // disabled-engine substitution, provisioning or resolveSession (which can mint a new row).
  let compactSession = null;
  if (nativeCompact) {
    const id = await getSession(entry.slug, threadKey);
    const owner = await getSessionEngine(entry.slug, threadKey);
    const effectiveEngine = engineExplicit ? engine : owner || engine;
    const compactSupported = engineSupports(effectiveEngine, "compact");
    const hasCompactSession = Boolean(id && !presetSessionId && !forkSourceSessionId && (!owner || owner === effectiveEngine));
    const engineDisabled = compactSupported && hasCompactSession && !isEngineEnabled(effectiveEngine);
    const refusal = !compactSupported
      ? `${engineLabel(effectiveEngine)} doesn't support \`/compact\` — use \`/clear\` to start fresh, or open a new thread.`
      : !hasCompactSession
        ? "There is no existing session to compact for this thread. Send a normal message first, then use `/compact`."
        : engineDisabled
          ? `${engineLabel(effectiveEngine)} is disabled. Enable this session's license before using /compact.` : "";
    if (refusal) return {
      slug: entry.slug, cwd: "", model: "", engine: effectiveEngine, content: refusal,
      engineRefused: engineDisabled,
      sessionId: id || null, isNew: false, usage: {}, costUSD: 0, durationMs: 0,
    };
    compactSession = { sessionId: id, isNew: false, engine: owner || effectiveEngine,
      runtime: JSON.stringify(await getSessionRuntime(entry.slug, threadKey)) };
    engine = effectiveEngine;
  }

  // An admin turned this harness OFF in Settings. Every stored pointer to it — the global default,
  // a channel override, a thread's own "/codex" directive — becomes stale the moment that switch
  // flips, so substitute the first enabled engine rather than spawning a CLI that must not run.
  // Marked EXPLICIT so an existing thread doesn't stick to the disabled engine's session: it gets
  // a fresh session on the enabled harness with the thread transcript replayed into it.
  // An explicit unapproved request is refused below, never substituted or announced as running.
  if (!isEngineEnabled(engine) && (!enginePinnedByUser || isChannelEngineApproved(channelMeta, engine))) {
    // Native session IDs belong to this exact harness/login. A queued or recovered fork must
    // never hand its source ID to a substitute if the harness was disabled after preparation.
    if (forkSourceSessionId || requireAdapter(engine).channelScoped) {
      return {
        slug: entry.slug, cwd: "", model: "", engine,
        content: `${engineLabel(engine)} is disabled in gateway Settings. Enable it or select another harness for this thread.`,
        sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0, engineRefused: true,
      };
    }
    // The selection's own other licenses first, then any license of the same harness — the
    // conversation keeps its harness whenever one of its licenses can still run — then anything.
    const usableHere = (id) => isChannelEngineApproved(channelMeta, id) && (!requireAdapter(id).channelScoped || channelMeta.codexAuthSource === "channel");
    const enabledEngines = getEnabledEngines();
    const sameHarnessSubstitute = licensePoolCandidates({ engine, pool: licensePool, meta: channelMeta })[0]
      || enabledEngines.find(id => sameHarness(id, engine) && usableHere(id)) || "";
    // A harness a PERSON pinned for this thread or run is never traded for the other one: with no
    // license of that harness left to run on, the turn says so instead of being quietly answered
    // by a harness nobody asked for. Channel and gateway defaults are not pins and keep moving.
    if (!sameHarnessSubstitute && enginePinnedByUser) {
      return {
        slug: entry.slug, cwd: "", model: "", engine,
        content: `${engineLabel(engine)} is disabled in gateway Settings and no other ${harnessLabel(harnessOf(engine))} license can run here. Enable it or select another harness for this thread.`,
        sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0, engineRefused: true,
      };
    }
    const substitute = sameHarnessSubstitute || enabledEngines.find(usableHere) || "";
    // An administrator-added license that is switched off never runs, even with nothing to run
    // instead: the egress proxy no longer swaps its credential (egress/grants.js), so starting it
    // would only fail on its first request with a sign-in error that names the wrong problem.
    if (!substitute && isLicenseShapedId(engine)) {
      return {
        slug: entry.slug, cwd: "", model: "", engine,
        content: `${engineLabel(engine)} is disabled in gateway Settings and nothing else is approved to run here. Enable it, or select another harness for this conversation.`,
        sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0, engineRefused: true,
      };
    }
    if (substitute && substitute !== engine) {
      console.warn(`[gateway] ${entry.slug}/${threadKey}: harness ${engine} is disabled in settings — running on ${substitute}`);
      engine = substitute;
      engineExplicit = true;
    }
  }

  // Enforce the actual thread owner before provisioning or billing. An explicit request never
  // silently becomes another harness, and an old session cannot retain a revoked approval.
  const storedEngine = !presetSessionId && !engineExplicit ? await getSessionEngine(entry.slug, threadKey) : "";
  const admittedEngine = enginePinnedByUser ? requestedEngine : storedEngine || engine;
  if (!isChannelEngineApproved(channelMeta, admittedEngine)) {
    let notice;
    try { assertChannelEngineApproved(channelMeta, admittedEngine); } catch (error) { notice = error.message; }
    return {
      slug: entry.slug, cwd: "", model: "", engine: admittedEngine, content: notice,
      engineRefused: true, channelEngineRefused: true, sessionId: null, isNew: false,
      usage: {}, costUSD: 0, durationMs: 0,
    };
  }

  await assertChannelBudget(channelId, entry.slug);

  // ── License admission (src/ee/limits.js) ────────────────────────────────────────────────────
  // The last gate before this turn has ANY side effect: the folder is not provisioned, no session
  // is minted or reset, no engine is spawned, and nothing is billed. It sits here rather than
  // beside the run-slot semaphore below on purpose — a refused turn should not queue for a slot it
  // will never use, and it must not have provisioned a folder it will never run in.
  //
  // A refusal is NOT an error and NOT silence. It returns a normal-shaped result whose content is
  // the notice, so every origin delivers it on the same path a real answer takes: the Slack
  // pipeline posts it, deliverResult posts it for schedules/diagnosis/recovery, the background
  // agent reports it, and the run API returns it. That is deliberately ONE message — routing a
  // refusal through postNotice as well would double-post it in every one of those paths.
  //
  // The 80% warning rides on an ADMITTED turn: it is prefixed to the answer the user is already
  // getting, the same way the cross-engine failover note is, so it costs no extra message and
  // cannot be missed.
  const admission = licenseAdmission({ conversationId: channelId, threadKey: admissionThreadKey, origin });
  if (!admission.allowed) {
    await logEvent("license_run_refused", {
      channel: channelId,
      slug: entry.slug,
      author: authorId,
      threadKey,
      origin,
      reason: admission.reason,
      month: admission.month,
      runs: admission.runs,
      limits: admission.limits,
    });
    return {
      slug: entry.slug,
      cwd: "",
      model: "",
      engine,
      content: admission.notice,
      licenseRefused: true,
      licenseReason: admission.reason,
      licenseMonth: admission.month,
      sessionId: null,
      isNew: false,
      usage: {},
      costUSD: 0,
      durationMs: 0,
    };
  }
  const licenseWarning = admission.warning ? `${admission.warning}\n\n` : "";

  // Durable provisioning gets only org+channel access grants. User additions ride in isolated
  // run artifacts below; they must never rewrite the shared settings file or .claude/skills tree.
  const provisionMeta = { ...channelMeta, ...runGrants.shared };

  // ── Where this turn runs (src/runtimes/) ──────────────────────────────────────────────────
  // Resolved ONCE, here, and handed to everything downstream: the folder generator (policy only —
  // the container is the confinement), the MCP config builder (bridge vs stdio server), the engine
  // runner (spawn/probe/signal), the artifact paths, and the session/status stamps. Nothing below
  // asks "is this a container?" — it asks the target's declared capabilities.
  //
  // cleanMode is taken from the RUN meta on purpose — it changes the cwd the container mounts.
  // Credentials follow the thread's admitted harness, including a retained session owner. The
  // channel default can differ from it; never resolve a provider login from that default alone.
  const runtimeEngine = enginePinnedByUser ? requestedEngine : storedEngine && isEngineEnabled(storedEngine) ? storedEngine : engine;
  const target = runtimeResolver(entry.slug, {
    ...meta,
    engine: runtimeEngine,
    codexHarness: codexHarnessFor(runtimeEngine),
    ...(overrides ? { adminMode: Boolean(meta.adminMode || channelAdminMode) } : {}),
  }, { isAdminAuthor: trustedAdminAuthor });
  const isolatedRuntime = runtimeSupports(target, "isolated");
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
  // token and must not pay for (or race) a second refresh.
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
  // Resolved AFTER the session decides which harness actually runs this turn (below): the engine
  // here is still the channel's, and a thread that stays on Claude while its channel moved to Codex
  // would otherwise spawn Claude with no token at all — inside a container that is "Not logged in"
  // (live, 2026-09-03: a Codex channel whose thread had started on Claude).
  // The stamp a session row carries so /status and /resume can name the environment it was minted
  // in. Host rows read "host"; a container row remembers the image and the create-time
  // fingerprint, so a recreated container is visibly a different environment. The history mode is
  // a fact about the harness that OWNS the row, so the stamp is computed per save with that
  // harness: a thread that stays on Codex while the channel default moved to a harness without
  // shared history (Codex EU) must still be stamped — and reset — as a shared Codex session, or
  // the next turn resumes a session whose rollout the shared mount now hides (2026-11-12).
  const sharesChannelHistory = (engineId) => targetSharesChannelHistory(target, engineId);
  const runtimeStampFor = (engineId) => sessionRuntimeStamp(target, engineId);
  // What the live surfaces need to say "this turn is running in a container": the heartbeat row's
  // suffix, the reply footer's image tag, the dashboard's active-run record. A declared capability
  // rather than a backend id, so no display layer has to know what backends exist.
  const runtimeSignal = Object.freeze({
    runtime: target.backend,
    isolated: isolatedRuntime,
    container: target.container?.name || "",
    image: target.container?.image || "",
  });

  const { cwd, settingsFile, adminSettingsFile } = await ensureChannelFolder(entry.slug, provisionMeta, { runMeta: meta, target });
  // A caller may pre-mint the session id (the HTTP run API does, so it can hand back a resume
  // command before the run finishes). Treat it as a NEW session — Claude then CREATES it via
  // --session-id instead of trying to resume a non-existent id — and persist it so later turns in
  // this thread resume the same conversation. Only pass this for a brand-new threadKey.
  // `sessionEngine` = the harness that owns the resolved session ("" for a pre-v4/legacy row, or a
  // brand-new one which is stamped with `engine` on mint). A new/preset session already runs under
  // `engine`, so default to it and only learn otherwise from an EXISTING row below.
  let sessionId, isNew, sessionEngine = engine, switchedEngine = false, sessionRuntime = "";
  // A /clear (or stop) that landed while the folder was being provisioned already terminalized
  // this turn — bail BEFORE touching the session table, or resolveSession's mint would put a live
  // (never-created) session id straight back on the thread the user just cleared.
  if (signal?.aborted) throw Object.assign(new Error("Run aborted before it started"), { name: "AbortError" });
  // /clear guard: capture the thread's clear-generation before the first session write. Every
  // later save/reset in this turn carries it, so a /clear that lands mid-run leaves a durable
  // tombstone — this run's late unwind (a subprocess that finished at the kill, a resume-heal
  // re-mint, the Codex-fallback save) is silently dropped instead of resurrecting the session.
  const sessionGen = sessionGeneration(entry.slug, threadKey);
  // Adopt successful fallback sessions written by older gateway versions. Those versions kept
  // the answer under a suffixed key and retried the limited engine on the next message. A user's
  // explicit thread/runtime choice still wins, including a thread-scoped model selection.
  if (!nativeCompact && !presetSessionId && !engineExplicit) {
    const previousEngine = await getSessionEngine(entry.slug, threadKey);
    const legacyFallback = fallbackTargets(previousEngine).find(id => isEngineEnabled(id) && isChannelEngineApproved(channelMeta, id));
    const pinnedModel = await getThreadModel(entry.slug, threadKey);
    if (legacyFallback && (!pinnedModel || !modelBelongsToEngine(pinnedModel, previousEngine))) {
      await promoteFallbackSession(entry.slug, threadKey, legacyFallback, "", sessionGen);
    }
  }
  if (presetSessionId) {
    await saveSession(entry.slug, threadKey, presetSessionId, engine, sessionGen, runtimeStampFor(engine));
    sessionId = presetSessionId;
    isNew = true;
  } else {
    ({ sessionId, isNew, engine: sessionEngine, runtime: sessionRuntime } = compactSession || await resolveSession(entry.slug, threadKey, engine, runtimeStampFor(engine)));
    if (!isNew && target.backend === "container" && target.runtimeScope) {
      let prior = null;
      try { prior = JSON.parse(sessionRuntime); } catch { /* legacy unclassified state */ }
      const previousScope = prior?.scope || "admin";
      // The harness that will actually resume this row: a mere channel/global default change does
      // not move an existing thread (decideThreadEngine below), so the history-mode question is
      // asked of the row's OWN engine, never of the channel default.
      const resumingEngine = !engineExplicit && sessionEngine ? sessionEngine : engine;
      const sharesHistory = sharesChannelHistory(resumingEngine);
      const sharedSource = sharesHistory && prior?.backend === "container"
        && (prior.history === "channel-v1" || prior.scope === "project");
      const historyChanged = sharesHistory && !sharedSource;
      if (previousScope !== target.runtimeScope || historyChanged) {
        abortPooled(`${entry.slug}::${threadKey}`);
      }
      if ((previousScope !== target.runtimeScope || historyChanged) && !sharedSource) {
        if (nativeCompact) throw new Error("This thread has no session in the current runtime. Send a normal message first, then use /compact.");
        if (!engineExplicit && sessionEngine && isEngineEnabled(sessionEngine)) engine = sessionEngine;
        sessionId = await resetSession(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
        isNew = true;
        switchedEngine = true; // replay the chat-visible context, never privileged native state
        forkSourceSessionId = "";
      }
    }
    // A recovering fork may have a provisional row from before the engine announced its child id.
    // Its first attempt must fork the source, never resume that uncreated provisional id.
    if (forkSourceSessionId) isNew = true;
    // The stored session was minted by a DIFFERENT engine than the one this turn resolved to.
    // A session id is engine-specific — Claude can't resume a Codex thread_id and vice-versa — so a
    // cross-engine resume is never attempted. Which side wins is decideThreadEngine's call: an
    // explicit per-thread/per-run ask switches (fresh session under the new engine, thread
    // transcript replayed into it below); a mere channel/global harness change does NOT — the
    // thread sticks to its own engine and resumes normally. Pre-v4 rows (engine '') are treated as
    // a match and left to the resume-not-found safety net below (then back-filled on success).
    // An administrator's "Make default" (default-license.ts) moves every thread that follows the
    // gateway default onto the new license once, as if this thread had been re-picked: the
    // thread's pending move is honoured only while nothing above the default names a license.
    const followsDefault = !threadEngine && !channelEngine && !(overrides?.engine && ENGINES.includes(overrides.engine));
    const followDefault = followsDefault && !nativeCompact ? takeFollowDefault(entry.slug, threadKey) : "";
    const picked = decideThreadEngine({ requested: engine, sessionEngine, isNew, explicit: engineExplicit || (Boolean(followDefault) && followDefault === engine) });
    if (picked.switch) {
      if (nativeCompact) throw new Error("Compaction cannot switch this thread to a different session. Send a normal message first, then use /compact.");
      // Evict any warm process still bound to the old session id first, so the new --session-id
      // actually takes effect (the pool fingerprints on config, not the session id).
      console.warn(`[gateway] ${entry.slug}/${threadKey}: harness switched ${sessionEngine}→${engine} — starting a fresh ${engine} session`);
      abortPooled(`${entry.slug}::${threadKey}`);
      sessionId = await resetSession(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
      isNew = true;
      switchedEngine = true;
    } else if (picked.engine !== engine) {
      console.log(`[gateway] ${entry.slug}/${threadKey}: channel harness is ${engine} but this thread started on ${picked.engine} — continuing on ${picked.engine}`);
      engine = picked.engine;
    }
  }

  // Model/effort precedence: per-thread override (the /model wizard's "just this thread" scope) →
  // channel/DM-template override → the gateway-wide default for this engine (Settings) → "" (no
  // --model flag, the CLI's own default). The gateway default keeps runs pinned even when the
  // admin's interactive terminal `/model` changes the CLI default. An explicit per-run API
  // override (already merged into meta above) beats the thread override — it's the most specific
  // ask — so the thread values are skipped when one was passed.
  const [threadModel, threadEffort, threadSkillModel] = await Promise.all([
    overrides?.model ? "" : getThreadModel(entry.slug, threadKey),
    // Optional API fields may be undefined/null; they inherit the thread pin. A queued
    // shortcut's explicit empty string instead snapshots clearing that pin.
    overrides?.effort != null ? "" : getThreadEffort(entry.slug, threadKey),
    // A skill's preferred model that took this thread over earlier (skill-runtime.js): below the
    // person's pin, above the channel default, and never a pin itself (see modelPinnedByUser).
    overrides?.model ? "" : getThreadSkillModel(entry.slug, threadKey),
  ]);
  // Spawn-time compatibility gate: whichever layer produced a value (thread override, channel
  // meta, template overlay, a stale legacy write), a model/effort that belongs to the OTHER
  // harness must never reach the CLI flags — it would break every turn. The first candidate in
  // precedence order that actually belongs to this engine wins; none → "" (the CLI's own default).
  const gatewayDefaultModel = getDefaultModel(engine);
  // A layer naming a model the gateway retired (engines/retired-models.ts) runs on its successor.
  const modelLayers = [threadModel, threadSkillModel, meta.model, gatewayDefaultModel].map((m) => (m ? currentModelFor(m, engine) : m));
  const chosenModelLayer = modelLayers.findIndex((m) => m && modelBelongsToEngine(m, engine));
  let model = chosenModelLayer < 0 ? "" : modelLayers[chosenModelLayer];
  const retiredModelNote = chosenModelLayer < 0 ? "" : retiredModelNoteFor({ slug: entry.slug, threadKey, engine, layer: chosenModelLayer, model, apiModel: overrides?.model || "" });
  const gatewayDefaultEffort = getDefaultEffort(engine);
  const effortForModel = (selectedModel) => [threadEffort, meta.effort, gatewayDefaultEffort]
    .find((e) => e && effortBelongsToModel(e, engine, selectedModel)) || fallbackEffortFor(engine, selectedModel);
  // Status/dashboard lifecycle signal: the turn's engine and model are final once the thread's
  // engine is decided, so announce them NOW, before the Claude relay, the egress grants and the MCP
  // assembly below (several seconds on a cold container) — the native status line must carry the
  // configured model from its first write (SLK-205), not a generic label until the spawn. A later
  // failover, license move or session swap re-labels through its own emission. Best-effort so a
  // display-layer callback can never prevent an engine run.
  try { onRuntimeResolved?.({ engine, model, effort: effortForModel(model), ...runtimeSignal }); } catch { /* non-fatal */ }

  // A row THIS turn minted carries its harness stamp before anything has run. If the turn dies
  // before its engine process ever starts, the stamp must not outlive it — see dropMintedSession.
  // `engineStarted` flips at the spawn; the two pre-spawn gates (the Claude relay just below, and
  // the backend credential/warm-up inside the main try) are what this exists for.
  const mintedThisTurn = isNew && !presetSessionId;
  let engineStarted = false;
  const dropUnusedSession = async () => {
    if (!mintedThisTurn || engineStarted) return;
    try {
      if (await dropMintedSession(entry.slug, threadKey, sessionId)) {
        console.log(`[gateway] ${entry.slug}/${threadKey}: dropped the ${engine} session minted for a turn that never started`);
      }
    } catch (e) {
      console.warn(`[gateway] ${entry.slug}/${threadKey}: could not drop the unused session: ${e?.message || e}`);
    }
  };

  // The Claude credential for the harness that will actually run — settled only now (see above).
  let claudeRelay;
  // A sign-in this turn's license does not have, found before the selection's other licenses are
  // known. It is held until they are (the credential gate inside the main try): a selection with
  // another license of this harness hands the turn to it instead of ending here.
  let heldCredentialError = null;
  try {
    claudeRelay = await claudeCredentialFor(engine);
  } catch (error) {
    // This relay gate precedes model resolution and the main run try. Preserve a person's
    // engine/model pin for the reply without reclassifying configuration as provider failure.
    if (error?.details?.runtimeCredential) {
      const requestedModel = overrides?.model || await getThreadModel(entry.slug, threadKey);
      const pinnedModel = requestedModel && modelBelongsToEngine(requestedModel, engine) ? requestedModel : "";
      if (enginePinnedByUser || pinnedModel) {
        error.details = { ...error.details, runtimePinned: true, pinnedEngine: engine, pinnedModel };
      }
      const poolWaiting = nativeCompact ? [] : licensePoolCandidates({ engine, pool: harnessOf(engine) === selectionHarness ? licensePool : "", meta: channelMeta, model: pinnedModel });
      if (poolWaiting.length) heldCredentialError = error;
    }
    if (!heldCredentialError) {
      await dropUnusedSession();
      throw error;
    }
  }
  const claudeOauthToken = claudeRelay?.token || "";
  // What the warm pool keys on: the login's SOURCE and the expiry of the token this turn was
  // handed, never the token text. A refresh moves the expiry, which retires a warm process still
  // holding the old token — it cannot refresh one itself, an env token has no refresh half.
  const claudeTokenFp = claudeTokenFingerprint(claudeRelay);

  // ── The thread's engine history follows it across runtime backends ────────────────────────────
  // The session row names WHERE the newest copy of this thread's engine-native history lives. When
  // that is not where this turn is about to run — the channel was containerized, or moved back to
  // the host — the resume would find nothing and the turn would be HEALED instead: a fresh session
  // with the chat transcript replayed, losing compactions, tool results and subagent transcripts.
  // So the files are carried across first, lazily and per session. Only for a resume: a new, preset
  // or engine-switched session has no history to carry. Never fatal — every failure inside falls
  // back to the heal that was already there. See gateway/session-carry.js.
  let sessionCarried = "";
  if (!presetSessionId && !isNew && !switchedEngine) {
    // Reading the other environment can mean a cold container start, and this is before the turn's
    // own warm-up notice is armed. A wait nobody can see is the failure mode the heartbeat rules
    // exist to prevent, so it gets the same "only once it is actually slow" line.
    const carryTimer = setTimeout(() => {
      try {
        onEvent?.({ kind: "notice", scope: "gateway", text: "Bringing this thread's history across to the new runtime…" });
      } catch { /* a status callback must never block a run */ }
    }, RUNTIME_WARMUP_NOTICE_MS);
    carryTimer.unref?.();
    let carried = null;
    try {
      carried = await carrySession({
        engine, sessionId, cwd, storedRuntime: sessionRuntime, target, slug: entry.slug, threadKey, signal,
        announce: (text) => {
          try { onEvent?.({ kind: "notice", scope: "gateway", text }); } catch { /* best-effort progress */ }
        },
      });
    } finally {
      clearTimeout(carryTimer);
    }
    sessionCarried = carried?.direction || "";
    if (sessionCarried) {
      // Re-stamp the row NOW, not at the end of the turn. A Claude resume that goes well writes
      // nothing back to the session table (only a self-minting engine, a heal or a legacy back-fill
      // does), so a row left saying "host" would make the NEXT turn carry the stale host copy back
      // over the container copy this turn is about to extend — losing exactly the history the carry
      // exists to preserve. `sessionEngine` keeps the row's own engine label untouched; the /clear
      // generation guard still applies, so a clear that lands mid-run wins.
      await saveSession(entry.slug, threadKey, sessionId, sessionEngine, sessionGen, runtimeStampFor(sessionEngine));
    }
  }

  // Clean mode: run bare — inject NO MCP servers (not even the gateway control server), no
  // personal/shared Composio and Skills tokens, and strip the skills-favorites block. The goal is to load
  // as close to the model's base prompt as possible (no MCP tool schemas, no skills catalog).
  const clean = Boolean(meta.cleanMode);
  const userSkills = clean ? [] : userOnlySkillGrants(runGrants);

  // The environment secrets this turn runs with, across all three scopes (config/scoped-env.js):
  // the ORGANIZATION's shared credentials, the AUTHOR's own, and the CHANNEL's per-project CLI
  // logins — merged most-specific-last, so the channel's own account is never displaced by a
  // personal one. Resolved once per turn and handed to the engine as process environment, not a
  // project .env or another channel's credentials. Clean mode runs bare, so it gets none, for the
  // same reason it gets no MCP servers and no Composio tokens. A resolve FAILURE throws: a turn
  // that quietly ran without the credential looks like a deploy that did nothing.
  //
  // untrustedPrincipal withholds the PERSONAL scope only: the HTTP run API authenticates its key,
  // not the author it names, so that caller must not be able to borrow someone's personal token by
  // naming them. The organization and channel scopes are not identity claims and still apply.
  //
  // Egress (src/gateway/egress/grants.js): when the proxy is this container's network, every name
  // with a swap rule arrives as its PLACEHOLDER — stable per key, swapped for the live value only
  // on its declared hosts — and a name without one arrives raw and is flagged unprotected (or is
  // withheld under egressSecretsStrict). `redactionValues` carries hidden values AND this run's
  // placeholders for the redactor.
  const egressRunEnv = await resolveEgressRunEnv({
    meta, channelId, authorId, untrustedPrincipal, clean, target,
    thread: { key: settingsKey, env: threadSettings.secrets.env, removed: threadSettings.secrets.removed },
  });
  const { env: resolvedRunEnv, scopes: runEnvScopes } = egressRunEnv;
  const channelEnv = safeSpawnEnv(resolvedRunEnv);
  // The warm pool keys on this digest, so it must cover every scope: without the personal values
  // in it, a process started for one author would be reused for the next message in the thread —
  // still holding the first author's secrets. (A placeholder is stable per key, so a rotation
  // behind one no longer retires the warm process — it does not need to: the proxy swaps live.)
  const channelEnvFp = channelEnvFingerprint(channelEnv);
  const channelCredentialsPrefix = channelCredentialsPreamble(channelEnv, {
    clean, scopes: runEnvScopes,
    placeholders: egressRunEnv.placeholders, hosts: egressRunEnv.hosts,
    unprotected: egressRunEnv.unprotected, withheld: egressRunEnv.withheld, approval: egressRunEnv.approval || [],
    personalPaused: egressRunEnv.personalPaused,
    threadWithheld: egressRunEnv.threadWithheld, threadPaused: egressRunEnv.threadPaused,
  });
  // Which browser daemon this channel's browser MCP server attaches to. Unconditional — clean
  // mode included: it injects no MCP servers, but the isolation must not depend on that staying
  // true, and a namespace costs nothing when nothing reads it. See gateway/browser-env.js.
  const browserNamespace = browserNamespaceFor({ platform: meta.platform, slug: entry.slug });
  // Write-only in the UI is not write-only at runtime — the agent can read its own environment and
  // a failing CLI will echo a token into its error line. Redact the values out of everything this
  // turn says, in the stream (holdback, so a value split across two deltas still matches) and in
  // the final content. Both must use the same values or finalize()'s streamed-prefix check breaks.
  // Hidden real values and every placeholder the run holds (a hidden secret reads [REDACTED] in
  // whichever form the process saw it; redact.js also masks any other `cgph_` core, e.g. an engine
  // relay token); readable variables remain shareable in output.
  const outputSecrets = [...new Set([
    ...egressRunEnv.redactionValues,
    ...serviceSecretValues(),
    getPerplexityResearchConfig().sessionToken,
  ])];
  // Resolve integration credentials before constructing the streaming holdback. No engine has
  // started yet, so all values passed to either primary or fallback are covered from its first byte.
  let deltaRedactor;
  const scopedOnDelta = !onDelta ? onDelta : (text) => {
    deltaRedactor ||= createSecretRedactor(outputSecrets);
    const safe = deltaRedactor.push(text);
    if (safe) onDelta(safe);
  };
  const progressReportEnabled = progressReportIsVisible({ progressReport, clean });
  // Native `/loop` pacing (see engines/loop-wakeup.js). The harness's wakeup/cron timers cannot
  // outlive this process, so the daemon reads the model's LAST pacing decision off the stream and
  // hands it to the caller on the result; whoever owns a thread to post into decides whether to
  // arm it. Deliberately not forwarded to `onEvent`: it is control data for the daemon, not a row
  // for the Slack toolbox. Last call wins — a turn that schedules and then stops must end stopped.
  let loopWakeup = null;
  // Skill usage telemetry (skills/usage.js): every tool_use on the stream passes through the
  // recorder, which writes one row per skill fired in this run — exact for Claude's Skill tool,
  // inferred for a read of a SKILL.md. Best-effort by construction; it never throws into the run.
  const skillUsage = createSkillUsageRecorder({
    channelSlug: entry.slug,
    conversationId: channelId,
    userId: untrustedPrincipal ? "" : authorId,
    engine,
    sessionId,
    runId: randomUUID(),
    origin,
  });
  let nativeCompacted = false;
  const scopedOnEvent = createScopedRunEventHandler((event) => {
    // Native background joins discard pre-launch narration. Its held secret prefix must not
    // survive to the accepted final delta or the terminal holdback flush.
    if (event?.kind === "answer_reset") deltaRedactor = undefined;
    if (nativeCompact && event?.kind === "compaction" && event.trigger === "manual") nativeCompacted = true;
    if (event?.kind === "loop_wakeup") {
      loopWakeup = redactSecretFields(event, outputSecrets);
      return undefined;
    }
    // The model called the permission tool itself, naming a tool: recorded under the SAME channel
    // and thread its capability carries, so the approval that call raises can be approved once
    // and is never remembered (gateway/direct-permission-requests.ts). Daemon control data.
    if (event?.kind === "permission_prompt_direct") {
      noteDirectPermissionRequest({ slug: entry.slug, threadKey, toolName: event.toolName });
      return undefined;
    }
    try {
      skillUsage.onEvent(event);
    } catch {
      /* telemetry must never affect the turn */
    }
    return onEvent?.(redactSecretFields(event, outputSecrets));
  }, { progressReport, clean });
  // The gateway's own statement about THIS turn, addressed to the reader rather than to the card:
  // a surface that streams its answer writes the message from the live stream, so a note the
  // orchestrator only prepends to the finished `content` is delivered to nobody. Emitted before
  // the engine that will answer is spawned (the note describes a decision already taken), so it
  // lands at the head of the answer; a surface with no stream ignores the event and renders the
  // same sentence from `content`.
  const announceAnswerNote = (text, { replace = false } = {}) => {
    try {
      onEvent?.({ kind: "answer_note", scope: "gateway", text: redactSecretValues(text, outputSecrets), ...(replace ? { replace: true } : {}) });
    } catch {
      /* a status callback must never block a run */
    }
  };

  // Composio exposes TWO independent identities: active author (`composio-user`) plus the agent's
  // own account (`composio-agent`, backed by the channel token only). Personal mode resolves the saved user and channel tokens; SDK mode
  // resolves stable user/channel identities into per-thread sessions. Stored personal-mode tokens
  // are never mutated when SDK mode is active. Clean mode injects none.
  const {
    userIdentity, composio, composioUserToken, composioToken, composioUserEndpoint, composioEndpoint, emailSecrets = [],
    makeToolboxUrl, makeToolboxKey, customMcps, composioIdentityPrefix,
  } = await resolveRunIntegrations({ meta, channelId, authorId, threadKey, workspaceId, clean, untrustedPrincipal });
  const authorIsAdmin = userIdentity.isAdmin || apiKeyPrincipal;
  outputSecrets.push(composioUserToken, composioToken, makeToolboxKey, ...customMcpTokens(customMcps), ...emailSecrets);
  // Engine homes are deliberately isolated. Resolve these once in the daemon and carry them into
  // the gateway MCP instead of letting its subprocess derive paths from the disposable HOME.
  const gatewayFsRoot = allowedFsRoot();
  const gatewayWorkspaceRoot = workspaceRoot();
  // Clean mode passes an EMPTY mcp config (with --strict below) so global servers are replaced by
  // nothing; otherwise build the per-run config (gateway + available token-backed integrations).
  const mcpRuntimeInput = {
    clean,
    composioUserEndpoint, composioEndpoint, composioUserToken, composioToken,
    makeToolboxUrl, makeToolboxKey, customMcps,
    channelId, slug: entry.slug, authorId, threadKey, admissionThreadKey, origin,
    // Signed into the capability only when it differs, so a background launch from this run
    // resolves THIS settings thread and no other (gateway-server.js, background.js).
    ...(settingsKey !== threadKey ? { settingsThreadKey: settingsKey } : {}),
    questionThreadKey, sudoSchedule: sudoSchedule || sudoQuestion,
    progressReport: progressReportEnabled,
    principalTrusted: !untrustedPrincipal,
    gatewayFsRoot, gatewayWorkspaceRoot,
    // A caller-chosen REDUCED gateway tool surface (gateway-server.js toolsets); blank is "full".
    // Signed into the capability, so a run can never widen it from its own environment.
    toolset,
  };
  // Minted LAZILY — after the run slot is admitted, never here. The gateway capability is a signed
  // grant with a six-hour TTL, and the queue ahead of this turn is unbounded: a turn parked behind
  // a long-running background job used to spawn on a claim that had already aged out, so its first
  // gateway MCP call failed as "expired" on a run that had not started yet. Minting at admission
  // starts the clock when the engine actually spawns — the same reason the token FILE below is
  // written post-admission. The fallback engine mints its own, at its own call time.
  let mcpConfigJson = "";
  let mcpConfigFingerprint = "";
  let gatewayCapability = "";
  let pluginMcpServers = [];
  let managedMcpServers = [];
  // The relay registrations this turn's capabilities took (primary and fallback; containers only):
  // the turn holds each until it settles, and releases it in the `finally` below. A cold engine's
  // bridges have hung up by then, so the grant goes with the run; a warm Claude process keeps it
  // alive through its own open relay connections for exactly as long as the process lives, and a
  // turn that only reused a warm process drops its unused grant here (src/mcp/remote-mcp-registry.js).
  const relayJtis = [];
  // A selected optional MCP the engine cannot admit safely (missing from the host config, needs a
  // host credential, stale transport) is DROPPED from the payload by the engine's resolver instead
  // of failing the run — an optional connector is never worth the turn, and refusing to relay the
  // credential is the property that actually matters. The drop is announced, not silent: it is
  // logged as an event for the admin and prefixed to the answer the author is already getting.
  let mcpDropNote = "";
  const reportRejectedMcps = async (rejected, forEngine) => {
    if (!Array.isArray(rejected) || !rejected.length) return "";
    await logEvent("run_mcp_dropped", {
      channel: channelId,
      slug: entry.slug,
      author: authorId,
      threadKey,
      origin,
      engine: forEngine,
      // Names and category reasons only — the resolvers never emit a path, a config value or a
      // definition, and this payload is readable in the admin observability view.
      dropped: rejected.map(({ name, reason }) => ({ name: String(name || ""), reason: String(reason || "") })),
    });
    const list = rejected.map(({ name, reason }) => `\`${String(name || "")}\` — ${String(reason || "unavailable")}`).join("; ");
    return `⚠️ _Skipped ${rejected.length === 1 ? "MCP connection" : "MCP connections"}: ${list}. The rest of this turn ran normally; an admin can fix the selection in the channel's Cloud MCP settings._\n\n`;
  };
  // Minted with the run's RESOLVED Auto/Admin posture (`meta` after the per-run override, the
  // author tier and the admin unattended tier), signed into the capability: the daemon's approval
  // path narrows the stored channel by it, so a run API `mode: "read"` on an Auto channel gets a
  // card for Write instead of an automatic yes (src/gateway/approval-posture.ts).
  const mintGatewayMcpRuntime = async () => {
    let rejectedMcps = [];
    let relayJti = "";
    ({ mcpConfigJson, mcpConfigFingerprint, gatewayCapability, relayJti = "", pluginServers: pluginMcpServers = [], managedServers: managedMcpServers = [], rejectedMcps = [] } = await buildEngineMcpRuntime({ ...mcpRuntimeInput, approvalPosture: approvalPostureFor(meta), pluginRuntime: grantArtifacts.pluginRuntime, engine, target, allowedMcps: meta[adapter.mcpMetaKey] || [] }));
    if (relayJti) relayJtis.push(relayJti);
    mcpDropNote = await reportRejectedMcps(rejectedMcps, engine);
    // A remote MCP the container dials itself (a selected catalog server with no credential) stays
    // reachable through the egress proxy even with the network switch off.
    if (isolatedRuntime) noteChannelMcpHosts(target, mcpConfigUrls(mcpConfigJson));
  };

  // Every granted definition is explicit in the per-run payload. Keep ambient MCPs disabled
  // even when the channel selects optional servers; Clean supplies an empty payload.
  const strictMcp = true;

  const dangerouslySkip = mayEscalate({ meta, isAdminAuthor: authorIsAdmin, untrustedPrincipal: rankUntrusted, origin, sudoSchedule });
  // Admin outranks auto: a non-escalated run whose STORED author is an admin in an adminMode
  // channel runs at the AUTO tier (writable work folder, auto-approved permission prompts)
  // instead of the read floor. This covers every daemon origin — background agents, their
  // continuations, schedules, recovery — which used to complete read-only in admin channels and
  // silently do nothing. Ordinary unattended work remains capped at auto; an explicitly approved
  // sudo task is the separately validated exception and already has dangerouslySkip above.
  const adminUnattended = adminUnattendedTier({ meta, isAdminAuthor: authorIsAdmin, untrustedPrincipal: rankUntrusted, dangerouslySkip });
  if (adminUnattended) meta = { ...meta, autoMode: true };
  // The bypass allowance rides per-spawn: only an escalated run gets the settings variant that
  // honors --dangerously-skip-permissions; the shared channel settings file always hard-disables
  // it, so a non-admin run (even in an adminMode channel) can never be escalated by the file.
  //
  // Home guard (CTR-30): while this channel's container mounts the operator home, the mount is
  // read-write for EVERY process in it, so a run that is not an admin author's — a member's turn,
  // a guest's, their background agents — is held to reading: Claude gets home-guard settings
  // (shell and file writes denied, not asked — see folders.js buildSettings), Codex its read-only
  // sandbox with no auto-approved escalation.
  const homeGuarded = homeGuardRequired({ target, dangerouslySkip, adminUnattended });
  const sharedRunSettingsFile = dangerouslySkip && adminSettingsFile ? adminSettingsFile : settingsFile;

  // The compatibility gate above DROPS a model of the other harness, which is right for a stored
  // value nobody is waiting on. A run API caller named this model for this one run: answering it
  // with a different model would look like success, so the job fails with the reason instead. The
  // API refuses the same thing at admission whenever the license is already known there; this is
  // the reused conversation, whose license is only known now.
  if (origin === "api_foreground") {
    const unserved = unservedModelReason(overrides?.model, engine);
    if (unserved) throw new Error(`${unserved} Name the license that serves it in \`harness\`, or omit \`model\`.`);
  }
  const timeoutMs = parseTimeoutMs(process.env.COMMAND_TIMEOUT);
  // How long a turn may stay SILENT in total before we treat it as wedged. COMMAND_TIMEOUT is now
  // only how often a quiet turn REPORTS itself (see engines/watchdog.js); this is the give-up
  // point. Defaults to 3 quiet windows.
  const maxSilenceMs = process.env.CG_MAX_SILENCE ? parseTimeoutMs(process.env.CG_MAX_SILENCE) : timeoutMs * DEFAULT_SILENCE_WINDOWS;
  // Non-bypass runs route permission prompts to our MCP tool, which surfaces Slack approval
  // buttons (Claude only; Codex has its own approval model). With dangerouslySkip there are no
  // prompts to route. Clean mode has no gateway MCP server, so the tool can't exist — non-allowlisted
  // tools are simply denied headless (only the lockdown's allow-list + admin bypass apply).
  const permissionPromptTool = dangerouslySkip || clean ? "" : "mcp__gateway__permission_prompt";
  // Compile intent into the selected engine's real confinement. Both Claude and Codex receive the
  // exact same normalized admin allowlist; each adapter must either enforce it inside the
  // container or fail closed before spawning.
  const adapter = requireAdapter(engine);
  assertUserSkillOverlaySupported(adapter, userSkills);
  const codexWritable = !homeGuarded && Boolean(meta.allowBash || meta.autoMode);
  const confinement = adapter.compileConfinement({ allowNetwork: Boolean(meta.allowNetwork), writable: codexWritable });
  const networkPolicy = confinement.network;
  if (!confinement.supported) {
    throw new Error(`${confinement.reason}. Turn network off or switch this thread to an engine that supports this policy.`);
  }
  const codexNetwork = networkPolicy.mode !== "off";
  const codexAutoApprove = !homeGuarded && Boolean(meta.autoMode);

  await logEvent("run_config", {
    channel: channelId,
    author: authorId,
    slug: entry.slug,
    threadKey,
    origin,
    engine,
    model,
    // WHERE it ran, and why that backend was chosen — the first question of any container
    // incident, and the only record of it once the turn is over.
    runtime: target.backend,
    runtimeReason: target.reason,
    // Only present when this turn's resume was preceded by a carry-over — the record that a
    // backend change did NOT cost the thread its engine history.
    ...(sessionCarried ? { sessionCarried } : {}),
    sessionEngine,
    isNewSession: isNew,
    clean,
    adminMode: Boolean(meta.adminMode),
    sudoThread,
    sudoSchedule,
    autoMode: Boolean(meta.autoMode),
    allowBash: Boolean(meta.allowBash),
    allowNetwork: Boolean(meta.allowNetwork),
    // Present only when this run was held read-only because the container mounts the operator home.
    ...(homeGuarded ? { homeGuard: true } : {}),
    networkPolicy: networkPolicy.mode,
    // Whether that mode was a real boundary for THIS turn: true when the egress proxy is the
    // container's only network; false for the legacy bridge mode, a raw-socket channel or a sudo
    // host turn — where the compiled mode is only what the engines are TOLD. Recorded next to the
    // mode so an operator reading `run_config` after an incident cannot mistake one for the other.
    networkEnforced: networkEnforcedFor(target),
    egress: egressLabel(target, isolatedRuntime),
    ...(egressRunEnv.unprotected.length ? { egressUnprotected: egressRunEnv.unprotected } : {}),
    ...(egressRunEnv.withheld.length ? { egressWithheld: egressRunEnv.withheld } : {}),
    dangerouslySkip,
    adminUnattended,
    codexWritable,
    codexNetwork,
    codexAutoApprove,
    composioMode: composio.mode,
    progressReport: progressReportEnabled,
    allowedMcpCount: clean ? 0 : (Array.isArray(meta.allowedMcps) ? meta.allowedMcps.length : 0),
    composioUser: composio.user.source,
    composio: composio.shared.source,
    makeToolbox: Boolean(makeToolboxUrl && makeToolboxKey),
    customMcps: Object.keys(customMcps),
  });

  // Tokens must never ride on argv — `ps` can read a process's args for its whole life (minutes,
  // for a warm session). The per-run MCP config (which embeds the author's tokens) is written to a
  // 0600 file and --mcp-config gets the PATH; the CLI reads it once at spawn, so deleting the
  // file when the run settles (the finally below) never affects a live process, warm or cold.
  //
  // It lives under the channel's own artifact dir — the one path both the daemon and THAT
  // channel's container can open — never the OS tmpdir or the gateway root: the daemon's tmpdir
  // and the gateway root are not mounted into any container, and a path shared between channels
  // would let one channel read a concurrent run's tokens. Codex gets its MCP config via -c
  // overrides and never uses this file. Written LAZILY below — after the run slot is acquired and
  // the cooldown reroute is decided — so a token file never sits on disk during a semaphore queue
  // wait or for a turn that ends up on Codex. runArtifactRoot(target) resolves the dir for every
  // target (the daemon-internal local runtime gets the gateway run-tmp dir).
  //
  // Materialized per EXECUTING engine, not once for the primary: a cross-engine failover runs a
  // different harness, with a different MCP transport and its own resolved payload, so it needs its
  // OWN file. Deriving one path from the primary engine meant a Codex→Claude failover (Codex is
  // argv-transport, so the path was "") spawned Claude with no --mcp-config at all — no gateway
  // control server, no Composio, no catalog MCPs. Every file this turn writes is tracked here so
  // the `finally` sweep removes them all.
  const mcpConfigFiles = [];
  const materializeMcpConfig = async (forEngine, json) => {
    if (!usesMcpConfigFile(forEngine)) return "";
    const root = runArtifactRoot(target);
    const file = path.join(root, `cg-mcp-${randomUUID()}.json`);
    // The container can write its artifact dir: an exclusive no-follow create (shared-files.ts).
    writeSharedFile(root, file, json, { mode: 0o600 });
    mcpConfigFiles.push(file);
    return file;
  };
  let mcpConfigFile = "";

  // Every Claude run gets a private settings copy because its explicit skill plugin lives under
  // the otherwise read-denied runtime root and needs one narrow read allowance.
  //
  // Provisioned for the whole FAILOVER ROUTE rather than just the primary engine, for the same
  // reason as the MCP config above: the fallback harness is chosen long after this point, and
  // Codex declares no settings file at all — so a Codex-primary turn that fell over to Claude used
  // to spawn with no --settings, losing the channel lockdown and the plugin read allowance. The
  // file is content-addressed and shared, so provisioning one this turn never uses costs nothing.
  const needsClaudeSettings = [engine, ...fallbackTargets(engine).filter(id => isEngineEnabled(id) && isChannelEngineApproved(channelMeta, id))]
    .some((id) => engineSupports(id, "settingsFile"));
  const grantArtifacts = await createRunGrantArtifacts({
    slug: entry.slug,
    meta,
    userSkills,
    sharedSkills: clean ? [] : runGrants.shared.skills,
    // Gateway-generated operating skills remain part of every Slack turn, including clean mode;
    // clean only removes org/channel/user/library grants and MCPs. The artifact copier imports
    // fixed gateway-usage/channel-memory names from this directory, never arbitrary project skills.
    workspaceSkillsDir: path.join(cwd, ".claude", "skills"),
    // Channel-owned custom agents. `--setting-sources ""` hides `.claude/agents` from the CLI, so
    // the plugin is the only delivery path that keeps them working (see materializePlugin).
    workspaceAgentsDir: path.join(cwd, ".claude", "agents"),
    needsClaudeSettings,
    // This run's custom MCP connections must be on the Claude lockdown's server allowlist, or the
    // CLI drops them before connecting (src/gateway/custom-mcps.js). Per run: the personal ones
    // belong to this author only. Every custom server uses a relay bridge matched by name,
    // including host turns; query credentials must never reach a settings artifact.
    customMcpServers: Object.keys(customMcps).map((name) => ({ name })),
    allowBypass: dangerouslySkip,
    homeGuard: homeGuarded,
    // Decides both WHERE the artifacts land and WHICH of them exist: an isolated runtime gets no
    // host plumbing of any kind — everything lands under the channel's mounted artifact dir.
    target,
  });
  // The channel folder's shared file is NOT guarded, so a guarded run may never fall back to it.
  if (homeGuarded && needsClaudeSettings && !grantArtifacts.settingsFile) throw new Error("this channel mounts the operator home but no home-guard settings were generated; refusing to run a non-admin turn unguarded");
  const runSettingsFile = grantArtifacts.settingsFile || sharedRunSettingsFile;
  const skillWarning = grantArtifacts.missingSkills.length
    ? `⚠️ Some granted skills could not be loaded: ${grantArtifacts.missingSkills.map((name) => grantArtifacts.invalidSkillFolders.includes(name) ? `${name} (skill folder has no regular SKILL.md)` : name).join(", ")}. Continuing with the available skills.\n\n`
    : "";
  // A stored personal grant naming someone else's personal skill is skipped, not fatal
  // (access-grants.js); the person is told which one so an admin can clean it up.
  const skippedGrantWarning = clean ? "" : skippedSkillGrantsWarning(runGrants.skippedSkills);
  if (runGrants.skippedSkills.length) console.warn(`[gateway] skipped personal skill grants for ${authorId || "(no author)"}: ${runGrants.skippedSkills.map((entry) => `${entry.name} (${entry.tier})`).join(", ")}`);
  // `let`: bringRuntimeUp appends what it had to do about a full container (process-limit.js).
  let runWarning = retiredModelNote + licenseWarning + skippedGrantWarning + skillWarning;
  const grantFingerprint = JSON.stringify({
    allowedMcps: clean ? [] : runGrants.effective.allowedMcps,
    userSkills,
  });

  // Recall at session start (Hermes' frozen-snapshot pattern): a FRESH session — first turn of a
  // thread, a heal, a cross-engine fallback — gets the channel's memory index in front of its
  // first message; a resumed session already carries it in its history. Empty when memory is off
  // for this run (clean mode included) or the channel has saved nothing yet.
  const memoryPrefix = await memorySnapshotPrefix(cwd, meta);
  // Engine-neutral early identity notification: self-minting runners may know their native
  // session before completing a turn. saveSession writes synchronously before its promise
  // returns and retains the same /clear-generation guard as the successful-result path.
  const sessionResolved = (key, owner) => (id) => {
    void saveSession(entry.slug, key, id, owner, sessionGen, runtimeStampFor(owner))
      .then(() => { if (forkSourceSessionId) onForkSessionResolved?.(id); })
      .catch((error) => console.warn(`[gateway] could not persist announced session: ${error.message}`));
  };
  // A task can wait for a run slot or retry on another engine after its initial admission.
  // Revocation during that wait must win before a cached host target starts a new process.
  const assertScheduledSudoAuthority = async () => {
    if (sudoSchedule && !(await authorizedSudoSchedule({ id: sudoScheduleId, channelId, authorId, origin, untrustedPrincipal }))) {
      throw new Error("Sudo task authorization was revoked before the engine could start.");
    }
    if (sudoQuestion && !(await isAdmin(authorId))) throw new Error("Sudo task authorization was revoked before the engine could start.");
  };
  const linkedGuidePrefix = await linkedWorkspaceGuidePreamble(meta, target);
  // SDK-mode Composio: one grant file per turn for container scripts (src/mcp/composio-exec.js),
  // written at the first engine attempt (post-admission, like the MCP config) and swept below.
  let composioScript = null;
  const composioScriptPrefix = async () => {
    if (!composioScript) {
      composioScript = await writeComposioExecGrant({
        target, artifactRoot: runArtifactRoot(target), cwd,
        channelId, slug: entry.slug, authorId, threadKey, origin, engine,
        principalTrusted: !untrustedPrincipal, composioUserEndpoint, composioEndpoint,
      }).catch((error) => {
        console.warn(`[gateway] Composio script grant unavailable: ${error.message}`);
        return null;
      }) || { prefix: "", file: "" };
      if (composioScript.file) mcpConfigFiles.push(composioScript.file);
    }
    return composioScript.prefix;
  };
  const runOnce = async (sid, fresh, promptOverride = null, modelOverride = model) => {
    const effort = effortForModel(modelOverride);
    assertRuntimeCanStart();
    await assertScheduledSudoAuthority();
    assertChannelEngineApproved((await getChannelMeta(entry.slug)) ?? channelMeta, engine);
    // The runtime facts belong to THIS attempt, including a model retry or session heal. Keep
    // them per-prompt even in clean mode: they expose no memory, optional skills or connectors.
    const prompt = nativeCompact ? turnText : (fresh && !forkSourceSessionId ? memoryPrefix : "") + composioIdentityPrefix + (clean ? "" : await composioScriptPrefix()) + channelCredentialsPrefix + linkedGuidePrefix
      + threadLoopPreamble(channelId, threadKey)
      + runtimeIdentityPreamble({ engine, model: modelOverride, effort, fresh })
      + runtimeAccessPreamble(target, { clean, allowNetwork: Boolean(meta.allowNetwork), dangerouslySkip })
      + perplexityResearchPreamble(target, { clean })
      + codeChannelPreamble(meta)
      + (promptOverride ?? turnText);
    if (nativeCompact && (fresh || await getSession(entry.slug, threadKey) !== sid || !isEngineEnabled(engine))) {
      throw new Error("The existing session is no longer available to compact. Send a normal message first, then use /compact.");
    }
    await assertChannelBudget(channelId, entry.slug);
    engineStarted = true;
    // A death the container's process limit caused says so (process-limit.js): from outside, a
    // thread that could not be started is only "crashed after aborting itself".
    nativeCompacted = false;
    let attemptResult = await adapter.run(validateRunContext({
      principal: { kind: untrustedPrincipal ? "daemon" : PRINCIPAL_KIND_BY_ORIGIN[origin] || "daemon", id: authorId },
      origin, cwd, prompt, session: { id: sid, fresh }, policy: confinement,
      // WHERE the runner spawns: it calls target.runtime.spawn/probe/signal instead of
      // child_process + kill(pid), and reads that runtime's credential/artifact facts beside it.
      // Mirrored into the runtime bag below so an adapter can read either shape.
      target, claudeOauthToken, artifactDir: target.artifactDir,
      runtime: {
        target, claudeOauthToken, claudeTokenFingerprint: claudeTokenFp, artifactDir: target.artifactDir,
        preferCold: preferCold || Boolean(forkSourceSessionId), keepAliveMs: keepAliveMs(), poolKey: `${entry.slug}::${threadKey}`,
        mcpConfigFile, mcpConfigJson, mcpConfigFingerprint, strictMcp, dangerouslySkip, settingsFile: runSettingsFile,
        model: modelOverride, effort, permissionPromptTool, timeoutMs, maxSilenceMs, signal, onDelta: scopedOnDelta, onEvent: scopedOnEvent,
        onSessionResolved: sessionResolved(threadKey, engine),
        forkSourceSessionId: fresh ? forkSourceSessionId : "",
        channelEnv, channelEnvFingerprint: channelEnvFp, browserNamespace,
        writable: codexWritable, autoApprove: codexAutoApprove, clean,
        composioUserEndpoint, composioEndpoint, composioUserToken, composioToken,
        makeToolboxUrl, makeToolboxKey, customMcps, gatewayCapability, gatewayFsRoot, gatewayWorkspaceRoot, progressReport: progressReportEnabled,
        allowedMcps: clean ? [] : (meta[adapter.mcpMetaKey] || []),
        claudePluginDirs: grantArtifacts.claudePluginDirs,
        claudePluginEphemeral: grantArtifacts.claudePluginEphemeral,
        instructionFile: path.join(cwd, requireAdapter(engine).instructionFile),
        claudeHome: grantArtifacts.claudeHome,
        claudeConfigDir: grantArtifacts.claudeConfigDir,
        codexStateDir: grantArtifacts.codexStateDir,
        personalSkillCatalog: grantArtifacts.personalSkillCatalog,
        pluginRuntime: grantArtifacts.pluginRuntime,
        pluginMcpServers, managedMcpServers,
        grantFingerprint,
        attachments,
      },
    })).catch(async (error) => { throw await annotateProcessLimit(error, target); });
    if (nativeCompact && nativeCompacted && !attemptResult.engineError && attemptResult.completed !== false && !attemptResult.content?.trim()) {
      // Only the native boundary proves compaction; a blank successful result alone does not.
      const content = "Conversation compacted.";
      scopedOnDelta?.(content);
      attemptResult = { ...attemptResult, content };
    }
    // `answerContent` is the engine's own answer, kept apart from the gateway notes later prefixed
    // to `content` (license/model/retry/failover warnings), so a conditional schedule matches its
    // prefix on what the model said, not on a note in front of it.
    return { ...attemptResult, effort, answerContent: attemptResult.content };
  };

  // The global run slot and the container lease this turn holds (acquired below, released in the
  // finally). Declared here because the retry pause hands both back for its length.
  let releaseRunSlot = null;
  let runtimeLease = null;
  let unregisterSkillSwap = null;
  let releaseEgressLive = null;
  // A retry pause is idle time: nothing is spawned, nothing streams. Give the slot and the lease
  // back for its length so other channels' turns are not queued behind a sleeping one, then queue
  // again like a new arrival (reported as run_queued, cancellable). The container may have been
  // idle-stopped or evicted while unleased, and spawn() does not self-heal, so ensureUp runs again
  // on the way back (a no-op while it is up; a ~0.2 s announced restart otherwise).
  const parkForRetry = () => {
    try { runtimeLease?.release(); } catch { /* never mask the retry */ }
    runtimeLease = null;
    const release = releaseRunSlot;
    releaseRunSlot = null;
    release?.();
  };
  const resumeFromRetry = async () => {
    releaseRunSlot = await acquireRunSlotWithStatus({ signal, onEvent, origin });
    if (signal?.aborted) throw Object.assign(new Error("Run aborted while queued"), { name: "AbortError" });
    assertRuntimeCanStart();
    runtimeLease = target.runtime.acquireLease(target, { kind: "run", id: newRunId("run") });
    await bringRuntimeUp();
  };

  // Decode the provider document before exact-value redaction. Bound the safe sentence only at
  // the output boundary so a character limit cannot split a JSON field or a protected value.
  const providerFailureSummary = (message) => redactSecretValues(plainFailureText(message, Number.MAX_SAFE_INTEGER), outputSecrets);

  // Run one attempt, and retry it in place on a transient, replay-safe provider failure — up to
  // transientRetryAttempts() more times, transientRetryDelayMs() apart, never past a cancel. The
  // result carries `transientRetries` when it took more than one attempt; an error that exhausted
  // the budget says so in its message, so the thread never sees a bare provider line that looks
  // unretried. `beforeRetry(n)` runs right before attempt n+1 — the hook a fresh session needs to
  // change its id (see remintFreshSession below).
  const withTransientRetry = async (engineName, attempt, { beforeRetry = null } = {}) => {
    const maxAttempts = transientRetryAttempts();
    const delayMs = transientRetryDelayMs();
    const delayLabel = delayMs >= 1000 ? `${Math.round(delayMs / 1000)}s` : `${delayMs}ms`;
    let retries = 0;
    for (;;) {
      try {
        const out = await attempt();
        return retries && out && typeof out === "object" ? { ...out, transientRetries: retries } : out;
      } catch (err) {
        if (nativeCompact || err.code === "channel_spending_limit") throw err;
        const kind = transientProviderFailure(err, engineName);
        if (!kind || retries >= maxAttempts || signal?.aborted) {
          if (retries) {
            err.details = { ...(err.details || {}), transientRetries: retries };
            // Only the failure that exhausted the budget was "retried": a different failure after
            // a transient one (a limit, a lost session) was not, and its line must not claim so.
            if (kind) err.message = `${err.message} — retried ${retries}× (${delayLabel} apart) before giving up`;
          }
          throw err;
        }
        retries += 1;
        const diagnostic = providerFailureSummary(err.message);
        console.warn(`[gateway] transient ${engineName} ${kind} failure in ${entry.slug} (${diagnostic.slice(0, 200)}) — retry ${retries}/${maxAttempts} in ${delayLabel}`);
        await logEvent("run_transient_retry", {
          channel: channelId, author: authorId, slug: entry.slug, threadKey, origin,
          engine: engineName, kind, attempt: retries, maxAttempts, delayMs,
          error: diagnostic.slice(0, 300),
        });
        // The pause is a waiting state, so it announces itself on the status line (same rule as the
        // queue and warm-up notices: silence that looks like death is the bug this prevents).
        try {
          onEvent?.({ kind: "notice", scope: "gateway", text: `${engineLabel(engineName)} hit a temporary provider error — retrying in ${delayLabel} (${retries}/${maxAttempts})` });
        } catch { /* a status callback must never block a run */ }
        const yielded = delayMs > 0 && Boolean(releaseRunSlot);
        if (yielded) parkForRetry();
        await sleepUnlessAborted(delayMs, signal);
        if (signal?.aborted) throw err;
        if (yielded) await resumeFromRetry(); // re-queued: run_queued if it waits; a cancel while queued aborts
        await beforeRetry?.(retries);
      }
    }
  };
  // The one-line notice a reply carries when the provider needed more than one attempt. An EMPTY
  // result stays empty: the caller's empty-result path must still see it as one, not as a reply
  // consisting of this notice.
  const transientRetryNote = (engineName, out) => (out?.transientRetries && !isEmptyResult(out)
    ? { ...out, content: `⚠️ _${engineLabel(engineName)} hit a temporary provider error — retried ${out.transientRetries}× before answering._\n\n${out.content || ""}` }
    : out);

  // A session heal (resume failed / resumed empty → fresh session) re-runs the SAME message, but
  // the fresh session has none of the thread's context: at the Slack layer the thread transcript
  // is only injected the very FIRST time the bot enters a thread, so a healed retry of "check
  // again" would run context-blind. Mirror the Codex-fallback pattern: prepend the lazily-fetched
  // thread transcript (when the caller provided a fetcher) plus a session-was-lost note, so the
  // healed session continues the conversation instead of starting amnesiac.
  const healedPrompt = async () => {
    if (!getFallbackContext) return null;
    const ctx = await getFallbackContext().catch(() => "");
    return buildHealedPrompt(ctx, turnText);
  };

  const baseMeta = {
    slug: entry.slug,
    cwd,
    model, // configured cascade: thread → channel/DM → gateway default ("" = engine default)
    // WHERE the turn ran, for the reply footer and any delivery surface that renders a result
    // without access to the target. A plain record on purpose: results cross the unattended
    // delivery boundary (slack/deliver.js) and must stay serializable.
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

  // Cross-engine failover for when the engine driving this turn is rate-limited or can't
  // authenticate: it can't resume the failed engine's session, but its OWN thread is durable — the
  // fallback thread id is initially kept under a suffixed session key while this turn runs;
  // after a successful answer it replaces the main thread session. Fallback engine
  // unavailable → caller handles the thrown error.
  // Direction-agnostic: `engine` is whatever actually drives this turn, and the target is the first
  // ENABLED engine in its failover route — an admin who turned a harness off must not have it
  // resurrected as someone else's fallback.
  // …but a runtime the user PINNED is never quietly traded away. Picking a harness/model for a
  // thread (the /model wizard's "just this thread" scope, a `claude`/`codex` directive, or a
  // per-run API override) is a specific ask; answering it on the other harness — with a different
  // model, different tools, no memory of the pinned session — is not a smaller version of that
  // ask, it is a different one. Such a thread gets the real error plus the manual switch hint
  // instead. A CHANNEL or gateway default is not a pin: those are defaults, and failover is the
  // whole point of having them.
  // Only a model that actually applies to this engine counts — a stale override left behind for
  // the other harness never reaches the CLI, so it must not silently disable failover either.
  const modelPinnedByUser = [threadModel, overrides?.model].some((m) => m && modelBelongsToEngine(m, engine));
  const runtimePinned = nativeCompact || enginePinnedByUser || modelPinnedByUser;
  // Two kinds of "somewhere else to answer", tried in this order:
  //   1. the OTHER LICENSES of this selection (license-pool.js) — same harness, chosen by the same
  //      person who chose this license, so moving between them is automatic and applies to a
  //      pinned thread too. A license that cannot serve a model somebody picked is not a candidate;
  //   2. the other HARNESS (cross-engine failover) — only for an unpinned turn, and only when the
  //      gateway setting allows it.
  const pickedModel = [threadModel, overrides?.model, meta.model].find((m) => m && modelBelongsToEngine(m, engine)) || "";
  const poolEngines = nativeCompact ? [] : licensePoolCandidates({ engine, pool: harnessOf(engine) === selectionHarness ? licensePool : "", meta: channelMeta, model: pickedModel });
  // The other harness, license by license: its own default sign-in first, then every other license
  // of it this conversation may use, in registry order (the runner tries limited ones last).
  const crossEngines = getEngineFallback() && !runtimePinned
    ? [...new Set(fallbackTargets(engine).flatMap((id) => {
      const usable = selectableLicenses(harnessOf(id), channelMeta);
      return usable.includes(id) ? [id, ...usable] : usable;
    }))].filter((id) => !sameHarness(id, engine))
    : [];
  const crossEngine = crossEngines[0] || "";
  // `fallbackPolicy` is the caller's word on WHO decides a switch of HARNESS: "auto" (or nothing —
  // every unattended origin) switches here; "ask" (a watched Slack thread, Settings →
  // engineFallbackMode) throws the replay-safe failure back with `details.askFallback` so the
  // thread gets a card with buttons and nothing runs until someone clicks. Licenses of the
  // selection are never asked about: with a pool, the card appears only once every license of it
  // has failed. `canAsk` — a person is watching, so a failure nothing could answer may also be
  // handed back as a choice.
  const askEngine = crossEngine && fallbackPolicy === "ask" ? crossEngine : "";
  const fallbackQueue = [...poolEngines, ...(crossEngine && !askEngine ? crossEngines : [])];
  const fallbackEngine = fallbackQueue[0] || askEngine;
  const askFallback = Boolean(askEngine) && !poolEngines.length;
  const canAsk = Boolean(crossEngine) && (fallbackPolicy === "ask" || fallbackPolicy === "auto");
  const fallbackOn = fallbackQueue.length > 0;
  // The runtime target an engine other than the turn's own runs in: the SAME machine boundary,
  // with the credential facts re-pointed at that engine — which login its container run is relayed
  // (`meta.engine`, `codexHarness`) and which directory holds its sessions. Without this a move
  // from one Codex license to another would run in the first license's directory, as its login.
  const targetForEngine = (candidate) => candidate === target.meta?.engine ? target : engineRuntimeTarget(target, candidate);
  const coolingDown = (id) => (engineLimitedUntil.get(`${id}::${entry.slug}`) || 0) > Date.now() || (engineAuthFailedUntil.get(id) || 0) > Date.now();
  const labelList = (labels) => labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0] || "";
  // Walk the queue until something answers. `noteFor(label)` is the sentence the answer leads
  // with. A candidate hands the turn on only when it provably did nothing — it never spawned, or
  // its runner classified the failure replay-safe; anything else ends the walk, exactly as a
  // failed single fallback always has. The thrown error is the LAST candidate's, carrying
  // `fallbackTried` (every candidate that was tried, in order) for the caller's one sentence.
  // A takeover that failed ends the whole turn only when it cannot be repeated: the channel's
  // spending limit, or a turn that stopped part-way through real work. A license that was refused
  // before any tool ran (its own usage limit, a rejected sign-in) reports an incomplete turn too,
  // but a replay-safe one — nothing happened, so the next license may try.
  const fallbackEndsTurn = (error) => error?.code === "channel_spending_limit"
    || Boolean(error?.details?.incompleteTurn && error.details.replaySafe !== true);
  const runFallbackEngine = async (noteFor, failureContext = "a usage/spend limit", queue = fallbackQueue) => {
    // A license known to be limited right now is tried last, not re-probed first.
    const order = [...queue.filter((id) => !coolingDown(id)), ...queue.filter(coolingDown)];
    const tried = [];
    for (const candidate of order) {
      const attempt = { spawned: false };
      const note = tried.length
        ? `⚠️ _${labelList([engineLabel(engine), ...tried.map((t) => t.label)])} could not answer — using ${engineLabel(candidate)}._\n\n`
        : noteFor(engineLabel(candidate));
      try {
        return await runFallbackOn(candidate, note, failureContext, attempt);
      } catch (error) {
        if (fallbackEndsTurn(error)) throw error;
        const diagnostic = providerFailureSummary(error?.message || error);
        tried.push({ engine: candidate, label: engineLabel(candidate), message: diagnostic });
        const kind = replaySafeFallbackKind(error, candidate);
        if (kind === "authentication") await rememberAuthFailure(candidate);
        else if (kind === "usage_limit") engineLimitedUntil.set(`${candidate}::${entry.slug}`, Date.now() + LIMIT_COOLDOWN_MS);
        const untouched = !attempt.spawned || error?.details?.replaySafe === true || error?.details?.runtimeCredential === true;
        if (!untouched || candidate === order.at(-1)) throw Object.assign(error, { fallbackTried: tried });
        console.warn(`[gateway] ${candidate} could not take over in ${entry.slug} (${diagnostic.slice(0, 300)}) — trying the next one`);
      }
    }
    throw new Error("no fallback engine is available");
  };
  const runFallbackOn = async (fallbackEngine, note, failureContext, attempt) => {
    // Shadows the turn's own target for the rest of this function: everything below spawns, probes
    // and mints for the FALLBACK engine, so it must read that engine's view of the runtime.
    const target = targetForEngine(fallbackEngine);
    // A license of the same harness continues the turn's own picks: the model and effort somebody
    // chose stay (the queue only holds licenses that can serve a picked model). Another harness
    // cannot, so it runs on its own defaults.
    const sameHarnessMove = sameHarness(engine, fallbackEngine);
    assertChannelEngineApproved((await getChannelMeta(entry.slug)) ?? channelMeta, fallbackEngine);
    const fallbackAdapter = requireAdapter(fallbackEngine);
    // Same fail-closed check the primary engine gets: an isolated runtime that cannot authenticate
    // the fallback harness either must say so, not spawn a CLI that will die on its first call.
    assertRuntimeCredentials(target, fallbackEngine);
    // Remint for the engine that will actually execute. The gateway MCP uses this signed engine
    // claim to choose allowedCodexMcps vs allowedMcps for mutations; reusing the failed engine's
    // token would cross that authority boundary even though a different runner executes.
    const fallbackMcpRuntime = await buildEngineMcpRuntime({ ...mcpRuntimeInput, approvalPosture: approvalPostureFor(meta), pluginRuntime: grantArtifacts.pluginRuntime, engine: fallbackEngine, target, allowedMcps: meta[fallbackAdapter.mcpMetaKey] || [] });
    if (fallbackMcpRuntime.relayJti) relayJtis.push(fallbackMcpRuntime.relayJti);
    // The fallback resolves the OTHER engine's own selections, so it reports its own drops. The
    // primary engine's note is not carried over: this answer came from the fallback.
    const fbMcpDropNote = await reportRejectedMcps(fallbackMcpRuntime.rejectedMcps, fallbackEngine);
    if (isolatedRuntime) noteChannelMcpHosts(target, mcpConfigUrls(fallbackMcpRuntime.mcpConfigJson));
    const fbKey = `${threadKey}::${fallbackEngine}-fallback`;
    const prior = await getSession(entry.slug, fbKey);
    // A FRESH fallback session can't resume the failed engine's conversation, so without help it
    // starts blind. Inject the Slack thread transcript (lazily fetched by the caller) so it can read
    // the thread and continue the SAME conversation. Skipped when a prior fallback session already
    // exists (the fallback kept the context across turns) or no fetcher was provided.
    let fbPrompt = turnText;
    if (!prior && getFallbackContext) {
      const ctx = await getFallbackContext().catch(() => "");
      if (ctx) {
        fbPrompt =
          ctx +
          `[The previous engine (${engineLabel(engine)}) could not finish this turn — ${failureContext}. ` +
          "You are continuing the SAME conversation shown above; use it as full context, then handle " +
          "the latest request below.]\n\n" +
          turnText;
      }
    }
    // This turn runs on the FALLBACK engine. Another license of the same harness keeps the turn's
    // model and effort when it can serve them. Another harness cannot use the resolved `model`
    // (picked for the engine that just failed) — it gets the channel's own override only if that
    // belongs to its model family (a Claude model would be rejected by `codex -m`, and vice versa),
    // else its gateway default.
    // A default the license no longer lists (its model list was edited) is no default at all.
    const fallbackGatewayDefaultModel = [getDefaultModel(fallbackEngine)].find((m) => m && modelBelongsToEngine(m, fallbackEngine)) || "";
    // "The turn's model" is one somebody picked, or — when the license has no default of its own —
    // the default the turn was already running on.
    const keepsTurnModel = sameHarnessMove && Boolean(model) && modelBelongsToEngine(model, fallbackEngine)
      && (Boolean(pickedModel) || !fallbackGatewayDefaultModel);
    let fallbackModel = keepsTurnModel ? model
      : meta.model && modelBelongsToEngine(meta.model, fallbackEngine) ? meta.model : fallbackGatewayDefaultModel;
    let fallbackModelNote = "";
    const fallbackDefaultEffort = (keepsTurnModel && effortForModel(model)) || getDefaultEffort(fallbackEngine);
    try { onRuntimeResolved?.({ engine: fallbackEngine, model: fallbackModel, effort: (fallbackDefaultEffort && effortBelongsToModel(fallbackDefaultEffort, fallbackEngine, fallbackModel) ? fallbackDefaultEffort : fallbackEffortFor(fallbackEngine, fallbackModel)), ...runtimeSignal }); } catch { /* non-fatal */ }
    const fallbackConfinement = fallbackAdapter.compileConfinement({ allowNetwork: Boolean(meta.allowNetwork), writable: codexWritable });
    if (!fallbackConfinement.supported) throw new Error(`${fallbackConfinement.reason}. ${fallbackAdapter.label} fallback was refused.`);
    // Failing over TO Claude needs Claude's credential, which the primary turn never resolved when
    // the primary engine was the other harness. Same memoized resolver, same container fail-closed.
    const fallbackRelay = await claudeCredentialFor(fallbackEngine);
    const fallbackClaudeToken = fallbackEngine === "claude" ? fallbackRelay?.token || "" : claudeOauthToken;
    const fallbackClaudeTokenFp = fallbackEngine === "claude" ? claudeTokenFingerprint(fallbackRelay) : claudeTokenFp;
    // The fallback harness gets its OWN config file, from the payload reminted for it above. Same
    // lazy placement as the primary's: past every fail-closed check, immediately before the spawn,
    // so a token file never lands on disk for a fallback that was refused. A file-transport engine
    // (Claude, Qwen) reads it via --mcp-config; an argv-transport one (Codex) returns "" and builds
    // its servers from the runtime bag instead.
    const fallbackMcpConfigFile = await materializeMcpConfig(fallbackEngine, fallbackMcpRuntime.mcpConfigJson);
    // Say so in the answer the reader keeps. This was the gap users saw: a failover turn streamed
    // Claude's words under nothing at all, because the note lived only on the finished `content`,
    // and a streamed answer is written from the stream. Announced here — after every check that
    // could still refuse the fallback — so it never promises an engine that then does not run.
    if (note) announceAnswerNote(note);
    if (fbMcpDropNote) announceAnswerNote(fbMcpDropNote);
    const exec = async (fbSid, fbFresh, modelOverride = fallbackModel) => {
      const effort = (fallbackDefaultEffort && effortBelongsToModel(fallbackDefaultEffort, fallbackEngine, modelOverride) ? fallbackDefaultEffort : fallbackEffortFor(fallbackEngine, modelOverride));
      assertRuntimeCanStart();
      await assertScheduledSudoAuthority();
      assertChannelEngineApproved((await getChannelMeta(entry.slug)) ?? channelMeta, fallbackEngine);
      await assertChannelBudget(channelId, entry.slug);
      engineStarted = true;
      attempt.spawned = true;
      const attemptResult = await fallbackAdapter.run(validateRunContext({
        principal: { kind: untrustedPrincipal ? "daemon" : PRINCIPAL_KIND_BY_ORIGIN[origin] || "daemon", id: authorId }, origin, cwd,
        prompt: (fbFresh ? memoryPrefix : "") + composioIdentityPrefix + (clean ? "" : await composioScriptPrefix()) + channelCredentialsPrefix + linkedGuidePrefix
          + threadLoopPreamble(channelId, threadKey)
          + runtimeIdentityPreamble({ engine: fallbackEngine, model: modelOverride, effort, fresh: fbFresh })
          + runtimeAccessPreamble(target, { clean, allowNetwork: Boolean(meta.allowNetwork), dangerouslySkip }) + perplexityResearchPreamble(target, { clean }) + codeChannelPreamble(meta) + fbPrompt,
        session: { id: fbSid, fresh: fbFresh }, policy: fallbackConfinement,
        // The SAME machine boundary: failing over changes which CLI or which license runs, not
        // what the channel runs behind (targetForEngine re-points only the credential facts).
        target, claudeOauthToken: fallbackClaudeToken, artifactDir: target.artifactDir,
        runtime: { target, claudeOauthToken: fallbackClaudeToken, claudeTokenFingerprint: fallbackClaudeTokenFp, artifactDir: target.artifactDir,
          preferCold: true, keepAliveMs: 0, poolKey: `${entry.slug}::${fbKey}`, dangerouslySkip,
          // The same spawn contract the primary engine gets (see the primary runtime bag above).
          // Omitting these left the fallback harness with no MCP payload, no channel lockdown and
          // no approval route — it answered tool-less and silently denied everything it asked for.
          mcpConfigFile: fallbackMcpConfigFile, mcpConfigJson: fallbackMcpRuntime.mcpConfigJson,
          mcpConfigFingerprint: fallbackMcpRuntime.mcpConfigFingerprint, strictMcp,
          settingsFile: runSettingsFile, permissionPromptTool,
          writable: codexWritable, autoApprove: codexAutoApprove, clean, composioUserEndpoint, composioEndpoint,
          composioUserToken, composioToken, makeToolboxUrl, makeToolboxKey, customMcps,
          gatewayCapability: fallbackMcpRuntime.gatewayCapability, gatewayFsRoot, gatewayWorkspaceRoot, progressReport: progressReportEnabled, model: modelOverride, effort,
          attachments, signal, timeoutMs, maxSilenceMs, onDelta: scopedOnDelta, onEvent: scopedOnEvent,
          onSessionResolved: sessionResolved(fbKey, fallbackEngine),
          channelEnv, channelEnvFingerprint: channelEnvFp, browserNamespace,
          allowedMcps: clean ? [] : (meta[fallbackAdapter.mcpMetaKey] || []),
          claudePluginDirs: grantArtifacts.claudePluginDirs,
          claudePluginEphemeral: grantArtifacts.claudePluginEphemeral,
          instructionFile: path.join(cwd, fallbackAdapter.instructionFile),
          claudeHome: grantArtifacts.claudeHome,
          claudeConfigDir: grantArtifacts.claudeConfigDir,
          codexStateDir: grantArtifacts.codexStateDir,
          personalSkillCatalog: grantArtifacts.personalSkillCatalog,
          pluginRuntime: grantArtifacts.pluginRuntime,
          pluginMcpServers: fallbackMcpRuntime.pluginServers || [],
          managedMcpServers: fallbackMcpRuntime.managedServers || [],
          grantFingerprint },
      })).catch(async (error) => { throw await annotateProcessLimit(error, target); });
      return { ...attemptResult, effort, answerContent: attemptResult.content };
    };
    const execWithSessionHeal = async (modelOverride) => {
      try {
        return await withTransientRetry(fallbackEngine, () => exec(prior || "", !prior, modelOverride));
      } catch (error) {
        if (!prior || !isSessionNotFound(error)) throw error;
        return withTransientRetry(fallbackEngine, () => exec("", true, modelOverride)); // stored fallback thread expired — start fresh once
      }
    };
    let cx;
    try {
      cx = await execWithSessionHeal(fallbackModel);
    } catch (err) {
      const defaultModel = sameHarnessMove && modelPinnedByUser ? "" : replaySafeGatewayDefaultModel(err, {
        engine: fallbackEngine,
        model: fallbackModel,
        defaultModel: fallbackGatewayDefaultModel,
      });
      if (!defaultModel) throw err;
      const rejectedModel = fallbackModel;
      console.warn(`[gateway] ${fallbackEngine} fallback rejected model ${rejectedModel} before execution in ${entry.slug} — retrying with gateway default ${defaultModel}`);
      await logEvent("run_model_fallback", {
        channel: channelId,
        author: authorId,
        slug: entry.slug,
        threadKey,
        origin,
        engine: fallbackEngine,
        fromModel: rejectedModel,
        toModel: defaultModel,
        crossEngineFallback: true,
      });
      try { onRuntimeResolved?.({ engine: fallbackEngine, model: defaultModel, effort: (fallbackDefaultEffort && effortBelongsToModel(fallbackDefaultEffort, fallbackEngine, defaultModel) ? fallbackDefaultEffort : fallbackEffortFor(fallbackEngine, defaultModel)), ...runtimeSignal }); } catch { /* non-fatal */ }
      // Told to the delivery layer BEFORE the retry spawns, because a Slack answer is written from
      // the live stream: a note added to the finished `content` below never reaches the message a
      // streamed turn produced. Nothing has streamed yet (the rejection landed before generation),
      // so it lands as the head of the answer. `content` keeps it too — for every surface that
      // has no stream to write into.
      announceAnswerNote(gatewayDefaultModelNote(rejectedModel, defaultModel));
      try {
        cx = await execWithSessionHeal(defaultModel);
        fallbackModel = defaultModel;
        fallbackModelNote = gatewayDefaultModelNote(rejectedModel, defaultModel);
      } catch (defaultModelError) {
        if (defaultModelError?.code === "channel_spending_limit" || (defaultModelError?.details?.incompleteTurn && !defaultModelError.details.replaySafe)) throw defaultModelError;
        console.warn(`[gateway] gateway-default fallback model ${defaultModel} also failed (${defaultModelError.message}) — preserving the original model error`);
        err.details = { ...(err.details || {}), defaultModel, defaultModelError: defaultModelError.message };
        throw err;
      }
    }
    assertCompletedTurn(cx, fallbackEngine, prior || "");
    if (cx.sessionId && await promoteFallbackSession(entry.slug, threadKey, fallbackEngine, cx.sessionId, sessionGen, runtimeStampFor(fallbackEngine))
      && pinnedSelection && sameHarness(fallbackEngine, pinnedSelection.engine)) {
      recordSelectionMove(entry.slug, threadKey, { ...pinnedSelection, license: fallbackEngine });
    }
    cx = transientRetryNote(fallbackEngine, cx);
    // `fellBack`/`fallbackFrom` are the engine-agnostic truth; `fellBackToCodex` is the original
    // Claude→Codex-only flag, still emitted so existing consumers keep working.
    const fallbackResult = {
      ...baseMeta, ...cx,
      content: redactSecretValues(runWarning + (note || "") + fbMcpDropNote + fallbackModelNote + (cx.content || ""), outputSecrets),
      sessionId: cx.sessionId ?? null,
      engine: fallbackEngine,
      isNew: !prior,
      fellBack: true,
      fallbackFrom: engine,
      // The same harness on another of the selection's licenses, as opposed to another harness.
      licenseSwitched: sameHarnessMove,
      fellBackToCodex: fallbackEngine === "codex",
    };
    // `model` = the configured pick that governed the fallback (shown in the footer);
    // `runtimeModel` keeps the CLI-reported model for context-window/cost internals.
    return { ...redactSecretFields(fallbackResult, outputSecrets), loopWakeup, runtimeModel: resolveCurrentModel(fallbackResult), model: fallbackModel || resolveCurrentModel(fallbackResult) };
  };

  // Bring the run environment up, announcing the wait only once it is slow enough to be worth a
  // line. A cold start is the one wait in a turn that looks like nothing is happening: the engine
  // has not spawned, so there is no stream, no tool row, no token — and a warm channel (the normal
  // case, sub-second) stays quiet. Same rule as the queue notice: silence that looks like death is
  // the bug this prevents. Called once per turn, and again after a retry pause handed the lease back.
  let runtimeBroughtUp = false;
  const processNoticesGiven = new Set();
  async function bringRuntimeUp() {
    let warmupTimer = null;
    let warmupPosted = false;
    let warmupText = "Warming up the channel container…";
    const postWarmupNotice = (text = warmupText) => {
      warmupPosted = true;
      try { onEvent?.({ kind: "notice", scope: "gateway", text: redactSecretValues(text, outputSecrets) }); } catch { /* a status callback must never block a run */ }
    };
    try {
      const warmupStartedAt = Date.now();
      if (isolatedRuntime) {
        warmupTimer = setTimeout(() => postWarmupNotice(), RUNTIME_WARMUP_NOTICE_MS);
        warmupTimer.unref?.();
      }
      const warmup = await target.runtime.ensureUp(target, {
        // This turn's OWN lease (taken just above, so the idle reaper cannot stop the environment
        // between here and the spawn). The backend needs to know which lease is ours: counting it
        // as "a run is active inside" is what let a container keep serving turns after its
        // workspace mounts had gone stale, because every turn looked busy to itself.
        lease: runtimeLease,
        signal,
        // This is a turn: it can say so when a container full of leftover processes had to be
        // restarted for it. Only such a caller lets the backend do that (lifecycle.js ensureUp).
        reclaimProcesses: true,
        // The backend's own words, subject to the same "only if it is actually slow" rule: before
        // the threshold they replace the default line rather than adding one, so a sub-second start
        // stays silent; after it, they are a live update on a wait the user can already see.
        announce: (text) => {
          const line = String(text || "").trim();
          if (!line) return;
          if (warmupPosted) postWarmupNotice(line);
          else warmupText = line;
        },
      });
      // A cold runtime probe settles the host-side HOME-volume path. Codex usage accounting must
      // see that settled path before it snapshots a resumed session, or the footer shows the
      // whole session's cumulative tokens/value instead of this message's delta.
      refreshRuntimeReadPaths(grantArtifacts, target);
      // A full container the backend restarted (or could not): never silent — the restart ended
      // processes an earlier turn left running, and the reader may be counting on them. Settled
      // BEFORE anything else is exec'd into the container, so a preparation step that fails in a
      // full one still leaves the reason on the record. The first warm-up's note rides
      // `runWarning`, announced right after this returns; a later one (the way back from a retry
      // pause) announces itself — each kind once per turn, whatever the counts have become.
      const processNotice = containerProcessNotice(warmup);
      const processNoticeKind = containerProcessNoticeKind(warmup);
      // On the target, where the per-attempt access facts read them (runtime-access.js). A reclaim
      // stays true for the whole turn — a later warm-up must not make the engine forget its
      // processes were cleared; pressure is only ever the latest reading.
      if (target.container) {
        if (warmup?.reclaimed) target.container.processReclaim = warmup.reclaimed;
        target.container.processPressure = warmup?.reclaimed ? null : (warmup?.processPressure || null);
      }
      if (processNotice && !processNoticesGiven.has(processNoticeKind)) {
        processNoticesGiven.add(processNoticeKind);
        if (warmup.reclaimed) logEvent("container_process_reclaim", { channel: channelId, author: authorId, slug: entry.slug, ...warmup.reclaimed }).catch(() => {});
        if (runtimeBroughtUp) announceAnswerNote(processNotice);
        runWarning += processNotice;
      }
      runtimeBroughtUp = true;
      try {
        // Every engine may explicitly delegate to Claude. Refresh its protected HOME login before
        // spawn, including fresh/resumed, background, scheduled and API turns. Missing Claude auth
        // leaves the main Codex/Qwen turn usable and clears any previous managed child login.
        await installNestedClaudeLogin(target, { resolveToken: claudeRelayOnce });
        await installPerplexityResearchLogin(target, { clean });
      } catch (error) {
        // Preparing a container that has no room to start a process fails on an exec error that
        // names nothing. Say what the backend already measured.
        if (warmup?.processPressure && error && typeof error === "object" && error.name !== "AbortError") {
          error.message = `${String(error.message || "Preparing the channel container failed").replace(/[.\s]+$/, "")} — this channel's container is nearly out of process slots (${describePidsUse(warmup.processPressure)} in use) and could not be cleared.`;
        }
        throw error;
      }
      if (warmup?.created || warmup?.started) {
        console.log(`[gateway] ${entry.slug}: ${target.backend} runtime ${warmup.created ? "created" : "started"} in ${Date.now() - warmupStartedAt}ms`);
      }
    } finally {
      if (warmupTimer) clearTimeout(warmupTimer);
    }
  }

  // Park for a global run slot. Reports honestly (only if it actually queues) and stays
  // cancellable, so a stop while queued never burns the slot it was waiting for.
  try {
    releaseRunSlot = await acquireRunSlotWithStatus({ signal, onEvent, origin });
    // A stop that landed while this turn was parked on the semaphore must win BEFORE any side
    // effects — the caller already marked the handle aborted and posted "🛑 Stopped.".
    if (signal?.aborted) throw Object.assign(new Error("Run aborted while queued"), { name: "AbortError" });
    assertRuntimeCanStart();

    // ── Make the run environment ready ────────────────────────────────────────────────────────
    // Credentials first: a container with no engine token can never answer, and warming one up to
    // discover that wastes seconds and leaves the operator reading an engine error instead of the
    // configuration message. Then the LEASE (so the idle reaper cannot stop the environment out
    // from under a turn that is about to spawn in it), then ensureUp. Daemon-internal turns never come
    // through here (they spawn on the local runtime directly), which is why there is no branch.
    // A license that cannot authenticate here is a configuration problem, never a provider outage:
    // it does not fail over to the other harness. The OTHER LICENSES of this selection are a
    // different matter — the person who chose them chose them for exactly this — so a selection
    // that has one hands the turn to it (below, once the environment is up) instead of ending on
    // the first license's missing sign-in while another approved one sits idle.
    let credentialGateError = heldCredentialError;
    if (!credentialGateError) {
      try { assertRuntimeCredentials(target, engine); } catch (error) {
        if (!error?.details?.runtimeCredential || !poolEngines.length) throw error;
        credentialGateError = error;
      }
    }
    if (credentialGateError && !poolEngines.length) throw credentialGateError;
    runtimeLease = target.runtime.acquireLease(target, { kind: "run", id: newRunId("run") });
    // The turn is live work in this channel from here to the finally: the egress proxy swaps this
    // channel's (and, for this author, their personal) placeholders only while it is.
    releaseEgressLive = markLive({ channelId, ownerId: untrustedPrincipal ? "" : authorId, kind: "turn", id: threadKey, threadKey: settingsKey });
    await bringRuntimeUp();
    // Every gateway note below is part of `content` for surfaces with no stream — and ANNOUNCED, so a
    // surface that writes its answer from the live stream delivers it too (see announceAnswerNote).
    // License and unavailable-skill warnings apply whichever engine answers this turn.
    if (runWarning) announceAnswerNote(runWarning);

    if (credentialGateError) {
      console.warn(`[gateway] ${engine} has no usable sign-in in ${entry.slug} (${credentialGateError.message}) — trying the selection's other licenses`);
      try {
        return await runFallbackEngine(
          (label) => `⚠️ _${engineLabel(engine)} has no usable sign-in right now — using ${label}._\n\n`,
          "its sign-in was unavailable before it could start",
          poolEngines,
        );
      } catch (poolError) {
        if (fallbackEndsTurn(poolError)) throw poolError;
        // No license of the selection could take over. The first license's own configuration
        // message stays authoritative (and unclassified as a provider failure); it says the rest
        // in one sentence, like a failed failover does.
        const tried = poolError?.fallbackTried?.length ? poolError.fallbackTried : poolEngines.map((id) => ({ engine: id, label: engineLabel(id) }));
        credentialGateError.details = { ...(credentialGateError.details || {}), fallbackError: poolError.message, alsoFailed: tried.map((t) => t.engine) };
        credentialGateError.message = `${credentialGateError.message} — ${labelList(tried.map((t) => t.label))} could not answer either: ${poolError.message}`;
        throw credentialGateError;
      }
    }

    // If THIS engine was recently limited in THIS channel (or its credential failed gateway-wide),
    // skip it and use the fallback harness for the cooldown window instead of re-probing it.
    const limitKey = `${engine}::${entry.slug}`;
    if (fallbackOn) {
      const authUntil = engineAuthFailedUntil.get(engine) || 0;
      if (authUntil > Date.now() && !(await engineCredentialReplaced(engine))) {
        return await runFallbackEngine(
          (label) => `⚠️ _${engineLabel(engine)} authentication is unavailable right now — using ${label}._\n\n`,
          "its authentication was unavailable before any tool call",
        );
      }
      if (authUntil) { engineAuthFailedUntil.delete(engine); engineAuthFailedFingerprint.delete(engine); }
      const until = engineLimitedUntil.get(limitKey) || 0;
      if (until > Date.now()) {
        return await runFallbackEngine((label) => `⚠️ _${engineLabel(engine)} is at its usage limit right now — using ${label}._\n\n`);
      }
      if (until) engineLimitedUntil.delete(limitKey); // expired — retry this engine and drop the entry
    }

    // An engine will actually spawn now — mint the signed gateway capability (its TTL starts here,
    // not at the head of a queue this turn may have sat in for hours) and materialize the
    // token-bearing config file built around it (see above). From here on the session row is the
    // engine's: a later failure keeps it (resume-heal, failover and /clear own that story).
    // Minted BEFORE `engineStarted` flips: a failure in here is still a turn whose engine never
    // spawned, so the session row this turn minted must not survive it (see dropUnusedSession).
    assertChannelEngineApproved((await getChannelMeta(entry.slug)) ?? channelMeta, engine);
    await mintGatewayMcpRuntime();
    if (mcpDropNote) announceAnswerNote(mcpDropNote);
    mcpConfigFile = await materializeMcpConfig(engine, mcpConfigJson);

    // Resume by default; if the thread's stored session no longer exists, mint a fresh one and retry
    // once — so a deleted/expired session never hard-fails, it just starts a new conversation.
    let sid = sessionId;
    let fresh = isNew;
    let result;
    let capacityContinuationNote = "";
    // ── Skill model swap (skill-runtime.js) ──────────────────────────────────────────────────
    // The `use_skill` tool reaches THIS turn through the daemon by its thread key. The handler
    // decides with the turn's own facts (its live engine/model, the person's pin, the channel's
    // CURRENT switch) and, for an inline swap, parks the request: the model is told to end its
    // turn, and the loop after the main attempt resumes the SAME session with the new model.
    let pendingSkillSwap = null;
    let skillSwapNote = "";
    let skillSwapped = false;
    unregisterSkillSwap = registerSkillSwapHandler(skillSwapKey(entry.slug, threadKey), async ({ name }) => {
      const skill = getSkill(name) || null;
      // The same ask repeated while its swap is pending gets the same answer: stop, the resume is coming.
      if (pendingSkillSwap && skill && pendingSkillSwap.slug === skill.slug) {
        return { ...pendingSkillSwap, reply: skillSwapReply(pendingSkillSwap, { engineLabel, currentModel: model }) };
      }
      const liveMeta = (await getChannelMeta(entry.slug).catch(() => null)) ?? channelMeta;
      const decision = decideSkillSwap({
        meta: { skillRuntimeSwap: Boolean(liveMeta?.skillRuntimeSwap ?? meta.skillRuntimeSwap) },
        engine, model, pinned: runtimePinned, skill, swapped: skillSwapped || Boolean(pendingSkillSwap),
        engineAvailable: (id) => isEngineEnabled(id) && isChannelEngineApproved(liveMeta || channelMeta, id),
      });
      if (decision.action === "inline" && !signal?.aborted) pendingSkillSwap = decision;
      await logEvent("run_skill_swap_decision", {
        channel: channelId, author: authorId, slug: entry.slug, threadKey, origin, engine,
        skill: decision.slug || String(name || ""), action: decision.action, reason: decision.reason,
        fromModel: model, toModel: decision.model || "", toEngine: decision.engine || "",
      });
      return { ...decision, reply: skillSwapReply(decision, { engineLabel, currentModel: model }) };
    });
    // A FRESH session is created by its id (`claude --session-id <sid>`), and the attempt that just
    // failed already wrote that id's transcript — the CLI refuses to create it twice ("Session ID …
    // is already in use"), so a retried fresh turn runs under a new id (persisted, so a concurrent
    // reply resumes the live one, not the dead file). A resume replays as-is, and a self-minting
    // engine (Codex) ignores the id on a fresh run. The warm process, if any, is bound to the old
    // id and is retired with it.
    let forkFellBack = false;
    const remintFreshSession = async () => {
      if (!fresh || mintsOwnSessionId(engine)) return;
      abortPooled(`${entry.slug}::${threadKey}`);
      sid = await resetSession(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
    };
    const initialPromptOverride = switchedEngine ? await healedPrompt() : null;
    try {
      // An explicit engine switch starts a fresh session that can't carry the old conversation —
      // replay the thread transcript into it (same treatment as a session heal) so the new engine
      // continues the conversation instead of starting amnesiac.
      result = nativeCompact
        ? await runOnce(sid, false)
        : await withTransientRetry(engine, () => runOnce(sid, fresh, initialPromptOverride), { beforeRetry: remintFreshSession });
    } catch (err) {
      if (nativeCompact || err.code === "channel_spending_limit") throw err;
      if (codexCapacityContinuation(err) && !signal?.aborted) {
        // This is a new turn in the SAME Codex session, not a replay of the user message. Its
        // transcript contains the completed tools, so the model can continue from their results.
        // A user-pinned model stays pinned; otherwise try a different catalog model as the
        // provider's capacity verdict requests. Bound recovery to one continuation.
        const continuationId = err.details.sessionId;
        const continuationModel = capacityContinuationModel(model, modelPinnedByUser);
        const delayMs = transientRetryDelayMs();
        const note = continuationModel === model
          ? `⚠️ _Codex's selected model was at capacity; continuing the same session._\n\n`
          : `⚠️ _Codex's selected model was at capacity; continuing the same session with ${continuationModel}._\n\n`;
        console.warn(`[gateway] Codex capacity after partial work in ${entry.slug} — continuing session ${continuationId} with ${continuationModel || "CLI default"}`);
        await logEvent("run_capacity_continuation", {
          channel: channelId, author: authorId, slug: entry.slug, threadKey, origin,
          engine, fromModel: model, toModel: continuationModel,
          toolUseCount: Number(err.details.toolUseCount) || 0,
        });
        const delayLabel = delayMs >= 1000 ? `${Math.round(delayMs / 1000)}s` : `${delayMs}ms`;
        try { onEvent?.({ kind: "notice", scope: "gateway", text: `Codex model at capacity — continuing the existing session${delayMs ? ` in ${delayLabel}` : ""}` }); } catch { /* status only */ }
        const yielded = delayMs > 0 && Boolean(releaseRunSlot);
        if (yielded) parkForRetry();
        await sleepUnlessAborted(delayMs, signal);
        if (signal?.aborted) throw err;
        if (yielded) await resumeFromRetry();
        try { onRuntimeResolved?.({ engine, model: continuationModel, effort: effortForModel(continuationModel), ...runtimeSignal }); } catch { /* display only */ }
        announceAnswerNote(note);
        try {
          result = await runOnce(continuationId, false, CAPACITY_CONTINUATION_PROMPT, continuationModel);
        } catch (continuationError) {
          continuationError.details = {
            ...(continuationError.details || {}),
            capacityContinuation: true,
            priorCapacityError: err.message,
          };
          throw continuationError;
        }
        sid = continuationId;
        fresh = false;
        model = continuationModel;
        capacityContinuationNote = note;
      } else {
        // A thread/per-run model is an explicit choice. Preserve its provider error and let the
        // normal pinned-runtime path below attach the manual-switch hint instead of substituting it.
        const defaultModel = modelPinnedByUser ? "" : replaySafeGatewayDefaultModel(err, { engine, model, defaultModel: gatewayDefaultModel });
        if (defaultModel) {
          const rejectedModel = model;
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
          // Same reason as the cross-engine path above: the answer the reader gets is STREAMED, so
          // the substitution has to be announced before the retry writes its first token — a prefix
          // on the finished content is only ever seen by a surface that renders that content.
          announceAnswerNote(gatewayDefaultModelNote(rejectedModel, defaultModel));
          try {
            // The rejected attempt already consumed a FRESH session's id (see remintFreshSession).
            await remintFreshSession();
            result = await withTransientRetry(engine, () => runOnce(sid, fresh, initialPromptOverride, defaultModel), { beforeRetry: remintFreshSession });
            model = defaultModel;
            result = {
              ...result,
              content: `${gatewayDefaultModelNote(rejectedModel, defaultModel)}${result.content || ""}`,
            };
          } catch (defaultModelError) {
            if (defaultModelError?.code === "channel_spending_limit" || (defaultModelError?.details?.incompleteTurn && !defaultModelError.details.replaySafe)) throw defaultModelError;
            console.warn(`[gateway] gateway-default model ${defaultModel} also failed (${defaultModelError.message}) — preserving the original model error`);
            err.details = { ...(err.details || {}), defaultModel, defaultModelError: defaultModelError.message };
            throw err;
          }
        } else if (fresh && forkSourceSessionId && isForkUnavailable(err) && !(Number(err?.details?.toolUseCount) > 0)) {
          // A native fork the engine refused before any tool ran. The prompt already carries the
          // source thread's Slack history (the pipeline builds every fork that way); drop the native
          // source and run the same turn as a fresh session on the SAME harness, saying so in the
          // thread. Without this the person got a dead-end error and a blank retry.
          const note = forkFallbackNote(engine, platformLabel(platformOfConversation(channelId)) || "Slack");
          console.warn(`[gateway] ${engine} could not fork session ${forkSourceSessionId} in ${entry.slug} (${redactSecretValues(err.message, outputSecrets)}) — continuing from the Slack history copy`);
          await logEvent("run_fork_fallback", { channel: channelId, author: authorId, slug: entry.slug, threadKey, origin, engine, sourceSessionId: forkSourceSessionId, error: redactSecretValues(err.message, outputSecrets) });
          forkSourceSessionId = "";
          forkFellBack = true;
          announceAnswerNote(note);
          await remintFreshSession();
          // The pipeline recorded where the source thread's Slack history is for exactly this
          // case; it is read now, lazily, with the fork's own cutoffs. A fork that has none (clean
          // source) continues on the request alone — what a plain new thread would get.
          const fallbackContext = getForkFallbackContext ? await getForkFallbackContext().catch(() => "") : "";
          const fallbackPrompt = initialPromptOverride ?? (fallbackContext ? `${fallbackContext}${turnText}` : null);
          result = await withTransientRetry(engine, () => runOnce(sid, fresh, fallbackPrompt), { beforeRetry: remintFreshSession });
          result = { ...result, content: `${note}${result.content || ""}` };
        } else {
          // The failover cases: a replay-safe limit/credential failure, or a transient provider
          // failure that outlived every in-place retry (`transientRetries` proves the budget was
          // spent). Same rule for both — nothing of the turn ran — so the other harness may answer.
          const switchKind = replaySafeFallbackKind(err, engine) || (err?.details?.transientRetries ? transientProviderFailure(err, engine) : "");
          const fallbackKind = fallbackOn ? switchKind : "";
          // A pinned provider failure still needs the manual move/repin remedy when it is not
          // replay-safe. This is diagnostic metadata only: it must not authorize a fallback.
          if (!fallbackKind && runtimePinned && (switchKind || err?.details?.providerError === true)) {
            err.details = { ...(err.details || {}), runtimePinned: true, pinnedEngine: engine, pinnedModel: model || "" };
          }
          // Ask mode: hand the decision to the person watching the thread. No cooldown is written —
          // "try again" must be a real re-probe, not a pre-decided switch.
          if (askFallback && switchKind) {
            err.details = { ...(err.details || {}), askFallback: { to: askEngine, kind: switchKind } };
            throw err;
          }
          if (fallbackKind) {
            const retries = Number(err?.details?.transientRetries) || 0;
            const transient = fallbackKind !== "authentication" && fallbackKind !== "usage_limit";
            // An auth failure is a broken CREDENTIAL — shared by every channel on that engine, so its
            // cooldown is gateway-wide. A usage limit is a quota the daemon can't scope any better
            // than the channel that hit it. An outage gets the short cooldown.
            if (fallbackKind === "authentication") await rememberAuthFailure(engine);
            else engineLimitedUntil.set(limitKey, Date.now() + (transient ? TRANSIENT_COOLDOWN_MS : LIMIT_COOLDOWN_MS));
            console.warn(`[gateway] replay-safe ${engine} ${fallbackKind} failure in ${entry.slug} — falling back to ${fallbackEngine}`);
            try {
              return await runFallbackEngine(
                (label) => fallbackKind === "authentication"
                  ? `⚠️ _${engineLabel(engine)} authentication failed — using ${label}._\n\n`
                  : transient
                    ? `⚠️ _${engineLabel(engine)} hit a temporary provider error — retried ${retries}× before giving up — using ${label}._\n\n`
                    : `⚠️ _${engineLabel(engine)} hit its usage limit before any tool call — using ${label}._\n\n`,
                fallbackKind === "authentication"
                  ? "its authentication failed before any tool call"
                  : transient
                    ? `its provider stayed unavailable through ${retries} retries, before any tool call`
                    : "it hit a usage limit before any tool call",
              );
            } catch (fallbackError) {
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
                ...(askEngine ? { askFallback: { to: askEngine, kind: fallbackKind } }
                  : canAsk ? { askFallback: { to: crossEngine, kind: fallbackKind, bothFailed: true } } : {}),
              };
              err.message = `${providerFailureSummary(err.message)} — ${labelList(tried.map((t) => t.label))} could not answer either: ${diagnostic}`;
              throw err;
            }
          } else if (!fresh && isSessionNotFound(err)) {
            console.warn(`[gateway] session ${sid} not resumable in ${entry.slug} — starting a fresh session`);
            sid = await resetSession(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
            fresh = true;
            // Built once: every attempt replays the SAME turn (a re-fetch could come back empty and
            // silently run the bare text, context-blind).
            const healed = await healedPrompt();
            result = await withTransientRetry(engine, () => runOnce(sid, fresh, healed), { beforeRetry: remintFreshSession });
          } else {
            throw err;
          }
        }
      }
    }

    assertCompletedTurn(result, engine, sid);
    if (forkSourceSessionId && (!result.sessionId || result.sessionId === forkSourceSessionId)) {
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
      const fromModel = model;
      const resumeId = (mintsOwnSessionId(engine) && result.sessionId) || sid;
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
        const taskKind = origin === "schedule" ? "scheduled" : origin === "background_agent" ? "background-agent" : origin === "agent_message" ? "agent-message" : "interactive";
        await recordUsage({ channelId, slug: entry.slug, authorId, engine, model: fromModel, taskKind, result: { ...result, engine, model: fromModel } });
      } catch { /* accounting must never block the swap */ }
      if (mintsOwnSessionId(engine) && result.sessionId && result.sessionId !== sid) {
        await saveSession(entry.slug, threadKey, result.sessionId, engine, sessionGen, runtimeStampFor(engine));
      }
      await setThreadSkillModel(entry.slug, threadKey, swap.model);
      try { onEvent?.({ kind: "notice", scope: "gateway", text: `Switching to ${swap.model} for the ${swap.slug} skill — resuming the same session` }); } catch { /* status only */ }
      try { onRuntimeResolved?.({ engine, model: swap.model, effort: effortForModel(swap.model), ...runtimeSignal }); } catch { /* display only */ }
      // This attempt's answer is superseded. Drop its redaction holdback as well, or the old
      // tail would leak into the continuation's first delta (or flush at the end of the turn).
      deltaRedactor = undefined;
      announceAnswerNote(note, { replace: true });
      try {
        result = await withTransientRetry(engine, () => runOnce(resumeId, false, SKILL_SWAP_CONTINUATION_PROMPT, swap.model));
      } catch (swapError) {
        swapError.details = { ...(swapError.details || {}), skillSwap: true, skill: swap.slug, fromModel, toModel: swap.model };
        throw swapError;
      }
      assertCompletedTurn(result, engine, resumeId);
      if (swapAttemptCostUSD !== undefined) result = { ...result, priorTurnCostUSD: swapAttemptCostUSD };
      sid = resumeId;
      fresh = false;
      model = swap.model;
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
    if (!fresh && !result.interrupted && isEmptyResult(result)) {
      if (nativeCompact) throw new Error("Compaction returned no output; the existing session was preserved. Try /compact again or send a normal message.");
      if (skillSwapNote) {
        // Same posture as the capacity continuation: the first attempt's work is in the session,
        // and a fresh-session heal would replay the request from scratch on top of it.
        throw Object.assign(new Error(`The ${model} continuation after the skill model swap returned no output; the earlier work remains in its session.`), {
          details: { engine, sessionId: sid, incompleteTurn: true, replaySafe: false, skillSwap: true },
        });
      }
      if (capacityContinuationNote) {
        // The original turn already ran tools. A broken resume must not fall through to the
        // ordinary fresh-session heal, which would replay the original request from scratch.
        throw Object.assign(new Error("Codex capacity continuation returned no output; the partial work remains in its session."), {
          details: { engine, sessionId: sid, incompleteTurn: true, replaySafe: false, capacityContinuation: true },
        });
      }
      console.warn(`[gateway] session ${sid} resumed empty in ${entry.slug} — resetting to a fresh session`);
      abortPooled(`${entry.slug}::${threadKey}`);
      sid = await resetSession(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
      fresh = true;
      const healed = await healedPrompt(); // once — see the session-not-found heal above
      result = await withTransientRetry(engine, () => runOnce(sid, fresh, healed), { beforeRetry: remintFreshSession });
    }

    assertCompletedTurn(result, engine, sid);

    // Self-minting engines (Codex and its account variants) return their own thread_id
    // (result.sessionId) — persist it over the locally-minted UUID so the next turn's resume
    // actually finds the thread. Stamp the row with THIS run's engine: a literal here silently migrates any other
    // self-minting engine's thread onto that engine on its second turn.
    if ((mintsOwnSessionId(engine) || forkSourceSessionId) && result.sessionId && result.sessionId !== sid) {
      await saveSession(entry.slug, threadKey, result.sessionId, engine, sessionGen, runtimeStampFor(engine));
      if (forkSourceSessionId) onForkSessionResolved?.(result.sessionId);
    }
    // A fork that fell back to a fresh session still owes its caller the "source is free" signal:
    // the pipeline holds the source thread's queue until the child has its own session.
    if (forkFellBack) onForkSessionResolved?.(result.sessionId || sid);

    // The engine exited 0 but its "answer" is a usage-limit notice that did no work → switch to the
    // fallback harness (and remember it for this channel+engine cooldown).
    // Same situation, arriving as a zero-token "answer" instead of a thrown error: the engine
    // exited 0 and its reply IS the limit notice. A pinned thread keeps that notice (nothing was
    // switched), but must be told why, or the silence reads as the failover being broken.
    // Ask mode: the limit-as-answer takes the same card path as a thrown limit — as a replay-safe
    // error (0 tokens, no tool: the runner proved it did nothing).
    if (askFallback && isUsageLimited(result)) {
      throw Object.assign(new Error(`${engineLabel(engine)} usage limit reached: ${String(result.content || "").replace(/\s+/g, " ").trim().slice(0, 300)}`), {
        details: { engine, providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, askFallback: { to: askEngine, kind: "usage_limit" } },
      });
    }
    if (!fallbackOn && runtimePinned && isUsageLimited(result)) {
      result = {
        ...result,
        content: `${pinnedNoFailoverNote(engine, fallbackTargets(engine).find(id => isEngineEnabled(id) && isChannelEngineApproved(channelMeta, id)) || "")}${result.content || ""}`,
      };
    }
    if (fallbackOn && isUsageLimited(result)) {
      engineLimitedUntil.set(limitKey, Date.now() + LIMIT_COOLDOWN_MS);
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
    result = transientRetryNote(engine, result);
    if (capacityContinuationNote && !result.interrupted) {
      result = { ...result, content: `${capacityContinuationNote}${result.content || ""}` };
    }
    if (skillSwapNote && !result.interrupted) {
      result = { ...result, content: `${skillSwapNote}${result.content || ""}` };
    }

    const finalSessionId = mintsOwnSessionId(engine) || forkSourceSessionId ? result.sessionId ?? sid : sid;
    // Back-fill the owning engine on a pre-v4/legacy session row (engine ''), so the NEXT harness
    // switch is caught by the clean reset-before-spawn path above instead of a failed cross-engine
    // resume. Only when the row was unlabeled AND we resumed it as-is this turn (a fresh mint/reset
    // already stamped `engine`); Codex's own id is persisted above only when it changed, so this
    // also labels a legacy Codex thread whose id round-tripped unchanged. Shared-history turns
    // additionally stamp the current credential lane even when the native session id stays put.
    if (finalSessionId && ((sessionEngine === "" && !fresh)
      || sharesChannelHistory(engine))) {
      await saveSession(entry.slug, threadKey, finalSessionId, engine, sessionGen, runtimeStampFor(engine));
    }
    // A completed turn on the chosen engine supersedes any old fallback-only session. In
    // particular, this prevents a legacy fallback from being adopted after a user clears a
    // thread-scoped model choice that kept this turn on the original engine.
    if (sessionGeneration(entry.slug, threadKey) === sessionGen) {
      await discardFallbackSessions(entry.slug, threadKey);
    }

    const finalResult = {
      ...baseMeta,
      ...result,
      // Count only — it drives whether the reply footer offers the 🔑 secrets button. Never names,
      // never values: this object is what gets rendered into Slack.
      channelSecretCount: Object.keys(channelEnv).length,
      sessionId: finalSessionId,
      engine,
      isNew: fresh,
    };
    // `model` on the result is what the reply footer shows: the configured cascade that governed
    // this turn — thread override → channel/DM model → gateway default (`model` above) — and only
    // when nothing is configured anywhere, the CLI-reported model (the engine's own default).
    // `runtimeModel` keeps the CLI-reported truth for context-window math and Codex cost rates.
    return {
      ...redactSecretFields(finalResult, outputSecrets),
      content: redactSecretValues(runWarning + mcpDropNote + (finalResult.content || ""), outputSecrets),
      loopWakeup,
      runtimeModel: resolveCurrentModel(finalResult),
      model: model || resolveCurrentModel(finalResult),
    };
  } catch (error) {
    // Credential gates and license-pool failures can bypass the primary provider catch. Preserve
    // diagnostic pin facts for their terminal error too, without authorizing any new replay.
    if (runtimePinned && (error?.details?.runtimeCredential || error?.details?.providerError === true)) {
      error.details = { ...error.details, runtimePinned: true, pinnedEngine: engine, pinnedModel: model || "" };
    }
    // A retry/fallback can hit a newly exhausted cap after a primary attempt. Preserve that
    // fact when the outer admission wrapper turns the exception into a deliverable notice.
    if (error?.code === "channel_spending_limit") {
      error.engineStarted = engineStarted;
      error.engine = engine;
    }
    // Died before the engine started (credential gate, lease, warm-up): the row minted for this
    // turn is dropped so the next message is a true first turn again.
    await dropUnusedSession();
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
      const taskKind = origin === "schedule" ? "scheduled" : origin === "background_agent" ? "background-agent" : origin === "agent_message" ? "agent-message" : "interactive";
      await recordUsage({ channelId, slug: entry.slug, authorId, engine: failedEngine, model: failedResult.model || (failedEngine === engine ? model : getDefaultModel(failedEngine)), taskKind, result: failedResult });
      details.usageRecorded = true;
    }
    throw error;
  } finally {
    // Release whatever the streaming redactor was still holding back, exactly as the mention
    // holdback does — otherwise every answer in a channel with secrets loses its last few
    // characters from the live message.
    try {
      const tail = deltaRedactor?.flush() || "";
      if (tail && onDelta) onDelta(tail);
    } catch { /* the answer is already delivered; a flush failure must not mask the real outcome */ }
    // The turn no longer needs the run environment up. Releasing is also the activity stamp the
    // idle reaper counts from, so it must happen on every exit — answer, error, or stop.
    try { runtimeLease?.release(); } catch { /* a lease that cannot be released must not mask the turn's outcome */ }
    try { unregisterSkillSwap?.(); } catch { /* registry bookkeeping must not mask the turn's outcome */ }
    try { releaseEgressLive?.(); } catch { /* liveness bookkeeping must not mask the turn's outcome */ }
    releaseRunSlot?.();
    // Best-effort: the config file only matters at spawn time. A leftover from a daemon crash
    // sits 0600 under the (read-denied) gateway root until the next boot sweeps it. A turn that
    // failed over wrote two — the primary engine's and the fallback's — so sweep every one.
    for (const file of mcpConfigFiles) {
      try { removeSharedPath(runArtifactRoot(target), file); } catch { /* the stale-file sweep is the backstop */ }
    }
    for (const jti of relayJtis) releaseRemoteMcps(jti);
    await grantArtifacts.cleanup().catch(() => {});
  }
}
