// The DM thread memory behind `resolveThreadKey` (events.js), kept bounded and across restarts.
//
// Google Chat gives every top-level message in a DM its own thread. The gateway treats a DM thread
// it has never seen as the DM's main flow and a thread it HAS seen as a real side thread (the user
// clicked "Reply in thread"). Our own answers are top-level messages too, so each one opens a
// thread; unless that thread is remembered, "Reply in thread" under our answer reads as main flow
// and the side conversation is merged into the DM's flat session. So every post feeds its thread
// back here (`learnPosted`), and the set is persisted (most recent `limit` names, one JSON value
// in `_meta`, written at most once per `flushMs`) so a restart does not forget the last answers.
//
// Only DM threads matter (a space's threads are always honoured), so a post the API reports as a
// non-DM space is not stored: a busy space must not evict the DM threads that need remembering.

export interface SeenThreads {
  has(name: string): boolean;
  add(name: string): void;
  learnPosted(space: string, posted: { threadName?: string; spaceType?: string } | null | undefined): void;
  flush(): void;
  stop(): void;
  readonly size: number;
}

const THREAD_RE = /^spaces\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_.-]+$/;

export function createPersistentSeenThreads({
  key = "",
  limit = 1000,
  flushMs = 2000,
  load = (_key: string): string | null | undefined => null,
  save = (_key: string, _value: string): void => {},
  log = console as { warn?: (message: string) => void },
}: {
  key?: string;
  limit?: number;
  flushMs?: number;
  load?: (key: string) => string | null | undefined;
  save?: (key: string, value: string) => void;
  log?: { warn?: (message: string) => void };
} = {}): SeenThreads {
  const seen = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let stopped = false;

  if (key) {
    try {
      const stored = JSON.parse(String(load(key) || "null"));
      const names: unknown[] = Array.isArray(stored?.threads) ? stored.threads : [];
      for (const name of names.slice(-limit)) if (typeof name === "string" && THREAD_RE.test(name)) seen.add(name);
    } catch (error) {
      log.warn?.(`[googlechat] remembered DM threads unreadable, starting empty: ${(error as Error)?.message || error}`);
    }
  }

  const flush = (): void => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!dirty || !key) return;
    dirty = false;
    try { save(key, JSON.stringify({ v: 1, threads: [...seen] })); }
    catch (error) { log.warn?.(`[googlechat] remembered DM threads not saved: ${(error as Error)?.message || error}`); }
  };
  const schedule = (): void => {
    dirty = true;
    if (stopped || timer || !key) return;
    timer = setTimeout(flush, flushMs);
    timer.unref?.();
  };
  const add = (name: string): void => {
    if (!name || !THREAD_RE.test(name)) return;
    // Re-inserting keeps the set in least-recently-used order, so an active thread is not evicted.
    seen.delete(name);
    seen.add(name);
    while (seen.size > limit) seen.delete(seen.values().next().value as string);
    // Even a known name moved in the order, which is worth keeping; writes are coalesced anyway.
    schedule();
  };

  return {
    has: (name: string): boolean => seen.has(name),
    add,
    learnPosted(space: string, posted): void {
      const threadName = String(posted?.threadName || "");
      if (!threadName.startsWith(`${space}/threads/`)) return;
      const type = String(posted?.spaceType || "");
      if (type && type !== "DIRECT_MESSAGE") return;
      add(threadName);
    },
    flush,
    stop(): void { flush(); stopped = true; },
    get size(): number { return seen.size; },
  };
}
