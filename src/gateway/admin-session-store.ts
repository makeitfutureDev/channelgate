// Row access to `admin_sessions`: the admin dashboard's stored sessions.
// Storage only. A row is keyed by the sha256 of the cookie token, never the token: hashing it,
// deciding whether a row is still a valid session (the account, its auth version, the sign-in
// method, the idle and absolute lifetimes) and the in-memory cache in front of these rows all stay
// with the reader (src/web/admin-sessions.js and src/web/auth.js).
import type { DatabaseSync } from "node:sqlite";

export const ADMIN_SESSION_COLUMNS = Object.freeze(["account_id", "auth_version", "bootstrap", "method", "password_fingerprint", "password_slack_version", "created_at", "last_seen_at", "authenticated_at"] as const);
const COLUMNS = ADMIN_SESSION_COLUMNS;

export type AdminSessionRow = {
  account_id: string; auth_version: number; bootstrap: number; method: string;
  password_fingerprint: string; password_slack_version: number;
  created_at: number; last_seen_at: number; authenticated_at: number;
};

/**
 * The table's row operations over one statement set, prepared here on `db`. The session store
 * asks again for every operation (once for a whole cap), as it always prepared its statements.
 */
export function adminSessionRows(db: DatabaseSync) {
  const statements = {
    get: db.prepare(`SELECT ${COLUMNS.join(", ")} FROM admin_sessions WHERE token_hash = ?`),
    put: db.prepare(`INSERT OR REPLACE INTO admin_sessions (token_hash, ${COLUMNS.join(", ")}) VALUES (?, ${COLUMNS.map(() => "?").join(", ")})`),
    touch: db.prepare("UPDATE admin_sessions SET last_seen_at = ?, authenticated_at = ? WHERE token_hash = ?"),
    del: db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?"),
    count: db.prepare("SELECT COUNT(*) AS n FROM admin_sessions"),
    oldest: db.prepare("SELECT token_hash FROM admin_sessions ORDER BY created_at ASC LIMIT ?"),
    all: db.prepare("DELETE FROM admin_sessions"),
    prune: db.prepare(`DELETE FROM admin_sessions WHERE
        (bootstrap = 1 AND (created_at <= ? OR last_seen_at <= ?)) OR created_at <= ? OR last_seen_at <= ?`),
  };
  return {
    /** The row stored under this token hash. */
    find: (tokenHash: string) => statements.get.get(tokenHash) as AdminSessionRow | undefined,
    /** Stores (or replaces) the row of this token hash. */
    put: (tokenHash: string, row: AdminSessionRow): void => { statements.put.run(tokenHash, ...COLUMNS.map((column) => row[column])); },
    /** Writes the sliding last-seen time and the last re-authentication of one row. */
    touch: (tokenHash: string, lastSeenAt: number, authenticatedAt: number): void => { statements.touch.run(lastSeenAt, authenticatedAt, tokenHash); },
    remove: (tokenHash: string): void => { statements.del.run(tokenHash); },
    count: () => (statements.count.get() as { n: number }).n,
    /** The token hashes of the `limit` oldest rows. */
    oldest: (limit: number) => statements.oldest.all(limit) as { token_hash: string }[],
    removeAll: (): void => { statements.all.run(); },
    /**
     * Drops rows past a lifetime: a bootstrap row created or last seen at or before its two
     * bounds, and any row created or last seen at or before the ordinary two.
     */
    removeExpired: (bounds: { bootstrapCreatedThrough: number; bootstrapSeenThrough: number; createdThrough: number; seenThrough: number }): void => {
      statements.prune.run(bounds.bootstrapCreatedThrough, bounds.bootstrapSeenThrough, bounds.createdThrough, bounds.seenThrough);
    },
  };
}
