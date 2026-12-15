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
