import type { DatabaseSync } from "node:sqlite";

export function createPrivateSessions(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS private_sessions (
      slug TEXT NOT NULL, thread_key TEXT NOT NULL, audience TEXT NOT NULL,
      base_thread TEXT NOT NULL, session_id TEXT NOT NULL, engine TEXT NOT NULL, runtime TEXT NOT NULL,
      PRIMARY KEY(slug, thread_key, audience)
    );
    CREATE TABLE IF NOT EXISTS session_handoffs (
      slug TEXT NOT NULL, thread_key TEXT NOT NULL, audience TEXT NOT NULL,
      started_ms INTEGER NOT NULL, sequence INTEGER NOT NULL, retry_from_ms INTEGER,
      PRIMARY KEY(slug, thread_key, audience)
    );
    CREATE INDEX IF NOT EXISTS private_sessions_thread ON private_sessions(slug, base_thread);
  `);
}
