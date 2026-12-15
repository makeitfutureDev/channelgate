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
// A conversation can also be closed by the chat system itself while the agent is still in it: a
// Slack channel archived or deleted (the agent stays a member of an archived channel, so no
// presence signal ever fires). `markConversationClosed` archives the record with its own reason,
// CONVERSATION_CLOSED_REASON, and `markConversationReopened` undoes only that archive; a presence
// signal never undoes it, and a closure never undoes or replaces an archive for a removed agent.
// The readers above treat both reasons alike; `archivedExplanation` words each for people.
//
// Every change of a record between live and archived is audited once, the same way, by
// `auditPresenceChange`: `conversation_archived` with the archive's reason, `conversation_restored`
// (with CONVERSATION_CLOSED_REASON when the chat system had closed it). The functions below call it,
// and so do Slack's own patches (its membership events and its five-minute membership sweep), which
// hand it the record as it was before their write and as it was stored. A write that only confirms
// the state the record already had writes no event.
//
// Marking never registers a conversation and never grants or removes anyone's access.
import { getChannelEntry, getChannelMeta, listChannels, patchChannelMeta } from "../config/store.js";
import { logEvent } from "../util/logger.js";

export const AGENT_REMOVED_REASON = "bot_removed";
export const CONVERSATION_CLOSED_REASON = "conversation_archived";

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

/**
 * The conversation is archived because the agent is no longer in it (not because its chat system
 * closed it). A record archived before the reason was stored counts when it says the agent is absent.
 */
export const agentRemovedFrom = (meta: Lifecycle | null | undefined): boolean =>
  Boolean(meta?.archived && (meta.archivedReason === AGENT_REMOVED_REASON || (!meta.archivedReason && meta.botMembership === "absent")));
// The group reference belongs to the archive and goes with it.
const restoredPatch = (current: Lifecycle) => ({ ...agentPresentPatch(), ...(current.archivedGroups ? { archivedGroups: null } : {}) });

interface MarkOptions { detail?: string; platform?: string }

type PresenceEvent = { event: "conversation_archived" | "conversation_restored"; reason?: string };

/**
 * What a record change means for the audit: archived (from live), restored (to live), or nothing
 * (still live, still archived, or only another reason for the same archive).
 */
export function presenceTransition(before: Lifecycle | null | undefined, after: Lifecycle | null | undefined): PresenceEvent | null {
  const was = Boolean(before?.archived), is = Boolean(after?.archived);
  if (!was && is) return { event: "conversation_archived", reason: after?.archivedReason || AGENT_REMOVED_REASON };
  if (was && !is) return closedByChatSystem(before) ? { event: "conversation_restored", reason: CONVERSATION_CLOSED_REASON } : { event: "conversation_restored" };
  return null;
}

/**
 * Write the audit event for one record change (`before` as it was read inside the write, `after`
 * as stored). True when the change was a transition and its event was written.
 */
export async function auditPresenceChange(conversationId: unknown, slug: string, before: Lifecycle | null | undefined, after: Lifecycle | null | undefined, { detail = "", platform = "" }: MarkOptions = {}): Promise<boolean> {
  const transition = presenceTransition(before, after);
  if (!transition) return false;
  await logEvent(transition.event, { channel: String(conversationId || ""), slug, ...(transition.reason ? { reason: transition.reason } : {}), ...(detail ? { detail } : {}), ...(platform ? { platform } : {}) }).catch(() => {});
  return true;
}

// The lifecycle fields of a record as a write saw it, kept apart from the object the write changes.
export const lifecycleOf = (current: Lifecycle | null | undefined): Lifecycle | null =>
  current ? { archived: current.archived, archivedAt: current.archivedAt, archivedReason: current.archivedReason, botMembership: current.botMembership } : null;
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
  let before: Lifecycle | null = null;
  const next = await (patchChannelMeta as unknown as Patch)(entry.slug, (current) => {
    before = lifecycleOf(current);
    return !current || current.archived ? null : agentRemovedPatch({ at: eventTime(at), groups });
  });
  if (!next) return false;
  await auditPresenceChange(channelId, entry.slug, before, next, { detail, platform });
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
  let before: Lifecycle | null = null;
  const next = await (patchChannelMeta as unknown as Patch)(entry.slug, (current) => {
    before = lifecycleOf(current);
    return restores(current) ? restoredPatch(current as Lifecycle) : null;
  });
  if (!next) return false;
  await auditPresenceChange(channelId, entry.slug, before, next, { detail, platform });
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

/** The record change when the chat system archived or deleted the conversation itself. */
export function conversationClosedPatch({ at = new Date().toISOString() }: { at?: string } = {}) {
  return { archived: true, archivedAt: at, archivedReason: CONVERSATION_CLOSED_REASON };
}

/** The record change when the chat system brought a closed conversation back. */
export function conversationReopenedPatch() {
  return { archived: false, archivedAt: null, archivedReason: null };
}

/** Archived because the chat system closed the conversation (not because the agent left it). */
export const closedByChatSystem = (meta: Lifecycle | null | undefined): boolean =>
  Boolean(meta?.archived && meta.archivedReason === CONVERSATION_CLOSED_REASON);

/**
 * One sentence for a person: why this conversation is archived and what brings it back. `use` is
 * what was refused: starting work, a configuration change, or a schedule's run.
 */
export function archivedExplanation(meta: Lifecycle | null | undefined, use: "work" | "configuration" | "schedule" = "work"): string {
  if (closedByChatSystem(meta)) {
    const resumes = use === "configuration" ? "resume configuration updates" : use === "schedule" ? "resume" : "start work here again";
    return `This channel was archived or deleted in its chat system. Unarchive it there to ${resumes}.`;
  }
  if (use === "configuration") return "This channel is archived because the bot was removed. Re-invite the bot to resume configuration updates.";
  if (use === "schedule") return "channel archived (bot removed) — re-invite the bot to resume";
  return "This channel is archived. Re-invite the bot before starting work.";
}

/**
 * The chat system archived or deleted a conversation the gateway knows. True when the record
 * changed (and `conversation_archived` was written); false for an unknown conversation or one
 * already archived, for either reason: an archive for a removed agent stays what it is.
 */
export async function markConversationClosed(conversationId: unknown, { detail = "", platform = "", at = "" }: MarkOptions & { at?: string } = {}): Promise<boolean> {
  const channelId = String(conversationId || "");
  const entry = (channelId ? await getChannelEntry(channelId) : null) as Entry | null;
  if (!entry?.slug) return false;
  let before: Lifecycle | null = null;
  const next = await (patchChannelMeta as unknown as Patch)(entry.slug, (current) => {
    before = lifecycleOf(current);
    return !current || current.archived ? null : conversationClosedPatch({ at: eventTime(at) });
  });
  if (!next) return false;
  await auditPresenceChange(channelId, entry.slug, before, next, { detail, platform });
  return true;
}

/**
 * The chat system brought a closed conversation back (unarchived). Restores only a record the
 * chat system closed; true when it changed (and `conversation_restored` was written).
 */
export async function markConversationReopened(conversationId: unknown, { detail = "", platform = "" }: MarkOptions = {}): Promise<boolean> {
  const channelId = String(conversationId || "");
  const entry = (channelId ? await getChannelEntry(channelId) : null) as Entry | null;
  if (!entry?.slug) return false;
  if (!closedByChatSystem(await getChannelMeta(entry.slug) as Lifecycle | null)) return false;
  let before: Lifecycle | null = null;
  const next = await (patchChannelMeta as unknown as Patch)(entry.slug, (current) => {
    before = lifecycleOf(current);
    return closedByChatSystem(current) ? conversationReopenedPatch() : null;
  });
  if (!next) return false;
  await auditPresenceChange(channelId, entry.slug, before, next, { detail, platform });
  return true;
}
