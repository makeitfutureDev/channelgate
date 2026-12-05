// Row access to `teams_file_launchers`: the durable references behind a Teams /files launcher.
// Storage only: the reference is an opaque JSON string here, and whether a stored row may still
// be used (the right bot, not expired, current authorization) is decided by its reader
// (src/platforms/msteams/file-launchers.js).
import { getDb } from "../db/index.js";

export type TeamsFileLauncherRow = { bot_id: string; expires_ms: number; data: string };

/** Drops the references that expired before a time. */
export function deleteTeamsFileLaunchersExpiredBefore(expiredBeforeMs: number): void {
  getDb().prepare("DELETE FROM teams_file_launchers WHERE expires_ms < ?").run(expiredBeforeMs);
}

/** Stores a new reference under its id. */
export function insertTeamsFileLauncher(id: string, botId: string, expiresMs: number, data: string): void {
  getDb().prepare("INSERT INTO teams_file_launchers(id, bot_id, expires_ms, data) VALUES(?, ?, ?, ?)")
    .run(id, botId, expiresMs, data);
}

/** The stored reference with this id, expired or not. */
export function teamsFileLauncherRow(id: string): TeamsFileLauncherRow | undefined {
  return getDb().prepare("SELECT bot_id, expires_ms, data FROM teams_file_launchers WHERE id = ?").get(id) as TeamsFileLauncherRow | undefined;
}

/** Removes the reference with this id. */
export function deleteTeamsFileLauncher(id: string): void {
  getDb().prepare("DELETE FROM teams_file_launchers WHERE id = ?").run(id);
}
