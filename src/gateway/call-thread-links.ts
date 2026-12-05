// A thread a voice call visited on a chat system other than the one the Activity dashboard is
// signed in on (Calls page). The call receipt proves the visit, not today's access, so the link
// is decided again when it is shown and again when it is clicked: by the account the person
// holds on that chat system (an administrator's link), under the rule the call's own move there
// used — their own thread, or an agent thread of a conversation they can see — through the
// conversation service, which checks that account's approval, the channel's access policy and
// its live membership.
//
// It fails closed: no linked account there, a chat system that is down or whose roster could not
// be read, a thread that is gone, or a chat system with no link to hand out all mean "".
import { conversationService, type ConversationService, type Person } from "./conversations.ts";

/** The link that opens the visited thread for this person right now, or "". */
export async function linkedCallThreadUrl(person: Person, thread: { channelId?: unknown; threadTs?: unknown }, service: Pick<ConversationService, "admit" | "link"> = conversationService()): Promise<string> {
  const channelId = typeof thread?.channelId === "string" ? thread.channelId : "", threadKey = typeof thread?.threadTs === "string" ? thread.threadTs : "";
  if (!channelId || !threadKey) return "";
  try {
    const { actor } = await service.admit(person, channelId, threadKey, undefined, { channelWide: true });
    const url = new URL(await service.link(actor, channelId, threadKey));
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}
