// Row access to `teams_graph_subscriptions`: one stored record per Teams app and conversation.
// Storage only: the record is an opaque JSON string here. What it holds (subscription
// credentials, private operational data) and who may read it is decided by the Teams event store
// (src/platforms/msteams/event-store.js), which also chooses the connection.
import type { DatabaseSync } from "node:sqlite";

/** Every stored record of one app, as stored. */
export function teamsGraphSubscriptionRows(db: DatabaseSync, appId: string): { data: string }[] {
  return db.prepare("SELECT data FROM teams_graph_subscriptions WHERE app_id = ?")
    .all(appId) as { data: string }[];
}

/** Stores (or replaces) the record of one app's conversation. */
export function putTeamsGraphSubscriptionRow(db: DatabaseSync, appId: string, conversationId: string, data: string): void {
  db.prepare("INSERT INTO teams_graph_subscriptions(app_id, conversation_id, data) VALUES (?, ?, ?) ON CONFLICT(app_id, conversation_id) DO UPDATE SET data = excluded.data")
    .run(appId, conversationId, data);
}

/** Removes the record of one app's conversation. */
export function deleteTeamsGraphSubscriptionRow(db: DatabaseSync, appId: string, conversationId: string): void {
  db.prepare("DELETE FROM teams_graph_subscriptions WHERE app_id = ? AND conversation_id = ?").run(appId, conversationId);
}
