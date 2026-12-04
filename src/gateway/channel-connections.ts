// Who may change a conversation's SHARED connections: the account every run here acts with
// (`composio-agent`, the conversation's Composio token) and its Make toolbox.
//
// Whoever sets one of these decides which account later "use the channel's account" requests run
// through — other people's, admins included. Replacing or removing one is therefore the same
// decision as the conversation's custom MCP servers and email accounts: its managers' (or an
// admin's). A thread's own replacement of either connection follows the same rule, because it
// changes the account for everyone who writes in that thread.
//
// This is the ONE rule every surface asks: the Slack Settings forms, the Microsoft Teams and
// Google Chat settings cards and the browser settings page render the controls only when it
// holds, and every handler asks it again with the person's current roles before writing.
// A person's own connection (`composio-user`, their personal token) is never decided here: it is
// theirs to set and clear.
import { canManage } from "./modes.js";

export interface ConnectionRoles { authorId?: string; isAdminUser?: boolean; isApprovedUser?: boolean }
interface ConnectionMeta { isDM?: boolean; type?: string; dmUserId?: string; manageAccess?: string; managers?: string[] }

export const CHANNEL_CONNECTIONS_REFUSAL =
  "Only this conversation's managers or an admin can change its shared connections (the shared Composio account and the Make toolbox). Your own account is yours to change under You.";

export function canManageChannelConnections(meta: ConnectionMeta | null | undefined, { authorId = "", isAdminUser = false, isApprovedUser = false }: ConnectionRoles = {}): boolean {
  if (isAdminUser) return true;
  if (!authorId) return false;
  // A direct message is its owner's own conversation: only they write there, and its Make
  // toolbox is the only one they can have (there is no personal Make connection).
  if ((meta?.isDM === true || meta?.type === "im") && Boolean(meta.dmUserId) && meta.dmUserId === authorId) return true;
  return canManage(meta || {}, { authorId, isAdminUser, isApprovedUser });
}

/** Throws the one refusal sentence when the person may not change the shared connections. */
export function assertCanManageChannelConnections(meta: ConnectionMeta | null | undefined, roles: ConnectionRoles = {}): void {
  if (!canManageChannelConnections(meta, roles)) throw new Error(CHANNEL_CONNECTIONS_REFUSAL);
}
