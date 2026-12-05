// A conversation's named members (`allowedUsers`): the people a restricted conversation admits by
// name, and under the open "Approved members" policy the roster of approved members who were seen
// there. The list admits admins and approved users only (gateway/modes.js isAuthorized), so a name
// on it that is neither is inert today and a way in tomorrow: the moment an admin approves that
// person anywhere, every restricted conversation still naming them admits them. Nobody chose that.
//
// The rules that keep the list to people somebody chose live here, one function each, so no chat
// system and no dashboard keeps its own version:
//   - narrowedNamedMembers: who stays named when a conversation is narrowed (the audited write,
//     ./channel-settings-service.ts, applies it on every door);
//   - seedNamedMembers: the roster seed, which adds users only and decides inside the write;
//   - restrictedConversationsNaming: which restricted conversations name a person and would admit
//     them as an approved user (what an approval lets them into besides what the admin looked at).
// Taking an un-approved person off every list is the approval write's own step (./user-approval.ts).
import { adminUserIdsAmong, listChannels, notApprovedUserIds, patchChannelMeta } from "./store.js";
import { channelAccessOf, type ChannelSettings } from "./channel-settings.ts";
import { isAuthorized } from "../gateway/modes.js";

type AccessFields = { access?: unknown; allowedUsers?: unknown; [key: string]: unknown };

export interface NarrowedNamedMembers { allowedUsers: string[]; dropped: number }

/**
 * Narrowing must actually narrow. When a save moves a conversation from "Approved members" to
 * "Admins only" or "Locked", the list it had is the roster seeded under the open policy plus
 * whatever earlier releases left on it (un-approved guests). Neither is a choice to admit someone
 * to the restricted conversation, so only two kinds of entry stay:
 *   - organization admins (their role admits them under "Admins only"; under "Locked", where even
 *     an admin must be named, the admin who locks the conversation is not locked out of it);
 *   - people ticked in this very save: on the patch's list and not on the stored one.
 * Returns null when the save is not such a narrowing or drops nobody. `isAdminId` is synchronous:
 * the caller is inside the write transaction.
 */
export function narrowedNamedMembers(current: AccessFields | null | undefined, patch: AccessFields | null | undefined, isAdminId: (id: string) => boolean): NarrowedNamedMembers | null {
  const before = channelAccessOf(current as ChannelSettings);
  const after = typeof patch?.access === "string" && patch.access ? channelAccessOf(patch as ChannelSettings) : before;
  if (before !== "approved" || after === "approved") return null;
  const stored = Array.isArray(current?.allowedUsers) ? current.allowedUsers.map(String) : [];
  const requested = Array.isArray(patch?.allowedUsers) ? [...new Set(patch.allowedUsers.map(String))] : stored;
  const was = new Set(stored);
  const kept = requested.filter((id) => !was.has(id) || isAdminId(id));
  const dropped = stored.filter((id) => !kept.includes(id)).length;
  if (!dropped && kept.length === requested.length) return null;
  return { allowedUsers: kept, dropped };
}

/** The same rule with the admin lookup read from the user store (synchronous). */
export function narrowedNamedMembersNow(current: AccessFields | null | undefined, patch: AccessFields | null | undefined): NarrowedNamedMembers | null {
  let admins: Set<string> | null = null;
  return narrowedNamedMembers(current, patch, (id) => {
    if (!admins) {
      const ids = [...(Array.isArray(current?.allowedUsers) ? current.allowedUsers : []), ...(Array.isArray(patch?.allowedUsers) ? patch.allowedUsers : [])].map(String);
      admins = new Set<string>(adminUserIdsAmong(ids));
    }
    return admins.has(id);
  });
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
    return added.length ? { allowedUsers: [...list, ...added] } : null;
  });
  return meta && added.length ? { added, meta } : null;
}

export interface NamingConversation { channelId: string; slug: string; name: string }
interface ListedChannel { channelId?: string; slug?: string; name?: string; isDM?: boolean; meta?: (ChannelSettings & { archived?: boolean; disabled?: boolean }) | null }

const naming = ({ channelId, slug, name }: ListedChannel): NamingConversation => ({ channelId: String(channelId || ""), slug: String(slug || ""), name: String(name || slug || channelId || "") });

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
