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
// Marking never registers a conversation and never grants or removes anyone's access.
import { getChannelEntry, patchChannelMeta } from "../config/store.js";
import { logEvent } from "../util/logger.js";

export const AGENT_REMOVED_REASON = "bot_removed";

interface Lifecycle { archived?: boolean; archivedAt?: string | null; archivedReason?: string | null; botMembership?: string }
type Patch = (slug: string, change: (current: Lifecycle | null) => Record<string, unknown> | null) => Promise<Lifecycle | null>;
interface Entry { slug?: string }

/** The record change when the chat system reports the agent is no longer in the conversation. */
export function agentRemovedPatch({ at = new Date().toISOString() }: { at?: string } = {}) {
  return { archived: true, archivedAt: at, archivedReason: AGENT_REMOVED_REASON, botMembership: "absent" };
}

/** The record change when the agent is (again) in the conversation. */
export function agentPresentPatch() {
  return { archived: false, archivedAt: null, archivedReason: null, botMembership: "member" };
}

interface MarkOptions { detail?: string; platform?: string }

/**
 * The agent was removed from a conversation the gateway knows. True when the record changed (and
 * `conversation_archived` was written); false for an unknown conversation or one already marked.
 */
export async function markAgentRemoved(conversationId: unknown, { detail = "", platform = "" }: MarkOptions = {}): Promise<boolean> {
  const channelId = String(conversationId || "");
  const entry = (channelId ? await getChannelEntry(channelId) : null) as Entry | null;
  if (!entry?.slug) return false;
  const next = await (patchChannelMeta as unknown as Patch)(entry.slug, (current) => !current || current.archived ? null : agentRemovedPatch());
  if (!next) return false;
  await logEvent("conversation_archived", { channel: channelId, slug: entry.slug, reason: AGENT_REMOVED_REASON, ...(detail ? { detail } : {}), ...(platform ? { platform } : {}) }).catch(() => {});
  return true;
}

/**
 * The agent is in the conversation: an "added" event, or a message the chat system delivered from
 * it. Restores only a record archived because the agent was removed; true when it changed (and
 * `conversation_restored` was written).
 */
export async function markAgentPresent(conversationId: unknown, { detail = "", platform = "" }: MarkOptions = {}): Promise<boolean> {
  const channelId = String(conversationId || "");
  const entry = (channelId ? await getChannelEntry(channelId) : null) as Entry | null;
  if (!entry?.slug) return false;
  const next = await (patchChannelMeta as unknown as Patch)(entry.slug, (current) =>
    current?.archived && current.archivedReason === AGENT_REMOVED_REASON ? agentPresentPatch() : null);
  if (!next) return false;
  await logEvent("conversation_restored", { channel: channelId, slug: entry.slug, ...(detail ? { detail } : {}), ...(platform ? { platform } : {}) }).catch(() => {});
  return true;
}
