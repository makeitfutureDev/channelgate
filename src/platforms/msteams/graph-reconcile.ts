// Reconcile this bot's Microsoft Graph subscriptions against the remote list.
//
// The local store (teams_graph_subscriptions) is what the daemon believes it holds; Graph's
// `GET /subscriptions` is what Microsoft actually holds for this application. They drift: Graph
// deletes a subscription whose notifications keep failing or whose consent was revoked, and a
// crash between a create and the local write leaves a remote subscription nobody renews.
//
//   • missing  — a local row names a subscription Graph no longer lists. Repair: recreate it
//                (the row is still wanted; graph events are on, the bot still installed).
//   • orphaned — Graph lists a subscription no local row names. Repair: delete it ONLY when this
//                app created it for its OWN notification URL and it is a chat/channel message
//                subscription — the only kind this module creates. Anything else (another
//                deployment of the same app registration, another feature's subscription) is
//                reported and left alone.
//
// Planning is pure; graph-events.js performs the calls and records the outcome.

export interface LocalSubscriptionRow {
  conversationId: string;
  resource?: string;
  subscriptionId?: string | null;
  retiredSubscriptionId?: string;
  expiresAt?: string;
}

export interface RemoteSubscription {
  id?: unknown;
  resource?: unknown;
  notificationUrl?: unknown;
  applicationId?: unknown;
  expirationDateTime?: unknown;
}

export interface MissingSubscription { conversationId: string; subscriptionId: string }
export interface OrphanedSubscription {
  subscriptionId: string;
  resourceKind: "chat" | "channel" | "other";
  ownEndpoint: boolean;
  deletable: boolean;
  expiresAt: string;
}
export interface ReconcilePlan {
  local: number;
  remote: number;
  matched: number;
  pending: number;
  missing: MissingSubscription[];
  orphaned: OrphanedSubscription[];
  foreign: number;
}

// The two resource shapes graph-events.js subscribes to, in Graph's own path or OData-key form.
const CHAT = /^\/?chats(?:\/|\(')[^/()']+(?:'\))?\/messages$/i;
const CHANNEL = /^\/?teams(?:\/|\(')[^/()']+(?:'\))?\/channels(?:\/|\(')[^/()']+(?:'\))?\/messages$/i;

export function subscriptionResourceKind(resource: unknown): "chat" | "channel" | "other" {
  if (typeof resource !== "string" || resource.length > 2048) return "other";
  let path = resource;
  try { path = decodeURIComponent(resource); } catch { /* keep raw */ }
  if (CHAT.test(path)) return "chat";
  if (CHANNEL.test(path)) return "channel";
  return "other";
}

const text = (value: unknown): string => typeof value === "string" ? value : "";

export function planReconcile({ rows, remote, notificationUrl, appId = "", isKnownRemote = () => false }: {
  rows: LocalSubscriptionRow[];
  remote: RemoteSubscription[];
  notificationUrl: string;
  appId?: string;
  isKnownRemote?: (subscription: RemoteSubscription) => boolean;
}): ReconcilePlan {
  // App-only listings already contain only this application's subscriptions; a listed one that
  // names another application is never ours to judge.
  let foreign = 0;
  const own = remote.filter(sub => {
    const owner = text(sub.applicationId);
    if (appId && owner && owner.toLowerCase() !== appId.toLowerCase()) { foreign++; return false; }
    return Boolean(text(sub.id));
  });
  const remoteIds = new Set(own.map(sub => text(sub.id)));
  const localIds = new Set<string>();
  const missing: MissingSubscription[] = [];
  let pending = 0;
  let matched = 0;
  for (const row of rows) {
    if (row.retiredSubscriptionId) localIds.add(row.retiredSubscriptionId);
    if (!row.subscriptionId) { pending++; continue; }
    localIds.add(row.subscriptionId);
    if (remoteIds.has(row.subscriptionId)) matched++;
    else missing.push({ conversationId: row.conversationId, subscriptionId: row.subscriptionId });
  }
  const orphaned: OrphanedSubscription[] = [];
  for (const sub of own) {
    const id = text(sub.id);
    if (localIds.has(id) || isKnownRemote(sub)) continue;
    const resourceKind = subscriptionResourceKind(sub.resource);
    const ownEndpoint = text(sub.notificationUrl) === notificationUrl;
    orphaned.push({ subscriptionId: id, resourceKind, ownEndpoint, deletable: ownEndpoint && resourceKind !== "other", expiresAt: text(sub.expirationDateTime) });
  }
  return { local: rows.length, remote: own.length, matched, pending, missing, orphaned, foreign };
}
