// The global run slots every turn queues for before its first attempt.
//
// Module state, held once: gateway/run.js and the attempt modules (run-attempts/) import this same
// file, and run.js re-exports its public names (the admin settings route resizes the pools live).
//
// Global cap on concurrent runs through runMessage (interactive turns plus background/schedule
// continuations — bg jobs and schedules have their own upstream caps, but they all funnel here).
// Without it a message burst spawns unbounded `claude`/`codex` processes. Configurable via
// Admin settings override MAX_CONCURRENT_RUNS (default 8). Existing pools resize live;
// excess runs queue FIFO rather than failing (the C4/H4 watchdogs keep slots from leaking).
//
// Two lanes, one pool: background-origin runs (schedules, background agents, continuations,
// recovery, diagnosis) can legitimately hold a slot for hours, so a deep queue of them used to
// starve live users — enough agent jobs took all the slots and every Slack turn parked behind
// work that might run for days. Background runs now clear a SECOND, smaller semaphore first
// (total − RESERVED_INTERACTIVE_RUNS, floor 1), so at most that many ever hold OR wait for a
// global slot; the reserved remainder is reachable only by interactive turns. FIFO within each
// class, and the starvation guarantee is structural: a background run can only be queued on the
// GLOBAL semaphore while it holds a lane slot, so at most `background` of them can ever sit ahead
// of an interactive turn — never the unbounded background backlog. Each of those is granted (and
// leaves the queue) as a slot frees, so an interactive turn's position strictly decreases and it
// always eventually runs.
import { getRunConcurrency } from "../config/settings.js";
import { createSemaphore } from "../util/semaphore.js";
import { INTERACTIVE_ORIGINS } from "./origins.ts";
import type { TurnEvent } from "./turn-request.ts";

type WaitInfo = { position: number; active?: number; max?: number };
/** util/semaphore.js, as this module uses it (the JavaScript infers `null` for its option defaults). */
interface Semaphore {
  acquire(options?: { signal?: AbortSignal | null; onWait?: ((info: WaitInfo) => void) | null }): Promise<() => void>;
  resize(max: number): void;
  readonly active: number;
  readonly pending: number;
}
const newSemaphore = (max: number): Semaphore => createSemaphore(max) as unknown as Semaphore;

// A view of the origin table (gateway/origins.ts): the origins whose `interactive` fact is set.
export const INTERACTIVE_RUN_ORIGINS = new Set<string>(INTERACTIVE_ORIGINS);
let runSemaphore: Semaphore | null = null;
let backgroundRunSemaphore: Semaphore | null = null;

function runSlotCaps(): { total: number; background: number } {
  const { maxConcurrentRuns, reservedInteractiveRuns } = getRunConcurrency();
  return { total: maxConcurrentRuns, background: maxConcurrentRuns - reservedInteractiveRuns };
}

export function refreshRunSlots(): void {
  const caps = runSlotCaps();
  if (!runSemaphore) {
    runSemaphore = newSemaphore(caps.total);
    backgroundRunSemaphore = newSemaphore(caps.background);
  } else {
    // Keep holders and waiters in the SAME pools. Resetting here would over-admit running work.
    backgroundRunSemaphore!.resize(caps.background);
    runSemaphore.resize(caps.total);
  }
}

function ensureRunSemaphores(): void {
  refreshRunSlots();
}

// Test seam: the semaphores are lazy module state sized from env on first use.
export function resetRunSlots(): void {
  runSemaphore = null;
  backgroundRunSemaphore = null;
}

// Observability (and a test seam): how many slots are held and how many runs are parked, per lane.
export function runSlotStats(): { active: number; pending: number; backgroundActive: number; backgroundPending: number } {
  ensureRunSemaphores();
  return {
    active: runSemaphore!.active,
    pending: runSemaphore!.pending + backgroundRunSemaphore!.pending,
    backgroundActive: backgroundRunSemaphore!.active,
    backgroundPending: backgroundRunSemaphore!.pending,
  };
}

// How many runs are still parked in the lane a waiter of this origin queues in — recomputed by the
// ticker below as that queue drains. An interactive turn never counts the background backlog,
// because it never sits behind it.
function pendingRunsFor(origin: string): number {
  if (INTERACTIVE_RUN_ORIGINS.has(origin)) return runSemaphore?.pending ?? 0;
  return (runSemaphore?.pending ?? 0) + (backgroundRunSemaphore?.pending ?? 0);
}

export async function acquireRunSlot({ signal = null, onWait = null, origin = "" }: { signal?: AbortSignal | null; onWait?: ((info: WaitInfo) => void) | null; origin?: string } = {}): Promise<() => void> {
  ensureRunSemaphores();
  if (INTERACTIVE_RUN_ORIGINS.has(origin)) return runSemaphore!.acquire({ signal, onWait });
  // Background lane: clear the lane cap first, then take a global slot. Report the wait once,
  // from whichever stage actually queues first.
  let reported = false;
  const onWaitOnce = onWait
    ? (info: WaitInfo) => {
        if (reported) return;
        reported = true;
        onWait(info);
      }
    : null;
  const releaseLane = await backgroundRunSemaphore!.acquire({ signal, onWait: onWaitOnce });
  try {
    const releaseRun = await runSemaphore!.acquire({ signal, onWait: onWaitOnce });
    return () => {
      releaseRun();
      releaseLane();
    };
  } catch (error) {
    releaseLane(); // aborted between stages — never strand the lane slot
    throw error;
  }
}

// How often a still-queued turn repeats its position, so a long wait keeps moving on screen
// instead of freezing on the first notice.
const QUEUE_REPORT_MS = 20_000;

// Park on the global run slot, keeping the user informed the whole time.
//
// The report comes from INSIDE acquire() — a turn that starts immediately never claims it queued,
// and one that does queue reports its real position. While it waits, the position is re-reported
// on a timer (the queue ahead of it shrinks, which is the useful signal), and the wait is
// cancellable: a stop leaves the queue instead of consuming a slot later just to throw.
export async function acquireRunSlotWithStatus({ signal, onEvent, origin }: { signal: AbortSignal | null; onEvent: ((event: TurnEvent) => unknown) | undefined; origin: string }): Promise<() => void> {
  let ticker: ReturnType<typeof setInterval> | null = null;
  const report = (position: number, queuedForMs: number) => {
    try {
      onEvent?.({ kind: "run_queued", scope: "gateway", position, queuedForMs });
    } catch {
      /* a status callback must never block a run */
    }
  };
  try {
    const release = await acquireRunSlot({
      signal,
      origin,
      onWait: ({ position }) => {
        const startedAt = Date.now();
        report(position, 0);
        ticker = setInterval(() => {
          // `pending` shrinks as runs ahead finish, so recompute rather than repeating the
          // position we were given when we joined — from the lane this run actually waits in, so a
          // Slack turn never reports the background backlog it is not queued behind.
          const ahead = Math.min(position, pendingRunsFor(origin) + 1);
          report(ahead, Date.now() - startedAt);
        }, QUEUE_REPORT_MS);
        ticker.unref?.();
      },
    });
    return release;
  } finally {
    if (ticker) clearInterval(ticker);
  }
}
