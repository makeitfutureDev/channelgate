// Row access for the outside-usage scan: `external_usage` (one row per scope, engine, session,
// UTC hour and model of work done outside the gateway), `external_usage_files` (the bookmark of
// each transcript already read) and the session ids the gateway's own ledger, thread bindings and
// component rows hold, which the scan reads to tell its own sessions from outside ones.
//
// Storage only. What a transcript is, who a session belongs to, what a bucket costs and when the
// bookmarks are forgotten all stay with src/gateway/external-usage.js. Every function runs on the
// connection its caller hands in: a pass may run inside a transaction the caller owns (the preview
// script runs the real write path and rolls it back), so nothing here opens the database.
import type { DatabaseSync } from "node:sqlite";

/** What `SELECT 1` answers: a row while the condition holds, nothing otherwise. */
type Presence = Record<string, unknown> | undefined;

export type SessionIdRow = { session_id: string | null };
export type ExternalUsageBookmark = { session_id: string; size: number; mtime_ms: number };
export type ExternalUsageRow = {
  scope: string; scope_key: string; engine: string; session_id: string; bucket: string; model: string; origin: string; cwd: string;
  channel_id: string; slug: string; turns: number; requests: number;
  tokens_in: number; tokens_cached: number; tokens_cache_write: number; tokens_out: number;
  cost_usd: number | null; cost_estimated: number; updated_ms: number;
};
/** The two columns of a component row that name an engine session. */
export type ComponentSessionColumn = "provider_session_id" | "parent_provider_session_id";

// ── Bookmarks ─────────────────────────────────────────────────────────────────────────────────

/** A row while any transcript has ever been bookmarked. */
export function anyExternalUsageBookmark(db: DatabaseSync): Presence {
  return db.prepare("SELECT 1 FROM external_usage_files LIMIT 1").get() as Presence;
}

/** Forgets every bookmark, so the next passes read every transcript again. */
export function deleteAllExternalUsageBookmarks(db: DatabaseSync): void {
  db.prepare("DELETE FROM external_usage_files").run();
}

/** The bookmarks of one scope and engine. */
export function externalUsageBookmarks(db: DatabaseSync, scope: string, scopeKey: string, engine: string): ExternalUsageBookmark[] {
  return db.prepare("SELECT session_id, size, mtime_ms FROM external_usage_files WHERE scope = ? AND scope_key = ? AND engine = ?").all(scope, scopeKey, engine) as ExternalUsageBookmark[];
}

// ── The sessions the gateway itself ran ───────────────────────────────────────────────────────

/** The session ids the ledger recorded, for one channel when `slug` is given. */
export function ledgerSessionIds(db: DatabaseSync, slug: string): SessionIdRow[] {
  return (slug
    ? db.prepare("SELECT DISTINCT session_id FROM usage WHERE session_id <> '' AND slug = ?").all(slug)
    : db.prepare("SELECT DISTINCT session_id FROM usage WHERE session_id <> ''").all()) as SessionIdRow[];
}

/** The session ids threads are bound to, for one channel when `slug` is given. */
export function boundSessionIds(db: DatabaseSync, slug: string): SessionIdRow[] {
  return (slug
    ? db.prepare("SELECT DISTINCT session_id FROM sessions WHERE slug = ?").all(slug)
    : db.prepare("SELECT DISTINCT session_id FROM sessions").all()) as SessionIdRow[];
}

/** The session ids one column of the component rows holds, for one channel's runs when `slug` is given. */
export function componentSessionIds(db: DatabaseSync, column: ComponentSessionColumn, slug: string): SessionIdRow[] {
  return (slug
    ? db.prepare(`SELECT DISTINCT ${column} AS session_id FROM usage_components c JOIN usage u ON u.id = c.usage_id WHERE ${column} <> '' AND u.slug = ?`).all(slug)
    : db.prepare(`SELECT DISTINCT ${column} AS session_id FROM usage_components WHERE ${column} <> ''`).all()) as SessionIdRow[];
}

// ── Writing one scope's sessions ──────────────────────────────────────────────────────────────

/**
 * The three statements that record a batch of scanned sessions, prepared here on `db`, once per
 * batch, before the first session is looked at.
 */
export function externalUsageWriter(db: DatabaseSync) {
  const deleteRows = db.prepare("DELETE FROM external_usage WHERE scope = ? AND scope_key = ? AND engine = ? AND session_id = ?");
  const insertRow = db.prepare(
    `INSERT INTO external_usage(scope, scope_key, engine, session_id, bucket, model, origin, cwd, channel_id, slug,
       turns, requests, tokens_in, tokens_cached, tokens_cache_write, tokens_out, cost_usd, cost_estimated, updated_ms)
     VALUES(@scope, @scope_key, @engine, @session_id, @bucket, @model, @origin, @cwd, @channel_id, @slug,
       @turns, @requests, @tokens_in, @tokens_cached, @tokens_cache_write, @tokens_out, @cost_usd, @cost_estimated, @updated_ms)`
  );
  const bookmark = db.prepare(
    `INSERT INTO external_usage_files(scope, scope_key, engine, session_id, size, mtime_ms, scanned_ms)
     VALUES(?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scope, scope_key, engine, session_id) DO UPDATE SET
       size = excluded.size, mtime_ms = excluded.mtime_ms, scanned_ms = excluded.scanned_ms`
  );
  return {
    /** Records (or moves forward) the bookmark of one session's transcript. */
    bookmarkSession: (scope: string, scopeKey: string, engine: string, sessionId: string, size: number, mtimeMs: number, scannedMs: number): void => {
      bookmark.run(scope, scopeKey, engine, sessionId, size, mtimeMs, scannedMs);
    },
    /** Drops every row recorded for one session. */
    deleteSessionRows: (scope: string, scopeKey: string, engine: string, sessionId: string): void => {
      deleteRows.run(scope, scopeKey, engine, sessionId);
    },
    /** Stores one hour-and-model bucket of one session. */
    insertRow: (row: ExternalUsageRow): void => { insertRow.run(row); },
  };
}

/**
 * The two statements that remove a container session's copy charged under its project lane key,
 * once the same session is bookmarked under the canonical key. Prepared here on `db`, once.
 */
export function projectCopyCleaner(db: DatabaseSync) {
  const deleteDuplicate = db.prepare(`DELETE FROM external_usage WHERE scope = 'container' AND scope_key = ? AND engine = ? AND session_id = ?
            AND EXISTS (SELECT 1 FROM external_usage_files WHERE scope = 'container' AND scope_key = ? AND engine = ? AND session_id = ?)`);
  const deleteDuplicateBookmark = db.prepare(`DELETE FROM external_usage_files WHERE scope = 'container' AND scope_key = ? AND engine = ? AND session_id = ?
            AND EXISTS (SELECT 1 FROM external_usage_files WHERE scope = 'container' AND scope_key = ? AND engine = ? AND session_id = ?)`);
  return {
    /** Drops the rows charged under `projectKey` for a session bookmarked under `canonicalKey`. */
    deleteRows: (projectKey: string, canonicalKey: string, engine: string, sessionId: string): void => {
      deleteDuplicate.run(projectKey, engine, sessionId, canonicalKey, engine, sessionId);
    },
    /** Drops the bookmark kept under `projectKey` for a session bookmarked under `canonicalKey`. */
    deleteBookmark: (projectKey: string, canonicalKey: string, engine: string, sessionId: string): void => {
      deleteDuplicateBookmark.run(projectKey, engine, sessionId, canonicalKey, engine, sessionId);
    },
  };
}

/**
 * Runs one scope-and-engine batch as one atomic unit and returns what it returned. A savepoint,
 * so it works standalone and inside a transaction the caller already holds. When `batch` throws,
 * its writes are undone and its error is rethrown; a savepoint that is already gone is ignored.
 */
export function inExternalScopeSavepoint<T>(db: DatabaseSync, batch: () => T): T {
  db.exec("SAVEPOINT cg_external_scope");
  let result: T;
  try {
    result = batch();
    db.exec("RELEASE cg_external_scope");
  } catch (error) {
    try {
      db.exec("ROLLBACK TO cg_external_scope");
      db.exec("RELEASE cg_external_scope");
    } catch { /* savepoint already gone */ }
    throw error;
  }
  return result;
}
