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
//
// A LIST asks about every stored conversation, and each answer on another chat system is a live
// roster read. So a list pass (`in(entry, { list: true })`) reuses a decided answer for a short
// time, the way the signed-in chat system caches its own member lists; a read that failed is
// never kept. Only the chat system's MEMBERSHIP is what is reused: the gateway's own rules for
// the conversation (still there, not disabled, the bot still in it, its access policy, the
// account's approval) are read again on every pass, so narrowing any of them hides it at once.
// Opening one conversation, and every write in it, asks without `list` and always reads the
// roster again.
import { platformOfConversation } from "../platforms/ids.js";
import { platformLabel, platformSupports } from "../platforms/registry.js";
import { conversationSurface, hasConversationSurface, type PersonAccess } from "../platforms/conversation-surface.ts";
import { getChannelMeta } from "../config/store.js";
import { isAuthorized } from "./modes.js";
import { agentRemovedFrom } from "./conversation-presence.ts";
import { personIdentities, type PersonIdentity } from "./person-identities.ts";

/** The account a conversation is opened with, and that account's own access. */
export type Viewer = { access: PersonAccess; userId: string };
type Entry = { channelId: string; [field: string]: unknown };

export interface ConversationViewers {
  /** The signed-in account when the conversation is on its own chat system (not yet checked), else null. */
  own(entry: Entry | null | undefined): Viewer | null;
  /**
   * The account that may open this conversation right now, or null. `list: true` is a list pass:
   * it may reuse a decided membership answer up to LIST_MEMBERSHIP_TTL_MS old.
   */
  in(entry: Entry | null | undefined, options?: { list?: boolean }): Promise<Viewer | null>;
  /** What a conversation's name carries when it is on another chat system (" · Microsoft Teams"), else "". */
  suffix(entry: Entry): string;
  /**
   * A conversation the agent was REMOVED from, which `in` never admits: with the agent gone the
   * chat system's member list cannot be read for it. The account this person holds on its chat
   * system, approved or an admin, when the gateway's OWN stored rule for the conversation (its
   * access policy, named members and exclusions) still admits that account; else null. It proves
   * no membership, so a caller shows through it only what that account itself created there (the
   * Automations board's own schedules, automations-view.js) and changes nothing through it.
   */
  agentRemoved(entry: Entry | null | undefined): Promise<Viewer | null>;
}

export interface ViewerDeps {
  identities?: (userId: string) => Promise<PersonIdentity[]>;
  /** One account's access on its chat system; null when that chat system cannot answer. */
  accountAccess?: (identity: PersonIdentity) => Promise<PersonAccess | null>;
  now?: () => number;
}

// How long a list reuses one account's decided membership of one conversation: the signed-in
// chat system's own member-list window (src/slack/members.js).
export const LIST_MEMBERSHIP_TTL_MS = 60 * 1000;
const MAX_REMEMBERED = 5000;
// "<linked account>\n<conversation>" → that account's last decided answer there.
const remembered = new Map<string, { allowed: boolean; at: number }>();

function remember(key: string, allowed: boolean, at: number) {
  remembered.delete(key);
  remembered.set(key, { allowed, at });
  // Bounded: the oldest answers go first.
  for (const oldest of remembered.keys()) { if (remembered.size <= MAX_REMEMBERED) break; remembered.delete(oldest); }
}

// The gateway's own rules for a conversation, for an account whose membership is remembered:
// what every chat system's access check decides locally, before it asks for the roster.
async function gatewayAdmits(entry: Entry, userId: string, user: PersonAccess["user"]): Promise<boolean> {
  if (!entry.slug || entry.disabled || entry.archived || entry.deleted) return false;
  const meta = await getChannelMeta(entry.slug);
  if (!meta || meta.disabled || meta.archived || meta.deleted || (meta.botMembership && meta.botMembership !== "member")) return false;
  return isAuthorized(meta, userId, Boolean(entry.isDM || meta.isDM), { isAdminUser: user?.isAdmin === true, isApprovedUser: user?.approved === true });
}

/** Drop every remembered list answer (tests, and a caller that knows memberships changed). */
export function forgetListMemberships() { remembered.clear(); }

async function surfaceAccess(identity: PersonIdentity): Promise<PersonAccess | null> {
  if (!hasConversationSurface(identity.platform) || !platformSupports(identity.platform, "memberRoster")) return null;
  const surface = conversationSurface(identity.platform);
  // Through that chat system's own live connection, where it has one right now; without one the
  // access check itself fails closed.
  let client: unknown = null;
  try { client = surface.connection()?.client ?? null; } catch { client = null; }
  return surface.access(client, identity.userId);
}

export async function conversationViewers(access: PersonAccess, userId: string, deps: ViewerDeps = {}): Promise<ConversationViewers> {
  const group = await (deps.identities || personIdentities)(userId);
  const accountAccess = deps.accountAccess || surfaceAccess;
  const now = deps.now || Date.now;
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
    async in(entry, { list = false } = {}) {
      if (!entry?.channelId) return null;
      if (own(entry)) return await access.allows(entry) ? signedIn : null;
      const platform = platformOfConversation(entry.channelId);
      for (const identity of group) {
        if (identity.userId === userId || identity.platform !== platform) continue;
        const theirs = await accessOf(identity);
        if (!theirs || (theirs.user?.approved !== true && theirs.user?.isAdmin !== true)) continue;
        const viewer = { access: theirs, userId: identity.userId };
        const key = `${identity.userId}\n${entry.channelId}`;
        const known = list ? remembered.get(key) : undefined;
        if (known && now() - known.at >= 0 && now() - known.at < LIST_MEMBERSHIP_TTL_MS) {
          if (known.allowed && await gatewayAdmits(entry, identity.userId, theirs.user).catch(() => false)) return viewer;
          continue;
        }
        try {
          const allowed = await theirs.allows(entry);
          // A refusal is an answer only when nothing failed while reading: an access that could
          // not reach its chat system says so, and that is asked again next time.
          if (allowed || theirs.unavailable !== true) remember(key, allowed, now());
          else remembered.delete(key);
          if (allowed) return viewer;
        } catch { remembered.delete(key); /* an access check that failed is not an answer: not shown */ }
      }
      return null;
    },
    async agentRemoved(entry) {
      if (!entry?.channelId || !entry.slug || entry.disabled || entry.deleted) return null;
      const meta = await getChannelMeta(entry.slug).catch(() => null);
      if (!meta || meta.disabled || meta.deleted || !agentRemovedFrom(meta)) return null;
      const isDM = Boolean(entry.isDM || meta.isDM);
      const admitted = (viewer: Viewer) => {
        const user = viewer.access.user;
        return (user?.approved === true || user?.isAdmin === true)
          && isAuthorized(meta, viewer.userId, isDM, { isAdminUser: user?.isAdmin === true, isApprovedUser: user?.approved === true });
      };
      if (own(entry)) return admitted(signedIn) ? signedIn : null;
      const platform = platformOfConversation(entry.channelId);
      for (const identity of group) {
        if (identity.userId === userId || identity.platform !== platform) continue;
        const theirs = await accessOf(identity);
        if (!theirs) continue;
        const viewer = { access: theirs, userId: identity.userId };
        if (admitted(viewer)) return viewer;
      }
      return null;
    },
  };
}

/** A conversation's setup is shown to, and changed by, an account in its live member list only:
 *  the dashboard's own rule admits a conversation anyone in the workspace can join without that
 *  read, which is enough to list a thread and not enough to change what every run there gets.
 *  Asked of the access that has just ADMITTED `entry` (a viewer from `in`, an opened
 *  conversation): one whose rule is membership already has answered. */
export async function isLiveMember(access: PersonAccess, entry: { channelId: string; [field: string]: unknown }, options: { list?: boolean } = {}): Promise<boolean> {
  if (access.membersOnly === true) return true;
  if (typeof access.member !== "function") return false;
  try { return (await access.member(entry, options)) === true; } catch { return false; }
}
