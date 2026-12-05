// A person approved (or un-approved) BY A PERSON: one write and one audit event, whichever door
// the decision came through. The admin dashboard's Users page and the admin-only "Approve <name>
// as a ChannelGate user?" card (gateway/user-approval-requests.ts) both call this, so the record
// change (./store.js manualApprovalPatch) and its trail (`user_approved` / `user_unapproved`,
// naming who decided and where) cannot drift apart.
//
// Authority is the caller's: each door decides who may make the decision before it gets here.
import { manualApprovalPatch, setUser } from "./store.js";
import { changeChannelSettings } from "./channel-settings-service.ts";
import { conversationsNaming, restrictedConversationsNaming, type NamingConversation } from "./named-members.ts";
import { logEvent } from "../util/logger.js";

export interface ManualUserApproval {
  approved: boolean;
  /** Who decided: a chat user id, or the admin dashboard's own principal ("admin UI"). */
  decidedBy: string;
  /** The door, as the audit row names it ("admin_ui", "approval_card"). */
  source: string;
  /** Other fields of the same save (the Users page saves a person's whole form at once). */
  patch?: Record<string, unknown>;
  /** The conversation an approval card was decided in. */
  channel?: string;
  slug?: string;
}

interface UserRecord { approved?: boolean; isAdmin?: boolean; [key: string]: unknown }

/** The stored person, plus what the decision did to (or means for) conversations' named members. */
export type ManualUserApprovalResult = UserRecord & {
  /** The conversations whose named members this save took the person off (they stopped being a user). */
  removedNamedMembers: NamingConversation[];
  /** A removal that could not be written, or the list of conversations could not be read (channelId ""), for the caller to show. */
  namedMemberRemovalErrors: { channelId: string; error: string }[];
  /** On an approval: the restricted conversations that already named the person and admit them now. */
  namedIn: NamingConversation[];
};

const isUser = (record: UserRecord | null | undefined): boolean => Boolean(record?.approved || record?.isAdmin);

// A person who is no longer a user is taken off every conversation's named members, so approving
// them again later is a fresh start and not a way back into each restricted conversation that once
// named them. One audited write per conversation (`channel_meta_changed`, the changed key only).
// A conversation whose write is refused is reported and the rest still go; so is a failure to
// read the conversations at all, because the person's approval is already saved by then and the
// caller still has an event to write and an answer to give.
//
// A conversation that shares another's work folder has that conversation's list (a linked
// setting, config/workspace-links.js) and refuses a write of its own. So the conversations that
// own their list go first, and a linked one follows its owner: taken off with it, or covered by
// the owner's reported failure, never reported as a failure of its own.
type FindNaming = (userId: string) => Promise<NamingConversation[]>;

async function removeFromNamedMembers(userId: string, actor: string, find: FindNaming) {
  const removed: NamingConversation[] = [];
  const errors: { channelId: string; error: string }[] = [];
  let listed: NamingConversation[] = [];
  try {
    listed = await find(userId);
  } catch (error) {
    errors.push({ channelId: "", error: `The conversations naming this person could not be read: ${(error as Error).message}` });
  }
  const done = new Map<string, boolean>();
  for (const conversation of [...listed.filter((row) => !row.linkedTo), ...listed.filter((row) => row.linkedTo)]) {
    const owner = conversation.linkedTo ? done.get(conversation.linkedTo) : undefined;
    if (owner === true) removed.push(conversation);
    if (owner !== undefined) continue;
    try {
      const after = await changeChannelSettings({
        channelId: conversation.channelId, slug: conversation.slug, actor, source: "user_unapproved",
        patch: (current) => {
          const list = Array.isArray(current.allowedUsers) ? current.allowedUsers : [];
          return list.map(String).includes(userId) ? { allowedUsers: list.filter((id) => String(id) !== userId) } : null;
        },
      });
      if (after) removed.push(conversation);
      done.set(conversation.slug, true);
    } catch (error) {
      errors.push({ channelId: conversation.channelId, error: (error as Error).message });
      done.set(conversation.slug, false);
    }
  }
  return { removed, errors };
}

// The event is written only when the person's approval actually changed: the Users page sends the
// tick with every save of a person's form. What the decision means for conversations' named
// members is settled in the same call, when it is made:
//   - a person who stops being a user (un-approved, and not an admin) leaves every list;
//   - a person who becomes approved is reported with the restricted conversations that already
//     name them and so admit them from this moment (state an earlier release could leave behind).
// Both lists are in the audit event, by conversation id.
// (`find` is how the conversations naming a person are listed; tests replace it to make it fail.)
export async function setManualUserApproval(userId: string, { approved, decidedBy, source, patch = {}, channel = "", slug = "" }: ManualUserApproval, find: FindNaming = conversationsNaming): Promise<ManualUserApprovalResult> {
  let changed = false;
  let wasUser = false;
  const saved: UserRecord = await setUser(userId, (existing: UserRecord | null) => {
    changed = Boolean(existing?.approved) !== Boolean(approved);
    wasUser = isUser(existing);
    return { ...patch, ...manualApprovalPatch(approved) };
  });
  const left = wasUser && !isUser(saved) ? await removeFromNamedMembers(userId, decidedBy, find) : { removed: [], errors: [] };
  const namedIn = changed && approved && !saved.isAdmin ? await restrictedConversationsNaming(userId).catch(() => []) : [];
  if (changed) {
    await logEvent(approved ? "user_approved" : "user_unapproved", {
      author: userId, decidedBy, source, channel, slug,
      ...(approved ? { namedIn: namedIn.map((row) => row.channelId) } : { removedFrom: left.removed.map((row) => row.channelId) }),
    }).catch(() => {});
  }
  return { ...saved, removedNamedMembers: left.removed, namedMemberRemovalErrors: left.errors, namedIn };
}
