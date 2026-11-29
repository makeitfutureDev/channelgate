// Browser grants and native file actions repeat current Teams membership and gateway policy.
import { getChannelEntry, getChannelMeta, isAdmin, isApproved } from '../../config/store.js';
import { isAuthorized } from '../../gateway/modes.js';
import { effectiveWorkDir } from '../../gateway/folders.js';
import { liveConnector } from '../live.js';
import { parseConversationId } from '../ids.js';

// A decided "no": the conversation is gone, the gateway's rules refuse this account, or the roster
// was read and the account is not on it. Anything else thrown here (a roster that could not be
// read) is not an answer, and callers that must not guess tell the two apart by this code.
const refused = message => Object.assign(new Error(message), { code: 'access_refused' });

export async function teamsWorkspaceContext(grant, { connector = liveConnector('msteams'), signal } = {}) {
  signal?.throwIfAborted();
  const parsed = parseConversationId(grant.channelId);
  if (parsed.platform !== 'msteams' || !grant.ownerId || !connector?.api?.listMembers) throw new Error('Teams workspace is unavailable.');
  const currentAccess = async () => {
    signal?.throwIfAborted();
    const entry = await getChannelEntry(grant.channelId);
    if (!entry || (grant.slug && grant.slug !== entry.slug)) throw refused('Conversation no longer exists.');
    const meta = await getChannelMeta(entry.slug);
    const userIsAdmin = await isAdmin(grant.ownerId);
    const approved = await isApproved(grant.ownerId);
    if (!meta || !isAuthorized(meta, grant.ownerId, Boolean(meta.isDM), { isAdminUser: userIsAdmin, isApprovedUser: approved })) throw refused('You are no longer allowed to use this workspace.');
    return { meta, entry, userIsAdmin };
  };
  await currentAccess();
  const members = await connector.api.listMembers(parsed.id, { signal });
  signal?.throwIfAborted();
  if (!members.some(member => member.id === grant.ownerId)) throw refused('Teams conversation membership could not be confirmed.');
  // Repeat the cheap local checks after network I/O, so a revocation or workspace change
  // during that request takes effect without making another Microsoft roster request.
  const { meta, entry, userIsAdmin } = await currentAccess();
  return { root: effectiveWorkDir(entry.slug, meta), meta, entry, userIsAdmin, userId: grant.ownerId, members };
}
