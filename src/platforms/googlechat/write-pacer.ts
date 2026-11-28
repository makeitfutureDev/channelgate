// Write pacing and retry timing for the Google Chat REST client (googlechat/api.js).
//
// Google's per-space quota is ONE write per second (messages.create/patch/delete, media.upload,
// reactions.delete) and it is shared by every app in that space, so the client reserves a slot per
// space before each write instead of firing and eating the 429. A reservation is a timestamp, not
// a lock: writes keep their call order, nothing can hold a slot forever, and a backlog that would
// wait longer than `maxWaitMs` is refused with an error instead of stalling the caller silently.
//
// Retry timing follows Google's guidance (truncated exponential backoff) with jitter so two
// gateways — or a burst of chunks from one — do not retry in lockstep, and honors a Retry-After
// the server sends. A Retry-After longer than the cap is NOT slept through: the caller gets an
// error naming the wait, because a write held for minutes looks exactly like a dead run.

export type Sleep = (ms: number) => Promise<unknown>;

export interface SpacePacer {
  acquire(key: string): Promise<number>;
  defer(key: string, ms: number): void;
  readonly size: number;
}

export class PacerBacklogError extends Error {
  waitMs: number;
  constructor(waitMs: number) {
    super(`Google Chat write queue for this space is ${Math.ceil(waitMs / 1000)}s deep; try again shortly`);
    this.waitMs = waitMs;
  }
}

export function createSpacePacer({
  intervalMs = 1000,
  maxWaitMs = 120_000,
  maxKeys = 2000,
  now = Date.now,
  sleep,
}: { intervalMs?: number; maxWaitMs?: number; maxKeys?: number; now?: () => number; sleep: Sleep }): SpacePacer {
  const next = new Map<string, number>();
  const prune = (t: number): void => {
    if (next.size <= maxKeys) return;
    for (const [key, at] of next) if (at <= t) next.delete(key);
    while (next.size > maxKeys) next.delete(next.keys().next().value as string);
  };
  return {
    // Reserve the next write slot for `key` and wait for it. Resolves with the milliseconds waited.
    async acquire(key: string): Promise<number> {
      const t = now();
      const slot = Math.max(t, next.get(key) ?? 0);
      const wait = slot - t;
      if (wait > maxWaitMs) throw new PacerBacklogError(wait);
      next.delete(key); // re-insert so the map's order stays "least recently used first"
      next.set(key, slot + Math.max(0, intervalMs));
      prune(t);
      if (wait > 0) await sleep(wait);
      return wait;
    },
    // The server asked this space to slow down: no write to it starts before `ms` from now.
    defer(key: string, ms: number): void {
      const until = now() + Math.max(0, ms);
      if ((next.get(key) ?? 0) < until) next.set(key, until);
    },
    get size(): number { return next.size; },
  };
}

// Retry-After is either delta-seconds or an HTTP-date. Answers milliseconds, or null when absent
// or unparseable (the caller then falls back to its own backoff).
export function parseRetryAfter(value: unknown, now: number = Date.now()): number | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

// Equal-jitter exponential backoff: half the step is fixed, half random, so a retry never fires
// immediately but two clients never collide on the same instant either.
export function backoffDelay(attempt: number, baseMs: number, random: () => number = Math.random): number {
  const step = baseMs * 2 ** Math.max(0, attempt - 1);
  return Math.round(step / 2 + random() * (step / 2));
}

// The wait before the next attempt: at least the server's Retry-After, at least our own backoff.
export function retryDelay({ attempt, baseMs, retryAfterMs = null, random = Math.random }:
  { attempt: number; baseMs: number; retryAfterMs?: number | null; random?: () => number }): number {
  const own = backoffDelay(attempt, baseMs, random);
  return retryAfterMs == null ? own : Math.max(retryAfterMs, own);
}
