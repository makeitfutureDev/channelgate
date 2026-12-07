// Activity rows of Microsoft Teams and Google Chat accounts, re-bound to their own chat system.
//
// Until the dashboard signed a person in from every chat system, a `/home` sign-in link bound a
// Teams or Google Chat account's session, passkey account and call history to the Slack workspace
// id. A session now names its account's own chat system ("@<chat system>",
// src/web/activity-launch.ts), and a workspace-bound row of such an account is refused. This
// rewrites those rows once, so the people already signed in keep their session, their passkeys
// and their call history. Rows of Slack accounts are not touched.
//
// The rule that says which chat system an account is on is frozen here as it stood when the rows
// were written (config/activity-identities.js): the stored record first, then the id's shape.
import type { DatabaseSync } from "node:sqlite";

const STORED = new Map([["googlechat", "@googlechat"], ["msteams", "@msteams"]]);
const GOOGLE_CHAT_ID = /^users\/[A-Za-z0-9_-]+$/;
const TEAMS_ID = /^29:[^\s]+$/;

function bindingOf(userId: string, record: Record<string, unknown> | undefined): string {
  const stored = STORED.get(String(record?.platform ?? ""));
  if (stored) return stored;
  if (GOOGLE_CHAT_ID.test(userId) || GOOGLE_CHAT_ID.test(String(record?.googleChatUserName ?? ""))) return "@googlechat";
  return TEAMS_ID.test(userId) ? "@msteams" : "";
}

export function activityBindingMigration(db: DatabaseSync) {
  const users = new Map<string, Record<string, unknown>>();
  for (const row of db.prepare("SELECT user_id, data FROM users").all()) {
    try {
      const record = JSON.parse(String(row.data));
      if (record && typeof record === "object" && !Array.isArray(record)) users.set(String(row.user_id), record);
    } catch { /* an unreadable record names no chat system: decided by the id's shape */ }
  }
  for (const table of ["activity_accounts", "activity_sessions", "voice_calls"]) {
    // OR IGNORE: a passkey account is unique per owner, binding and origin, so an owner who held
    // one under two workspace ids keeps the first; what is left is removed below.
    const rebind = db.prepare(`UPDATE OR IGNORE ${table} SET team_id = ? WHERE owner_id = ? AND team_id NOT LIKE '@%'`);
    for (const row of db.prepare(`SELECT DISTINCT owner_id FROM ${table} WHERE team_id NOT LIKE '@%'`).all()) {
      const ownerId = String(row.owner_id), binding = bindingOf(ownerId, users.get(ownerId));
      if (!binding) continue;
      rebind.run(binding, ownerId);
      if (table !== "activity_accounts") continue;
      // A passkey account that could not be re-bound can never sign in again: it does not linger.
      db.prepare("DELETE FROM activity_passkeys WHERE account_id IN (SELECT id FROM activity_accounts WHERE owner_id = ? AND team_id NOT LIKE '@%')").run(ownerId);
      db.prepare("DELETE FROM activity_accounts WHERE owner_id = ? AND team_id NOT LIKE '@%'").run(ownerId);
    }
  }
}
