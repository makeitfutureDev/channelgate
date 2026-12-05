// Row access to `ssh_keys` (one registered public key per row, bound to the person who pasted it)
// and `ssh_sessions` (who is inside which channel container, and the record after they leave).
//
// Storage only. Parsing and validating a key, the per-person limit, who may remove what, how a row
// becomes the key or session shape callers see, and the host authorized_keys file built from
// these rows all stay with src/gateway/ssh-access.js. Every time is handed in by the caller.
import { getDb } from "../db/index.js";

type Changes = number | bigint;

export type SshKeyRow = {
  id: string; user_id: string; fingerprint: string; key_type: string; public_key: string; label: string;
  created_ms: number; last_used_ms: number | null;
};
export type SshSessionRow = {
  id: string; user_id: string; slug: string; channel_id: string; fingerprint: string; client: string; container: string;
  started_ms: number; ended_ms: number | null; end_reason: string;
};

// ── Key registry (ssh_keys) ───────────────────────────────────────────────────────────────────

/** The registration that already holds this fingerprint, whoever owns it. */
export function registeredSshKey(fingerprint: string): SshKeyRow | undefined {
  return getDb().prepare("SELECT id, user_id, fingerprint, key_type, public_key, label, created_ms, last_used_ms FROM ssh_keys WHERE fingerprint = ?")
    .get(fingerprint) as SshKeyRow | undefined;
}

/** How many keys a person has registered. */
export function countSshKeysOfUser(userId: string): { n: number } | undefined {
  return getDb().prepare("SELECT COUNT(*) AS n FROM ssh_keys WHERE user_id = ?").get(userId) as { n: number } | undefined;
}

/** Stores a new registration. */
export function insertSshKey(key: { id: string; userId: string; fingerprint: string; keyType: string; publicKey: string; label: string; createdMs: number }): void {
  getDb().prepare("INSERT INTO ssh_keys(id, user_id, fingerprint, key_type, public_key, label, created_ms) VALUES(?, ?, ?, ?, ?, ?, ?)")
    .run(key.id, key.userId, key.fingerprint, key.keyType, key.publicKey, key.label, key.createdMs);
}

export function sshKeyById(id: string): SshKeyRow | undefined {
  return getDb().prepare("SELECT * FROM ssh_keys WHERE id = ?").get(id) as SshKeyRow | undefined;
}

export function sshKeyByFingerprint(fingerprint: string): SshKeyRow | undefined {
  return getDb().prepare("SELECT * FROM ssh_keys WHERE fingerprint = ?").get(fingerprint) as SshKeyRow | undefined;
}

/** One person's keys, oldest first. */
export function sshKeysOfUser(userId: string): SshKeyRow[] {
  return getDb().prepare("SELECT * FROM ssh_keys WHERE user_id = ? ORDER BY created_ms").all(userId) as SshKeyRow[];
}

/** Every registered key, grouped by person, each person's oldest first. */
export function allSshKeys(): SshKeyRow[] {
  return getDb().prepare("SELECT * FROM ssh_keys ORDER BY user_id, created_ms").all() as SshKeyRow[];
}

/** One of a person's own keys, addressed by its id or its fingerprint. */
export function sshKeyOfUserByRef(userId: string, ref: string): SshKeyRow | undefined {
  return getDb().prepare("SELECT * FROM ssh_keys WHERE user_id = ? AND (id = ? OR fingerprint = ?)").get(userId, ref, ref) as SshKeyRow | undefined;
}

export function deleteSshKey(id: string): void {
  getDb().prepare("DELETE FROM ssh_keys WHERE id = ?").run(id);
}

/** The keys of several people, grouped by person, each person's oldest first. `userIds` must not be empty. */
export function sshKeysOfUsers(userIds: string[]): SshKeyRow[] {
  const placeholders = userIds.map(() => "?").join(", ");
  return getDb().prepare(`SELECT * FROM ssh_keys WHERE user_id IN (${placeholders}) ORDER BY user_id, created_ms`).all(...userIds) as SshKeyRow[];
}

/** Records when a key was last used to open a session. */
export function stampSshKeyUse(id: string, usedMs: number): void {
  getDb().prepare("UPDATE ssh_keys SET last_used_ms = ? WHERE id = ?").run(usedMs, id);
}

// ── Sessions (ssh_sessions) ───────────────────────────────────────────────────────────────────

/** Stores a session that has just opened. */
export function insertSshSession(session: { id: string; userId: string; slug: string; channelId: string; fingerprint: string; client: string; container: string; startedMs: number }): void {
  getDb().prepare("INSERT INTO ssh_sessions(id, user_id, slug, channel_id, fingerprint, client, container, started_ms) VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
    .run(session.id, session.userId, session.slug, session.channelId, session.fingerprint, session.client, session.container, session.startedMs);
}

/** Ends one session, unless it has already ended. */
export function endSshSession(id: string, endedMs: number, reason: string): void {
  getDb().prepare("UPDATE ssh_sessions SET ended_ms = ?, end_reason = ? WHERE id = ? AND ended_ms IS NULL").run(endedMs, reason, id);
}

/** Ends every session still open, with one reason. Returns how many rows that was. */
export function endOpenSshSessions(endedMs: number, reason: string): Changes {
  return getDb().prepare("UPDATE ssh_sessions SET ended_ms = ?, end_reason = ? WHERE ended_ms IS NULL").run(endedMs, reason).changes;
}

/** Up to `limit` sessions, newest first: of one channel when `slug` is given, only the open ones when `live`. */
export function sshSessions({ slug, live, limit }: { slug: string; live: boolean; limit: number }): SshSessionRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (slug) { where.push("slug = ?"); args.push(slug); }
  if (live) where.push("ended_ms IS NULL");
  const sql = `SELECT * FROM ssh_sessions${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY started_ms DESC LIMIT ?`;
  return getDb().prepare(sql).all(...args, limit) as SshSessionRow[];
}
