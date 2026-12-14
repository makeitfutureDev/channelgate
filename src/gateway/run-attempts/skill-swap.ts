// A skill's preferred model, asked for mid-turn (skill-runtime.js).
//
// The `use_skill` tool reaches THIS turn through the daemon by its thread key. The handler
// decides with the turn's own facts (its live engine/model, the person's pin, the channel's
// CURRENT switch) and, for an inline swap, parks the request in `state.skillSwap`: the model is
// told to end its turn, and once the turn's own attempt answered (./after-answer.ts) the SAME
// session is resumed with the new model. Bounded: a second skill in the continuation is answered
// with the subagent advice, never another inline swap.
import { getChannelMeta } from "../../config/store.js";
import { isEngineEnabled } from "../../config/settings.js";
import { engineLabel, mintsOwnSessionId } from "../../engines/registry.js";
import { logEvent } from "../../util/logger.js";
import { isChannelEngineApproved } from "../channel-engines.js";
import { runTaskKindOf } from "../origins.ts";
import type { Untyped } from "../run-stages/types.ts";
import { saveSession } from "../sessions.js";
import { decideSkillSwap, registerSkillSwapHandler, skillSwapKey, skillSwapReply } from "../skill-runtime.js";
import { getSkill } from "../skills/catalog.js";
import { setThreadSkillModel } from "../thread-engine.js";
import { claudeTurnCostUSD, recordUsage } from "../usage.js";
import { ownAttempt, runAttempt } from "./attempt.ts";
import { assertCompletedTurn, SKILL_SWAP_CONTINUATION_PROMPT } from "./classify.ts";
import { withTransientRetry } from "./transient-retry.ts";
import type { AttemptResult, InlineSkillSwap, ShellTurn, SkillSwapDecision, TurnError } from "./types.ts";

/**
 * Registers the turn's `use_skill` handler under its thread key. Its unregister is the turn
 * shell's, released by `closeTurn` on every exit.
 */
export function registerTurnSkillSwap(turn: ShellTurn): void {
  const { ctx, state, failover, shell } = turn;
  const { entry, engine, channelMeta, meta, origin } = ctx;
  const { channelId, authorId, threadKey, signal } = shell.request;
  const { runtimePinned } = failover;
  const swap = state.skillSwap;
  shell.unregisterSkillSwap = registerSkillSwapHandler(skillSwapKey(entry.slug, threadKey), async ({ name }: { name: string }) => {
    const skill = getSkill(name) || null;
    // The same ask repeated while its swap is pending gets the same answer: stop, the resume is coming.
    if (swap.pending && skill && swap.pending.slug === skill.slug) {
      return { ...swap.pending, reply: skillSwapReply(swap.pending, { engineLabel, currentModel: state.model }) };
    }
    const liveMeta = (await getChannelMeta(entry.slug).catch(() => null)) ?? channelMeta;
    const decision: SkillSwapDecision = (decideSkillSwap as Untyped)({
      meta: { skillRuntimeSwap: Boolean(liveMeta?.skillRuntimeSwap ?? meta.skillRuntimeSwap) },
      engine, model: state.model, pinned: runtimePinned, skill, swapped: swap.swapped || Boolean(swap.pending),
      engineAvailable: (id: string) => isEngineEnabled(id) && isChannelEngineApproved(liveMeta || channelMeta, id),
    });
    if (decision.action === "inline" && !signal?.aborted) swap.pending = decision as InlineSkillSwap;
    await logEvent("run_skill_swap_decision", {
      channel: channelId, author: authorId, slug: entry.slug, threadKey, origin, engine,
      skill: decision.slug || String(name || ""), action: decision.action, reason: decision.reason,
      fromModel: state.model, toModel: decision.model || "", toEngine: decision.engine || "",
    });
    return { ...decision, reply: skillSwapReply(decision, { engineLabel, currentModel: state.model }) };
  });
}

/**
 * A skill asked for its preferred model and the model ended its turn as told: resume the SAME
 * session with that model and let it continue the user's request from the transcript. The
 * abandoned attempt's spend is banked on its own model first (for Claude that also seeds the
 * session's cumulative baseline, so the continuation is charged its delta). Returns the
 * continuation's result, or `result` unchanged when no swap is pending (or the turn was cut short).
 */
export async function resumeAfterSkillSwap(turn: ShellTurn, result: AttemptResult): Promise<AttemptResult> {
  const { ctx, state, io } = turn;
  const { entry, engine, origin, sessionGen, runtimeStampFor, runtimeSignal, effortForModel, onRuntimeResolved } = ctx;
  const { channelId, authorId, threadKey, signal, onEvent } = turn.shell.request;
  const { own } = state;
  const swapState = state.skillSwap;
  if (!swapState.pending || result.interrupted || signal?.aborted) return result;
  const swap = swapState.pending;
  swapState.pending = null;
  swapState.swapped = true;
  const fromModel = state.model;
  const resumeId: string = (mintsOwnSessionId(engine) && result.sessionId) || own.sessionId;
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
    await (recordUsage as Untyped)({ channelId, slug: entry.slug, authorId, engine, model: fromModel, taskKind, result: { ...result, engine, model: fromModel } });
  } catch { /* accounting must never block the swap */ }
  if (mintsOwnSessionId(engine) && result.sessionId && result.sessionId !== own.sessionId) {
    await (saveSession as Untyped)(entry.slug, threadKey, result.sessionId, engine, sessionGen, runtimeStampFor(engine));
  }
  await setThreadSkillModel(entry.slug, threadKey, swap.model);
  try { onEvent?.({ kind: "notice", scope: "gateway", text: `Switching to ${swap.model} for the ${swap.slug} skill — resuming the same session` }); } catch { /* status only */ }
  try { onRuntimeResolved?.({ engine, model: swap.model, effort: effortForModel(swap.model), ...runtimeSignal }); } catch { /* display only */ }
  // This attempt's answer is superseded. Drop its redaction holdback as well, or the old
  // tail would leak into the continuation's first delta (or flush at the end of the turn).
  io.resetAnswerStream();
  io.announceAnswerNote(note, { replace: true });
  let continued: AttemptResult;
  try {
    continued = await withTransientRetry(turn, engine, () => runAttempt(turn, ownAttempt(turn, { sessionId: resumeId, fresh: false, promptOverride: SKILL_SWAP_CONTINUATION_PROMPT, model: swap.model, modelBy: "skill" })));
  } catch (caught) {
    const swapError = caught as TurnError;
    swapError.details = { ...(swapError.details || {}), skillSwap: true, skill: swap.slug, fromModel, toModel: swap.model };
    throw swapError;
  }
  assertCompletedTurn(continued, engine, resumeId);
  if (swapAttemptCostUSD !== undefined) continued = { ...continued, priorTurnCostUSD: swapAttemptCostUSD };
  own.sessionId = resumeId;
  own.fresh = false;
  state.model = swap.model;
  swapState.note = note;
  return continued;
}
