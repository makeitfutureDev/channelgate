// Retrying an attempt in place: the same license, the same prompt, a short pause in between.
//
// Only a transient, replay-safe provider failure is retried (the runner proved nothing of the
// turn reached anyone), up to `transientRetryAttempts()` more times, `transientRetryDelayMs()`
// apart, never past a cancel. Authentication and usage-limit failures are not retried here: they
// belong to the failover ladder (./failover.ts).
import { engineLabel } from "../../engines/registry.js";
import { newRunId } from "../../runtimes/contract.js";
import { logEvent } from "../../util/logger.js";
import { acquireRunSlotWithStatus } from "../run-slots.ts";
import { isEmptyResult, sleepUnlessAborted, transientProviderFailure, transientRetryAttempts, transientRetryDelayMs } from "./classify.ts";
import { decideTransientRetry } from "./failover.ts";
import { bringRuntimeUp } from "./runtime-up.ts";
import type { AttemptLoopTurn, AttemptResult, TurnError } from "./types.ts";

// A retry pause is idle time: nothing is spawned, nothing streams. Give the slot and the lease
// back for its length so other channels' turns are not queued behind a sleeping one, then queue
// again like a new arrival (reported as run_queued, cancellable). The container may have been
// idle-stopped or evicted while unleased, and spawn() does not self-heal, so ensureUp runs again
// on the way back (a no-op while it is up; a ~0.2 s announced restart otherwise).
export function parkForRetry(turn: AttemptLoopTurn): void {
  const { state } = turn;
  try { state.runtimeLease?.release(); } catch { /* never mask the retry */ }
  state.runtimeLease = null;
  const release = state.releaseRunSlot;
  state.releaseRunSlot = null;
  release?.();
}

export async function resumeFromRetry(turn: AttemptLoopTurn): Promise<void> {
  const { ctx, state, seams } = turn;
  const { signal, onEvent, origin, target } = ctx;
  state.releaseRunSlot = await acquireRunSlotWithStatus({ signal, onEvent, origin });
  if (signal?.aborted) throw Object.assign(new Error("Run aborted while queued"), { name: "AbortError" });
  await seams.assertRuntimeCanStart();
  state.runtimeLease = target.runtime.acquireLease(target, { kind: "run", id: newRunId("run") });
  await bringRuntimeUp(turn);
}

/**
 * Run one attempt, and run it again on a transient failure. The result carries
 * `transientRetries` when it took more than one attempt; an error that exhausted the budget says
 * so in its message, so the thread never sees a bare provider line that looks unretried.
 * `beforeRetry(n)` runs right before attempt n+1: the hook a fresh session needs to change its id.
 */
export async function withTransientRetry(turn: AttemptLoopTurn, engineName: string, attempt: () => Promise<AttemptResult>, { beforeRetry = null }: { beforeRetry?: ((retries: number) => unknown) | null } = {}): Promise<AttemptResult> {
  const { ctx, state, io } = turn;
  const { nativeCompact, signal, entry, channelId, authorId, threadKey, origin, onEvent } = ctx;
  const maxAttempts = transientRetryAttempts();
  const delayMs = transientRetryDelayMs();
  const delayLabel = delayMs >= 1000 ? `${Math.round(delayMs / 1000)}s` : `${delayMs}ms`;
  let retries = 0;
  for (;;) {
    try {
      const out = await attempt();
      return retries && out && typeof out === "object" ? { ...out, transientRetries: retries } : out;
    } catch (caught) {
      const err = caught as TurnError;
      if (nativeCompact || err.code === "channel_spending_limit") throw err;
      const kind = transientProviderFailure(err, engineName);
      if (decideTransientRetry({ kind, retries, maxAttempts, aborted: Boolean(signal?.aborted) }) === "give-up") {
        if (retries) {
          err.details = { ...(err.details || {}), transientRetries: retries };
          // Only the failure that exhausted the budget was "retried": a different failure after
          // a transient one (a limit, a lost session) was not, and its line must not claim so.
          if (kind) err.message = `${err.message} — retried ${retries}× (${delayLabel} apart) before giving up`;
        }
        throw err;
      }
      retries += 1;
      const diagnostic = io.providerFailureSummary(err.message);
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
      const yielded = delayMs > 0 && Boolean(state.releaseRunSlot);
      if (yielded) parkForRetry(turn);
      await sleepUnlessAborted(delayMs, signal);
      if (signal?.aborted) throw err;
      if (yielded) await resumeFromRetry(turn); // re-queued: run_queued if it waits; a cancel while queued aborts
      await beforeRetry?.(retries);
    }
  }
}

/**
 * The one-line notice a reply carries when the provider needed more than one attempt. An EMPTY
 * result stays empty: the caller's empty-result path must still see it as one, not as a reply
 * consisting of this notice.
 */
export function transientRetryNote(turn: AttemptLoopTurn, engineName: string, out: AttemptResult): AttemptResult {
  return out?.transientRetries && !isEmptyResult(out)
    ? { ...out, content: `⚠️ _${engineLabel(engineName)} hit a temporary provider error — retried ${out.transientRetries}× before answering._\n\n${out.content || ""}` }
    : out;
}
