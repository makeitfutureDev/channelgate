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

export function handoffCursor(slug: string, thread: string, audience: string): number | null {
  const db = getDb();
  const last = db.prepare("SELECT audience FROM session_handoffs WHERE slug = ? AND thread_key = ? ORDER BY sequence DESC LIMIT 1").get(slug, thread);
  if (!last || last.audience === audience) return null;
  const seen = db.prepare("SELECT started_ms FROM session_handoffs WHERE slug = ? AND thread_key = ? AND audience = ?").get(slug, thread, audience);
  return Math.max(Number(seen?.started_ms || 0), handoffAfterClear(slug, thread));
}

// Store only the time at which this session last started a completed turn. The next reader
// refetches visible posts made after that point, including the reply posted after the model exited.
export function finishHandoff(slug: string, thread: string, audience: string, startedMs: number): void {
  getDb().prepare(`INSERT INTO session_handoffs(slug, thread_key, audience, started_ms, sequence)
    SELECT ?, ?, ?, ?, COALESCE(MAX(sequence), 0) + 1 FROM session_handoffs WHERE slug = ? AND thread_key = ?
    ON CONFLICT(slug, thread_key, audience) DO UPDATE SET started_ms = excluded.started_ms, sequence = excluded.sequence`)
    .run(slug, thread, audience, startedMs, slug, thread);
}
