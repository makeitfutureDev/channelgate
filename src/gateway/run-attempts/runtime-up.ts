// Bring the run environment of a turn up, announcing the wait only once it is slow enough to be
// worth a line.
//
// A cold start is the one wait in a turn that looks like nothing is happening: the engine has not
// spawned, so there is no stream, no tool row, no token; a warm channel (the normal case,
// sub-second) stays quiet. Same rule as the queue notice: silence that looks like death is the
// bug this prevents. Called once per turn, and again after a retry pause handed the lease back.
import { describePidsUse } from "../../runtimes/container/pids-pressure.js";
import { logEvent } from "../../util/logger.js";
import { redactSecretValues } from "../../util/redact.js";
import { installNestedClaudeLogin } from "../nested-claude-login.js";
import { installPerplexityResearchLogin } from "../perplexity-research.js";
import { containerProcessNotice, containerProcessNoticeKind } from "../process-limit.js";
import { refreshRuntimeReadPaths } from "../run-grant-artifacts.js";
import type { Untyped } from "../run-stages/types.ts";
import type { AttemptLoopTurn } from "./types.ts";

export async function bringRuntimeUp(turn: AttemptLoopTurn): Promise<void> {
  const { ctx, state, io, seams } = turn;
  const { onEvent, outputSecrets, isolatedRuntime, target, signal, grantArtifacts, channelId, authorId, entry, claudeRelayOnce, clean } = ctx;
  let warmupTimer: ReturnType<typeof setTimeout> | null = null;
  let warmupPosted = false;
  let warmupText = "Warming up the channel container…";
  const postWarmupNotice = (text = warmupText) => {
    warmupPosted = true;
    try { onEvent?.({ kind: "notice", scope: "gateway", text: redactSecretValues(text, outputSecrets) }); } catch { /* a status callback must never block a run */ }
  };
  try {
    const warmupStartedAt = Date.now();
    if (isolatedRuntime) {
      warmupTimer = setTimeout(() => postWarmupNotice(), seams.warmupNoticeMs);
      warmupTimer.unref?.();
    }
    const warmup = await target.runtime.ensureUp(target, {
      // This turn's OWN lease (taken just before, so the idle reaper cannot stop the environment
      // between here and the spawn). The backend needs to know which lease is ours: counting it
      // as "a run is active inside" is what let a container keep serving turns after its
      // workspace mounts had gone stale, because every turn looked busy to itself.
      lease: state.runtimeLease,
      signal,
      // This is a turn: it can say so when a container full of leftover processes had to be
      // restarted for it. Only such a caller lets the backend do that (lifecycle.js ensureUp).
      reclaimProcesses: true,
      // The backend's own words, subject to the same "only if it is actually slow" rule: before
      // the threshold they replace the default line rather than adding one, so a sub-second start
      // stays silent; after it, they are a live update on a wait the user can already see.
      announce: (text: unknown) => {
        const line = String(text || "").trim();
        if (!line) return;
        if (warmupPosted) postWarmupNotice(line);
        else warmupText = line;
      },
    });
    // A cold runtime probe settles the host-side HOME-volume path. Codex usage accounting must
    // see that settled path before it snapshots a resumed session, or the footer shows the
    // whole session's cumulative tokens/value instead of this message's delta.
    (refreshRuntimeReadPaths as Untyped)(grantArtifacts, target);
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
    if (processNotice && !state.processNoticesGiven.has(processNoticeKind)) {
      state.processNoticesGiven.add(processNoticeKind);
      if (warmup.reclaimed) logEvent("container_process_reclaim", { channel: channelId, author: authorId, slug: entry.slug, ...warmup.reclaimed }).catch(() => {});
      if (state.runtimeBroughtUp) io.announceAnswerNote(processNotice);
      state.runWarning += processNotice;
    }
    state.runtimeBroughtUp = true;
    try {
      // Every engine may explicitly delegate to Claude. Refresh its protected HOME login before
      // spawn, including fresh/resumed, background, scheduled and API turns. Missing Claude auth
      // leaves the main Codex/Qwen turn usable and clears any previous managed child login.
      await (installNestedClaudeLogin as Untyped)(target, { resolveToken: claudeRelayOnce });
      await (installPerplexityResearchLogin as Untyped)(target, { clean });
    } catch (error: any) {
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
