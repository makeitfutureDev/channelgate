// Teams membership and installation events: Bot Framework `conversationUpdate` (members added or
// removed — the bot itself included — and channel/team renames, deletions and restorations) and
// `installationUpdate` (the app added to or removed from a personal chat, group chat or team).
//
// These arrive on the same JWKS-verified webhook and the same durable intake as messages, so they
// are authenticated and de-duplicated exactly like every other activity before this module sees
// one. What they are used for is deliberately narrow:
//
//   • refresh SAFE conversation metadata of a conversation the gateway already knows — its name,
//     and its kind only where the stored kind is still unknown (the store keeps kind write-once,
//     because it is a security value). An event never registers a new conversation: that would
//     spend a license slot on a chat nobody has used yet.
//   • tell the transport which conversations to retire Graph subscriptions for (the bot removed
//     or uninstalled, a channel or team deleted).
//   • record the event (`teams_conversation_lifecycle`), the installer included, so an admin can
//     find and — by an explicit action — approve them.
//
// Membership NEVER grants anything. Being added to a team, installing the app or being a member
// of a chat does not approve a person, name a member or change a channel's access; authorization
// stays `isAuthorized()` on every message.
import { getChannelEntry, getChannelMeta, getUser, patchChannelMeta, setUser, upsertChannelEntry } from "../../config/store.js";
import { getDefaultNudges } from "../../config/settings.js";
import { logEvent } from "../../util/logger.js";
import { qualifyConversationId } from "../ids.js";
import { isConversationId } from "./api.js";
import { activityConversationName } from "./conversation-name.js";

export const LIFECYCLE_EVENT = "teams_conversation_lifecycle";

export type LifecycleKind = "installed" | "uninstalled" | "upgraded" | "bot-added" | "bot-removed"
  | "members-added" | "members-removed" | "renamed" | "channel-deleted" | "team-deleted" | "channel-restored" | "team-restored" | "other";
export type LifecycleScope = "personal" | "group" | "channel" | "unknown";

export interface TeamsActivity {
  type?: unknown;
  action?: unknown;
  from?: { id?: unknown; name?: unknown; aadObjectId?: unknown };
  conversation?: { id?: unknown; conversationType?: unknown; name?: unknown; tenantId?: unknown };
  membersAdded?: Array<{ id?: unknown }>;
  membersRemoved?: Array<{ id?: unknown }>;
  channelData?: {
    eventType?: unknown;
    tenant?: { id?: unknown };
    team?: { id?: unknown; name?: unknown; aadGroupId?: unknown };
    channel?: { id?: unknown; name?: unknown };
  };
  serviceUrl?: unknown;
}

export interface LifecycleEvent {
  kind: LifecycleKind;
  scope: LifecycleScope;
  action: string;
  eventType: string;
  nativeId: string;          // the conversation the activity arrived in
  targetId: string;          // the conversation it is ABOUT (a channel event names its channel)
  conversationId: string;    // targetId, qualified ("teams:<id>")
  actorId: string;           // the Bot Framework user id (29:…) of whoever caused it, when known
  actorName: string;
  added: number;             // people (not the bot) added
  removed: number;           // people (not the bot) removed
  teamId: string;
  teamAadGroupId: string;
}

const str = (value: unknown): string => typeof value === "string" ? value : "";
const SCOPES: Record<string, LifecycleScope> = { personal: "personal", groupchat: "group", channel: "channel" };
const STORE_TYPE: Record<LifecycleScope, string> = { personal: "im", group: "mpim", channel: "channel", unknown: "" };

export function isLifecycleActivity(activity: TeamsActivity | null | undefined): boolean {
  const type = str(activity?.type).toLowerCase();
  return type === "conversationupdate" || type === "installationupdate";
}

export function classifyLifecycle(activity: TeamsActivity, botId: string): LifecycleEvent | null {
  if (!isLifecycleActivity(activity)) return null;
  const type = str(activity.type).toLowerCase();
  const nativeId = str(activity.conversation?.id).split(";messageid=")[0];
  if (!isConversationId(nativeId)) return null;
  const scope = SCOPES[str(activity.conversation?.conversationType).toLowerCase()] || "unknown";
  const eventType = str(activity.channelData?.eventType);
  const action = str(activity.action).toLowerCase();
  const isBot = (member: { id?: unknown }) => Boolean(botId) && str(member?.id) === botId;
  const added = Array.isArray(activity.membersAdded) ? activity.membersAdded : [];
  const removed = Array.isArray(activity.membersRemoved) ? activity.membersRemoved : [];
  let kind: LifecycleKind = "other";
  if (type === "installationupdate") {
    kind = action === "add" ? "installed" : action === "remove" || action === "remove-upgrade" ? "uninstalled" : action === "add-upgrade" ? "upgraded" : "other";
  } else if (removed.some(isBot)) kind = "bot-removed";
  else if (added.some(isBot)) kind = "bot-added";
  else if (/^(channel|team)Renamed$/i.test(eventType)) kind = "renamed";
  else if (/^channelDeleted$/i.test(eventType)) kind = "channel-deleted";
  else if (/^team(Deleted|HardDeleted|Archived)$/i.test(eventType)) kind = "team-deleted";
  else if (/^channelRestored$/i.test(eventType)) kind = "channel-restored";
  else if (/^team(Unarchived|Restored)$/i.test(eventType)) kind = "team-restored";
  else if (added.length) kind = "members-added";
  else if (removed.length) kind = "members-removed";
  // A channel event (renamed/deleted/restored) arrives in the team's conversation but names its channel.
  const channelId = str(activity.channelData?.channel?.id);
  const targetId = scope === "channel" && ["renamed", "channel-deleted", "channel-restored"].includes(kind) && isConversationId(channelId) ? channelId : nativeId;
  const actorId = str(activity.from?.id);
  return {
    kind, scope, action, eventType, nativeId, targetId,
    conversationId: qualifyConversationId("msteams", targetId),
    actorId: /^29:/.test(actorId) && isConversationId(actorId) ? actorId : "",
    actorName: str(activity.from?.name).slice(0, 200),
    added: added.filter(member => !isBot(member)).length,
    removed: removed.filter(member => !isBot(member)).length,
    teamId: str(activity.channelData?.team?.id),
    teamAadGroupId: str(activity.channelData?.team?.aadGroupId),
  };
}

// The bot lost access to this conversation (or the whole team): its Graph subscriptions go.
export const retiresSubscriptions = (event: LifecycleEvent | null): boolean =>
  Boolean(event && ["uninstalled", "bot-removed", "channel-deleted", "team-deleted"].includes(event.kind));
// The whole team, not just one channel, is gone for the bot.
export const retiresTeam = (event: LifecycleEvent | null): boolean =>
  Boolean(event && event.scope === "channel" && (event.kind === "team-deleted" || ["uninstalled", "bot-removed"].includes(event.kind)));

// The bot is (again) in this conversation: the events that undo the ones above.
export const restoresConversation = (event: LifecycleEvent | null): boolean =>
  Boolean(event && ["installed", "bot-added", "channel-restored", "team-restored"].includes(event.kind));
// ...and in every channel of its team: all of those but a single restored channel.
export const restoresTeam = (event: LifecycleEvent | null): boolean =>
  Boolean(event && event.scope === "channel" && ["installed", "bot-added", "team-restored"].includes(event.kind));

/**
 * The references under which a team's conversations are archived and restored together
 * (gateway/conversation-presence.ts keeps them with the archive and compares them as opaque
 * strings). A team is named by its conversation id, by its directory group id, or by both,
 * depending on the event, so each form is its own reference and one match is enough.
 */
export function teamReferences(team: { id?: unknown; aadGroupId?: unknown } | null | undefined): string[] {
  const id = str(team?.id), group = str(team?.aadGroupId);
  return [...(isConversationId(id) ? [qualifyConversationId("msteams", id)] : []), ...(group ? [`${qualifyConversationId("msteams", "group")}:${group}`] : [])];
}

// A name this event can vouch for. Channels need both the team and the channel name (the stored
// name is "<team>-<channel>"); anything partial resolves through `resolveName` (the transport's
// Bot Framework directory lookup) or is skipped — an id never replaces a resolved name.
async function safeName(activity: TeamsActivity, event: LifecycleEvent, resolveName?: (activity: TeamsActivity) => Promise<string>): Promise<string> {
  if (event.scope === "personal") return "";
  const view: TeamsActivity = event.scope === "channel"
    ? { ...activity, conversation: { ...activity.conversation, id: event.targetId, conversationType: "channel", name: "" } }
    : activity;
  const direct = activityConversationName(view);
  if (direct) return direct;
  if (!resolveName) return "";
  try { return String(await resolveName(view) || ""); } catch { return ""; }
}

export interface RefreshResult { refreshed: boolean; slug: string; name?: string }

// Refresh an ALREADY registered conversation's name (and an unknown kind). Never creates one.
export async function refreshConversationMetadata(activity: TeamsActivity, event: LifecycleEvent, { resolveName }: { resolveName?: (activity: TeamsActivity) => Promise<string> } = {}): Promise<RefreshResult> {
  const existing = await getChannelEntry(event.conversationId) as { slug?: string; name?: string; type?: string; platform?: string } | null;
  if (!existing?.slug) return { refreshed: false, slug: "" };
  if (existing.platform && existing.platform !== "msteams") return { refreshed: false, slug: existing.slug };
  if (!["renamed", "bot-added", "installed", "upgraded", "members-added", "members-removed"].includes(event.kind)) return { refreshed: false, slug: existing.slug };
  const name = await safeName(activity, event, resolveName);
  const type = STORE_TYPE[event.scope];
  const nameChanged = Boolean(name) && name !== existing.name;
  const typeKnown = ["channel", "group", "mpim", "im"].includes(String(existing.type));
  if (!nameChanged && (typeKnown || !type)) return { refreshed: false, slug: existing.slug };
  const entry = await upsertChannelEntry(event.conversationId, { ...(nameChanged ? { name } : {}), ...(type ? { type } : {}), platform: "msteams" }) as { slug: string; name: string };
  const meta = await getChannelMeta(entry.slug) as { name?: string } | null;
  if (meta && meta.name !== entry.name) await patchChannelMeta(entry.slug, () => ({ name: entry.name }));
  return { refreshed: true, slug: entry.slug, ...(nameChanged ? { name } : {}) };
}

// The installer becomes a KNOWN (unapproved) user, so an admin can find and approve them — the
// same record a first message would create. Nothing about their access changes.
export async function recordInstaller(event: LifecycleEvent): Promise<boolean> {
  if (!event.actorId || !["installed", "bot-added"].includes(event.kind)) return false;
  if (event.kind === "bot-added" && event.scope !== "personal") return false;
  try {
    if (await getUser(event.actorId)) return false;
    await setUser(event.actorId, { platform: "msteams", name: event.actorName || event.actorId, nudges: getDefaultNudges() });
    return true;
  } catch { return false; } // registration capacity reached: the first message reports it
}

export async function recordLifecycle(event: LifecycleEvent, slug = "", log: typeof logEvent = logEvent): Promise<void> {
  await log(LIFECYCLE_EVENT, {
    channel: event.conversationId, author: event.actorId, slug, platform: "msteams",
    kind: event.kind, scope: event.scope, ...(event.action ? { action: event.action } : {}),
    ...(event.eventType ? { eventType: event.eventType } : {}),
    ...(event.added ? { added: event.added } : {}), ...(event.removed ? { removed: event.removed } : {}),
    ...(event.actorName ? { actorName: event.actorName } : {}),
  });
}
