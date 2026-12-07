// Combined Activity resolves explicitly linked identities only. Platform accounts retain their
// own admission policy and fresh native membership; a link grants neither (it says only which
// accounts are the same person, src/config/activity-identities.js). The signed-in account may be
// any of the person's accounts: the group is read from either side of the administrator's link
// (src/gateway/person-identities.ts), and an unlinked account is a group of one.
import { personIdentities } from '../gateway/person-identities.ts';
import { platformOfConversation } from '../platforms/ids.js';
import { capabilitiesFor, platformLabel } from '../platforms/registry.js';
import { conversationSurface, hasConversationSurface } from '../platforms/conversation-surface.ts';
import { getThreadSudo } from '../gateway/thread-engine.js';
import { listPlatformThreadsForUser, getPlatformThread, isPlatformThreadParticipant } from '../gateway/platform-threads.js';

// Every account of the person the signed-in account belongs to, re-read on each use.
const activityIdentityIds = async ownerId => (await personIdentities(ownerId)).map(identity => identity.userId);

// Does the gateway index this chat system's threads itself (src/gateway/platform-threads.js)?
// Those are the threads this module lists; the default chat system's own index is read elsewhere.
export const gatewayIndexesThreads = platform => capabilitiesFor(platform).threadIndex === 'gateway';

// The conversation's own chat system decides, for any of the person's accounts there (its
// surface's `activityAccess`, src/platforms/thread-conversation-surface.ts): the admitted
// account's facts, or null.
export async function platformActivityAccess(ownerId, channelId, threadKey = '', identityId = '') {
  const platform = platformOfConversation(channelId);
  if (!gatewayIndexesThreads(platform) || !hasConversationSurface(platform)) return null;
  const surface = conversationSurface(platform);
  if (typeof surface.activityAccess !== 'function') return null;
  const access = await surface.activityAccess({ ownerId, ...(identityId ? { accountId: identityId } : {}) }, channelId, threadKey);
  return access.allowed ? access : null;
}

export async function platformActivityThread(ownerId, channelId, threadKey) {
  const row = getPlatformThread(channelId, threadKey);
  if (!row) return null;
  const ids = await activityIdentityIds(ownerId);
  const preferred = ids.includes(row.starter_id) ? await platformActivityAccess(ownerId, channelId, threadKey, row.starter_id) : null;
  const access = preferred || await platformActivityAccess(ownerId, channelId, threadKey);
  return access ? { ...row, activityUserId: access.userId, canComplete: row.starter_id === access.userId } : null;
}

export async function platformActivitySnapshot(ownerId) {
  const rows = [], seen = new Set(), channels = new Map();
  let unavailable = false, truncated = false;
  const candidates = (await activityIdentityIds(ownerId)).flatMap(userId => listPlatformThreadsForUser(userId).map(row => ({ userId, row })))
    .sort((a, b) => Number(b.row.starter_id === b.userId) - Number(a.row.starter_id === a.userId) || b.row.last_message_ms - a.row.last_message_ms);
  for (const { userId, row } of candidates) {
    const key = JSON.stringify([row.channel_id, row.thread_ts]);
    if (seen.has(key)) continue;
    if (rows.length >= 1000) { truncated = true; break; }
    const channelKey = JSON.stringify([row.channel_id, userId]);
    // Coalesce native roster reads within this snapshot only, scoped to the checked identity.
    if (!channels.has(channelKey)) channels.set(channelKey, await platformActivityAccess(ownerId, row.channel_id, '', userId));
    const access = channels.get(channelKey);
    if (!access) { unavailable = true; continue; }
    if (!isPlatformThreadParticipant(row.channel_id, row.thread_ts, userId)) continue;
    if (!access.userIsAdmin && await getThreadSudo(row.slug, row.thread_ts)) continue;
    seen.add(key);
    rows.push({ ...row, activityUserId: userId, canComplete: row.starter_id === userId,
      channelName: `${access.entry.name || 'Conversation'} · ${platformLabel(access.platform)}`,
      isDM: Boolean(access.meta.isDM) });
  }
  return { rows, unavailable, truncated };
}
