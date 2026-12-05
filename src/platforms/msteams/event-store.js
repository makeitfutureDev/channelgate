// Subscription credentials are private operational data, never part of settings/listing output.
import { getDb, fromJson, toJson } from "../../db/index.js";
import { deleteTeamsGraphSubscriptionRow, putTeamsGraphSubscriptionRow, teamsGraphSubscriptionRows } from "../../gateway/teams-graph-subscription-store.ts";

export function createTeamsEventStore({ appId, db = getDb() } = {}) {
  if (!appId) throw new Error("Teams event store requires an app identity");
  return {
    list() {
      return teamsGraphSubscriptionRows(db, appId).map(row => fromJson(row.data, {}));
    },
    put(row) {
      if (!row?.conversationId) throw new Error("Teams subscription requires a conversation id");
      putTeamsGraphSubscriptionRow(db, appId, row.conversationId, toJson(row));
    },
    remove(conversationId) {
      deleteTeamsGraphSubscriptionRow(db, appId, conversationId);
    },
  };
}
