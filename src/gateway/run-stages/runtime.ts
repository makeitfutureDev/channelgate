// Stages 12 and 13 of a turn: where it runs, and the channel folder it runs in.
//
// These are the first stages with a side effect, which is why the product license admission sits
// directly in front of them: a refused turn has provisioned nothing.
import { sessionRuntimeStamp, sharesChannelHistory as targetSharesChannelHistory } from "../session-runtime.js";
import { isEngineEnabled } from "../../config/settings.js";
import { runtimeSupports } from "../../runtimes/contract.js";
import { codexHarnessFor } from "../channel-codex-paths.js";
import { ensureChannelFolder } from "../folders.js";
import { asTurnSetupFailure } from "../turn-setup-failure.ts";
import { requireProductLicenseAdmission } from "./product-license.ts";
import { hostRuntimeRefusal, runsOnHost } from "../../engines/registry.js";
import { refuse } from "./pipeline.ts";
import type { Refusal } from "./pipeline.ts";
import type { DisplacedSkill } from "../skills/displaced.ts";
import type { AfterProductLicense, AfterRuntime, FolderFacts, RuntimeFacts, Untyped } from "./types.ts";

export async function resolveRuntimeTarget(ctx: AfterProductLicense): Promise<RuntimeFacts | Refusal> {
  // Nothing is provisioned, minted or spawned for a turn the product license did not admit.
  requireProductLicenseAdmission(ctx);
  const { channelId, overrides, entry, meta, channelMeta, runGrants, channelAdminMode, trustedAdminAuthor, engine, enginePinnedByUser, requestedEngine, storedEngine, seams } = ctx;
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
  const target = seams.resolveRuntime(entry.slug, {
    ...meta,
    engine: runtimeEngine,
    codexHarness: codexHarnessFor(runtimeEngine),
    ...(overrides ? { adminMode: Boolean(meta.adminMode || channelAdminMode) } : {}),
  }, { isAdminAuthor: trustedAdminAuthor && !ctx.projectAudience && (!ctx.sessionAudience || channelAdminMode),
    ...(ctx.sessionAudience ? { audience: ctx.sessionAudience } : {}) });
  const isolatedRuntime = runtimeSupports(target, "isolated");
  // A harness that ships only in the channel image (adapter `supports.hostRuntime: false`:
  // Antigravity) cannot run in a `/sudo` thread, whose turns run on the daemon's own host. Refused
  // before anything is provisioned or spawned, naming the harnesses that do run there.
  if (!isolatedRuntime && !runsOnHost(runtimeEngine)) {
    return refuse({
      slug: entry.slug, cwd: "", model: "", engine: runtimeEngine, content: hostRuntimeRefusal(runtimeEngine),
      engineRefused: true, sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0,
    });
  }
  // The engine's own credential inside an isolated runtime, resolved once per turn and memoized.
  // The resolver itself still lives in the orchestrator (see `claudeCredentialResolver` there).
  const { claudeRelayOnce, claudeCredentialFor } = seams.claudeCredentialResolver({ target, isolatedRuntime, channelId });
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
  const sharesChannelHistory = (engineId: string) => targetSharesChannelHistory(target, engineId);
  const runtimeStampFor = (engineId: string) => sessionRuntimeStamp(target, engineId);
  // What the live surfaces need to say "this turn is running in a container": the heartbeat row's
  // suffix, the reply footer's image tag, the dashboard's active-run record. A declared capability
  // rather than a backend id, so no display layer has to know what backends exist.
  const runtimeSignal = Object.freeze({
    runtime: target.backend,
    isolated: isolatedRuntime,
    container: target.container?.name || "",
    image: target.container?.image || "",
  });
  return { provisionMeta, runtimeEngine, target, isolatedRuntime, claudeRelayOnce, claudeCredentialFor, sharesChannelHistory, runtimeStampFor, runtimeSignal };
}

export async function provisionChannelFolder(ctx: AfterRuntime): Promise<FolderFacts> {
  const { entry, provisionMeta, meta, target, onEvent, signal } = ctx;
  // This turn says which skills were moved out of the workspace since the last turn said so
  // (skills/displaced.ts): taking them here clears them, so only this turn announces them. It also
  // moves aside what was written into its container's HOME skill folders, which can mean starting
  // the container: the backend's own words say so when that is slow, and Stop cancels the wait.
  const announce = (text: string) => {
    try { onEvent?.({ kind: "notice", scope: "gateway", text }); } catch { /* best-effort progress */ }
  };
  // A folder that cannot be prepared (a component the agent keeps swapping for a link, a full
  // disk) ends the turn before anything runs, in one plain sentence for every caller — chat
  // turns, schedules, API runs, background agents, delegated requests (turn-setup-failure.ts).
  let folder;
  try {
    folder = await (ensureChannelFolder as Untyped)(entry.slug, provisionMeta, { runMeta: meta, target, takeDisplaced: true, announce, signal });
  } catch (error) {
    throw asTurnSetupFailure(error, entry.slug);
  }
  const { cwd, settingsFile, adminSettingsFile, displaced } = folder;
  return { cwd, settingsFile, adminSettingsFile, displacedSkills: (displaced || []) as DisplacedSkill[] };
}
