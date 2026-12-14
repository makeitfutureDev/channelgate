// A turn answered by something other than its own license: the walk over the candidates, and the
// attempt of one candidate.
//
// The license driving a turn is rate-limited or cannot authenticate. A candidate cannot resume
// the failed license's session, but its OWN thread is durable: its session is first kept under a
// suffixed key while the turn runs, and replaces the thread's session after a successful answer.
// Direction-agnostic: the candidates are whatever ./candidates.ts resolved for the license that
// drives this turn, a license of the same harness or the other harness alike.
import { getChannelMeta } from "../../config/store.js";
import { getDefaultEffort, getDefaultModel } from "../../config/settings.js";
import { effortBelongsToModel, engineLabel, fallbackEffortFor, modelBelongsToEngine, requireAdapter, sameHarness } from "../../engines/registry.js";
import { logEvent } from "../../util/logger.js";
import { approvalPostureFor } from "../approval-posture.ts";
import { assertChannelEngineApproved } from "../channel-engines.js";
import { mcpConfigUrls, noteChannelMcpHosts } from "../egress/service.js";
import { engineRuntimeTarget } from "../engine-target.js";
import { buildEngineMcpRuntime } from "../run-engine-mcp.js";
import { claudeCredentialFacts } from "../run-stages/session.ts";
import type { RunTarget, Untyped } from "../run-stages/types.ts";
import { recordSelectionMove } from "../selection-session.ts";
import { getSession, promoteFallbackSession } from "../sessions.js";
import { runAttempt } from "./attempt.ts";
import type { HandOver } from "./attempt.ts";
import { decideWalkStep, labelList, mayRunOnModel, walkOrder } from "./failover.ts";
import { assertCompletedTurn, gatewayDefaultModelNote, isSessionNotFound, replaySafeFallbackKind, replaySafeGatewayDefaultModel } from "./classify.ts";
import { coolingDown, noteUsageLimit, rememberAuthFailure } from "./cooldowns.ts";
import { assembleTakeoverResult } from "./post-run.ts";
import { stillApprovedHere } from "./revoked-harness.ts";
import { transientRetryNote, withTransientRetry } from "./transient-retry.ts";
import type { AttemptLoopTurn, AttemptResult, TakeoverLaunch, TakeoverMcp, TakeoverPlan, TriedCandidate, TurnError } from "./types.ts";

/**
 * Walk the queue until something answers. `noteFor(label)` is the sentence the answer leads
 * with. A candidate hands the turn on only when it provably did nothing; anything else ends the
 * walk (./failover.ts `decideWalkStep`). The thrown error is the LAST candidate's, carrying
 * `fallbackTried` (every candidate that was tried, in order) for the caller's one sentence.
 */
export async function walkFallbackQueue(turn: AttemptLoopTurn, noteFor: (label: string) => string, failureContext = "a usage/spend limit", queue: readonly string[] = turn.failover.fallbackQueue): Promise<AttemptResult> {
  const { ctx, io } = turn;
  const { engine, entry } = ctx;
  const order = walkOrder(queue, (id) => coolingDown(id, entry.slug));
  const tried: TriedCandidate[] = [];
  for (const candidate of order) {
    const attempt = { spawned: false };
    const note = tried.length
      ? `⚠️ _${labelList([engineLabel(engine), ...tried.map((t) => t.label)])} could not answer — using ${engineLabel(candidate)}._\n\n`
      : noteFor(engineLabel(candidate));
    try {
      return await takeOver(turn, candidate, note, failureContext, attempt);
    } catch (caught) {
      const error = caught as TurnError;
      const step = decideWalkStep(error, { spawned: attempt.spawned, last: candidate === order.at(-1) });
      if (step === "end-turn") throw error;
      const diagnostic = io.providerFailureSummary(error?.message || error);
      tried.push({ engine: candidate, label: engineLabel(candidate), message: diagnostic });
      const kind = replaySafeFallbackKind(error, candidate);
      // A candidate taken off the approved list while it ran was refused by the proxy for this
      // conversation only: its login is not broken, so no gateway-wide cooldown (./revoked-harness.ts).
      if (kind === "authentication") { if (await stillApprovedHere(entry.slug, candidate, ctx.channelMeta)) await rememberAuthFailure(candidate); }
      else if (kind === "usage_limit") noteUsageLimit(candidate, entry.slug);
      if (step === "stop") throw Object.assign(error, { fallbackTried: tried });
      console.warn(`[gateway] ${candidate} could not take over in ${entry.slug} (${diagnostic.slice(0, 300)}) — trying the next one`);
    }
  }
  throw new Error("no fallback engine is available");
}

/**
 * One candidate's takeover, in its steps: what it runs as (`takeoverPlan`), the credential check,
 * the MCP mint (`mintTakeoverMcp`), the last checks before its spawn (`launchTakeover`), the
 * attempt (`runTakeoverAttempt`) and the session and result it leaves (`settleTakeover`). The order
 * is the contract: nothing is minted for a license the plan refused, no token file lands on disk
 * for one a later check refused, and the note is announced only once nothing can refuse it.
 */
async function takeOver(turn: AttemptLoopTurn, fallbackEngine: string, note: string, failureContext: string, attempt: { spawned: boolean }): Promise<AttemptResult> {
  const plan = await takeoverPlan(turn, fallbackEngine);
  // Same fail-closed check the turn's own license gets: an isolated runtime that cannot
  // authenticate the fallback harness either must say so, not spawn a CLI that will die on its
  // first call.
  turn.seams.assertRuntimeCredentials(plan.target, plan.engine);
  const minted = await mintTakeoverMcp(turn, plan);
  const launch = await launchTakeover(turn, plan, minted, note, failureContext);
  const ran = await runTakeoverAttempt(turn, plan, launch, attempt);
  return settleTakeover(turn, plan, { ...ran, prior: launch.prior, note, mcpDropNote: minted.dropNote });
}

/** The license, the runtime it sees, the model it starts on and its own session key. */
async function takeoverPlan(turn: AttemptLoopTurn, fallbackEngine: string): Promise<TakeoverPlan> {
  const { ctx, state, failover } = turn;
  const { engine, entry, channelMeta, meta, threadKey } = ctx;
  const { model } = state;
  // The runtime target a license other than the turn's own runs in: the SAME machine boundary,
  // with the credential facts re-pointed at that license — which login its container run is
  // relayed and which directory holds its sessions. Without this a move from one Codex license to
  // another would run in the first license's directory, as its login. Everything below spawns,
  // probes and mints for the FALLBACK license, so it reads that license's view of the runtime.
  const target: RunTarget = fallbackEngine === ctx.target.meta?.engine ? ctx.target : (engineRuntimeTarget as Untyped)(ctx.target, fallbackEngine);
  // A license of the same harness continues the turn's own picks: the model and effort somebody
  // chose stay (the queue only holds licenses that can serve a picked model). Another harness
  // cannot, so it runs on its own defaults.
  const sameHarnessMove: boolean = sameHarness(engine, fallbackEngine);
  assertChannelEngineApproved((await getChannelMeta(entry.slug)) ?? channelMeta, fallbackEngine);
  const adapter: Record<string, any> = requireAdapter(fallbackEngine);
  // This turn runs on the FALLBACK engine. Another license of the same harness keeps the turn's
  // model and effort when it can serve them. Another harness cannot use the resolved `model`
  // (picked for the engine that just failed) — it gets the channel's own override only if that
  // belongs to its model family (a Claude model would be rejected by `codex -m`, and vice versa),
  // else its gateway default.
  // A default the license no longer lists (its model list was edited) is no default at all.
  const gatewayDefaultModel: string = [getDefaultModel(fallbackEngine)].find((m) => m && modelBelongsToEngine(m, fallbackEngine)) || "";
  // "The turn's model" is one somebody picked, or — when the license has no default of its own —
  // the default the turn was already running on.
  const keepsTurnModel = sameHarnessMove && Boolean(model) && modelBelongsToEngine(model, fallbackEngine)
    && (Boolean(failover.pickedModel) || !gatewayDefaultModel);
  const startModel: string = keepsTurnModel ? model
    : meta.model && modelBelongsToEngine(meta.model, fallbackEngine) ? meta.model : gatewayDefaultModel;
  // The pinned-model rule (./failover.ts): a license that would run the turn on another model
  // than the one a person picked does not take it. The queue only holds licenses that served
  // that model when the turn started (./candidates.ts); this asks the license as it is now,
  // before anything is minted for it, and the walk goes on to the next one.
  const modelPin = { modelPinnedByUser: failover.modelPinnedByUser, model };
  if (!mayRunOnModel(modelPin, startModel)) {
    throw Object.assign(new Error(`${engineLabel(fallbackEngine)} cannot run ${model}, the model picked for this turn`), { details: { engine: fallbackEngine, pinnedModel: model } });
  }
  return {
    engine: fallbackEngine, adapter, target, sameHarnessMove, keepsTurnModel, model: startModel, gatewayDefaultModel, modelPin,
    sessionKey: `${threadKey}::${fallbackEngine}-fallback`,
  };
}

/**
 * Remint for the engine that will actually execute: the gateway MCP authorizes engine-scoped
 * mutations from this signed engine claim, so reusing the failed engine's token would cross that
 * authority boundary even though a different runner executes. The conversation's selected
 * connections are ONE list whichever harness runs; the fallback reports what it cannot open of
 * it, and once the fallback has answered the thread is told when that differs from what it was
 * told before.
 */
async function mintTakeoverMcp(turn: AttemptLoopTurn, plan: TakeoverPlan): Promise<TakeoverMcp> {
  const { ctx, io } = turn;
  const { meta, mcpRuntimeInput, grantArtifacts, isolatedRuntime } = ctx;
  const { engine: fallbackEngine, target, adapter: fallbackAdapter } = plan;
  const fallbackMcpRuntime: Record<string, any> = await (buildEngineMcpRuntime as Untyped)({ ...mcpRuntimeInput, approvalPosture: approvalPostureFor(meta), pluginRuntime: grantArtifacts.pluginRuntime, engine: fallbackEngine, target, allowedMcps: meta[fallbackAdapter.mcpMetaKey] || [], connectionList: meta.allowedMcps || [] });
  if (fallbackMcpRuntime.relayJti) io.relayJtis.push(fallbackMcpRuntime.relayJti);
  // The fallback resolves the OTHER engine's own selections, so it reports its own drops. The
  // turn's own note is not carried over: this answer came from the fallback.
  const dropNote = await io.reportRejectedMcps(fallbackMcpRuntime.rejectedMcps, fallbackEngine);
  if (isolatedRuntime) noteChannelMcpHosts(target, mcpConfigUrls(fallbackMcpRuntime.mcpConfigJson));
  return { runtime: fallbackMcpRuntime, dropNote };
}

/** Its session, hand-over, effort, confinement, credential and config file, then the notes. */
async function launchTakeover(turn: AttemptLoopTurn, plan: TakeoverPlan, minted: TakeoverMcp, note: string, failureContext: string): Promise<TakeoverLaunch> {
  const { ctx, io } = turn;
  const { engine, entry, meta, getFallbackContext, getForkFallbackContext, effortForModel, onRuntimeResolved, runtimeSignal, codexWritable, claudeCredentialFor } = ctx;
  const { engine: fallbackEngine, adapter: fallbackAdapter } = plan;
  const prior: string | null = await getSession(entry.slug, plan.sessionKey);
  // A FRESH fallback session can't resume the failed engine's conversation, so without help it
  // starts blind. Hand it the thread transcript (lazily fetched by the caller) so it can read
  // the thread and continue the SAME conversation. A prior fallback session kept the context
  // across turns and gets none; without a fetcher, or with an empty thread, there is none to hand.
  // Read once, on the first FRESH attempt: now when there is no prior session, or later when the
  // prior one turns out to be gone. That heal starts fresh with the thread like the turn's own
  // session heal does, and is told the same thing a first takeover is, because that is what it
  // is: a session new to this conversation, continuing it after another license.
  // A FORK turn: the source session belongs to the license that failed, so this one cannot fork
  // it natively. The copy of the source thread's history the caller kept for a refused fork
  // stands in for it, ahead of the fork's own thread.
  let handOverOnce: Promise<HandOver | null> | null = null;
  const handOver = () => (handOverOnce ||= (async () => {
    const forkHistory = getForkFallbackContext ? await getForkFallbackContext().catch(() => "") : "";
    const transcript = getFallbackContext ? await getFallbackContext().catch(() => "") : "";
    const context = `${forkHistory || ""}${transcript || ""}`;
    return context ? { context, from: engineLabel(engine), reason: failureContext } : null;
  })());
  if (!prior) await handOver();
  const fallbackDefaultEffort: string = (plan.keepsTurnModel && effortForModel(plan.modelPin.model)) || getDefaultEffort(fallbackEngine);
  const effortFor = (forModel: string): string => (fallbackDefaultEffort && effortBelongsToModel(fallbackDefaultEffort, fallbackEngine, forModel) ? fallbackDefaultEffort : fallbackEffortFor(fallbackEngine, forModel));
  try { onRuntimeResolved?.({ engine: fallbackEngine, model: plan.model, effort: effortFor(plan.model), ...runtimeSignal }); } catch { /* non-fatal */ }
  const confinement: Record<string, any> = fallbackAdapter.compileConfinement({ allowNetwork: Boolean(meta.allowNetwork), writable: codexWritable });
  if (!confinement.supported) throw new Error(`${confinement.reason}. ${fallbackAdapter.label} fallback was refused.`);
  // The credential of the license that RUNS, resolved exactly as for a turn of its own (the
  // credential stage, run-stages/session.ts): the same memoized resolver, the same container
  // fail-closed with the remedy named, the same relay placeholder behind the egress proxy. The
  // license that uses the gateway's own Claude login gets its relay, which the turn never resolved
  // when its own license was another one. Every other license gets none here: it resolves its own
  // sign-in at its own spawn, from `target` above (a Claude license its own relay placeholder, a
  // Codex license the login of the directory the target was re-pointed at). The login of the
  // license that just failed is never handed on.
  const { claudeOauthToken, claudeTokenFp } = claudeCredentialFacts(await claudeCredentialFor(fallbackEngine));
  // The fallback harness gets its OWN config file, from the payload reminted for it above. Same
  // lazy placement as the turn's own: past every fail-closed check, immediately before the spawn,
  // so a token file never lands on disk for a fallback that was refused. A file-transport engine
  // (Claude, Qwen) reads it via --mcp-config; an argv-transport one (Codex) returns "" and builds
  // its servers from the runtime bag instead; a home-file one gets its own private run HOME, after
  // the work folder passed the Antigravity configuration check (gateway/agy-run-home.ts).
  const { runtime } = minted;
  const configFile = await io.materializeMcpConfig(fallbackEngine, runtime.mcpConfigJson);
  // Say so in the answer the reader keeps. This was the gap users saw: a failover turn streamed
  // Claude's words under nothing at all, because the note lived only on the finished `content`,
  // and a streamed answer is written from the stream. Announced here — after every check that
  // could still refuse the fallback — so it never promises an engine that then does not run.
  if (note) io.announceAnswerNote(note);
  if (minted.dropNote) io.announceAnswerNote(minted.dropNote);
  return {
    prior, handOver, effortFor, confinement, claudeOauthToken, claudeTokenFingerprint: claudeTokenFp,
    mcp: {
      configFile, configJson: runtime.mcpConfigJson,
      configFingerprint: runtime.mcpConfigFingerprint, gatewayCapability: runtime.gatewayCapability,
      pluginServers: runtime.pluginServers || [], managedServers: runtime.managedServers || [],
    },
  };
}

/**
 * The attempt on the license's own session, healed once when that session is gone, and retried
 * once on the license's gateway default when the harness rejected the model before executing.
 */
async function runTakeoverAttempt(turn: AttemptLoopTurn, plan: TakeoverPlan, launch: TakeoverLaunch, walk: { spawned: boolean }): Promise<{ result: AttemptResult; model: string; modelNote: string }> {
  const { ctx, io } = turn;
  const { entry, threadKey, turnText, onRuntimeResolved, runtimeSignal, channelId, authorId, origin } = ctx;
  const { engine: fallbackEngine, modelPin } = plan;
  const { prior, effortFor } = launch;
  // What a takeover owns (./attempt.ts runs it): the SAME machine boundary with the credential
  // facts re-pointed, the config file, payload and capability reminted for it above, always
  // cold, on its own session key. Its prompt is the one chain every attempt has; what is
  // inherently a takeover's is named here:
  //   - `handOver`: a session that starts on another license is told whose conversation it
  //     continues and why;
  //   - `compact` is never set: the harness's own `/compact` works on the thread's own session,
  //     which no other license can open, so such a turn has no candidates at all (./candidates.ts);
  //   - `forkSourceSessionId` is always "": a session of one license cannot be forked by another.
  //     A fresh takeover session therefore continues no source session, and leads with the
  //     memory catalog by the same rule as any fresh session that does not fork.
  const exec = async (fbSid: string, fbFresh: boolean, modelOverride: string) => runAttempt(turn, {
    kind: "takeover", walk,
    engine: fallbackEngine, adapter: plan.adapter, target: plan.target, confinement: launch.confinement,
    session: { id: fbSid, fresh: fbFresh }, sessionKey: plan.sessionKey,
    model: modelOverride, effort: effortFor(modelOverride),
    request: turnText, handOver: fbFresh ? await launch.handOver() : null,
    compact: false, forkSourceSessionId: "",
    claudeOauthToken: launch.claudeOauthToken, claudeTokenFingerprint: launch.claudeTokenFingerprint,
    preferCold: true, keepAliveMs: 0,
    mcp: launch.mcp,
  });
  const execWithSessionHeal = async (modelOverride: string) => {
    try {
      return await withTransientRetry(turn, fallbackEngine, () => exec(prior || "", !prior, modelOverride));
    } catch (error) {
      if (!prior || !isSessionNotFound(error as TurnError)) throw error;
      return withTransientRetry(turn, fallbackEngine, () => exec("", true, modelOverride)); // stored fallback thread expired — start fresh once
    }
  };
  try {
    return { result: await execWithSessionHeal(plan.model), model: plan.model, modelNote: "" };
  } catch (caught) {
    const err = caught as TurnError;
    const defaultModel = replaySafeGatewayDefaultModel(err, { engine: fallbackEngine, model: plan.model, defaultModel: plan.gatewayDefaultModel });
    if (!defaultModel || !mayRunOnModel(modelPin, defaultModel)) throw err;
    const rejectedModel = plan.model;
    console.warn(`[gateway] ${fallbackEngine} fallback rejected model ${rejectedModel} before execution in ${entry.slug} — retrying with gateway default ${defaultModel}`);
    await logEvent("run_model_fallback", { channel: channelId, author: authorId, slug: entry.slug, threadKey, origin, engine: fallbackEngine, fromModel: rejectedModel, toModel: defaultModel, crossEngineFallback: true });
    try { onRuntimeResolved?.({ engine: fallbackEngine, model: defaultModel, effort: effortFor(defaultModel), ...runtimeSignal }); } catch { /* non-fatal */ }
    // Told to the delivery layer BEFORE the retry spawns, because a streamed answer is written
    // from the live stream: a note added to the finished `content` below never reaches the message
    // a streamed turn produced. Nothing has streamed yet (the rejection landed before generation),
    // so it lands as the head of the answer. `content` keeps it too — for every surface that
    // has no stream to write into.
    io.announceAnswerNote(gatewayDefaultModelNote(rejectedModel, defaultModel));
    try {
      const result = await execWithSessionHeal(defaultModel);
      return { result, model: defaultModel, modelNote: gatewayDefaultModelNote(rejectedModel, defaultModel) };
    } catch (caughtDefault) {
      const defaultModelError = caughtDefault as TurnError;
      if (defaultModelError?.code === "channel_spending_limit" || (defaultModelError?.details?.incompleteTurn && !defaultModelError.details.replaySafe)) throw defaultModelError;
      console.warn(`[gateway] gateway-default fallback model ${defaultModel} also failed (${defaultModelError.message}) — preserving the original model error`);
      err.details = { ...(err.details || {}), defaultModel, defaultModelError: defaultModelError.message };
      throw err;
    }
  }
}

/** Checks the answer, makes the license's session the thread's, and assembles the result. */
async function settleTakeover(turn: AttemptLoopTurn, plan: TakeoverPlan, { result, model, modelNote, prior, note, mcpDropNote }: {
  result: AttemptResult; model: string; modelNote: string; prior: string | null; note: string; mcpDropNote: string;
}): Promise<AttemptResult> {
  const { entry, threadKey, sessionGen, runtimeStampFor, pinnedSelection } = turn.ctx;
  const fallbackEngine = plan.engine;
  assertCompletedTurn(result, fallbackEngine, prior || "");
  if (result.sessionId && await (promoteFallbackSession as Untyped)(entry.slug, threadKey, fallbackEngine, result.sessionId, sessionGen, runtimeStampFor(fallbackEngine))
    && pinnedSelection && sameHarness(fallbackEngine, pinnedSelection.engine)) {
    (recordSelectionMove as Untyped)(entry.slug, threadKey, { ...pinnedSelection, license: fallbackEngine });
  }
  return assembleTakeoverResult(turn, {
    result: transientRetryNote(turn, fallbackEngine, result), engine: fallbackEngine, model, isNew: !prior,
    note, mcpDropNote, modelNote, licenseSwitched: plan.sameHarnessMove,
  });
}
