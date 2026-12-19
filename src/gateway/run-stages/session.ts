// Stages 14 to 17 of a turn: the session it resumes or starts, the model it runs, the Claude
// credential of the license that will actually run, and the thread's history carried to where the
// turn runs.
//
// The session stage is the first to write the session table, and it settles which license runs:
// an existing thread keeps the license its session was born under unless this thread or run named
// another. Everything after it reads the license as final.
import { workIntent } from "../chat-work.ts";
import { supportsPersistentEffort } from "../../engines/persistent-effort.ts";
import { takeFollowDefault } from "../default-license.ts";
import { resolveSession, resetSession, getSession, getSessionEngine, getSessionRuntime, saveSession, promoteFallbackSession, sessionGeneration, dropMintedSession } from "../sessions.js";
import { carrySession } from "../session-carry.js";
import { abortPooled } from "../../engines/session-pool.js";
import { adapterFor, currentModelFor, engineSupports, fallbackTargets, harnessOf, modelBelongsToEngine, effortBelongsToModel, fallbackEffortFor } from "../../engines/registry.js";
import { getDefaultModel, getDefaultEffort, isEngineEnabled, ENGINES, storedDefaultModel } from "../../config/settings.js";
import { claudeTokenFingerprint } from "../claude-token-relay.js";
import { getThreadModel, getThreadEffort, getThreadSkillModel, markRetiredModelNoted, storedThreadModels } from "../thread-engine.js";
import { channelMetaRow, getChannelMeta } from "../../config/store.js";
import { turnRuntimeFacts } from "../runtime-provenance.ts";
import { apiRunEffortRefusal } from "../api-run-effort.ts";
import { licensePoolCandidates } from "../license-pool.js";
import { isChannelEngineApproved } from "../channel-engines.js";
import type { AfterCredential, AfterFolder, AfterModel, AfterSession, CarryFacts, ClaudeRelay, CredentialFacts, ModelFacts, SessionFacts, Untyped } from "./types.ts";

// Which engine does an EXISTING thread's turn actually run on? A thread sticks to the engine that
// owns its session: flipping the channel/global harness must not force-reset a live conversation
// (a session id can't resume cross-engine, so a "switch" means a fresh session and losing the
// thread's context). Only an EXPLICIT ask for this thread/run — a "claude"/"codex" directive, the
// /model wizard's thread scope, or a per-run API engine override — switches it; the caller then
// starts the fresh session (and replays the thread transcript into it, like a session heal). The
// A successful automatic failover re-stamps the thread with the answering engine, so it too
// continues on that engine. New or unlabeled (pre-v4) sessions have nothing to stick to.
export function decideThreadEngine({ requested, sessionEngine, isNew, explicit }: { requested: string; sessionEngine: string; isNew: boolean; explicit: boolean }): { engine: string; switch: boolean } {
  if (isNew || !sessionEngine || sessionEngine === requested) return { engine: requested, switch: false };
  // A row stamped by a harness this build does not ship (a retired engine, engines/retired.js)
  // has nothing to stick to: no adapter can open its session id. The thread moves onto the
  // requested engine exactly like an explicit switch — fresh session, transcript replayed —
  // instead of ending every later turn on an engine that no longer exists.
  if (!adapterFor(sessionEngine)) return { engine: requested, switch: true };
  return explicit ? { engine: requested, switch: true } : { engine: sessionEngine, switch: false };
}

/** A side question that cannot fork the thread's session: the words say why, and nothing ran. */
export const SIDE_QUESTION_REFUSED = "side_question_refused";
const sideQuestionRefusal = (message: string) => Object.assign(new Error(message), { code: SIDE_QUESTION_REFUSED, details: { endsTurn: true } });

// A side question forks the thread's session where that session lives. It must still be the
// session the question was asked about, on the same license, in the same place: the same backend
// (a `/sudo` thread's session lives on the host, a side question always runs in the container)
// and, in a container, the same author lane — a member's side question never reads an admin's
// session history, exactly as a member's turn never resumes it (the scope check below).
async function assertSideQuestionSource(ctx: AfterFolder): Promise<void> {
  const { entry, settingsKey, forkSourceSessionId, target, engine, sharesChannelHistory } = ctx;
  const current = await getSession(entry.slug, settingsKey);
  const owner = await getSessionEngine(entry.slug, settingsKey);
  if (!current || current !== forkSourceSessionId || owner !== engine) {
    throw sideQuestionRefusal("The conversation in this thread changed while your side question was being prepared. Ask it again.");
  }
  const stamp = await getSessionRuntime(entry.slug, settingsKey) as Record<string, any> | null;
  if ((stamp?.backend || "host") !== target.backend) {
    throw sideQuestionRefusal("This thread's conversation runs outside the channel container (a `/sudo` thread), so a side question cannot read it.");
  }
  if (target.backend === "container" && target.runtimeScope) {
    const shared = sharesChannelHistory(engine) && (stamp?.history === "channel-v1" || stamp?.scope === "project");
    if ((stamp?.scope || "admin") !== target.runtimeScope && !shared) {
      throw sideQuestionRefusal("This thread's conversation belongs to another runtime lane (an admin's session), so your side question cannot read it.");
    }
  }
}

export async function resolveThreadSession(ctx: AfterFolder): Promise<SessionFacts> {
  if (ctx.sideQuestion) await assertSideQuestionSource(ctx);
  const { threadKey, signal, overrides, presetSessionId, entry, channelMeta, nativeCompact, compactSession, engineExplicit, threadEngine, channelEngine, target, sharesChannelHistory, runtimeStampFor } = ctx;
  let { engine, forkSourceSessionId } = ctx;
  // A non-forking adapter receives only a bounded copy of the caller's own visible exchanges.
  // Source id and lane were still checked above, but this child must start a fresh session.
  if (ctx.sideQuestion && !engineSupports(engine, "nativeFork")) forkSourceSessionId = "";
  // A caller may pre-mint the session id (the HTTP run API does, so it can hand back a resume
  // command before the run finishes). Treat it as a NEW session — Claude then CREATES it via
  // --session-id instead of trying to resume a non-existent id — and persist it so later turns in
  // this thread resume the same conversation. Only pass this for a brand-new threadKey.
  // `sessionEngine` = the harness that owns the resolved session ("" for a pre-v4/legacy row, or a
  // brand-new one which is stamped with `engine` on mint). A new/preset session already runs under
  // `engine`, so default to it and only learn otherwise from an EXISTING row below.
  let sessionId: string, isNew: boolean, sessionEngine = engine, switchedEngine = false, sessionRuntime = "";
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
  // explicit thread/runtime choice still wins, including a thread-scoped model selection and a
  // model named for this run.
  if (!nativeCompact && !presetSessionId && !engineExplicit) {
    const previousEngine = await getSessionEngine(entry.slug, threadKey);
    const legacyFallback = fallbackTargets(previousEngine).find((id: string) => isEngineEnabled(id) && isChannelEngineApproved(channelMeta, id));
    const pinnedModel = overrides?.model || await getThreadModel(entry.slug, threadKey);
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
  return { sessionId, isNew, sessionEngine, switchedEngine, sessionRuntime, sessionGen, engine, forkSourceSessionId };
}

export async function resolveModel(ctx: AfterSession): Promise<ModelFacts> {
  const { threadKey, overrides, onRuntimeResolved, entry, meta, engine, runtimeSignal } = ctx;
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
  // A model the gateway retired runs as its successor whichever layer named it — a per-run API
  // override merged into `meta` included (engines/retired-models.ts; the stored layers already
  // read that way).
  const layers = [threadModel, threadSkillModel, meta.model, gatewayDefaultModel].map((m) => (m ? currentModelFor(m, engine) : m));
  const chosen = layers.findIndex((m) => m && modelBelongsToEngine(m, engine));
  const model: string = chosen < 0 ? "" : layers[chosen];
  const retiredModelNote = chosen < 0 ? "" : retiredModelNoteFor({ slug: entry.slug, threadKey, engine, layer: chosen, model, apiModel: overrides?.model || "" });
  const gatewayDefaultEffort = getDefaultEffort(engine);
  const goal = workIntent(ctx.chatInput)?.goal;
  const goalEffort = (selectedModel: string) => goal && supportsPersistentEffort(harnessOf(engine), selectedModel);
  const effortForModel = (selectedModel: string): string => goalEffort(selectedModel) ? "persistent"
    : [threadEffort, meta.effort, gatewayDefaultEffort].find((e) => e && effortBelongsToModel(e, engine, selectedModel))
      || fallbackEffortFor(engine, selectedModel);
  // The run API's own `effort` is a pin: one the model above does not offer would be skipped for
  // the default just above, so the job fails with the reason instead. The API refuses the same
  // sentence at admission whenever it knows the model; this is the continued conversation, whose
  // license or thread model is only known now.
  if (ctx.origin === "api_foreground") {
    const unoffered = apiRunEffortRefusal(overrides?.effort, engine, model);
    if (unoffered) throw new Error(unoffered);
  }
  // Status/dashboard lifecycle signal: the turn's engine and model are final once the thread's
  // engine is decided, so announce them NOW, before the Claude relay, the egress grants and the MCP
  // assembly below (several seconds on a cold container) — the native status line must carry the
  // configured model from its first write (SLK-205), not a generic label until the spawn. A later
  // failover, license move or session swap re-labels through its own emission. Best-effort so a
  // display-layer callback can never prevent an engine run.
  try { onRuntimeResolved?.({ engine, model, effort: effortForModel(model), ...runtimeSignal }); } catch { /* non-fatal */ }
  // Where each value comes from, for every attempt's runtime note: the settings layer's read of
  // the thread on the STORED record (what list_settings reports), plus what only this run knows.
  const runtimeFacts = await turnRuntimeFacts({
    slug: entry.slug, sessionKey: threadKey, stored: await getChannelMeta(entry.slug).catch(() => null), meta,
    overrides: goalEffort(model) ? { ...overrides, effort: "persistent" } : overrides,
    engine, model, effort: effortForModel(model), gatewayDefault: { model: gatewayDefaultModel, effort: gatewayDefaultEffort },
    skillModel: model && model === threadSkillModel && model !== threadModel ? model : "",
  });
  return { threadModel, threadEffort, threadSkillModel, gatewayDefaultModel, model, gatewayDefaultEffort, effortForModel, runtimeFacts, retiredModelNote };
}

// The one sentence a thread gets when the model it would have run on was retired
// (engines/retired-models.ts) and its successor answers instead: said once per thread and retired
// model, whichever layer named it (the thread's pin, its skill model, the conversation's default or
// a per-run API override, the gateway default). "" when the chosen model was stored as it runs.
function retiredModelNoteFor({ slug, threadKey, engine, layer, model, apiModel }: { slug: string; threadKey: string; engine: string; layer: number; model: string; apiModel: string }): string {
  const stored = storedThreadModels(slug, threadKey);
  const storedMeta = (): string => {
    try { return String(JSON.parse(channelMetaRow(slug)?.data || "{}")?.model || ""); } catch { return ""; }
  };
  const raw = [apiModel ? "" : stored.model, stored.skillModel, apiModel || storedMeta(), storedDefaultModel(engine)][layer] || "";
  if (!raw || raw === model || currentModelFor(raw, engine) !== model || stored.noted === raw) return "";
  markRetiredModelNoted(slug, threadKey, raw);
  return `ℹ️ _${raw} was retired — this thread now runs on ${model}._\n\n`;
}

/**
 * Drop the session row a turn minted for an engine that never started: its harness stamp must not
 * outlive the turn. Never throws.
 */
export async function dropMintedTurnSession({ slug, threadKey, sessionId, engine }: { slug: string; threadKey: string; sessionId: string; engine: string }): Promise<void> {
  try {
    if (await dropMintedSession(slug, threadKey, sessionId)) {
      console.log(`[gateway] ${slug}/${threadKey}: dropped the ${engine} session minted for a turn that never started`);
    }
  } catch (e: any) {
    console.warn(`[gateway] ${slug}/${threadKey}: could not drop the unused session: ${e?.message || e}`);
  }
}

export async function resolveClaudeCredential(ctx: AfterModel): Promise<CredentialFacts> {
  const { threadKey, overrides, presetSessionId, entry, channelMeta, nativeCompact, engine, enginePinnedByUser, licensePool, selectionHarness, sessionId, isNew, claudeCredentialFor } = ctx;
  // A row THIS turn minted carries its harness stamp before anything has run. If the turn dies
  // before its engine process ever starts, the stamp must not outlive it — see dropMintedSession.
  // The two pre-spawn gates (the Claude relay just below, and the backend credential/warm-up inside
  // the orchestrator's main try, which tracks whether the engine started) are what this exists for.
  const mintedThisTurn = isNew && !presetSessionId;

  // The Claude credential for the harness that will actually run — settled only now (see above).
  let claudeRelay: ClaudeRelay | undefined;
  // A sign-in this turn's license does not have, found before the selection's other licenses are
  // known. It is held until they are (the credential gate inside the main try): a selection with
  // another license of this harness hands the turn to it instead of ending here.
  let heldCredentialError: CredentialFacts["heldCredentialError"] = null;
  try {
    claudeRelay = await claudeCredentialFor(engine);
  } catch (error: any) {
    // This relay gate precedes model resolution and the main run try. Preserve a person's
    // engine/model pin for the reply without reclassifying configuration as provider failure.
    if (error?.details?.runtimeCredential) {
      const requestedModel = overrides?.model || await getThreadModel(entry.slug, threadKey);
      const pinnedModel = requestedModel && modelBelongsToEngine(requestedModel, engine) ? requestedModel : "";
      if (enginePinnedByUser || pinnedModel) {
        error.details = { ...error.details, runtimePinned: true, pinnedEngine: engine, pinnedModel };
      }
      const poolWaiting = nativeCompact || ctx.sideQuestion ? [] : (licensePoolCandidates as Untyped)({ engine, pool: harnessOf(engine) === selectionHarness ? licensePool : "", meta: channelMeta, model: pinnedModel });
      if (poolWaiting.length) heldCredentialError = error;
    }
    if (!heldCredentialError) {
      // No engine has started this early, so a row this turn minted is always unused here.
      if (mintedThisTurn) await dropMintedTurnSession({ slug: entry.slug, threadKey, sessionId, engine });
      throw error;
    }
  }
  return { mintedThisTurn, claudeRelay, heldCredentialError, ...claudeCredentialFacts(claudeRelay) };
}

/**
 * What an attempt hands its harness of the Claude credential `claudeCredentialFor` resolved for
 * the license that runs it: the turn's own attempt above, and a license or harness that takes
 * the turn over (run-attempts/takeover.ts). No relay (a license that resolves its own sign-in at
 * its spawn, or a host run) is no token and no fingerprint.
 */
export function claudeCredentialFacts(claudeRelay: ClaudeRelay | undefined): Pick<CredentialFacts, "claudeOauthToken" | "claudeTokenFp"> {
  const claudeOauthToken = claudeRelay?.token || "";
  // What the warm pool keys on: the login's SOURCE and the expiry of the token this turn was
  // handed, never the token text. A refresh moves the expiry, which retires a warm process still
  // holding the old token — it cannot refresh one itself, an env token has no refresh half.
  const claudeTokenFp = claudeTokenFingerprint(claudeRelay);
  return { claudeOauthToken, claudeTokenFp };
}

export async function carryThreadHistory(ctx: AfterCredential): Promise<CarryFacts> {
  const { threadKey, signal, onEvent, presetSessionId, entry, engine, target, cwd, sessionId, isNew, switchedEngine, sessionEngine, sessionRuntime, sessionGen, runtimeStampFor, seams } = ctx;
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
    }, seams.warmupNoticeMs);
    carryTimer.unref?.();
    let carried: { direction?: string } | null = null;
    try {
      carried = await (carrySession as Untyped)({
        engine, sessionId, cwd, storedRuntime: sessionRuntime, target, slug: entry.slug, threadKey, signal,
        // The other side of the carry comes from the SAME resolver as this turn's target, so a test's
        // fake runtime is never mixed with the real backend (which would start a real container).
        resolveFor: seams.resolveRuntime,
        announce: (text: string) => {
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
      await (saveSession as Untyped)(entry.slug, threadKey, sessionId, sessionEngine, sessionGen, runtimeStampFor(sessionEngine));
    }
  }
  return { sessionCarried };
}
