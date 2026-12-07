// How many automations need attention, for the red badge on the dashboards' "Automations" menu
// item. It is the board's own count (automations-view.js `attention`), so the badge and the
// "Needs attention" list never disagree. Building the board reads every visible automation's run
// history, so one viewer's count is kept for a short while instead of being rebuilt on every page.

export const ATTENTION_TTL_MS = 60_000;
const MAX_ENTRIES = 500;

const cache = new Map<string, { count: number; at: number }>();
const inflight = new Map<string, Promise<number>>();

/**
 * The viewer's attention count, from `compute` (the board's `attention`), cached per `key` for a
 * minute. `key` must name the viewer AND the scope (admin console vs. a person's Activity).
 */
export async function attentionCount(key: string, compute: () => Promise<number>, { now = Date.now() }: { now?: number } = {}): Promise<number> {
  const hit = cache.get(key);
  if (hit && now - hit.at < ATTENTION_TTL_MS) return hit.count;
  const pending = inflight.get(key);
  if (pending) return pending;
  const run = (async () => {
    try {
      const count = Math.max(0, Math.floor(Number(await compute()) || 0));
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
      cache.set(key, { count, at: now });
      return count;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, run);
  return run;
}

/** Forget cached counts (after an acknowledgement or an edit, so the badge follows at once). */
export function clearAttentionCounts(): void {
  cache.clear();
}
