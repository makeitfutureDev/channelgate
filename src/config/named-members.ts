// A conversation's named members (`allowedUsers`): the people a restricted conversation admits by
// name, and under the open "Approved members" policy the roster of approved members who were seen
// there. The list admits admins and approved users only (gateway/modes.js isAuthorized), so a name
// on it that is neither is inert today and a way in tomorrow: the moment an admin approves that
// person anywhere, every restricted conversation still naming them admits them. Nobody chose that.
//
// The rules that keep the list to people somebody chose live here, one function each, so no chat
// system and no dashboard keeps its own version:
//   - narrowedNamedMembers: who stays named when a conversation's access is tightened (the audited
//     write, ./channel-settings-service.ts, applies it on every door);
//   - seededNamedMembers / seededUsersAfter: which entries the roster seed put there (`seededUsers`,
//     stored beside the list) as opposed to the ones a manager ticked;
//   - seedNamedMembers: the roster seed, which adds users only and decides inside the write;
//   - restrictedConversationsNaming: which restricted conversations name a person and would admit
//     them as an approved user (what an approval lets them into besides what the admin looked at).
// Taking an un-approved person off every list is the approval write's own step (./user-approval.ts).
import { adminUserIdsAmong, listChannels, notApprovedUserIds, patchChannelMeta } from "./store.js";
import { channelAccessOf, type ChannelSettings } from "./channel-settings.ts";
import { isAuthorized } from "../gateway/modes.js";
import { platformSupports } from "../platforms/registry.js";

type AccessFields = { access?: unknown; allowedUsers?: unknown; seededUsers?: unknown; platform?: unknown; [key: string]: unknown };

const listed = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];
// "Approved members" < "Admins only" < "Locked": a save that moves up this order tightens access.
const STRICTNESS: Record<string, number> = { approved: 0, admins: 1, none: 2 };

/**
 * The named members the roster seed put on the list, as opposed to the ones a manager ticked.
 * The seed records what it adds in `seededUsers` (seedNamedMembers below). A record stored before
 * that marker existed says nothing, and is read by where it lives: on a chat system that seeds
 * (the adapter's `namedMemberSeed` fact) its list under "Approved members" is the seed, exactly as
 * it was treated before; anywhere else, and under a restricted policy, somebody ticked every entry.
 */
export function seededNamedMembers(current: AccessFields | null | undefined, seedsHere?: boolean): string[] {
  const list = listed(current?.allowedUsers);
  if (Array.isArray(current?.seededUsers)) {
    const marked = new Set(current.seededUsers.map(String));
    return list.filter((id) => marked.has(id));
  }
  const seeds = seedsHere ?? Boolean((platformSupports as (id: unknown, capability: string) => unknown)(current?.platform, "namedMemberSeed"));
  return seeds && channelAccessOf(current as ChannelSettings) === "approved" ? list : [];
}

export interface NarrowingFacts {
  /** An organization admin. */
  isAdminId: (id: string) => boolean;
  /** An admin or an approved user: the only people a list admits. */
  isUserId: (id: string) => boolean;
  /** Who makes the change. Anything that is not a user (the dashboard, the run API) keeps nobody. */
  actor?: string;
  /** Can the seed have written this record's list? Default: the record's chat system says. */
  seedsHere?: boolean;
}

export interface NarrowedNamedMembers {
  allowedUsers: string[];
  /** How many people who were on the list are not on it any more. */
  dropped: number;
  /** The save put the person who made it on the list, because the new policy would not admit them. */
  actorNamed: boolean;
}

/**
 * Tightening must actually tighten, and must not lock out the person doing it.
 *
 * Leaving "Approved members" (for "Admins only" or "Locked"): the list may hold the roster seeded
 * under the open policy and ids earlier releases left on it. Neither is a choice to admit someone
 * to the restricted conversation, so of the stored entries these stay and no others:
 *   - organization admins;
 *   - members a manager ticked (not seeded, see seededNamedMembers) who are approved users;
 *   - people ticked in this very save: on the patch's list and not on the stored one;
 *   - the person making the change.
 * Any tightening (Admins only → Locked included): the person making the change is named when the
 * new policy would not admit them otherwise: under "Locked" even an admin must be named, and
 * "Admins only" admits an approved manager only by name. A save that would leave a conversation
 * locked with nobody named is refused: nobody could use it or reopen its settings from chat.
 * A direct message has no list to be let in by (its person is admitted as a user), so neither of
 * those two applies to its record.
 * Returns null when the save tightens nothing or changes nothing about the list. Synchronous: the
 * caller is inside the write transaction.
 */
export function narrowedNamedMembers(current: AccessFields | null | undefined, patch: AccessFields | null | undefined, facts: NarrowingFacts): NarrowedNamedMembers | null {
  const before = channelAccessOf(current as ChannelSettings);
  const after = typeof patch?.access === "string" && patch.access ? channelAccessOf(patch as ChannelSettings) : before;
  if (STRICTNESS[after] <= STRICTNESS[before]) return null;
  const stored = listed(current?.allowedUsers);
  const requested = Array.isArray(patch?.allowedUsers) ? [...new Set(patch.allowedUsers.map(String))] : stored;
  const direct = current?.isDM === true;
  const actor = !direct && facts.actor && facts.isUserId(facts.actor) ? facts.actor : "";
  let kept = requested;
  if (before === "approved") {
    const was = new Set(stored);
    const seeded = new Set(seededNamedMembers(current, facts.seedsHere));
    kept = requested.filter((id) => !was.has(id) || id === actor || facts.isAdminId(id) || (!seeded.has(id) && facts.isUserId(id)));
  }
  const actorNamed = Boolean(actor) && !kept.includes(actor) && (after === "none" || !facts.isAdminId(actor));
  if (actorNamed) kept = [...kept, actor];
  if (after === "none" && !kept.length && !direct) {
    throw Object.assign(new Error("Locking this conversation would leave nobody named, so nobody (admins included) could use the agent there or reopen its settings from chat. Tick at least one named member in the same save, or choose Admins only."),
      { statusCode: 400, code: "locked_without_members" });
  }
  const dropped = stored.filter((id) => !kept.includes(id)).length;
  if (!dropped && !actorNamed && kept.length === requested.length) return null;
  return { allowedUsers: kept, dropped, actorNamed };
}

/** The same rule with each person's standing read from the user store (synchronous). */
export function narrowedNamedMembersNow(current: AccessFields | null | undefined, patch: AccessFields | null | undefined, actor = ""): NarrowedNamedMembers | null {
  let admins: Set<string> | null = null, others: Set<string> | null = null;
  const ids = () => [...new Set([...listed(current?.allowedUsers), ...listed(patch?.allowedUsers), ...(actor ? [actor] : [])])];
  return narrowedNamedMembers(current, patch, {
    actor,
    isAdminId: (id) => (admins ??= new Set<string>(adminUserIdsAmong(ids()))).has(id),
    isUserId: (id) => !(others ??= new Set<string>(notApprovedUserIds(ids()))).has(id),
  });
}

/**
 * The `seededUsers` marker a write leaves, or null when it need not be written. A seeded entry
 * stays one only while it stays on the list under "Approved members": an entry taken off is
 * forgotten, one a manager adds was never a seed, and under a restricted policy nothing is (what
 * a narrowing kept, and whoever is named there later, was chosen). `next` is the patch as it will
 * be stored. Nothing is recorded where no seed can exist.
 */
export function seededUsersAfter(current: AccessFields | null | undefined, next: AccessFields | null | undefined): string[] | null {
  if (!current || current.isDM) return null;
  const marker = Array.isArray(current.seededUsers) ? current.seededUsers.map(String) : null;
  const seeded = seededNamedMembers(current);
  const before = channelAccessOf(current as ChannelSettings);
  const after = typeof next?.access === "string" && next.access ? channelAccessOf(next as ChannelSettings) : before;
  // A list sent back as stored is no move: a save that changes nothing about access (the dashboard
  // sends the whole record) leaves the marker as it is, or absent, rather than writing one.
  const stored = listed(current.allowedUsers);
  const sent = Array.isArray(next?.allowedUsers) ? listed(next.allowedUsers) : null;
  const listMoves = sent !== null && (sent.length !== stored.length || sent.some((id, index) => id !== stored[index]));
  if (!listMoves && after === before) return null;
  if (!marker && !(platformSupports as (id: unknown, capability: string) => unknown)(current.platform, "namedMemberSeed")) return null;
  const list = listMoves ? listed(next?.allowedUsers) : listed(current.allowedUsers);
  const left = after === "approved" && before === "approved" ? seeded.filter((id) => list.includes(id)) : [];
  return marker && marker.length === left.length && marker.every((id, index) => id === left[index]) ? null : left;
}

/**
 * What a door tells the person after a save, from the audited write's own result: how many people
 * a tightening took off the named members, and that the person was named so they keep access.
 * One sentence for every chat system and the dashboard; "" when there is nothing to say.
 */
export function namedMembersNote(change: { evicted?: number; actorNamed?: boolean; settings?: { access?: unknown } | null } | null | undefined): string {
  if (!change || (!change.evicted && !change.actorNamed)) return "";
  const count = change.evicted || 0;
  const policy = change.settings?.access === "none" ? "Locked" : "Admins only";
  return ` ${policy}:${count ? ` ${count} previously admitted member${count === 1 ? "" : "s"} ${count === 1 ? "was" : "were"} removed from the named members.` : ""}${change.actorNamed ? " You were added to the named members, so you keep access." : ""}`;
}

export interface SeededNamedMembers { added: string[]; meta: ChannelSettings }

/**
 * The roster seed: under the open "Approved members" policy, the approved people seen in a
 * conversation are added to its named members so its Access page can show them. Bookkeeping, not
 * an access decision, so it writes no audit row. Everything that decides is read INSIDE the write:
 * the policy (a conversation narrowed since the caller looked is not seeded) and each person's
 * standing (someone un-approved since is left out). It adds users and nobody else, never throws
 * for a person who is not one, and returns null when it wrote nothing.
 */
export async function seedNamedMembers(slug: string, ids: readonly unknown[]): Promise<SeededNamedMembers | null> {
  const wanted = [...new Set((ids || []).map((id) => String(id || "")).filter(Boolean))];
  if (!slug || !wanted.length) return null;
  let added: string[] = [];
  const meta: ChannelSettings | null = await patchChannelMeta(slug, (current: ChannelSettings | null) => {
    if (!current || current.isDM || channelAccessOf(current) !== "approved") return null;
    const list = Array.isArray(current.allowedUsers) ? current.allowedUsers.map(String) : [];
    const fresh = wanted.filter((id) => !list.includes(id));
    const refused = new Set<string>(fresh.length ? notApprovedUserIds(fresh) : []);
    added = fresh.filter((id) => !refused.has(id));
    // What the seed adds is marked as seeded, beside whatever on the list already was.
    return added.length ? { allowedUsers: [...list, ...added], seededUsers: [...seededNamedMembers(current), ...added] } : null;
  });
  return meta && added.length ? { added, meta } : null;
}

export interface NamingConversation {
  channelId: string; slug: string; name: string;
  /** Set when this conversation's access is another conversation's (a shared work folder): that one's slug. Its list is edited there. */
  linkedTo?: string;
}
interface ListedChannel { channelId?: string; slug?: string; name?: string; isDM?: boolean; meta?: (ChannelSettings & { archived?: boolean; disabled?: boolean; workspaceLink?: { slug?: string } | null }) | null }

const naming = ({ channelId, slug, name, meta }: ListedChannel): NamingConversation => ({ channelId: String(channelId || ""), slug: String(slug || ""), name: String(name || slug || channelId || ""),
  ...(meta?.workspaceLink?.slug ? { linkedTo: String(meta.workspaceLink.slug) } : {}) });

/** Every conversation (direct messages aside) whose named members include this person. */
export async function conversationsNaming(userId: string): Promise<NamingConversation[]> {
  const id = String(userId || "");
  if (!id) return [];
  const channels: ListedChannel[] = await listChannels();
  return channels.filter(({ isDM, meta }) => !isDM && meta && !meta.isDM && Array.isArray(meta.allowedUsers) && meta.allowedUsers.map(String).includes(id)).map(naming);
}

/**
 * The restricted (admins-only or locked) conversations whose named members include this person and
 * that admit them as an approved user: not archived, not disabled, not excluding them. Read live,
 * so it is true at the moment it is asked.
 */
export async function restrictedConversationsNaming(userId: string, { exceptChannelId = "" }: { exceptChannelId?: string } = {}): Promise<NamingConversation[]> {
  const id = String(userId || "");
  if (!id) return [];
  const channels: ListedChannel[] = await listChannels();
  return channels.filter(({ channelId, isDM, meta }) => channelId !== exceptChannelId && !isDM && meta && !meta.isDM && !meta.archived && !meta.disabled
    && Array.isArray(meta.allowedUsers) && meta.allowedUsers.map(String).includes(id) && channelAccessOf(meta) !== "approved"
    && isAuthorized(meta, id, false, { isAdminUser: false, isApprovedUser: true })).map(naming);
}
