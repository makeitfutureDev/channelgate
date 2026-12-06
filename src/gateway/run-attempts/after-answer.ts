// Everything after the turn's own license answered: the skill-swap continuation, the empty-resume
// heal, the session id a self-minting harness returned, a usage limit that arrived as the answer,
// the answerless notice, the notes the answer leads with, then the session row and the result.
//
// The ORDER is visible in every answer and is the order below. Every check that judges the
// engine's OWN output (an empty resume, a limit-as-answer, an answerless result) sees it before
// any gateway note is put in front of it; a limit-as-answer handed to another license returns
// that license's result as it is.
import { isEngineEnabled } from "../../config/settings.js";
import { abortPooled } from "../../engines/session-pool.js";
import { engineLabel, fallbackTargets, mintsOwnSessionId } from "../../engines/registry.js";
import { logEvent } from "../../util/logger.js";
import { isChannelEngineApproved } from "../channel-engines.js";
import type { Untyped } from "../run-stages/types.ts";
import { resetSession, saveSession } from "../sessions.js";
import { ownAttempt, runAttempt } from "./attempt.ts";
import { answerlessNotice, assertCompletedTurn, isAnswerlessResult, isEmptyResult, isUsageLimited, pinnedNoFailoverNote } from "./classify.ts";
import { LIMIT_COOLDOWN_MS, noteUsageLimit } from "./cooldowns.ts";
import { decideLimitedAnswer, fallbackEndsTurn } from "./failover.ts";
import { assembleOwnResult, settleOwnSession } from "./post-run.ts";
import { remintFreshSession } from "./recovery.ts";
import { resumeAfterSkillSwap } from "./skill-swap.ts";
import { walkFallbackQueue } from "./takeover.ts";
import { transientRetryNote, withTransientRetry } from "./transient-retry.ts";
import type { AttemptResult, ShellTurn, TurnError } from "./types.ts";

/**
 * The turn's own license answered with `result` on the session `state.own` names. Returns what
 * the caller receives: the answer with the gateway's notes, or the result of the license a
 * limit-as-answer handed the turn to. `mcpDropNote` is the note on the connections the own
 * license's mint dropped (./prepare.ts).
 */
export async function finishOwnAnswer(turn: ShellTurn, answered: AttemptResult, mcpDropNote: string): Promise<AttemptResult> {
  const { state } = turn;
  const { engine } = turn.ctx;
  const { own } = state;
  let result = answered;

  assertCompletedTurn(result, engine, own.sessionId);
  if (state.forkSourceSessionId && (!result.sessionId || result.sessionId === state.forkSourceSessionId)) {
    throw new Error(`${engineLabel(engine)} did not return a distinct fork session id`);
  }

  // A skill asked for its preferred model and the model ended its turn as told (./skill-swap.ts).
  result = await resumeAfterSkillSwap(turn, result);
  result = await healEmptyResume(turn, result);
  assertCompletedTurn(result, engine, own.sessionId);
  await saveReturnedSession(turn, result);

  const limited = await handleLimitedAnswer(turn, result);
  if ("answeredBy" in limited) return limited.answeredBy;
  result = await noteAnswerless(turn, limited.result);

  // Say so when the provider needed more than one attempt — only now, after every check above
  // that judges the engine's OWN output (empty resume, limit-as-answer, answerless) has seen it
  // without this notice in front.
  result = transientRetryNote(turn, engine, result);
  if (own.capacityNote && !result.interrupted) {
    result = { ...result, content: `${own.capacityNote}${result.content || ""}` };
  }
  if (state.skillSwap.note && !result.interrupted) {
    result = { ...result, content: `${state.skillSwap.note}${result.content || ""}` };
  }

  // What the turn leaves and returns (./post-run.ts): the session row on its own license, then
  // the result object.
  const finalSessionId = await settleOwnSession(turn, { result, sid: own.sessionId, fresh: own.fresh });
  return assembleOwnResult(turn, { result, sessionId: finalSessionId, fresh: own.fresh, mcpDropNote });
}

/**
 * A RESUME that returns an empty result (0 tokens, no output) is a broken session state — most
 * often a turn SIGKILLed mid-write by a stop/restart, leaving a dangling tool_use in the
 * transcript. Functionally identical to isSessionNotFound: the old conversation is unusable.
 * Reset to a fresh session and re-run the same message ONCE, instead of hard-erroring (which
 * forces the user to /clear). Only when !fresh — a brand-new session returning empty is a real
 * failure the caller's own isEmptyResult check surfaces (and that check backstops a still-empty
 * fresh retry here, so there's no loop). abortPooled is required: the warm pool fingerprints on
 * cwd/token/config, NOT the session id, so without evicting it the retry would reuse the same
 * live process still bound to the old `-r <sid>` and ignore the fresh --session-id. It's a
 * harmless no-op for Codex (no warm pool).
 * …unless WE deliberately cut this turn short (interrupt-steer): the empty result is expected,
 * the session is healthy, and a newer message is already queued to resume it with this turn's
 * context. Healing it would needlessly evict the warm session and re-run the abandoned message.
 */
async function healEmptyResume(turn: ShellTurn, result: AttemptResult): Promise<AttemptResult> {
  const { ctx, state, shell } = turn;
  const { entry, engine, nativeCompact, sessionGen, runtimeStampFor } = ctx;
  const { threadKey } = shell.request;
  const { own } = state;
  if (own.fresh || result.interrupted || !isEmptyResult(result)) return result;
  if (nativeCompact) throw new Error("Compaction returned no output; the existing session was preserved. Try /compact again or send a normal message.");
  if (state.skillSwap.note) {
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
  own.sessionId = await (resetSession as Untyped)(entry.slug, threadKey, engine, sessionGen, runtimeStampFor(engine));
  own.fresh = true;
  const healed = await shell.healedPrompt(); // once — see healMissingSession (./recovery.ts)
  return withTransientRetry(turn, engine, () => runAttempt(turn, ownAttempt(turn, { sessionId: own.sessionId, fresh: own.fresh, promptOverride: healed, model: state.model })), { beforeRetry: () => remintFreshSession(turn) });
}

/**
 * Self-minting engines (Codex and its account variants) return their own thread_id
 * (result.sessionId) — persist it over the locally-minted UUID so the next turn's resume
 * actually finds the thread. Stamp the row with THIS run's engine: a literal here silently migrates any other
 * self-minting engine's thread onto that engine on its second turn.
 */
async function saveReturnedSession(turn: ShellTurn, result: AttemptResult): Promise<void> {
  const { ctx, state, shell } = turn;
  const { entry, engine, sessionGen, runtimeStampFor } = ctx;
  const { threadKey, onForkSessionResolved } = shell.request;
  const { own } = state;
  if ((mintsOwnSessionId(engine) || state.forkSourceSessionId) && result.sessionId && result.sessionId !== own.sessionId) {
    await (saveSession as Untyped)(entry.slug, threadKey, result.sessionId, engine, sessionGen, runtimeStampFor(engine));
    if (state.forkSourceSessionId) onForkSessionResolved?.(result.sessionId);
  }
  // A fork that fell back to a fresh session still owes its caller the "source is free" signal:
  // the pipeline holds the source thread's queue until the child has its own session.
  if (own.forkFellBack) onForkSessionResolved?.(result.sessionId || own.sessionId);
}

/** The usage-limit error a limit-as-answer becomes when the person watching gets the choice. */
function usageLimitAnswerError(engine: string, result: AttemptResult, askEngine: string, alsoFailed?: string[]): TurnError {
  return Object.assign(new Error(`${engineLabel(engine)} usage limit reached: ${String(result.content || "").replace(/\s+/g, " ").trim().slice(0, 300)}`), {
    details: {
      engine, providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0,
      ...(alsoFailed ? { alsoFailed } : {}), askFallback: { to: askEngine, kind: "usage_limit" },
    },
  });
}

/**
 * The engine exited 0 but its "answer" is a usage-limit notice that did no work → switch to the
 * fallback harness (and remember it for this channel+engine cooldown).
 * Same situation, arriving as a zero-token "answer" instead of a thrown error: the engine
 * exited 0 and its reply IS the limit notice. A pinned thread keeps that notice (nothing was
 * switched), but must be told why, or the silence reads as the failover being broken.
 * Ask mode: the limit-as-answer takes the same card path as a thrown limit — as a replay-safe
 * error (0 tokens, no tool: the runner proved it did nothing).
 */
async function handleLimitedAnswer(turn: ShellTurn, result: AttemptResult): Promise<{ result: AttemptResult } | { answeredBy: AttemptResult }> {
  const { ctx, failover } = turn;
  const { entry, engine, channelMeta } = ctx;
  const { runtimePinned, askEngine, fallbackEngine } = failover;
  const limitedAnswer = decideLimitedAnswer({ limited: isUsageLimited(result), runtimePinned, plan: failover });
  if (limitedAnswer === "ask") throw usageLimitAnswerError(engine, result, askEngine);
  if (limitedAnswer === "pinned-note") {
    return {
      result: {
        ...result,
        content: `${pinnedNoFailoverNote(engine, fallbackTargets(engine).find((id: string) => isEngineEnabled(id) && isChannelEngineApproved(channelMeta, id)) || "")}${result.content || ""}`,
      },
    };
  }
  if (limitedAnswer === "walk") {
    noteUsageLimit(engine, entry.slug);
    console.warn(`[gateway] ${engine} usage limit in ${entry.slug} — falling back to ${fallbackEngine} for ${LIMIT_COOLDOWN_MS / 60000}m`);
    try {
      return { answeredBy: await walkFallbackQueue(turn, (label) => `⚠️ _${engineLabel(engine)} hit its usage limit — answered with ${label}._\n\n`) };
    } catch (caught) {
      const e = caught as TurnError;
      if (fallbackEndsTurn(e)) throw e;
      console.warn(`[gateway] ${fallbackEngine} fallback failed (${e.message}) — returning the limit notice`);
      // Ask mode kept the other harness out of the walk: every license of the selection is
      // limited, so the person watching now gets the choice.
      if (askEngine) throw usageLimitAnswerError(engine, result, askEngine, (e?.fallbackTried || []).map((t) => t.engine));
      // fall through to return the limited engine's own notice
    }
  }
  return { result };
}

/**
 * Answerless turn: real work, no reply. Say so in the thread and record it, instead of letting
 * the delivery layer render a bare "(empty response)" that looks like the model chose silence.
 * Only clean terminal results reach this notice; explicit harness failures were rejected
 * above and their usage is retained by the shared error path.
 * Interrupt-steer is excluded — that empty result is one WE asked for.
 */
async function noteAnswerless(turn: ShellTurn, result: AttemptResult): Promise<AttemptResult> {
  const { ctx, shell } = turn;
  const { entry, engine, origin } = ctx;
  const { channelId, authorId, threadKey } = shell.request;
  if (result.interrupted || !isAnswerlessResult(result)) return result;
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
  return { ...result, content: answerlessNotice(result), answerless: true };
}
