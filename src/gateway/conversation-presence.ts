// Is the agent still IN a conversation? Recorded once, the same way, for every chat system.
//
// A chat system tells the gateway when its app leaves a conversation (Slack: the bot left or was
// removed; Microsoft Teams: the bot removed, the app uninstalled, the channel or team deleted;
// Google Chat: the app removed from a space). The conversation's record is then marked archived
// with the reason, and restored when the app is back. Everything that asks whether a conversation
// is still served reads those fields and nothing else: the run resolver (a turn there is refused),
// the scheduler (its schedules pause and resume), the folder provisioner, Activity and the
// dashboards, the agent directory, and the user-approval card, which is retired when the
// conversation holding it can no longer show it to anyone (user-approval-requests.ts).
//
// The record change is the two builders below. Slack applies them inside its own ordered,
// membership-locked patches (slack/members.js, slack/bot-membership.js); every other chat system
// calls `markAgentRemoved` / `markAgentPresent`. Only an atomic patch changes these fields: a
// whole-record save keeps them as stored (config/store.js saveChannelMeta), so a settings save
// prepared before a removal cannot undo it.
//
// One event can speak for several conversations (a Microsoft Teams team the bot was removed from
// is every channel of it). The chat system hands `markAgentRemoved` an opaque GROUP reference for
// those; it is stored with the archive (`archivedGroups`) and `markAgentPresentInGroup` restores
// every conversation archived for that group when the agent is back in it. The core never reads
// what a reference means.
//
// Marking never registers a conversation and never grants or removes anyone's access.
import { getChannelEntry, getChannelMeta, listChannels, patchChannelMeta } from "../config/store.js";
import { logEvent } from "../util/logger.js";

export const AGENT_REMOVED_REASON = "bot_removed";

interface Lifecycle { archived?: boolean; archivedAt?: string | null; archivedReason?: string | null; archivedGroups?: string[] | null; botMembership?: string }
type Patch = (slug: string, change: (current: Lifecycle | null) => Record<string, unknown> | null) => Promise<Lifecycle | null>;
interface Entry { slug?: string }

const references = (groups: unknown): string[] => Array.isArray(groups) ? [...new Set(groups.map(String).filter(Boolean))] : [];
// A chat system's own time for the event, when it gives a usable one: never later than now.
const eventTime = (at: unknown): string => {
  const ms = typeof at === "string" && at ? Date.parse(at) : NaN;
  return new Date(Number.isFinite(ms) ? Math.min(ms, Date.now()) : Date.now()).toISOString();
};

/** The record change when the chat system reports the agent is no longer in the conversation. */
export function agentRemovedPatch({ at = new Date().toISOString(), groups = [] }: { at?: string; groups?: string[] } = {}) {
  const named = references(groups);
  return { archived: true, archivedAt: at, archivedReason: AGENT_REMOVED_REASON, botMembership: "absent", ...(named.length ? { archivedGroups: named } : {}) };
}

/** The record change when the agent is (again) in the conversation. */
export function agentPresentPatch() {
  return { archived: false, archivedAt: null, archivedReason: null, botMembership: "member" };
}

// Archived because the agent was removed, the only archive a presence signal undoes.
const removedAgent = (current: Lifecycle | null | undefined): current is Lifecycle => Boolean(current?.archived && current.archivedReason === AGENT_REMOVED_REASON);
// The group reference belongs to the archive and goes with it.
const restoredPatch = (current: Lifecycle) => ({ ...agentPresentPatch(), ...(current.archivedGroups ? { archivedGroups: null } : {}) });

interface MarkOptions { detail?: string; platform?: string }
interface RemovedOptions extends MarkOptions {
  /** Opaque references of the group(s) this removal was for (see the header). */
  groups?: string[];
  /** The chat system's own time of the event, so a later message can be compared on one clock. */
  at?: string;
}
interface PresentOptions extends MarkOptions {
  /**
   * When the proof of presence was SENT (ISO), for a message. One sent at or before the removal
   * proves nothing: it was accepted earlier and is only now being worked through. "" (the
   * transport gives no time, or this is an "added" event) restores.
   */
  since?: string;
}

/**
 * The agent was removed from a conversation the gateway knows. True when the record changed (and
 * `conversation_archived` was written); false for an unknown conversation or one already marked.
 */
export async function markAgentRemoved(conversationId: unknown, { detail = "", platform = "", groups = [], at = "" }: RemovedOptions = {}): Promise<boolean> {
  const channelId = String(conversationId || "");
  const entry = (channelId ? await getChannelEntry(channelId) : null) as Entry | null;
  if (!entry?.slug) return false;
  const next = await (patchChannelMeta as unknown as Patch)(entry.slug, (current) => !current || current.archived ? null : agentRemovedPatch({ at: eventTime(at), groups }));
  if (!next) return false;
  await logEvent("conversation_archived", { channel: channelId, slug: entry.slug, reason: AGENT_REMOVED_REASON, ...(detail ? { detail } : {}), ...(platform ? { platform } : {}) }).catch(() => {});
  return true;
}

const predates = (since: string, current: Lifecycle): boolean => {
  const sent = since ? Date.parse(since) : NaN, removed = current.archivedAt ? Date.parse(current.archivedAt) : NaN;
  return Number.isFinite(sent) && Number.isFinite(removed) && sent <= removed;
};

/**
 * The agent is in the conversation: an "added" event, or a message the chat system delivered from
 * it. Restores only a record archived because the agent was removed; true when it changed (and
 * `conversation_restored` was written). This runs for every addressed message, so it READS first:
 * a conversation that is served (nearly all of them) opens no write transaction.
 */
export async function markAgentPresent(conversationId: unknown, { detail = "", platform = "", since = "" }: PresentOptions = {}): Promise<boolean> {
  const channelId = String(conversationId || "");
  const entry = (channelId ? await getChannelEntry(channelId) : null) as Entry | null;
  if (!entry?.slug) return false;
  const restores = (current: Lifecycle | null) => removedAgent(current) && !predates(since, current);
  if (!restores(await getChannelMeta(entry.slug) as Lifecycle | null)) return false;
  // Decided again inside the write: the record may have changed since the read.
  const next = await (patchChannelMeta as unknown as Patch)(entry.slug, (current) => restores(current) ? restoredPatch(current as Lifecycle) : null);
  if (!next) return false;
  await logEvent("conversation_restored", { channel: channelId, slug: entry.slug, ...(detail ? { detail } : {}), ...(platform ? { platform } : {}) }).catch(() => {});
  return true;
}

/**
 * The agent is back in a group: every conversation archived because the agent was removed, for
 * one of these group references, is restored. Returns the conversation ids that changed. A
 * conversation archived for another reason, or on its own (a deleted channel), is left alone.
 */
export async function markAgentPresentInGroup(groups: unknown, options: MarkOptions = {}): Promise<string[]> {
  const wanted = new Set(references(groups));
  if (!wanted.size) return [];
  const restored: string[] = [];
  for (const { channelId: id, meta } of await listChannels() as { channelId: string; meta?: Lifecycle | null }[]) {
    if (!removedAgent(meta) || !references(meta.archivedGroups).some((reference) => wanted.has(reference))) continue;
    if (await markAgentPresent(id, options)) restored.push(id);
  }
  return restored;
}
