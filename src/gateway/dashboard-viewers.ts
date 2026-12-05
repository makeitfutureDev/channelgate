// Which of a person's accounts opens a conversation on the Activity dashboard's Skills,
// Automations and API-token pages.
//
// The dashboard is signed in as ONE account. A conversation on that account's own chat system is
// decided by the dashboard's access rule for it, unchanged. A conversation on another chat system
// is decided by the account the person holds THERE (an administrator's link,
// person-identities.ts) through that chat system's own conversation surface: that account's
// approval, the channel's access policy and its live membership, read from the chat system's
// member roster. A link never widens anything, so everything decided inside the conversation
// afterwards (whose automations, who manages, who is an admin) uses the account that opened it —
// the `Viewer` this module returns — never the signed-in one.
//
// It fails closed: no linked account there, a chat system without a conversation surface or
// without a member roster, a transport that is down, or a roster that could not be read all mean
// the conversation is not shown.
import { platformOfConversation } from "../platforms/ids.js";
import { platformLabel, platformSupports } from "../platforms/registry.js";
import { conversationSurface, hasConversationSurface, type PersonAccess } from "../platforms/conversation-surface.ts";
import { personIdentities, type PersonIdentity } from "./person-identities.ts";

/** The account a conversation is opened with, and that account's own access. */
export type Viewer = { access: PersonAccess; userId: string };
type Entry = { channelId: string; [field: string]: unknown };

export interface ConversationViewers {
  /** The signed-in account when the conversation is on its own chat system (not yet checked), else null. */
  own(entry: Entry | null | undefined): Viewer | null;
  /** The account that may open this conversation right now, or null. */
  in(entry: Entry | null | undefined): Promise<Viewer | null>;
  /** What a conversation's name carries when it is on another chat system (" · Microsoft Teams"), else "". */
  suffix(entry: Entry): string;
}

export interface ViewerDeps {
  identities?: (userId: string) => Promise<PersonIdentity[]>;
  /** One account's access on its chat system; null when that chat system cannot answer. */
  accountAccess?: (identity: PersonIdentity) => Promise<PersonAccess | null>;
}

async function surfaceAccess(identity: PersonIdentity): Promise<PersonAccess | null> {
  if (!hasConversationSurface(identity.platform) || !platformSupports(identity.platform, "memberRoster")) return null;
  return conversationSurface(identity.platform).access(null, identity.userId);
}

export async function conversationViewers(access: PersonAccess, userId: string, deps: ViewerDeps = {}): Promise<ConversationViewers> {
  const group = await (deps.identities || personIdentities)(userId);
  const accountAccess = deps.accountAccess || surfaceAccess;
  // The asked account comes first, with its own chat system.
  const home = group[0]?.userId === userId ? group[0].platform : "";
  const signedIn: Viewer = { access, userId };
  // One access context per linked account per pass: it coalesces that account's roster reads.
  const linked = new Map<string, Promise<PersonAccess | null>>();
  const accessOf = (identity: PersonIdentity) => {
    if (!linked.has(identity.userId)) linked.set(identity.userId, Promise.resolve().then(() => accountAccess(identity)).catch(() => null));
    return linked.get(identity.userId)!;
  };
  const own = (entry: Entry | null | undefined) => (entry?.channelId && home && platformOfConversation(entry.channelId) === home ? signedIn : null);
  return {
    own,
    suffix: (entry) => (own(entry) ? "" : ` · ${platformLabel(platformOfConversation(entry.channelId))}`),
    async in(entry) {
      if (!entry?.channelId) return null;
      if (own(entry)) return await access.allows(entry) ? signedIn : null;
      const platform = platformOfConversation(entry.channelId);
      for (const identity of group) {
        if (identity.userId === userId || identity.platform !== platform) continue;
        const theirs = await accessOf(identity);
        if (!theirs || (theirs.user?.approved !== true && theirs.user?.isAdmin !== true)) continue;
        try { if (await theirs.allows(entry)) return { access: theirs, userId: identity.userId }; }
        catch { /* an access check that failed is not an answer: not shown */ }
      }
      return null;
    },
  };
}
