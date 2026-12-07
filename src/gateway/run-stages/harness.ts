// Stages 5 to 9 of a turn: which license of which harness runs it, and every reason that choice
// can end the turn before anything is provisioned or billed.
//
// The order is the precedence. The selection is made first because every refusal names the
// license it concerns; a sudo thread refuses a delegated request and a non-admin before `/compact` or a switched-off
// harness is looked at; a switched-off harness is substituted before the channel's approved list
// is asked, so an explicit unapproved request is refused and never quietly substituted.
import { getEngine, getEnginePool, isEngineEnabled, getEnabledEngines, ENGINES } from "../../config/settings.js";
import { engineSupports, requireAdapter, engineLabel, sameHarness, harnessOf, isLicenseTemplate, licenseTemplateRefusal, modelBelongsToEngine } from "../../engines/registry.js";
import { harnessLabel, isLicenseShapedId } from "../../engines/license-state.js";
import { getThreadEngine, getThreadLicensePool, getThreadModel } from "../thread-engine.js";
import { getSession, getSessionEngine, getSessionRuntime } from "../sessions.js";
import { LICENSE_POOL_ANY, licensePoolCandidates, readLicensePool } from "../license-pool.js";
import { licensesKeepingModel } from "../run-attempts/failover.ts";
import { poolAfterSessionMove, selectionSessionLicense } from "../selection-session.ts";
import { assertChannelEngineApproved, isChannelEngineApproved } from "../channel-engines.js";
import { logEvent } from "../../util/logger.js";
import { isDelegatedOrigin } from "../origins.ts";
import { DELEGATED_SUDO_REFUSAL } from "../delegated-sudo.ts";
import { refuse } from "./pipeline.ts";
import type { Refusal } from "./pipeline.ts";
import type { AfterCompact, AfterSelection, AfterSubstitute, AfterSudo, CompactFacts, HarnessApprovalFacts, SelectionFacts, SubstituteFacts, Untyped } from "./types.ts";

/** A stage that only refuses adds nothing. */
type NoFacts = Record<string, never>;

export async function selectLicense(ctx: AfterSudo): Promise<SelectionFacts> {
  const { threadKey, overrides, presetSessionId, forkSourceSessionId, entry, meta, channelMeta } = ctx;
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
  return { threadEngine, channelEngine, engine, licensePool, selectionHarness, engineExplicit, enginePinnedByUser, pinnedSelection, requestedEngine };
}

export async function refuseUnauthorizedSudo(ctx: AfterSelection): Promise<NoFacts | Refusal> {
  const { channelId, authorId, origin, sudoScheduleId, entry, engine, sudoKey, sudoThread, sudoSchedule, sudoQuestion, trustedAdminAuthor } = ctx;
  // A request asked through an intermediary (my_conversations, a voice call) is never run in a
  // sudo thread, whoever asked: refused, not moved to the container (../delegated-sudo.ts).
  if (isDelegatedOrigin(origin) && (sudoThread || sudoQuestion || sudoScheduleId)) {
    await logEvent("sudo_thread_delegated_rejected", { channel: channelId, slug: entry.slug, author: authorId, threadKey: sudoKey, origin });
    return refuse({
      slug: entry.slug, cwd: "", model: "", engine, content: `⛔ ${DELEGATED_SUDO_REFUSAL}`,
      accessRefused: true, sudoThread, sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0,
    });
  }
  // A sudo thread is admin-only even if the channel itself admits this author. Return a normal
  // result instead of throwing: unattended delivery and non-Slack surfaces can present the same
  // explicit denial without starting diagnosis or provisioning any runtime state.
  if ((sudoThread && !trustedAdminAuthor) || (sudoScheduleId && !sudoSchedule) || (sudoQuestion && !trustedAdminAuthor)) {
    await logEvent(sudoScheduleId ? "schedule_sudo_rejected" : "sudo_thread_message_rejected", {
      channel: channelId, slug: entry.slug, author: authorId, threadKey: sudoKey, origin,
      ...(sudoScheduleId ? { scheduleId: sudoScheduleId } : {}),
    });
    return refuse({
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
    });
  }
  return {};
}

export async function resolveCompactSession(ctx: AfterSelection): Promise<CompactFacts | Refusal> {
  const { threadKey, presetSessionId, forkSourceSessionId, entry, nativeCompact, engineExplicit } = ctx;
  let { engine } = ctx;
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
    if (refusal) return refuse({
      slug: entry.slug, cwd: "", model: "", engine: effectiveEngine, content: refusal,
      engineRefused: engineDisabled,
      sessionId: id || null, isNew: false, usage: {}, costUSD: 0, durationMs: 0,
    });
    compactSession = { sessionId: id, isNew: false, engine: owner || effectiveEngine,
      runtime: JSON.stringify(await getSessionRuntime(entry.slug, threadKey)) };
    engine = effectiveEngine;
  }
  return { compactSession, engine };
}

export async function substituteDisabledHarness(ctx: AfterCompact): Promise<SubstituteFacts | Refusal> {
  const { threadKey, overrides, forkSourceSessionId, entry, channelMeta, licensePool, enginePinnedByUser } = ctx;
  let { engine, engineExplicit } = ctx;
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
      return refuse({
        slug: entry.slug, cwd: "", model: "", engine,
        content: `${engineLabel(engine)} is disabled in gateway Settings. Enable it or select another harness for this thread.`,
        sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0, engineRefused: true,
      });
    }
    // The selection's own other licenses first, then any license of the same harness — the
    // conversation keeps its harness whenever one of its licenses can still run — then anything.
    const usableHere = (id: string) => isChannelEngineApproved(channelMeta, id) && (!requireAdapter(id).channelScoped || channelMeta.codexAuthSource === "channel");
    const enabledEngines = getEnabledEngines();
    // The model a PERSON picked for this thread or run, read as the model stage will read it. The
    // pinned-model rule (run-attempts/failover.ts) holds here too: only a license that serves it
    // may stand in, so the turn is never quietly answered by another model.
    const requestedModel: string = overrides?.model || await getThreadModel(entry.slug, threadKey);
    const pinnedModel = requestedModel && modelBelongsToEngine(requestedModel, engine) ? requestedModel : "";
    const sameHarnessSubstitute = licensesKeepingModel([
      ...(licensePoolCandidates as Untyped)({ engine, pool: licensePool, meta: channelMeta }) as string[],
      ...enabledEngines.filter((id: string) => sameHarness(id, engine) && usableHere(id)),
    ], pinnedModel, (license, model) => modelBelongsToEngine(model, license))[0] || "";
    // A harness a PERSON pinned for this thread or run is never traded for the other one: with no
    // license of that harness left to run on, the turn says so instead of being quietly answered
    // by a harness nobody asked for. Channel and gateway defaults are not pins and keep moving.
    if (!sameHarnessSubstitute && pinnedModel) {
      return refuse({
        slug: entry.slug, cwd: "", model: "", engine,
        content: `${engineLabel(engine)} is disabled in gateway Settings and no other ${harnessLabel(harnessOf(engine))} license can run \`${pinnedModel}\`, the model picked for this ${overrides?.model ? "run" : "thread"}. Enable it, or pick another model or harness.`,
        sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0, engineRefused: true,
      });
    }
    if (!sameHarnessSubstitute && enginePinnedByUser) {
      return refuse({
        slug: entry.slug, cwd: "", model: "", engine,
        // A license-only template (Antigravity's own id) is never switched on: name the remedy.
        content: isLicenseTemplate(engine) ? licenseTemplateRefusal(engine)
          : `${engineLabel(engine)} is disabled in gateway Settings and no other ${harnessLabel(harnessOf(engine))} license can run here. Enable it or select another harness for this thread.`,
        sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0, engineRefused: true,
      });
    }
    const substitute = sameHarnessSubstitute || enabledEngines.find(usableHere) || "";
    // An administrator-added license that is switched off never runs, even with nothing to run
    // instead: the egress proxy no longer swaps its credential (egress/grants.js), so starting it
    // would only fail on its first request with a sign-in error that names the wrong problem.
    if (!substitute && isLicenseShapedId(engine)) {
      return refuse({
        slug: entry.slug, cwd: "", model: "", engine,
        content: `${engineLabel(engine)} is disabled in gateway Settings and nothing else is approved to run here. Enable it, or select another harness for this conversation.`,
        sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0, engineRefused: true,
      });
    }
    if (substitute && substitute !== engine) {
      console.warn(`[gateway] ${entry.slug}/${threadKey}: harness ${engine} is disabled in settings — running on ${substitute}`);
      engine = substitute;
      engineExplicit = true;
    }
  }
  return { engine, engineExplicit };
}

export async function admitChannelHarness(ctx: AfterSubstitute): Promise<HarnessApprovalFacts | Refusal> {
  const { threadKey, presetSessionId, entry, channelMeta, engine, engineExplicit, enginePinnedByUser, requestedEngine } = ctx;
  // Enforce the actual thread owner before provisioning or billing. An explicit request never
  // silently becomes another harness, and an old session cannot retain a revoked approval.
  const storedEngine = !presetSessionId && !engineExplicit ? await getSessionEngine(entry.slug, threadKey) : "";
  const admittedEngine = enginePinnedByUser ? requestedEngine : storedEngine || engine;
  if (!isChannelEngineApproved(channelMeta, admittedEngine)) {
    let notice;
    try { assertChannelEngineApproved(channelMeta, admittedEngine); } catch (error: any) { notice = error.message; }
    return refuse({
      slug: entry.slug, cwd: "", model: "", engine: admittedEngine, content: notice,
      engineRefused: true, channelEngineRefused: true, sessionId: null, isNew: false,
      usage: {}, costUSD: 0, durationMs: 0,
    });
  }
  return { storedEngine, admittedEngine };
}
