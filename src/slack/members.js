// Live Slack conversation membership boundary shared by the Socket Mode lifecycle and Admin API.
// `allowedUsers` is the channel's named-members list, so every write of that list must be
// constrained to people who are still members of the conversation.
import { withChannelMembershipLock } from "../platforms/membership-lock.ts";
import {
  getChannelEntry,
  patchChannelMeta,
} from "../config/store.js";
import { ensureChannelFolder } from "../gateway/folders.js";
import { confirmSlackMembership, revokeSlackMembership, slackMembershipEpoch } from "../gateway/channel-membership.js";
import { agentPresentPatch, agentRemovedPatch, auditPresenceChange, lifecycleOf } from "../gateway/conversation-presence.ts";

let membershipActivity = 0;
const latestBotEvents = new Map();
const eventTime = (event) => /^\d+(?:\.\d+)?$/.test(event?.event_ts || event?.ts || "") ? String(event.event_ts || event.ts) : "";
const newerThan = (left, right) => !right || (left && Number(left) > Number(right));
export function botMembershipActivity() { return membershipActivity; }

function claimBotEvent(event) {
  const timestamp = eventTime(event);
  const previous = latestBotEvents.get(event.channel);
  if (timestamp && previous?.timestamp && !newerThan(timestamp, previous.timestamp)) return null;
  const marker = { timestamp, epoch: slackMembershipEpoch() };
  latestBotEvents.set(event.channel, marker);
  membershipActivity++;
  revokeSlackMembership(event.channel);
  return marker;
}
function currentBotEvent(event, marker, current) {
  return latestBotEvents.get(event.channel) === marker && marker.epoch === slackMembershipEpoch()
    && (!marker.timestamp || newerThan(marker.timestamp, current?.botMembershipEventTs));
}
function restoreIgnoredEvent(event, marker, current) {
  if (latestBotEvents.get(event.channel) === marker && marker.epoch === slackMembershipEpoch()
    && current?.botMembership === "member" && !current.archived) confirmSlackMembership(event.channel, marker.epoch);
}
function eventFields(marker) {
  return marker.timestamp ? { botMembershipEventTs: marker.timestamp } : {};
}

// Claim the event BEFORE any Slack/database await. A newer departure invalidates an older join
// even while its metadata lookup is parked. Durable event timestamps reject delayed deliveries.
export async function handleBotJoinedChannel(event, deps) {
  const marker = claimBotEvent(event);
  if (!marker) return null;
  return withChannelMembershipLock(event.channel, async () => {
    const initialized = await deps.initialize();
    if (!initialized) return null;
    const { entry, initialMeta } = initialized;
    if (!currentBotEvent(event, marker)) return null;
    let rejectedMeta;
    let before = null;
    const meta = await deps.patchChannelMeta(entry.slug, (current) => {
      if (!currentBotEvent(event, marker, current)) { rejectedMeta = current; return null; }
      before = lifecycleOf(current);
      // The one record change every chat system writes (gateway/conversation-presence.ts).
      return { ...(current ? {} : initialMeta), ...agentPresentPatch(), ...eventFields(marker) };
    });
    if (!meta) { restoreIgnoredEvent(event, marker, rejectedMeta); return null; }
    await auditPresenceChange(event.channel, entry.slug, before, meta, { detail: event.type || "member_joined_channel", platform: "slack" });
    if (latestBotEvents.get(event.channel) !== marker) return null;
    confirmSlackMembership(event.channel, marker.epoch);
    await deps.provision(entry, meta);
    return latestBotEvents.get(event.channel) === marker ? { entry, meta } : null;
  });
}

// Short-lived shared membership cache for READ views (Activity dashboard, Automations, and the
// other dashboard lists). A page load used to page conversations.members for every private
// conversation one after another, on every request. Departures and joins clear the entry the
// moment Slack reports them (invalidateConversationMembers), so the TTL only bounds a missed
// event. Concurrent lookups of the same conversation share one request. Action paths (messages,
// approvals, questions) keep calling listConversationMemberIds directly.
export const CONVERSATION_MEMBERS_TTL_MS = 60 * 1000;
// Keyed by Slack client first, so a reconnected app (new token, new workspace) starts empty.
let memberCaches = new WeakMap(); // client -> Map(channelId -> { at, ids } | { pending })
const invalidators = new Set();
export function invalidateConversationMembers(channelId) {
  if (!channelId) { memberCaches = new WeakMap(); invalidators.clear(); return; }
  for (const cache of invalidators) cache.delete(channelId);
}
export async function cachedConversationMemberIds(client, channelId, { now = Date.now, ttlMs = CONVERSATION_MEMBERS_TTL_MS } = {}) {
  let memberCache = memberCaches.get(client);
  if (!memberCache) { memberCache = new Map(); memberCaches.set(client, memberCache); invalidators.add(memberCache); }
  const hit = memberCache.get(channelId);
  if (hit?.pending) return hit.pending;
  if (hit && now() - hit.at <= ttlMs) return hit.ids;
  const marker = {};
  marker.pending = listConversationMemberIds(client, channelId).then((ids) => {
    if (memberCache.get(channelId) === marker) memberCache.set(channelId, { at: now(), ids });
    return ids;
  }, (error) => {
    if (memberCache.get(channelId) === marker) memberCache.delete(channelId);
    throw error;
  });
  memberCache.set(channelId, marker);
  return marker.pending;
}

const MEMBER_PAGE_SIZE = 200;
const USER_LOOKUP_BATCH = 8;
const JOINED_PAGE_LIMIT = 25;

// The public channels one account is a member of, from the account's own listing: one paged
// read where asking every channel for its members would be one read per channel. A listing
// that cannot be read, or is longer than the page limit, throws: the caller then asks each
// channel itself, so a partial list never stands for "not a member".
export async function listJoinedPublicChannelIds(client, userId) {
  if (typeof client?.users?.conversations !== "function") throw new Error("Membership listing unavailable");
  const ids = new Set();
  let cursor = "";
  for (let page = 0; page < JOINED_PAGE_LIMIT; page++) {
    const response = await client.users.conversations({ user: userId, types: "public_channel", exclude_archived: true, limit: MEMBER_PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    if (response?.ok === false) throw new Error("Membership listing unavailable");
    for (const channel of response?.channels ?? []) if (channel?.id) ids.add(channel.id);
    cursor = response?.response_metadata?.next_cursor || "";
    if (!cursor) return ids;
  }
  throw new Error("Membership listing too long");
}

export async function listConversationMemberIds(client, channelId) {
  const ids = [];
  const seen = new Set();
  let cursor = "";
  do {
    const response = await client.conversations.members({
      channel: channelId,
      limit: MEMBER_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    for (const id of response.members ?? []) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    cursor = response.response_metadata?.next_cursor || "";
  } while (cursor);
  return ids;
}

function displayName(user, fallbackId) {
  const profile = user?.profile || {};
  return profile.display_name
    || profile.display_name_normalized
    || profile.real_name
    || profile.real_name_normalized
    || user?.real_name
    || user?.name
    || fallbackId;
}

function normalizedHuman(user, fallbackId, teamId = "") {
  if (!user || user.deleted || user.is_bot || user.id === "USLACKBOT" || fallbackId === "USLACKBOT") {
    return null;
  }
  return {
    id: user.id || fallbackId,
    name: displayName(user, fallbackId),
    isExternal: Boolean(
      user.is_stranger
      || user.is_external
      || (teamId && user.team_id && user.team_id !== teamId),
    ),
  };
}

async function lookupUsers(client, ids) {
  const users = new Map();
  for (let offset = 0; offset < ids.length; offset += USER_LOOKUP_BATCH) {
    const batch = ids.slice(offset, offset + USER_LOOKUP_BATCH);
    const responses = await Promise.all(batch.map((user) => client.users.info({ user })));
    for (let index = 0; index < responses.length; index++) {
      if (responses[index]?.user) users.set(batch[index], responses[index].user);
    }
  }
  return users;
}

async function listWorkspaceUsers(client) {
  const users = new Map();
  let cursor = "";
  do {
    const response = await client.users.list({
      limit: MEMBER_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    for (const user of response.members ?? []) {
      if (user?.id) users.set(user.id, user);
    }
    cursor = response.response_metadata?.next_cursor || "";
  } while (cursor);
  return users;
}

function sortedRoster(ids, users, teamId) {
  const roster = ids
    .map((id) => normalizedHuman(users.get(id), id, teamId))
    .filter(Boolean);
  return roster.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id));
}

export async function listConversationMemberRoster(client, channelId, { teamId = "" } = {}) {
  const ids = await listConversationMemberIds(client, channelId);
  const users = typeof client.users.list === "function"
    ? await listWorkspaceUsers(client)
    : new Map();
  const missing = ids.filter((id) => !users.has(id));
  for (const [id, user] of await lookupUsers(client, missing)) users.set(id, user);
  return sortedRoster(ids, users, teamId);
}

export async function filterConversationHumanMemberIds(
  client,
  channelId,
  requestedIds,
  { teamId = "" } = {},
) {
  const requested = new Set((requestedIds || []).map(String));
  const currentIds = await listConversationMemberIds(client, channelId);
  const candidates = currentIds.filter((id) => requested.has(id));
  const users = await lookupUsers(client, candidates);
  return sortedRoster(candidates, users, teamId).map((member) => member.id);
}

// The lock lives with the chat-system-neutral platform layer; re-exported for the Slack callers.
export { withChannelMembershipLock };

const cleanupDeps = {
  getChannelEntry,
  patchChannelMeta,
  ensureChannelFolder,
};

export async function removeChannelGuestGrant(channelId, userId, deps = cleanupDeps) {
  const entry = await deps.getChannelEntry(channelId);
  if (!entry) return false;
  const next = await deps.patchChannelMeta(entry.slug, (current) => {
    if (!current || !Array.isArray(current.allowedUsers) || !current.allowedUsers.includes(userId)) {
      return null;
    }
    return { allowedUsers: current.allowedUsers.filter((id) => id !== userId) };
  });
  if (!next) return false;
  if (!next.archived) await deps.ensureChannelFolder(entry.slug, next);
  return true;
}

export async function handleMemberLeftChannel(event, deps = cleanupDeps) {
  if (!event?.channel || !event?.user) return false;
  const isBot = deps.botUserId && event.user === deps.botUserId;
  const marker = isBot ? claimBotEvent(event) : null;
  if (isBot && !marker) return false;
  return withChannelMembershipLock(
    event.channel,
    async () => {
      if (isBot) {
        const entry = await deps.getChannelEntry(event.channel);
        if (!entry) return false;
        let rejectedMeta;
        let before = null;
        const next = await deps.patchChannelMeta(entry.slug, (current) => {
          if (!current || !currentBotEvent(event, marker, current)) { rejectedMeta = current; return null; }
          before = lifecycleOf(current);
          return { ...agentRemovedPatch(), ...eventFields(marker) };
        });
        if (!next) restoreIgnoredEvent(event, marker, rejectedMeta);
        else await auditPresenceChange(event.channel, entry.slug, before, next, { detail: event.type || "member_left_channel", platform: "slack" });
        return Boolean(next);
      }
      return removeChannelGuestGrant(event.channel, event.user, deps);
    },
  );
}
