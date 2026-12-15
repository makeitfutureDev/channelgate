// A handoff may refetch visible messages from the chat service after the harness changes.
// /clear must still be a durable boundary after a new native session replaces its tombstone.
import { getDb } from "../db/index.js";

const clearKey = (slug: string, threadKey: string) => "session-handoff-clear:" + JSON.stringify([slug, threadKey]);

export function markHandoffClear(slug: string, threadKey: string, now = Date.now()): void {
  getDb().prepare("INSERT INTO _meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(clearKey(slug, threadKey), String(now));
}

export function handoffAfterClear(slug: string, threadKey: string): number {
  const db = getDb();
  const key = clearKey(slug, threadKey);
  const mark = db.prepare("SELECT value FROM _meta WHERE key = ?").get(key);
  if (mark) {
    const ms = Number(mark.value);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : Number.MAX_SAFE_INTEGER;
  }
  // Old versions wrote a tombstone without recording its time. Pin the conservative cutoff
  // once, while the tombstone still exists, including when a native ID is about to replace it.
  const legacy = db.prepare("SELECT 1 FROM sessions WHERE slug = ? AND thread_key = ? AND session_id = ''").get(slug, threadKey);
  if (!legacy) return 0;
  const now = Date.now();
  db.prepare("INSERT OR IGNORE INTO _meta(key, value) VALUES(?, ?)").run(key, String(now));
  return Number(db.prepare("SELECT value FROM _meta WHERE key = ?").get(key)!.value);
}

export function handoffCursor(slug: string, thread: string, audience: string, privateTurn = false): number | null {
  const db = getDb();
  const last = db.prepare("SELECT audience FROM session_handoffs WHERE slug = ? AND thread_key = ? ORDER BY sequence DESC LIMIT 1").get(slug, thread);
  const seen = db.prepare("SELECT started_ms, retry_from_ms FROM session_handoffs WHERE slug = ? AND thread_key = ? AND audience = ?").get(slug, thread, audience);
  if (seen?.retry_from_ms != null) return Math.max(Number(seen.retry_from_ms), handoffAfterClear(slug, thread));
  if (!last) {
    // At upgrade the public native row can predate our cursors. A first personal turn
    // starts in an empty HOME and can catch up from the existing thread's visible posts.
    const shared = privateTurn && db.prepare("SELECT 1 FROM sessions WHERE slug = ? AND thread_key = ? AND session_id != ''").get(slug, thread);
    return shared ? handoffAfterClear(slug, thread) : null;
  }
  if (last.audience === audience) return null;
  return Math.max(Number(seen?.started_ms || 0), handoffAfterClear(slug, thread));
}

// Store only the triggering message time of a completed turn. The next reader
// refetches visible posts made after that point, including the reply posted after the model exited.
export function finishHandoff(slug: string, thread: string, audience: string, startedMs: number, retryFrom: number | null): void {
  getDb().prepare(`INSERT INTO session_handoffs(slug, thread_key, audience, started_ms, sequence, retry_from_ms)
    SELECT ?, ?, ?, ?, COALESCE(MAX(sequence), 0) + 1, ? FROM session_handoffs WHERE slug = ? AND thread_key = ?
    ON CONFLICT(slug, thread_key, audience) DO UPDATE SET started_ms = excluded.started_ms, sequence = excluded.sequence, retry_from_ms = excluded.retry_from_ms`)
    .run(slug, thread, audience, startedMs, retryFrom, slug, thread);
}

// An empty response can also mean the provider was temporarily unavailable. The adapter
// returns no text in either case. Preserve the earliest gap for this audience until it can
// read a nonempty excerpt, even when the other audience continues in the meantime.
export function trackHandoffRead(read: (afterMs?: number) => Promise<string>) {
  let retryFrom: number | null = null;
  return {
    async fetch(afterMs = 0): Promise<string> {
      const excerpt = await read(afterMs).catch(() => "");
      if (!excerpt) retryFrom = Math.min(retryFrom ?? afterMs, afterMs);
      else if (retryFrom != null && afterMs <= retryFrom) retryFrom = null;
      return excerpt;
    },
    retryFrom: () => retryFrom,
  };
}
