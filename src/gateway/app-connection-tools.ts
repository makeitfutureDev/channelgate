// A person's application connections, from inside a conversation: `list_credentials` and
// `remove_credential` with type `app_connection` (src/mcp/tools/app-connections.ts).
//
// What an agent may do here is deliberately small: see the requester's OWN private accounts
// (application, alias, status, id) and REMOVE one that is of no use as it is, because its sign-in
// expired, failed or was revoked, or was started and never finished. That keeps the list clean
// without a person opening their Connections page for every dead entry. An agent never removes a
// working account and never connects, renames or reconnects one: those stay the person's own
// actions on their Activity page (a sign-in is theirs to give, and a working account is theirs
// to lose).
//
// The provider calls run in the daemon, never in the tool's process: the organization's Composio
// SDK key stays there. The tool carries only the verified author and the account id over the
// daemon IPC named below; the daemon decides (an approved person, their own private account,
// read again by id, still unusable) and writes the audit event.
import { getUser } from "../config/store.js";
import { getComposioMode } from "../config/settings.js";
import { logEvent } from "../util/logger.js";
import { ActivityConnectionsError, ownConnectionsForTool, removeUnusableConnection } from "./activity-connections.js";

/** The daemon IPC kind (and `/internal/<kind>` route) the tool asks through. */
export const APP_CONNECTIONS_IPC = "app-connections";

export interface AppConnection { id: string; app: string; alias: string; status: string; removable: boolean }
export type AppConnectionsAnswer =
  | { ok: true; connections: AppConnection[] }
  | { ok: true; removed: { id: string; app: string; alias: string; status: string } }
  | { ok: false; error: string };

interface Deps {
  loadUser?: (id: string) => Promise<{ approved?: boolean; isAdmin?: boolean } | null | undefined>;
  mode?: () => string;
  list?: typeof ownConnectionsForTool;
  remove?: typeof removeUnusableConnection;
  log?: (name: string, data: Record<string, unknown>) => unknown;
}

const NOT_SDK = "This gateway does not manage application connections itself (Composio SDK mode is off): they are managed in Composio.";
const refusal = (error: unknown, fallback: string): string => (error instanceof ActivityConnectionsError ? error.message : fallback);

/**
 * Daemon side: list the author's own connections, or remove one that no longer works. `createdBy`
 * is the run's verified author (the tool's transport sets it, never the model); `channelId` is for
 * the audit event only.
 */
export async function handleAppConnections(body: unknown, deps: Deps = {}): Promise<AppConnectionsAnswer> {
  const { action, createdBy, id, channelId } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const author = typeof createdBy === "string" ? createdBy : "";
  if (!author) return { ok: false, error: "No user context." };
  const user = await (deps.loadUser || getUser)(author).catch(() => null);
  if (!user || (!user.approved && !user.isAdmin)) return { ok: false, error: "Only an approved user has application connections here." };
  if ((deps.mode || getComposioMode)() !== "sdk") return { ok: false, error: NOT_SDK };
  if (action === "list") {
    try {
      const connections = await (deps.list || ownConnectionsForTool)({ ownerId: author }, { timeoutMs: 10_000 }) as AppConnection[];
      return { ok: true, connections: connections.map(({ id: account, app, alias, status, removable }) => ({ id: account, app, alias, status, removable })) };
    } catch (error) { return { ok: false, error: refusal(error, "The connections could not be read. Try again in a moment.") }; }
  }
  if (action === "remove") {
    try {
      const removed = await (deps.remove || removeUnusableConnection)({ ownerId: author, connectionId: id }, {}) as { id: string; app: string; alias: string; status: string };
      // Who, which application and in which state; an alias is the person's own text and stays out.
      await Promise.resolve((deps.log || logEvent)("app_connection_removed", { author, channel: typeof channelId === "string" ? channelId : "", app: removed.app, status: removed.status, via: "tool" })).catch(() => {});
      return { ok: true, removed: { id: removed.id, app: removed.app, alias: removed.alias, status: removed.status } };
    } catch (error) { return { ok: false, error: refusal(error, "The connection could not be removed. Try again in a moment.") }; }
  }
  return { ok: false, error: "Unknown request." };
}
