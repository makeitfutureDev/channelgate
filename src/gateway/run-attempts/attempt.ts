// ONE attempt of a turn: the last checks before a spawn, the prompt, the context handed to the
// harness, and `adapter.run`.
//
// A turn's own attempt (and every retry of it: after a pause, on the gateway default model, on a
// fresh session, continuing a session) and the attempt of a license or harness that takes the
// turn over were two hand-written closures of gateway/run.js with two prompt chains. They are one
// function now, and what differs between them is the plan: a typed value, built by `ownAttempt`
// below and by `takeoverAttempt` (./takeover.ts), so each difference has a name and a comment
// instead of being a line that one copy has and the other lacks.
//
// Nothing here decides whether an attempt may happen. The run slot, the credential gate, the
// runtime, the MCP payload and the failover ladder are the caller's; the checks below are the
// ones repeated before EVERY spawn because a turn can wait a long time between its admission and
// this point: a forced shutdown, a revoked sudo authority, a harness the channel no longer
// approves, a spending limit reached in the meantime.
import { goalPrompt } from "../../engines/goal-prompt.ts";
import { reviewDirective, workIntent } from "../chat-work.ts";
import { publicConnections, rememberFootprint } from "../chat-diagnostics.ts";
import { chatHistory } from "../chat-checkpoints.ts";
import path from "node:path";
import { getChannelMeta } from "../../config/store.js";
import { isEngineEnabled } from "../../config/settings.js";
import { validateRunContext } from "../../engines/contract.js";
import { buildAttemptContext } from "../attempt-context.ts";
import { earlierAttachmentNote } from "../attachment-note.ts";
import { assertChannelBudget } from "../channel-budget.js";
import { assertChannelEngineApproved } from "../channel-engines.js";
import { codeChannelPreamble } from "../code-channels.js";
import { threadLoopPreamble } from "../loops.js";
import { markApprovalDecisionNoteTold } from "../approval-decision-notes.ts";
import { perplexityResearchPreamble } from "../perplexity-research.js";
import { annotateProcessLimit } from "../process-limit.js";
import { runtimeAccessPreamble } from "../runtime-access.js";
import { channelMode } from "../modes.js";
import { readsFilesWithShell } from "../../engines/registry.js";
import { planInstructionsRefresh, recordInstructionsDigest } from "../session-instructions.ts";
import type { InstructionsRefresh } from "../session-instructions.ts";
import { recordSessionAuthorRole, sessionRolePreamble } from "../session-author-role.ts";
import { runtimeIdentityPreamble } from "../runtime-identity.ts";
import { attemptSources, newSessionStart } from "../runtime-provenance.ts";
import { getSession } from "../sessions.js";
import { recordSessionSkillOffer, sessionSkillPreamble } from "../skills/session-offers.ts";
import { mintsOwnSessionId } from "../../engines/registry.js";
import type { RunTarget, Untyped } from "../run-stages/types.ts";
import { keepAliveMs } from "./classify.ts";
import type { AttemptLoopTurn, AttemptResult, OwnMcpPayload } from "./types.ts";

interface AttemptPlanBase {
  /** The license that executes this attempt. */
  engine: string;
  adapter: Record<string, any>;
  /** That license's view of the runtime: the same machine boundary, its own credential facts. */
  target: RunTarget;
  /** The harness's own compiled confinement. */
  confinement: Record<string, any>;
  session: { id: string; fresh: boolean };
  /** The key the session is kept under: the thread's, or a takeover's own beside it. */
  sessionKey: string;
  model: string;
  effort: string;
  /** "skill": the model is the one a skill asked for mid-turn (./skill-swap.ts), for the runtime note. */
  modelBy?: "skill";
  /** What follows the preambles: the turn's text, or the text a recovery replaces it with. */
  request: string;
  /**
   * The harness's own `/compact`: the request is the entire prompt, the session must still be the
   * thread's, and a blank result that compacted is answered for.
   */
  compact: boolean;
  /** The session this attempt forks natively, "" for none. */
  forkSourceSessionId: string;
  claudeOauthToken: string;
  claudeTokenFingerprint: string;
  preferCold: boolean;
  keepAliveMs: number;
  /** The MCP payload minted for the license that executes. */
  mcp: OwnMcpPayload;
}

/** The turn's own license. */
export interface OwnAttemptPlan extends AttemptPlanBase {
  kind: "own";
}

/**
 * What a session that starts on another license is told first: the conversation so far, whose it
 * was and why it moved. Only a takeover has one; it is the one part of the prompt chain that
 * exists because the turn changed hands.
 */
export interface HandOver {
  /** The conversation the failed license held: the thread, after a fork source's history copy. */
  context: string;
  /** The label of the license that could not finish the turn. */
  from: string;
  /** What happened to it, in words. */
  reason: string;
}

/** A license of the pool or the other harness, taking the turn over. */
export interface TakeoverAttemptPlan extends AttemptPlanBase {
  kind: "takeover";
  /** The walk's record of this candidate: marked once the candidate is about to spawn. */
  walk: { spawned: boolean };
  /** Set for a fresh session when there is a conversation to hand over, else null. */
  handOver: HandOver | null;
}

export type AttemptPlan = OwnAttemptPlan | TakeoverAttemptPlan;

/** The plan of the turn's own attempt, for a session, a model and (after a recovery) a replaced request. */
export function ownAttempt(turn: AttemptLoopTurn, { sessionId, fresh, promptOverride = null, model, modelBy }: { sessionId: string; fresh: boolean; promptOverride?: string | null; model: string; modelBy?: "skill" }): OwnAttemptPlan {
  const { ctx, state } = turn;
  return {
    kind: "own",
    engine: ctx.engine, adapter: ctx.adapter, target: ctx.target, confinement: ctx.confinement,
    session: { id: sessionId, fresh }, sessionKey: ctx.threadKey,
    model, effort: ctx.effortForModel(model), ...(modelBy ? { modelBy } : {}),
    request: promptOverride ?? ctx.turnText,
    compact: ctx.nativeCompact,
    forkSourceSessionId: fresh ? state.forkSourceSessionId : "",
    claudeOauthToken: ctx.claudeOauthToken, claudeTokenFingerprint: ctx.claudeTokenFp,
    preferCold: ctx.preferCold || Boolean(state.forkSourceSessionId) || Boolean(workIntent(ctx.chatInput)), keepAliveMs: keepAliveMs(),
    mcp: state.ownMcp,
  };
}

const handOverPreamble = ({ context, from, reason }: HandOver): string => context
  + `[The previous engine (${from}) could not finish this turn — ${reason}. `
  + "You are continuing the SAME conversation shown above; use it as full context, then handle "
  + "the latest request below.]\n\n";

// The session whose history this attempt continues: the one it resumes, or the one a fresh
// session forks natively. A session that starts with no history remembers no skill.
const rememberedSession = (plan: AttemptPlan): string => (plan.session.fresh ? plan.forkSourceSessionId : plan.session.id) || "";

// A later attempt of a turn a skill already moved to its preferred model (a heal or a retry of
// the continuation) still runs on the skill's model.
const skillModelOf = (turn: AttemptLoopTurn, plan: AttemptPlan): "skill" | undefined =>
  (plan.kind === "own" && turn.state.skillSwap.swapped && plan.model === turn.state.model ? "skill" : undefined);

// This attempt's runtime note: where each value comes from, and (for an engine kept from the
// session's start) what a new session here would start on, both from the turn's one layer read.
function runtimeNote(turn: AttemptLoopTurn, plan: AttemptPlan): string {
  const setBy = attemptSources(turn.ctx.runtimeFacts, { ...plan, modelBy: plan.modelBy ?? skillModelOf(turn, plan) });
  return runtimeIdentityPreamble({ engine: plan.engine, model: plan.model, effort: plan.effort, fresh: plan.session.fresh, setBy, keeps: newSessionStart(turn.ctx.runtimeFacts, setBy) });
}

// The ONE prompt chain: the turn's own attempt, every retry of it and a takeover are assembled
// here, from the plan alone.
// The runtime facts belong to THIS attempt, including a model retry or a session heal. They are
// kept per prompt even in Lean: they expose no memory, optional skills or connectors.
async function assemblePrompt(turn: AttemptLoopTurn, plan: AttemptPlan, instructions: InstructionsRefresh): Promise<string> {
  const { ctx, io } = turn;
  const { clean, meta, dangerouslySkip } = ctx;
  if (plan.compact) return plan.request;
  // One rule for every attempt: a fresh session leads with the memory catalog, unless it forks
  // natively and so continues a source session that has the catalog already. The same session is
  // the one told where the thread's earlier files are: it has not seen them, while a resumed
  // session was told when they arrived and is not told again.
  const memoryCatalog = plan.session.fresh && !plan.forkSourceSessionId;
  const full = (memoryCatalog ? ctx.memoryPrefix : "") + ctx.composioIdentityPrefix + (clean ? "" : await io.composioScriptPrefix()) + ctx.channelCredentialsPrefix + ctx.linkedGuidePrefix + ctx.displacedSkillPrefix
    + sessionSkillPreamble(ctx.entry.slug, rememberedSession(plan), ctx.skillOffer)
    + threadLoopPreamble(ctx.channelId, ctx.threadKey)
    + ctx.approvalDecisions.text
    + sessionRolePreamble(ctx.entry.slug, plan.session.fresh ? "" : plan.session.id, ctx)
    + instructions.preamble
    + runtimeNote(turn, plan)
    + runtimeAccessPreamble(plan.target, {
      clean, allowNetwork: Boolean(meta.allowNetwork), dangerouslySkip, mode: channelMode(meta), autoMode: Boolean(meta.autoMode),
      // How THIS attempt's harness reads files, and whether the request is held read-only (the
      // same two facts the posture stage held it by: a side question or a review intent).
      shellReads: readsFilesWithShell(plan.engine), heldReadOnly: ctx.sideQuestion || Boolean(workIntent(ctx.chatInput)?.review),
    })
    + (perplexityResearchPreamble as Untyped)(plan.target, { clean })
    + codeChannelPreamble(meta)
    + (plan.kind === "takeover" && plan.handOver ? handOverPreamble(plan.handOver) : "")
    + (memoryCatalog ? earlierAttachmentNote(ctx.earlierAttachments) : "")
    + (memoryCatalog && ctx.chatInput ? chatHistory(ctx.channelId, ctx.threadKey, ctx.authorId, ctx.entry.slug, "", true) : "")
    + plan.request;
  if (ctx.chatInput) rememberFootprint(ctx.entry.slug, ctx.threadKey, {
    generation: ctx.sessionGen, request: Buffer.byteLength(plan.request),
    gateway: Buffer.byteLength(full) - Buffer.byteLength(plan.request), memory: memoryCatalog ? Buffer.byteLength(ctx.memoryPrefix || "") : 0,
    skills: ctx.skillOffer.shared, connections: clean ? [] : publicConnections(ctx.runGrants.shared),
    skipped: ctx.runGrants.skippedSkills?.length || 0, clean,
  });
  const intent = workIntent(ctx.chatInput);
  if (intent?.goal) return goalPrompt(plan.engine, full, intent.task);
  return intent?.review ? reviewDirective(intent.name) + full : full;
}

export async function runAttempt(turn: AttemptLoopTurn, plan: AttemptPlan): Promise<AttemptResult> {
  const { ctx, state, io, seams } = turn;
  const { entry, channelId, threadKey, channelMeta } = ctx;
  await seams.assertRuntimeCanStart();
  await io.assertScheduledSudoAuthority();
  assertChannelEngineApproved((await getChannelMeta(entry.slug)) ?? channelMeta, plan.engine);
  // WHEN the prompt is assembled differs, and is kept: the turn's own attempt assembles it before
  // the budget is asked again; a takeover after it, once the candidate is marked as spawning.
  // (Assembling it writes the turn's Composio script grant on first use.)
  let prompt = "";
  // A resumed session of a harness that keeps the instructions it started with is told when its
  // instruction file changed since (../session-instructions.ts); the file is the one handed below.
  const instructions = await planInstructionsRefresh({
    slug: entry.slug, engine: plan.engine, file: path.join(ctx.cwd, plan.adapter.instructionFile),
    session: plan.session, forkSourceSessionId: plan.forkSourceSessionId, compact: plan.compact,
  });
  if (plan.kind === "own") {
    prompt = await assemblePrompt(turn, plan, instructions);
    if (plan.compact && (plan.session.fresh || await getSession(entry.slug, threadKey) !== plan.session.id || !isEngineEnabled(plan.engine))) {
      throw new Error("The existing session is no longer available to compact. Send a normal message first, then use /compact.");
    }
  }
  await assertChannelBudget(channelId, entry.slug);
  state.engineStarted = true;
  // The approval decisions this turn's prompt reports are spent once an attempt carrying them
  // starts (../approval-decision-notes.ts); a native `/compact` carries no preamble.
  if (!plan.compact) markApprovalDecisionNoteTold(ctx.approvalDecisions);
  if (plan.kind === "takeover") {
    plan.walk.spawned = true;
    prompt = await assemblePrompt(turn, plan, instructions);
  } else {
    state.nativeCompacted = false;
  }
  // The same spawn contract for both (gateway/attempt-context.ts): the turn's facts are shared,
  // and the plan is what one attempt owns.
  let attemptResult: AttemptResult = await (plan.adapter.run as Untyped)(validateRunContext(buildAttemptContext(io.attemptTurnFacts(), {
    adapter: plan.adapter as { mcpMetaKey: string; instructionFile: string },
    target: plan.target, prompt, session: plan.session, policy: plan.confinement as { supported: boolean },
    claudeOauthToken: plan.claudeOauthToken, claudeTokenFingerprint: plan.claudeTokenFingerprint,
    reviewOnly: workIntent(ctx.chatInput)?.review,
    preferCold: plan.preferCold, keepAliveMs: plan.keepAliveMs, poolKey: `${entry.slug}::${plan.sessionKey}`,
    mcpConfigFile: plan.mcp.configFile, mcpConfigJson: plan.mcp.configJson, mcpConfigFingerprint: plan.mcp.configFingerprint,
    gatewayCapability: plan.mcp.gatewayCapability, pluginMcpServers: plan.mcp.pluginServers, managedMcpServers: plan.mcp.managedServers,
    model: plan.model, effort: plan.effort,
    onSessionResolved: io.sessionResolved(plan.sessionKey, plan.engine),
    forkSourceSessionId: plan.forkSourceSessionId,
    // A death the container's process limit caused says so (process-limit.js): from outside, a
    // thread that could not be started is only "crashed after aborting itself".
  }))).catch(async (error: unknown) => { throw await annotateProcessLimit(error, plan.target); });
  // A session that ran this attempt saw its offer (and the note on what was withdrawn): record it
  // under the session id the harness answered on, so its next resume is compared with this turn.
  // A failed attempt records nothing, so the next one says the same again. `/compact` offers none.
  if (!ctx.sideQuestion && !plan.compact && !attemptResult.engineError) {
    const sessionId = mintsOwnSessionId(plan.engine) || plan.forkSourceSessionId ? attemptResult.sessionId ?? plan.session.id : plan.session.id;
    recordSessionSkillOffer(entry.slug, String(sessionId || ""), ctx.skillOffer);
    // The instructions this session has now seen: only once the attempt really completed, so an
    // interrupted or incomplete one carries the refresh again.
    if (!attemptResult.interrupted && attemptResult.completed !== false) {
      const answeredSession = String(sessionId || "");
      recordInstructionsDigest(entry.slug, answeredSession, instructions.digest);
      recordSessionAuthorRole(entry.slug, answeredSession, ctx);
    }
  }
  if (plan.compact && state.nativeCompacted && !attemptResult.engineError && attemptResult.completed !== false && !attemptResult.content?.trim()) {
    // Only the native boundary proves compaction; a blank successful result alone does not.
    const content = "Conversation compacted.";
    io.onDelta?.(content);
    attemptResult = { ...attemptResult, content };
  }
  // `answerContent` is the engine's own answer, kept apart from the gateway notes later prefixed
  // to `content` (license, model, retry and failover warnings), so a conditional schedule matches
  // its prefix on what the model said, not on a note in front of it.
  return { ...attemptResult, effort: plan.effort, answerContent: attemptResult.content };
}
