// Teams' half of thread hydration (src/platforms/thread-hydration.js): which earlier messages a
// fresh engine session is shown, and the names of the people who wrote them.
//
// The read itself is the connector's `readHistory` (history.js, the reader `conversation_history`
// uses), so hydration inherits its gate exactly: Microsoft Graph, only with Teams all-message
// events on, and only through the subscription resource stored for THIS conversation. The
// transport installs `hydrationScope` only beside that reader. A personal (1:1) chat never gets a
// subscription record, so it has no Graph history scope and is never hydrated — and a 1:1 chat
// already delivers every message to the bot, so there is nothing it missed.
//
// A channel reply reads its own reply chain; a group chat (flat, a new session per unquoted
// mention) reads the chat's recent messages. Both are cut at the triggering message by the shared
// formatter, which also bounds, frames and defangs the excerpt.

const MESSAGE_ID = /^\d{1,20}$/;

export type TeamsInbound = {
  kind?: string;
  trigger?: string;
  threadKey?: string;
  messageId?: string;
  replyToId?: string;
  raw?: { activity?: { timestamp?: unknown }; eventId?: unknown; messageAction?: unknown } | null;
};

export type TeamsHydrationScope = { threadKey: string; flat?: true; triggerIds: string[]; triggerTime: string };

export function teamsHydrationScope(message: TeamsInbound | null | undefined): TeamsHydrationScope | null {
  const raw = message?.raw || {};
  // Only something a person did in this conversation: a message or edit (Bot Framework activity or
  // Graph event), a reaction, or the Ask ChannelGate action. A fork's opening request starts from a
  // copy of its source session, and a meeting-transcript summary is the gateway's own post.
  if (!message || !(raw.activity || raw.eventId || raw.messageAction)) return null;
  const messageId = String(message.messageId || "");
  // A reaction's own id differs from the reacted message's; both are "the trigger".
  const reacted = message.trigger === "reaction" ? String(message.replyToId || "") : "";
  const triggerIds = [...new Set([messageId, reacted].filter(Boolean))];
  const stamp = raw.activity?.timestamp;
  const triggerTime = typeof stamp === "string" && Number.isFinite(Date.parse(stamp)) ? stamp : "";
  if (message.kind === "channel") {
    const threadKey = String(message.threadKey || "");
    if (!MESSAGE_ID.test(threadKey)) return null;
    // A new top-level post (or an edit or reaction on a root) is the first message of its chain.
    if ((reacted || messageId) === threadKey) return null;
    return { threadKey, triggerIds, triggerTime };
  }
  if (message.kind === "group" && !message.threadKey) return { threadKey: "", flat: true, triggerIds, triggerTime };
  return null;
}

export type RosterMember = { id?: string; aadObjectId?: string; name?: string };
export type KnownUser = { name?: unknown } | null | undefined;

// Names for Graph senders whose message carries no display name: the gateway's own user record
// (what the Users page shows) where the roster maps the Entra object id to a known Teams user,
// else the roster's name. Keyed by lower-cased Entra object id; only the ids asked for.
export function createTeamsSenderNames({ listMembers, getUser }: {
  listMembers: (conversationId: string) => Promise<RosterMember[]>;
  getUser: (userId: string) => Promise<KnownUser> | KnownUser;
}) {
  return async function senderNames(conversationId: string, ids: Iterable<string>): Promise<Map<string, string>> {
    const wanted = new Set([...ids].map(id => String(id || "").toLowerCase()).filter(Boolean));
    const names = new Map<string, string>();
    if (!wanted.size) return names;
    for (const member of await listMembers(conversationId) || []) {
      const aad = String(member?.aadObjectId || "").toLowerCase();
      if (!wanted.has(aad) || names.has(aad)) continue;
      const known = member.id ? await getUser(member.id) : null;
      const gatewayName = typeof known?.name === "string" && known.name !== member.id ? known.name.trim() : "";
      const name = gatewayName || String(member.name || "").trim();
      if (name) names.set(aad, name);
    }
    return names;
  };
}
