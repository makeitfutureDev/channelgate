// How a turn reads what an attempt returned or threw, and the gateway's own sentences about it.
//
// Pure: no module state. Moved here from gateway/run.js, which still re-exports every name it
// exported before (the tests import them from there). The cooldowns these verdicts start are in
// ./cooldowns.ts, the run slots in ../run-slots.ts.
import { capacityAlternativeModels, continuesAfterCapacity, engineLabel, engineTransientKinds, modelBelongsToEngine } from "../../engines/registry.js";
import type { FailureClassifiers } from "./failover.ts";

/** A thrown failure as a runner or the orchestrator raises it: its classification is in `details`. */
type Failure = { message?: unknown; details?: Record<string, any> } | null | undefined;
/** A runner's result, read loosely: the records are still untyped JavaScript objects. */
type ResultLike = Record<string, any> | null | undefined;

// Transient provider failures — a 5xx, "overloaded", a connection reset, or an unexplained 404 from
// the Codex backend (2026-09-03) — are retried IN PLACE: same engine, same prompt, a short pause in
// between. Two rules keep this safe: the failure must be replay-safe (the runner proved nothing of
// the turn reached anyone — no tool ran, no text streamed; the engines already retry mid-turn
// themselves, and a gateway replay after a tool call could repeat a side effect), and
// authentication / usage-limit failures are excluded (they have their own cross-engine failover,
// and repeating them only burns the pause). Both knobs are read PER TURN, like COMMAND_TIMEOUT and
// CG_MAX_SILENCE below: `.env` and settings.json reach process.env only after this module's import
// graph has evaluated (src/server.js), so an import-time read would see neither.
export function clampInt(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
export function transientRetryAttempts(): number { return clampInt(process.env.CG_TRANSIENT_RETRY_ATTEMPTS, 2, 0, 5); }
// Milliseconds, or a duration the other knobs accept ("10s", "1m"); an unparseable value keeps the default.
export function transientRetryDelayMs(): number { return Math.min(120_000, Math.max(0, parseDurationMs(process.env.CG_TRANSIENT_RETRY_DELAY_MS, 10_000))); }

// The kind when this error is a transient, replay-safe provider failure of the engine that ran the
// turn — "" otherwise (including every authentication / usage-limit / model-rejection case, which
// belong to the failover and model-retry paths, and any error raised after a tool ran). Which kinds
// count is the engine's own fact (`transientKinds` in src/engines/adapters.js).
export function transientProviderFailure(error: Failure, engine = ""): string {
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
export function codexCapacityContinuation(error: Failure): boolean {
  const details = error?.details || {};
  return continuesAfterCapacity(details.engine) && details.providerError === true
    && details.providerKind === "transient" && details.replaySafe === false
    && Boolean(details.sessionId) && (Number(details.toolUseCount) > 0 || Boolean(details.partialContent))
    && /selected model is at capacity/i.test(String(error!.message || ""));
}

// Another catalog model a capacity continuation may move to ("" when the catalog has none).
// Whether the turn moves to it is the ladder's call (run-attempts/failover.ts).
export function capacityAlternativeModel(current: string): string {
  return capacityAlternativeModels(current)[0] || "";
}

// The turn the orchestrator starts after a skill's preferred model took over (skill-runtime.js):
// the previous attempt in this SAME session stopped on purpose when `use_skill` answered "swap".
export const SKILL_SWAP_CONTINUATION_PROMPT =
  "This session was just switched to you, the model the skill in use prefers; the previous attempt stopped on purpose right after calling use_skill. Continue the latest user request from the work already recorded in this session: do not start over, do not call use_skill again for the same skill, and do not repeat completed tool actions. Check the current state before any action that might have side effects. If the recorded work already contains the complete final answer, give that answer as your reply.";
export const CAPACITY_CONTINUATION_PROMPT =
  "The previous turn in this same session stopped because its selected model was at capacity. " +
  "Continue the latest user request from the work already recorded in this session. " +
  "Do not start the request over or repeat completed tool actions. Check the current state before " +
  "any action that might have side effects, then finish the remaining work and reply to the user.";

// A pause that ends early when the run is cancelled, so a stop button never waits out a retry.
export function sleepUnlessAborted(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    // Deliberately NOT unref'd: the pause is live work for a turn that is still running, and an
    // unreferenced timer lets an otherwise idle process exit before the retry fires.
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener?.("abort", done); resolve(); }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

// One line for a turn the user pinned: nothing was switched, and here is how to switch it. Kept
// next to the failover state it explains — a THROWN failure says the same fact on every chat
// system through gateway/runtime-switch-hint.ts.
export function pinnedNoFailoverNote(engine: string, other = ""): string {
  const move = other ? ` — say \`${other}\` in this thread to move it` : "";
  return `⚠️ _This thread is pinned to ${engineLabel(engine)}, so it was not switched to another harness${move}._\n\n`;
}

// When the engine driving a turn is at a usage/session/spend limit, the run comes back as a short
// limit notice that did zero work (no tokens). Detect that so we can transparently fall back to the
// OTHER harness (and start the cooldown in ./cooldowns.ts).
// The wording varies by limit kind: a plan/rate limit says "…hit your session/usage/weekly limit",
// while a billing/credit exhaustion says "You've hit your monthly SPEND limit · raise it at
// claude.ai/settings/usage" (seen live), and Codex says "…purchase more credits". Match all of
// them — the 0-in/0-out token guard below is the real safety against a false positive (a genuine
// answer always does work). Google's quota and plan wording (Antigravity, the Gemini API: "You
// exceeded your current quota", RESOURCE_EXHAUSTED, "exhausted your capacity") is matched the same way.
export function isUsageLimited(result: ResultLike): boolean {
  const t = `${result?.content || ""}`;
  if (!/(hit|reached)[^.\n]{0,40}(session|usage|weekly|account|spend|monthly|credit)\s+limit|usage limit reached|claude ai usage limit|spend limit|claude\.ai\/settings\/usage|codex\/settings\/usage|purchase more credits|out of (credit|credits)|insufficient (funds|credit|credits|balance)|exceeded your current quota|quota (?:exceeded|exhausted)|resource[_ ]exhausted|exhausted your (?:capacity|quota)/i.test(t)) return false;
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
export function replaySafeFallbackKind(error: Failure, engine = ""): string {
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
export function replaySafeGatewayDefaultModel(error: Failure, { engine = "", model = "", defaultModel = "" }: { engine?: string; model?: string; defaultModel?: string } = {}): string {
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
export function gatewayDefaultModelNote(rejectedModel: string, defaultModel: string): string {
  return `⚠️ _${rejectedModel} was rejected before the turn started — using gateway default ${defaultModel}._\n\n`;
}

// A result that did literally NO work — empty content AND zero tokens in/out. The CLI can exit 0
// with such a result when a resume lands in a broken session state (e.g. a turn killed mid-write)
// or an API error gets swallowed into an empty result line. Callers must treat it as a FAILURE:
// posting "(no output)" as success hides a real problem (and starves the error/diagnosis path).
export function isEmptyResult(result: ResultLike): boolean {
  if (`${result?.content || ""}`.trim()) return false;
  const u = result?.usage || {};
  const inT = (u.input_tokens ?? u.prompt_tokens ?? 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const outT = u.output_tokens ?? u.completion_tokens ?? 0;
  return inT === 0 && outT === 0;
}

// A harness verdict is authoritative even after text or tools. Keep the partial result for
// diagnostics/accounting, but never let delivery mark it complete or replay unknown side effects.
export function assertCompletedTurn<T extends ResultLike>(result: T, engine: string, sessionId = ""): T {
  if (!result || result.interrupted || (!result.engineError && result.completed !== false)) return result;
  const endReason = String(result.endReason || "incomplete_turn");
  const error: Error & { details?: Record<string, unknown> } = new Error(`${engineLabel(engine)} did not finish this turn (${endReason}). Reply here to continue in the same session and verify what already ran.`);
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
export function isAnswerlessResult(result: ResultLike): boolean {
  if (`${result?.content || ""}`.trim()) return false;
  return !isEmptyResult(result);
}

// What to tell the person when a turn comes back answerless. The engine's OWN verdict leads
// (`endReason` is the CLI's result subtype — "error_during_execution", "error_max_turns", …), so
// the second occurrence is diagnosable from the thread instead of only from a server log. Two
// endings, two tones: a turn the harness ABORTED is a warning, while a turn that ended cleanly and
// simply never wrote a reply (the model's last act was a tool call — a posted chart, a saved file)
// is a fact, not an alarm. Both say the session is intact, because it is.
export function answerlessNotice(result: ResultLike): string {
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
export function buildHealedPrompt(ctx: string | null | undefined, turnText: string): string | null {
  if (!ctx) return null;
  return (
    ctx +
    "[Your previous session for this thread was lost (broken/expired session state) and a fresh " +
    "one was started. The transcript above is the conversation so far — treat it as your own " +
    "prior context, continue the SAME conversation, and handle the latest request below.]\n\n" +
    turnText
  );
}

// True when an engine error means "the session you tried to resume no longer exists" (vs. a real
// failure) — so we can transparently start a fresh session instead of erroring out. Claude prints
// "No conversation found with session ID: …"; Codex's `exec resume` prints "no rollout found for
// thread id …"; we also match generic thread/session wording.
export function isSessionNotFound(err: Failure): boolean {
  // message + stderr only (not stdout) so the agent's own text can't trigger a false reset.
  const hay = `${err?.message || ""}\n${err?.details?.stderr || ""}`.toLowerCase();
  // Last two alternatives: Claude rejects a resume id it didn't mint — a MISSING uuid prints "No
  // conversation found…", but a MALFORMED one (e.g. a Codex thread_id fed to `claude -r` after a
  // harness switch) prints "--resume requires a valid session ID …/… is not a UUID". Treat both as
  // "unresumable" so the caller starts a fresh session instead of surfacing the error. Antigravity
// prints `conversation "<id>" not found` for a `--conversation` it does not hold.
  // The last alternative: Codex resumes a forked (paginated) thread by walking its rollout lineage
  // and refuses when a source rollout is absent or shorter than the fork's cutoff — a history that
  // only exists on the other runtime backend. The carry brings sources along (session-carry.js);
  // when it could not, the thread is unresumable here and heals like any other missing session.
  return /no conversation found|conversation not found|conversation "[^"\n]*" not found|session not found|no such (session|thread|conversation)|(session|thread)[^\n]*\bnot found|could not (find|resume)[^\n]*(session|thread|conversation)|unknown (session|thread)|no rollout found|rollout not found|failed to resolve rollout path[^\n]*file does not exist|--resume requires a valid session|is not a uuid|thread\/resume failed:\s*list_turns is not supported yet|thread\/resume failed:[^\n]*(invalid paginated history lineage|source rollout|lineage)/.test(hay);
}

// The engine refused to FORK the source session before running anything. Codex reports this for a
// thread whose rollout lineage it cannot resolve (`thread/fork failed: invalid paginated history
// lineage … missing source rollout`, seen on 0.162.1 for a long compacted thread whose rollout
// file and index row both exist). The child's prompt already carries the Slack history copy, so
// the right answer is a fresh session with that copy — not a failed turn, and not a switch of
// harness. Same message + stderr rule as isSessionNotFound.
export function isForkUnavailable(err: Failure): boolean {
  const hay = `${err?.message || ""}\n${err?.details?.stderr || ""}`.toLowerCase();
  return /thread\/fork failed|invalid paginated history lineage|missing source rollout|source rollout (is not paginated|belongs to another thread)|cannot fork[^\n]*(session|thread)|--fork-session[^\n]*(not found|no conversation)/.test(hay);
}

export function forkFallbackNote(engine: string, surface = "Slack"): string {
  return `⚠️ _${engineLabel(engine)} could not fork the source thread's native session — continuing from the ${surface} history copy in a fresh session._\n\n`;
}

export function parseDurationMs(value: unknown, fallback = 10 * 60 * 1000): number {
  if (!value) return fallback;
  const m = /^(\d+)(ms|s|m)?$/i.exec(String(value).trim());
  if (!m) return fallback;
  const n = Number(m[1]);
  const unit = (m[2] ?? "ms").toLowerCase();
  return unit === "m" ? n * 60_000 : unit === "s" ? n * 1_000 : n;
}
export const parseTimeoutMs = parseDurationMs;

// Warm-session keep-alive: how long a thread's Claude process stays alive idle before it is
// terminated (default 10 min, per the user's request for fast follow-ups). Set to 0 to disable
// warm sessions entirely (every message spawns a fresh one-shot process).
export function keepAliveMs(): number {
  return parseDurationMs(process.env.SESSION_KEEPALIVE, 10 * 60 * 1000);
}

// How the failover ladder (run-attempts/failover.ts) reads an attempt's error.
export const FAILURE_CLASSIFIERS: Readonly<FailureClassifiers> = Object.freeze({
  capacityContinuation: codexCapacityContinuation, gatewayDefaultModel: replaySafeGatewayDefaultModel, forkUnavailable: isForkUnavailable,
  replaySafeFallbackKind, transientProviderFailure, sessionNotFound: isSessionNotFound,
});
