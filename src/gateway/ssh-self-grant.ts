// A person's OWN SSH access to a conversation's container: who gets it at once, and who needs a
// manager's click first.
//
// SSH is not another chat turn. It hands the person an interactive shell as the conversation —
// its files, its CLI logins, Claude and Codex, its network — in a session nobody else reads. Until
// 2026-12 anyone admitted to a conversation, a named guest included, could enable that for
// themselves with one sentence and no human in between. The rule now:
//
//   • an admin, one of the conversation's managers (`canManage`) and the owner of a direct message
//     get their own access at once, exactly as before;
//   • anyone else's request is saved as the exact call and applied when one of the conversation's
//     managers (or an admin) approves its card — the durable control-plane approval, so it has no
//     deadline, survives a restart and is refused if the requester has lost access by then.
//
// It is asked on EVERY self-grant by someone who holds none, not only the first: remembering a
// first approval would let a person a manager removed give the access back to themselves.
// Removing one's own access only reduces, so it stays immediate. A manager granting ANOTHER
// person is that manager's own decision and needs no card (the tool's own check).
//
// The control-plane gate (mcp/gateway-server.js) asks this rule to decide whether to post the
// card; the tool (mcp/tools/ssh-access.js) asks it again where the grant is written.
import { canManage, isIndividuallyAuthorized, ownsDirectMessage } from "./modes.js";
import { sshUsersOf } from "./ssh-access.js";

export interface SshGrantRoles { isAdminUser?: boolean; isApprovedUser?: boolean }
interface SshGrantMeta { isDM?: boolean; type?: string; dmUserId?: string; sshUsers?: string[]; access?: string; allowedUsers?: string[]; manageAccess?: string; managers?: string[] }

/** Whose click a non-manager's own grant waits for (a control-plane approval tier). */
export const SSH_SELF_GRANT_TIER = "manage";

/** Whether this person's own grant here needs nobody else: nothing to grant, or theirs to decide. */
export function sshSelfGrantIsAutomatic(meta: SshGrantMeta | null | undefined, userId: string, { isAdminUser = false, isApprovedUser = false }: SshGrantRoles = {}): boolean {
  if (!meta || !userId) return false;
  if (isAdminUser) return true;
  // Already granted: the call changes nothing, and the tool says so.
  if (sshUsersOf(meta).includes(userId)) return true;
  if (ownsDirectMessage(meta, userId)) return true;
  return canManage(meta, { authorId: userId, isAdminUser, isApprovedUser });
}

/**
 * Why a request that WOULD need a card cannot be made at all — "" when it can. Said before any
 * card is posted, so a manager is never asked to approve a call the tool would then refuse.
 */
export function sshSelfGrantProblem(meta: SshGrantMeta | null | undefined, userId: string, roles: SshGrantRoles = {}): string {
  if (!meta) return "This channel isn't set up yet: send a normal message first.";
  if (!userId || !isIndividuallyAuthorized(meta, userId, Boolean(meta.isDM), roles)) return "You are not allowed in this channel.";
  return "";
}

// A name is shown on a card in a shared thread: plain text only.
const plainName = (value: unknown): string => String(value ?? "").replace(/[<>`*_~|[\]()\\\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/** The card a manager reads. */
export function sshSelfGrantCard(name: string): string {
  const who = plainName(name) || "The requester";
  return `Give ${who} SSH access to THIS channel's container? They asked for their own access and do not manage this channel, so one of its managers (or an admin) decides. `
    + "SSH is a full interactive shell as the channel: its files, its CLI logins, Claude and Codex, and its network, in a session nobody else reads. "
    + "It lasts until it is removed (\"revoke SSH access for …\", or they remove their own).";
}

/** What the tool answers when such a grant reaches it without that approval. */
export const SSH_SELF_GRANT_NEEDS_MANAGER =
  "🚫 Your own SSH access here needs the approval of one of this channel's managers (or an admin). Nothing was changed. "
  + "Ask for it again in a message here so the approval card is posted, or ask a manager to grant it to you.";
