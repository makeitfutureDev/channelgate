// The Activity dashboard's Settings → API tokens section: which conversations the viewer may hold
// a run API token in, the tokens of one of them, minting one and revoking one.
//
// Access is the dashboard's own rule (accessContext().allows — the viewer is authorized there by
// isAuthorized and, for a private conversation, still a member), re-checked on every request by
// setupConversation (its live members only); a DM is only ever the viewer's own. A conversation on another chat system is
// opened by the account the viewer holds there (dashboard-viewers.ts), and it is that account that
// holds, mints and revokes tokens in it. Inside a conversation the decision is the one
// every surface shares (src/gateway/api-tokens.js): your own tokens, or every token for a channel
// manager or an admin. A token is always minted for the account that opened the conversation —
// the SESSION owner, or the account an administrator linked to it — never a browser-named one.
import { listChannels, getChannelMeta, getUser } from "../config/store.js";
import { canManage } from "./modes.js";
import { setupConversation } from "./automations-view.js";
import { conversationViewers, isLiveMember } from "./dashboard-viewers.ts";
import { conversationTokensFor, createApiToken, curlExample, revokeConversationToken } from "./api-tokens.js";
import { activityChannelName } from "./activity-names.ts";
import { getPublicUrl } from "../config/settings.js";
import { logEvent } from "../util/logger.js";

const isDM = (entry) => Boolean(entry?.isDM || entry?.type === "im" || /^D[A-Z0-9]+$/.test(entry?.channelId || ""));

async function managerHere(access, userId, entry) {
  const meta = (await getChannelMeta(entry.slug)) || {};
  return canManage(meta, { authorId: userId, isAdminUser: access.user?.isAdmin === true, isApprovedUser: access.user?.approved === true });
}

const PUBLIC_FIELDS = ["id", "name", "prefix", "last4", "createdBy", "createdAt", "lastUsedAt", "revokedAt", "revoked"];
const publicToken = (token, userId) => ({ ...Object.fromEntries(PUBLIC_FIELDS.map((key) => [key, token[key]])), mine: token.createdBy === userId });

// The conversations the viewer may open, their own DM first, each with how many active tokens
// the viewer sees there.
export async function apiTokenChannels(access, userId, { viewers } = {}) {
  const rows = [];
  const who = viewers || await conversationViewers(access, userId);
  const entries = await listChannels();
  // Membership checks for private conversations are chat-system calls: a few at a time.
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(entries.slice(i, i + 8).map(async (entry) => {
      const viewer = await who.in(entry, { list: true });
      // A conversation's tokens are its members': the live member list, whatever its kind.
      if (!viewer || !await isLiveMember(viewer.access, entry, { list: true })) return null;
      const dm = isDM(entry);
      if (dm) {
        const meta = await getChannelMeta(entry.slug);
        if (meta?.dmUserId && meta.dmUserId !== viewer.userId) return null; // only the viewer's OWN DM
      }
      const manager = await managerHere(viewer.access, viewer.userId, entry);
      const count = conversationTokensFor({ channelId: entry.channelId, userId: viewer.userId, manager, includeRevoked: false }).length;
      const name = `${dm ? "Your direct messages" : `#${String(await activityChannelName(entry)).replace(/^#+/, "")}`}${who.suffix(entry)}`;
      return { channelId: entry.channelId, name, personal: dm, count };
    }));
    rows.push(...batch.filter(Boolean));
  }
  return rows.sort((a, b) => Number(b.personal) - Number(a.personal) || b.count - a.count || a.name.localeCompare(b.name));
}

export async function apiTokenChannelView(signedIn, signedInId, channelId, { viewers } = {}) {
  const { entry, access, userId } = await setupConversation(signedIn, signedInId, channelId, { viewers });
  const manager = await managerHere(access, userId, entry);
  return {
    manager,
    tokens: await Promise.all(conversationTokensFor({ channelId: entry.channelId, userId, manager, includeRevoked: false }).map(async (token) => ({
      ...publicToken(token, userId),
      createdByName: token.createdBy === userId ? "" : String((await getUser(token.createdBy).catch(() => null))?.name || ""),
    }))),
    example: curlExample(getPublicUrl()),
  };
}

// → { token, record, example }. `token` is the only time the value exists in clear; the caller
// returns it in this one response and nowhere else.
export async function createDashboardApiToken(signedIn, signedInId, channelId, name, { authorize = async () => {}, viewers } = {}) {
  const { entry, userId } = await setupConversation(signedIn, signedInId, channelId, { viewers });
  await authorize();
  const minted = createApiToken({ name, channelId: entry.channelId, slug: entry.slug, createdBy: userId });
  await logEvent("api_token_created", { channel: entry.channelId, slug: entry.slug, id: minted.record.id, name: minted.record.name, author: userId, via: "dashboard" });
  return { token: minted.token, record: publicToken(minted.record, userId), example: curlExample(getPublicUrl(), minted.token) };
}

export async function revokeDashboardApiToken(signedIn, signedInId, channelId, id, { authorize = async () => {}, viewers } = {}) {
  const { entry, access, userId } = await setupConversation(signedIn, signedInId, channelId, { viewers });
  const manager = await managerHere(access, userId, entry);
  await authorize();
  const token = revokeConversationToken({ id, channelId: entry.channelId, userId, manager });
  await logEvent("api_token_revoked", { channel: entry.channelId, slug: entry.slug, id: token.id, name: token.name, owner: token.createdBy, author: userId, via: "dashboard" });
  return publicToken(token, userId);
}
