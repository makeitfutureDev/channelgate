// The names Activity shows for a conversation (the Activity dashboard, its automations, skills and
// API-token views, and Slack's App Home list). Resolve display text only after the caller has
// checked conversation access.
import { getChannelMeta, getUser } from "../config/store.js";
import { platformOr } from "../platforms/registry.js";
import { platformOfConversation } from "../platforms/ids.js";

type ActivityEntry = { isDM?: unknown; type?: unknown; channelId?: unknown; slug?: string; name?: string } | null | undefined;
type LegacyDirectFact = { legacyDirectConversationId?: (id: string) => boolean };

// A direct message: the record says so (`isDM`, type "im"), or — for a record written before that —
// its chat system recognizes one from the conversation id alone (an adapter fact).
export function isActivityDM(entry: ActivityEntry): boolean {
  if (entry?.isDM || entry?.type === "im") return true;
  const channelId = String(entry?.channelId || "");
  const adapter = platformOr(platformOfConversation(channelId)) as LegacyDirectFact;
  return Boolean(adapter.legacyDirectConversationId?.(channelId));
}

// DM storage names may be opaque chat-system IDs or legacy dm-* slugs; only the registered peer
// supplies a name.
export async function activityChannelName(entry: ActivityEntry): Promise<string> {
  if (!isActivityDM(entry)) return entry?.name || "Conversation";
  const meta = await getChannelMeta(entry?.slug);
  const peer = meta?.dmUserId ? await getUser(meta.dmUserId) : null;
  const name = String(peer?.name || "").trim();
  return name ? `Personal conversation with ${name}` : "Personal conversation";
}
