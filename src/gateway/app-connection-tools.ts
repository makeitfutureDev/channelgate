// A person's application connections, from inside a conversation: `list_credentials` and
// `remove_credential` with type `app_connection` (src/mcp/tools/app-connections.ts).
//
// What an agent may do here is deliberately small: see the requester's OWN private accounts
// (application, alias, status, id) and REMOVE one that is of no use as it is, because its sign-in
// expired, failed or was revoked, or was started long ago and never finished. That keeps the list clean
// without a person opening their Connections page for every dead entry. An agent never removes a
// working account and never connects, renames or reconnects one: those stay the person's own
// actions on their Activity page (a sign-in is theirs to give, and a working account is theirs
// to lose).
//
// The provider calls run in the daemon, never in the tool's process: the organization's Composio
// SDK key stays there. The tool carries only the verified author and the account id over the
// daemon IPC named below, and the tool's transport stamps the run's SIGNED origin, thread and
// toolset onto a request (gateway-server.js). The daemon decides: an approved person, for a
// removal a turn that person started by writing in the conversation, their own private account,
// read again by id, still removable. It writes the audit event.
import { getUser } from "../config/store.js";
import { getComposioMode } from "../config/settings.js";
import { logEvent } from "../util/logger.js";
import { ActivityConnectionsError, ownConnectionsForTool, removeUnusableConnection } from "./activity-connections.js";
import { isPersonForegroundTurn } from "./credential-tools.ts";

/** The daemon IPC kind (and `/internal/<kind>` route) the tool asks through. */
export const APP_CONNECTIONS_IPC = "app-connections";

/** `held`: why a sign-in of no use is not removable yet ("recent": started under an hour ago; "reconnecting": a new sign-in is taking its place), else "". */
export interface AppConnection { id: string; app: string; alias: string; status: string; removable: boolean; held?: string }
const heldReason = (value: unknown): string => (value === "recent" || value === "reconnecting" ? value : "");
export type AppConnectionsAnswer =
  | { ok: true; connections: AppConnection[] }
  | { ok: true; removed: { id: string; app: string; alias: string; status: string } }
  | { ok: false; error: string; unavailable?: true };

interface Deps {
  loadUser?: (id: string) => Promise<{ approved?: boolean; isAdmin?: boolean } | null | undefined>;
  mode?: () => string;
  list?: typeof ownConnectionsForTool;
  remove?: typeof removeUnusableConnection;
  log?: (name: string, data: Record<string, unknown>) => unknown;
}

/** A removal asked from a run its owner did not start by writing in the conversation. */
export const UNWATCHED_REMOVAL = "A connection is removed only in a turn its owner started by writing in this conversation, and this is not one "
  + "(a schedule, a background agent, a follow-up the gateway started, an API run or a relayed request).";
const NOT_SDK = "This gateway does not manage application connections itself (Composio SDK mode is off): they are managed in Composio.";
const refusal = (error: unknown, fallback: string): string => (error instanceof ActivityConnectionsError ? error.message : fallback);

/**
 * Daemon side: list the author's own connections, or remove one that no longer works. `createdBy`,
 * `channelId`, `threadKey`, `origin`, `toolset` and `principalTrusted` are the run's verified
 * ones (the tool's transport sets them from the signed capability, never the model).
 */
export async function handleAppConnections(body: unknown, deps: Deps = {}): Promise<AppConnectionsAnswer> {
  const { action, createdBy, id, channelId, threadKey, origin, toolset, principalTrusted } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const author = typeof createdBy === "string" ? createdBy : "";
  const word = (value: unknown): string => (typeof value === "string" ? value : "");
  if (!author || principalTrusted !== true) return { ok: false, error: "No user context." };
  const user = await (deps.loadUser || getUser)(author).catch(() => null);
  if (!user || (!user.approved && !user.isAdmin)) return { ok: false, error: "Only an approved user has application connections here." };
  if ((deps.mode || getComposioMode)() !== "sdk") return { ok: false, error: NOT_SDK, unavailable: true };
  if (action === "list") {
    try {
      const connections = await (deps.list || ownConnectionsForTool)({ ownerId: author }, { timeoutMs: 10_000 }) as AppConnection[];
      return { ok: true, connections: connections.map(({ id: account, app, alias, status, removable, held }) => ({ id: account, app, alias, status, removable, held: heldReason(held) })) };
    } catch (error) { return { ok: false, error: refusal(error, "The connections could not be read. Try again in a moment.") }; }
  }
  if (action === "remove") {
    // Asked again here, from the signed facts: the tool's own check is not the only one.
    if (!isPersonForegroundTurn({ principalTrusted: true, createdBy: author, channelId: word(channelId), threadKey: word(threadKey), origin: word(origin), toolset: word(toolset) || "full" })) {
      return { ok: false, error: UNWATCHED_REMOVAL };
    }
    try {
      const removed = await (deps.remove || removeUnusableConnection)({ ownerId: author, connectionId: id }, {}) as { id: string; app: string; alias: string; status: string };
      // Who, which application and in which state; an alias is the person's own text and stays out.
      await Promise.resolve((deps.log || logEvent)("app_connection_removed", { author, channel: word(channelId), app: removed.app, status: removed.status, via: "tool" })).catch(() => {});
      return { ok: true, removed: { id: removed.id, app: removed.app, alias: removed.alias, status: removed.status } };
    } catch (error) { return { ok: false, error: refusal(error, "The connection could not be removed. Try again in a moment.") }; }
  }
  return { ok: false, error: "Unknown request." };
}
