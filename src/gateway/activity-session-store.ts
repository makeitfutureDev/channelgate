// Row access to `activity_sessions`: the Activity dashboard's stored sessions.
// Storage only. A row holds the sha256 of the cookie secret, never the secret; whether a row is
// still a valid session (expiry, the owner's approval, the passkey, the admin account's version)
// is decided by its reader on every request (src/web/activity-sessions.js and the Activity
// router), and so is the in-memory cache in front of these rows.
import type { DatabaseSync } from "node:sqlite";

export const ACTIVITY_SESSION_COLUMNS = Object.freeze(["owner_id", "team_id", "origin", "credential_id", "admin_auth", "cookie_hash", "csrf", "expires_at", "created_at"] as const);
const COLUMNS = ACTIVITY_SESSION_COLUMNS;

export type ActivitySessionRow = {
  owner_id: string; team_id: string; origin: string; credential_id: string; admin_auth: string;
  cookie_hash: string; csrf: string; expires_at: number; created_at: number;
};

/**
 * The table's row operations over one statement set, prepared here on `db`. The session store
 * asks again for every operation, as it always prepared its statements per operation.
 */
export function activitySessionRows(db: DatabaseSync) {
  const statements = {
    get: db.prepare("SELECT id, " + COLUMNS.join(", ") + " FROM activity_sessions WHERE id = ?"),
    put: db.prepare(`INSERT OR REPLACE INTO activity_sessions (id, ${COLUMNS.join(", ")}) VALUES (?, ${COLUMNS.map(() => "?").join(", ")})`),
    del: db.prepare("DELETE FROM activity_sessions WHERE id = ?"),
    prune: db.prepare("DELETE FROM activity_sessions WHERE expires_at <= ?"),
    owner: db.prepare("SELECT id FROM activity_sessions WHERE owner_id = ? ORDER BY created_at ASC"),
    count: db.prepare("SELECT COUNT(*) AS n FROM activity_sessions"),
    oldest: db.prepare("SELECT id FROM activity_sessions ORDER BY created_at ASC LIMIT ?"),
    all: db.prepare("DELETE FROM activity_sessions"),
  };
  return {
    /** The row with this session id. */
    find: (id: string) => statements.get.get(id) as ({ id: string } & ActivitySessionRow) | undefined,
    /** Stores (or replaces) the row of this session id. */
    put: (id: string, row: ActivitySessionRow): void => { statements.put.run(id, ...COLUMNS.map((column) => row[column])); },
    remove: (id: string): void => { statements.del.run(id); },
    /** Drops the rows that expire at or before a time. */
    removeExpiredThrough: (at: number): void => { statements.prune.run(at); },
    /** One owner's session ids, oldest first. */
    ofOwner: (ownerId: string) => statements.owner.all(ownerId) as { id: string }[],
    count: () => (statements.count.get() as { n: number }).n,
    /** The `limit` oldest session ids. */
    oldest: (limit: number) => statements.oldest.all(limit) as { id: string }[],
    removeAll: (): void => { statements.all.run(); },
  };
}
