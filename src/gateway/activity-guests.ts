// A guest's Activity page: whoever may use the agent may open Activity.
//
// A person is admitted to a conversation either by who they are (an approved user, an
// administrator) or by that one conversation naming them (`meta.allowedUsers`, the per-channel
// guest grant of isAuthorized() in ./modes.js). This module is the ONE rule for the second kind
// on the Activity dashboard, for every chat system:
//
//   - a GUEST is an account on record that is neither approved nor an administrator and that,
//     right now, holds a guest grant in at least one conversation of its own chat system AND is a
//     current member of that conversation;
//   - "holds a grant" is the gateway's own half (`holdsGuestGrant`): the conversation is stored,
//     in use, not a direct message, names the account in `allowedUsers`, and isAuthorized()
//     admits the account with no role at all (so an exclusion still refuses it);
//   - "is a current member" is the chat system's half, read through the member-roster port
//     (src/platforms/member-roster.ts), the same read that keeps a guest grant constrained to
//     current members when it is saved. A roster that cannot be read is not an answer: the
//     conversation is not shown and the result says `unavailable`.
//
// Nothing here widens who may TALK, and nothing here applies to an approved account or an
// administrator: for those every function returns what it was given. A channel that is open to
// everyone (`access: "everyone"`) names nobody, so it makes nobody a guest.
//
// Everything is asked again on every use. The one thing remembered is a decided MEMBERSHIP
// answer, for GUEST_MEMBERSHIP_TTL_MS, and only where the caller says so (`remembered: true`):
// the dashboard's live feed asks "does this session still have anything" every second. A request
// never uses it, and what a session SHOWS never comes from it — `guestMayOpen` and `guestScope`
// read the roster — and every roster read replaces the remembered answer.
import { getChannelEntry, getChannelMeta, getUser, listChannels } from "../config/store.js";
import { platformOfConversation } from "../platforms/ids.js";
import { liveConnector } from "../platforms/live.js";
import { conversationGuestIds } from "../platforms/member-roster.ts";
import type { PersonAccess } from "../platforms/conversation-surface.ts";
import { isAuthorized } from "./modes.js";

type Row = Record<string, any>;

export type GuestDeps = {
  loadUser(userId: string): Promise<Row | null | undefined>;
  loadEntry(channelId: string): Promise<Row | null | undefined>;
  loadMeta(slug: string): Promise<Row | null | undefined>;
  channels(): Promise<Row[]>;
  /** Is the account a current member of the conversation? Throws when its roster cannot be read. */
  isMember(channelId: string, userId: string): Promise<boolean>;
  now(): number;
};

const defaultDeps = (): GuestDeps => ({
  loadUser: (userId) => (getUser as (id: string) => Promise<Row | null>)(userId),
  loadEntry: (channelId) => (getChannelEntry as (id: string) => Promise<Row | null>)(channelId),
  loadMeta: (slug) => (getChannelMeta as (slug: string) => Promise<Row | null>)(slug),
  channels: () => (listChannels as () => Promise<Row[]>)(),
  isMember: async (channelId, userId) => {
    const platform = (platformOfConversation as (id: string) => string)(channelId);
    const current = await conversationGuestIds(channelId, [userId], { platform, connector: (liveConnector as (platform: string) => any)(platform) });
    return current.includes(userId);
  },
  now: Date.now,
});
const resolve = (overrides: Partial<GuestDeps>): GuestDeps => ({ ...defaultDeps(), ...overrides });

/** An approved user or an administrator: never a guest, and never narrowed by this module. */
export const isMemberAccount = (user: Row | null | undefined) => Boolean(user && (user.approved || user.isAdmin));

const gone = (record: Row | null | undefined) => !record || record.disabled || record.archived || record.deleted;
const isDirect = (entry: Row, meta: Row) => Boolean(entry.isDM || entry.type === "im" || meta.isDM || meta.type === "im");

/** The gateway's own half of the guest rule for one stored conversation; no roster is read. */
export function holdsGuestGrant(entry: Row | null | undefined, meta: Row | null | undefined, userId: string): boolean {
  if (!userId || gone(entry) || !entry!.slug || gone(meta) || isDirect(entry!, meta!)) return false;
  if (meta!.botMembership && meta!.botMembership !== "member") return false;
  if (!Array.isArray(meta!.allowedUsers) || !meta!.allowedUsers.includes(userId)) return false;
  // Asked with no role: the grant itself must be what admits the account.
  return (isAuthorized as (meta: Row, userId: string, isDM: boolean, roles: Row) => boolean)(meta!, userId, false, {}) === true;
}

export const GUEST_MEMBERSHIP_TTL_MS = 15_000;
const MAX_REMEMBERED = 5000;
// "<account>\n<conversation>" → the last membership answer its roster gave.
const remembered = new Map<string, { member: boolean; at: number }>();
const memoKey = (userId: string, channelId: string) => `${userId}\n${channelId}`;
function remember(key: string, member: boolean, at: number) {
  remembered.delete(key);
  remembered.set(key, { member, at });
  for (const oldest of remembered.keys()) { if (remembered.size <= MAX_REMEMBERED) break; remembered.delete(oldest); }
}
/** Drop every remembered membership answer (tests, and a caller that knows memberships changed). */
export function forgetGuestMemberships() { remembered.clear(); }

export type GuestCheck = { ok: boolean; unavailable: boolean };

async function grantIn(deps: GuestDeps, userId: string, channelId: string): Promise<boolean> {
  const entry = channelId ? await deps.loadEntry(channelId) : null;
  const meta = entry?.slug ? await deps.loadMeta(entry.slug) : null;
  return holdsGuestGrant(entry, meta, userId);
}

/**
 * May this account open this conversation as a guest right now: it holds the grant there and its
 * chat system's roster lists it. `remembered: true` (the live feed's poll) may reuse a membership
 * answer up to GUEST_MEMBERSHIP_TTL_MS old; everything else reads the roster.
 */
export async function guestMayOpen(userId: string, channelId: string, overrides: Partial<GuestDeps> = {}, { remembered: reuse = false }: { remembered?: boolean } = {}): Promise<GuestCheck> {
  const deps = resolve(overrides);
  const key = memoKey(userId, channelId);
  try {
    if (!await grantIn(deps, userId, channelId)) { remembered.delete(key); return { ok: false, unavailable: false }; }
  } catch { return { ok: false, unavailable: true }; }
  const known = reuse ? remembered.get(key) : undefined;
  if (known && deps.now() - known.at >= 0 && deps.now() - known.at < GUEST_MEMBERSHIP_TTL_MS) return { ok: known.member, unavailable: false };
  let member = false;
  try { member = await deps.isMember(channelId, userId) === true; }
  catch { remembered.delete(key); return { ok: false, unavailable: true }; }
  remember(key, member, deps.now());
  if (!member) return { ok: false, unavailable: false };
  // The grant can be withdrawn while the roster is being read.
  try { if (!await grantIn(deps, userId, channelId)) { remembered.delete(key); return { ok: false, unavailable: false }; } }
  catch { return { ok: false, unavailable: true }; }
  return { ok: true, unavailable: false };
}

/**
 * One pass over a guest's conversations (one request, one snapshot of the live feed): each
 * conversation's roster is read once per pass and that answer is shared by everything the pass
 * asks. The grant is the gateway's own record and is read again on every ask.
 */
export interface GuestScope {
  readonly userId: string;
  /** True once a conversation in this pass could not be checked. */
  readonly unavailable: boolean;
  allows(channelId: string): Promise<boolean>;
}

export function guestScope(userId: string, overrides: Partial<GuestDeps> = {}): GuestScope {
  const deps = resolve(overrides);
  const decided = new Map<string, Promise<boolean>>();
  let unavailable = false;
  return {
    userId,
    get unavailable() { return unavailable; },
    allows(channelId: string) {
      const id = typeof channelId === "string" ? channelId : "";
      if (!id) return Promise.resolve(false);
      if (!decided.has(id)) decided.set(id, guestMayOpen(userId, id, overrides).then((check) => { unavailable ||= check.unavailable; return check.ok; }, () => { unavailable = true; return false; }));
      return decided.get(id)!.then(async (ok) => ok && await grantIn(deps, userId, id).catch(() => { unavailable = true; return false; }));
    },
  };
}

/** The guest scope of an account that is not approved and not an administrator; null for one that is. */
export async function guestScopeOf(userId: string, overrides: Partial<GuestDeps> = {}): Promise<GuestScope | null> {
  const user = await resolve(overrides).loadUser(userId).catch(() => null);
  return isMemberAccount(user) ? null : guestScope(userId, overrides);
}

export type ActivityStanding = "member" | "guest" | "none";

/**
 * What an account of `platform` is to the Activity dashboard right now. "none" refuses: no
 * record, or no conversation of that chat system where the guest rule holds. A roster that could
 * not be read never makes a guest; `unavailable` says a refusal may not be final. `remembered`
 * as for guestMayOpen. `scope`: the pass this is asked in, when it is that account's, so the
 * roster read that decides the standing is the one the pass's views use too.
 */
export async function activityStanding(platform: string, userId: string, overrides: Partial<GuestDeps> = {}, { remembered: reuse = false, scope = null }: { remembered?: boolean; scope?: GuestScope | null } = {}): Promise<{ standing: ActivityStanding; unavailable: boolean }> {
  const deps = resolve(overrides);
  const user = userId ? await deps.loadUser(userId).catch(() => null) : null;
  if (!user) return { standing: "none", unavailable: false };
  if (isMemberAccount(user)) return { standing: "member", unavailable: false };
  let unavailable = false;
  let channels: Row[] = [];
  try { channels = await deps.channels(); } catch { return { standing: "none", unavailable: true }; }
  for (const entry of channels) {
    if (!entry?.channelId || (platformOfConversation as (id: string) => string)(entry.channelId) !== platform) continue;
    // The listed record already says whether it names the account; the check reads it again.
    if (entry.meta && !(Array.isArray(entry.meta.allowedUsers) && entry.meta.allowedUsers.includes(userId))) continue;
    const pass = scope && scope.userId === userId ? scope : null;
    const check = pass ? { ok: await pass.allows(entry.channelId), unavailable: false } : await guestMayOpen(userId, entry.channelId, overrides, { remembered: reuse });
    if (check.ok) return { standing: "guest", unavailable: false };
    unavailable ||= check.unavailable || Boolean(pass?.unavailable);
  }
  return { standing: "none", unavailable };
}

/** What a guest-scoped access carries besides the rule: views narrow to what `ownedBy` created. */
export type GuestAccess = PersonAccess & { guest?: true; ownedBy?: string };

/**
 * The Activity access rule of one account, narrowed for a guest: a conversation is allowed only
 * while the guest rule holds there AND the chat system's own rule (`access.allows`) admits the
 * account. An approved account's or an administrator's access is returned as it is. `pass`: the
 * pass this is asked in; used when it is that account's, otherwise the access keeps its own.
 */
export function guestScopedAccess<T extends PersonAccess>(access: T, userId: string, overrides: Partial<GuestDeps> = {}, pass: GuestScope | null = null): T | GuestAccess {
  if (isMemberAccount(access?.user)) return access;
  const scope = pass && pass.userId === userId ? pass : guestScope(userId, overrides);
  return {
    user: access.user, guest: true, ownedBy: userId,
    get unavailable() { return Boolean(access.unavailable) || scope.unavailable; },
    async allows(entry, threadKey = "") {
      if (!entry?.channelId || !await scope.allows(entry.channelId)) return false;
      return Boolean(await access.allows(entry, threadKey));
    },
  };
}

// A guest's own settings on the Activity page: preferences and personal connections. What
// belongs to a view a guest does not get (voice calls, skills, SSH keys) is not changed here.
export const GUEST_SETTINGS_ACTIONS: ReadonlySet<string> = new Set([
  "nudges", "followupDigests", "replyMentions", "voiceAutoStart",
  "composio.save", "composio.remove", "mcp.save", "mcp.remove", "email.save", "email.remove", "variable.save", "variable.remove",
]);
export const GUEST_SETTING_REFUSED = "That setting is for approved users. An administrator can approve you.";

/** A settings snapshot as a guest's page receives it: no skill catalog and no SSH keys. */
export function guestSettingsView<T extends Row>(snapshot: T): T {
  return { ...snapshot, skills: { options: [], selected: [], foreign: [] }, ssh: { ...(snapshot.ssh || {}), keys: [] } };
}
