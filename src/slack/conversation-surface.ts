// Slack's side of "a person works with their own conversations from elsewhere" — the contract in
// src/platforms/conversation-surface.ts. Everything here is a thin name for a Slack module that
// already owns the behavior, so the gateway core (voice calls, the direct-message conversation
// tools) never imports a Slack file itself.
import { accessContext, activityThreadSnapshot, discoverSlackThreadHistory, homeThreadsRefreshKey, markAllSlackThreadsDone, openOwnedSlackThreads } from "./home-threads.js";
import { createHomeThreadReader } from "./home-thread-reader.js";
import { setAssistantStatus, startProgress } from "./progress.js";
import { deliverResult } from "../platforms/deliver.ts";
import { getDirectory } from "./directory.js";
import { defangControlSeqs, mdToMrkdwn } from "./format.js";
import { footerButtons } from "./footer.js";
import { postChunkedReply } from "./util.js";
import { forkPermalink } from "./fork-thread.js";
import { completeThreadForCaller, recordVoiceThreadRequest } from "./thread-done-action.js";
import { syncThreadDoneMarker } from "./thread-done-marker.js";
import {
  indexSlackVoiceThread, setSlackThreadDone, setSlackThreadHidden, setSlackThreadLater, slackThreadIsLive, slackThreadRootOwner, slackThreadsInChannel,
} from "../gateway/slack-threads.js";
import { clearDone, markDone } from "../gateway/followups.js";
import { getChannelEntry } from "../config/store.js";
import { getThreadSudo } from "../gateway/thread-engine.js";
import { transportManager } from "../platforms/live.js";
import { slackAnswer, slackDeliveryIdentity } from "../gateway/turn-answer.ts";
import { slackPersonRequestAuthor } from "./person-requests.ts";
import { isOwnSlackPost, rememberSlackBot, slackBotIdInMessages, slackBotIdOf } from "../gateway/slack-own-posts.ts";
import { slackSenderName } from "./sender-name.ts";
import type { ActivityAccess, ActivityPerson, BulkDoneOptions, SurfaceConnection, ThreadState } from "../platforms/conversation-surface.ts";
import type { SavedAnswer } from "../gateway/turn-answer.ts";
import { sharedFileNames } from "../platforms/format/shared-files.ts";

const MESSAGE_CHARS = 600;
const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);

type SlackClient = {
  conversations?: { replies?: (args: Record<string, unknown>) => Promise<{ ok?: boolean; messages?: Array<Record<string, any>> }> };
  auth?: { test?: () => Promise<{ ok?: boolean; user_id?: string; bot_id?: string }> };
  users?: { info?: (args: { user: string }) => Promise<{ ok?: boolean; user?: { real_name?: string; name?: string; deleted?: boolean; is_bot?: boolean; profile?: Record<string, string> } }> };
};

// Name and picture per person for requests posted under their name. Bounded and short-lived, so a
// renamed person or a new photo shows up within the hour.
const PERSONA_TTL_MS = 60 * 60 * 1000;
const personas = new Map<string, { at: number; value: { username: string; iconUrl?: string } | null }>();

async function persona(client: unknown, userId: string, name = "") {
  if (!/^[UW][A-Z0-9]{2,30}$/.test(String(userId || ""))) return null;
  const cached = personas.get(userId);
  if (cached && Date.now() - cached.at < PERSONA_TTL_MS) return cached.value;
  let value: { username: string; iconUrl?: string } | null = null;
  const slack = client as SlackClient;
  try {
    const info = typeof slack?.users?.info === "function" ? await slack.users.info({ user: userId }) : null;
    const user = info?.ok === false ? null : info?.user;
    if (user && !user.deleted && !user.is_bot) {
      const profile = user.profile || {};
      const username = clean(profile.display_name || profile.real_name || user.real_name || name || user.name, 80);
      const iconUrl = [profile.image_192, profile.image_72, profile.image_48].find((url) => /^https:\/\//.test(String(url || ""))) || "";
      if (username) value = { username, ...(iconUrl ? { iconUrl } : {}) };
    }
  } catch { value = null; }
  // Without a confirmed Slack profile the request keeps the plain line that names the person: a
  // bare name under the app's own picture would read as the agent renaming itself.
  void name;
  if (personas.size > 2000) personas.clear();
  personas.set(userId, { at: Date.now(), value });
  return value;
}

/**
 * Who a message of a thread read for a person is from. "agent" is this gateway's own bot only: its
 * user id, or its bot id on a message with no user (`isOwnSlackPost`). A request the gateway posted
 * under a person's name is that person's (`slackPersonRequestAuthor`). A message that names a user
 * is that user's even when another app posted it with the person's own token (it then carries that
 * app's `bot_id` too). Another app's message with no user is named as `conversation_history` names
 * it (`slackSenderName`) and is never the agent. When this gateway's bot cannot be identified at all
 * (no bot user id, or no bot id for a message without a user), a message carrying a bot id stays
 * "agent", so the bot's own replies are never relabelled as someone else's.
 */
function threadSender(message: Record<string, any>, botUserId: string, threadBotId: string): { from: string; name?: string } {
  const person = slackPersonRequestAuthor(message, botUserId, threadBotId);
  if (person) return { from: person };
  const botId = String(message.bot_id || "");
  if (!botUserId) return { from: botId ? "agent" : String(message.user || "someone") };
  if (isOwnSlackPost(message, botUserId, threadBotId)) return { from: "agent" };
  if (message.user) return { from: String(message.user) };
  if (!botId) return { from: "someone" };
  // No user and a bot id that is not ours: another app's, unless ours is not known at all.
  if (!slackBotIdOf(botUserId) && !threadBotId) return { from: "agent" };
  return { from: `app:${botId}`, name: slackSenderName(message) };
}

async function readThread(client: unknown, channelId: string, threadKey: string, { limit = 40, botUserId = "" }: { limit?: number; botUserId?: string } = {}) {
  const slack = client as SlackClient;
  if (typeof slack?.conversations?.replies !== "function") return [];
  const page = await slack.conversations.replies({ channel: channelId, ts: threadKey, limit: Math.min(Math.max(limit, 1), 100), include_all_metadata: true });
  if (page?.ok === false || !Array.isArray(page?.messages)) return [];
  // The bot's own replies in this thread carry its bot id, so attribution does not hang on this
  // process having seen `auth.test` (a request under a person's name comes back with no `user`).
  const threadBotId = slackBotIdInMessages(page.messages, botUserId);
  return page.messages.slice(-limit).map((message) => {
    // Its files by name only, never a file's URL (platforms/format/shared-files.ts).
    const files = sharedFileNames(message.files);
    return {
    ts: String(message.ts || ""),
    // A Slack message's id is its ts (what a post returns as `messageId`); the ts is also its time.
    id: String(message.ts || ""),
    ...(Number.isFinite(Number(message.ts)) && Number(message.ts) > 0 ? { at: Math.round(Number(message.ts) * 1000) } : {}),
    ...threadSender(message, botUserId, threadBotId),
    text: clean(message.text, MESSAGE_CHARS),
    ...(files.length ? { files } : {}),
  };
  }).filter((row) => row.text || row.files?.length);
}

// A request the gateway posts for an admitted person is not an arbitrary bot root. Its creator is
// saved now so Activity and Done can verify the bot-authored root later; without a verified bot
// identity nothing is saved and completion fails closed.
async function indexOpenedThread(client: unknown, { channelId, slug, threadKey, creatorId, botUserId = "", title }: { channelId: string; slug: string; threadKey: string; creatorId: string; botUserId?: string; title: string }) {
  let bot = botUserId;
  const slack = client as SlackClient;
  if (!bot && typeof slack?.auth?.test === "function") {
    try { const identity = await slack.auth.test(); if (identity?.ok !== false) { bot = identity?.user_id || ""; rememberSlackBot(identity); } } catch { /* fail closed below */ }
  }
  if (bot) indexSlackVoiceThread({ channelId, slug, threadTs: threadKey, creatorId, botUserId: bot, title });
}

// Every agent thread in one channel the account may see: channel access is the Activity page's
// rule without a thread (membership for private conversations), and a `/sudo` thread stays
// hidden from a non-admin, as it is everywhere else.
async function channelThreads(client: unknown, userId: string, channelId: string, requested: { filter?: string; search?: string; pageSize?: number; threadKey?: string } = {}) {
  const ctx = await accessContext(client, userId);
  const entry = await getChannelEntry(channelId);
  if (!entry || (!ctx.user.approved && !ctx.user.isAdmin) || !await ctx.allows({ ...entry, channelId }, "")) return { rows: [], unavailable: Boolean(ctx.unavailable) };
  const filter = String(requested.filter || "all"), needle = String(requested.search || "").trim().toLowerCase();
  const size = Math.min(Math.max(Number(requested.pageSize) || 1000, 1), 1000);
  const rows = [];
  for (const row of slackThreadsInChannel(channelId) as any[]) {
    if (requested.threadKey && row.thread_ts !== requested.threadKey) continue;
    if (row.slug !== entry.slug) continue;
    if (!(filter === "all-statuses" || (filter === "all" ? row.status !== "done" : row.status === filter))) continue;
    if (needle && !`${row.title} ${entry.name || ""}`.toLowerCase().includes(needle)) continue;
    if (!ctx.user.isAdmin && await getThreadSudo(entry.slug, row.thread_ts)) continue;
    rows.push({ channel_id: channelId, thread_ts: row.thread_ts, title: row.title, channelName: String(entry.name || channelId), status: row.status,
      last_message_ms: row.last_message_ms || row.updated_ms, isDM: Boolean(entry.isDM || entry.type === "im") });
    if (rows.length >= size) break;
  }
  return { rows, unavailable: Boolean(ctx.unavailable) };
}

// The Activity page's rule for the person's Slack account: Slack's threads are indexed per account,
// so the caller names that account and the client to read its memberships with; without either
// nothing is admitted.
async function activityAccess({ accountId = "", client = null }: ActivityPerson, channelId: string, threadKey = ""): Promise<ActivityAccess> {
  if (!accountId || !client) return { allowed: false };
  const entry = await getChannelEntry(channelId);
  const ctx = await accessContext(client, accountId);
  if (!await ctx.allows(entry && { ...entry, channelId }, threadKey)) return { allowed: false, unavailable: Boolean(ctx.unavailable) };
  return { allowed: true, userId: accountId, entry };
}

// One Activity mark for the person's Slack account, written after the Activity page re-ran its
// checks. Done and its undo also set or clear the account's follow-up done marker.
function setThreadState(userId: string, channelId: string, threadKey: string, state: ThreadState, value: boolean) {
  if (state === "hidden") return Boolean(setSlackThreadHidden(channelId, threadKey, userId, value));
  if (state === "later") return Boolean(setSlackThreadLater(channelId, threadKey, userId, value));
  if (!setSlackThreadDone(channelId, threadKey, userId, value)) return false;
  if (value) markDone(userId, channelId, threadKey); else clearDone(userId, channelId, threadKey);
  return true;
}

// Who posted the thread's root, as Slack reports it now (a request the gateway posted for a person
// is that person's); "" when Slack does not return the root.
async function threadStarter(client: unknown, channelId: string, threadKey: string) {
  const slack = client as SlackClient;
  const result = await slack.conversations!.replies!({ channel: channelId, ts: threadKey, limit: 1 });
  const root = result?.ok !== false && result?.messages?.find((row) => row.ts === threadKey);
  return String(slackThreadRootOwner(channelId, root) || "");
}

// The workspace's live client, as boot registered it (src/platforms/boot.js).
function connection() {
  const manager = transportManager("slack");
  const state = manager?.snapshot?.();
  const client = state?.connected ? manager.getClient?.() : null;
  return client ? { client, workspaceId: String(state.teamId || ""), botUserId: String(state.botUserId || "") } : null;
}

// The conversation itself: the Slack app's channel link, or with `browser` the web client's. Only a
// bare workspace and conversation id are linked; Slack enforces its own access on open.
async function channelLink(_client: unknown, channelId: string, { browser = false, workspaceId = "" }: { browser?: boolean; workspaceId?: string } = {}) {
  const team = String(workspaceId || connection()?.workspaceId || "");
  if (!/^[TE][A-Z0-9_]{1,31}$/.test(team) || !/^[CDG][A-Z0-9_]{1,31}$/.test(String(channelId || ""))) return "";
  if (browser) return `https://app.slack.com/client/${team}/${channelId}`;
  const app = new URL("slack://channel");
  app.searchParams.set("team", team);
  app.searchParams.set("id", channelId);
  return app.toString();
}

// One thread of a conversation, as a web link the page can hand out without asking Slack: the
// web client opens it (and offers the app). Only a bare workspace, conversation and message id
// are linked; Slack enforces its own access on open.
function threadLink(channelId: string, threadKey: string, { workspaceId = "" }: { workspaceId?: string } = {}) {
  const team = String(workspaceId || connection()?.workspaceId || "");
  const channel = String(channelId || ""), ts = String(threadKey || "");
  if (!/^[TE][A-Z0-9_]{1,31}$/.test(team) || !/^[CDG][A-Z0-9_]{1,31}$/.test(channel) || !/^\d{1,13}\.\d{1,6}$/.test(ts)) return "";
  return `https://app.slack.com/client/${team}/${channel}/thread/${channel}-${ts}`;
}

// A saved answer after a restart: the reply a turn posts, chunked, with its footer and buttons.
async function deliverSaved(client: unknown, saved: SavedAnswer, text: string) {
  const buttons = footerButtons({}, { channel: saved.channelId, threadTs: saved.threadKey, authorId: saved.authorId });
  await postChunkedReply(client, saved.channelId, saved.threadKey, mdToMrkdwn(text).trim() || "_(no output)_", saved.footer, buttons);
}

export const slackConversationSurface = {
  connection,
  access: accessContext,
  activityAccess,
  snapshot: activityThreadSnapshot,
  // Slack's threads are indexed per account from Slack itself: the Activity page's refresh key,
  // its older-history pass and its cached root and permalink reads are Slack's own.
  refreshKey: homeThreadsRefreshKey,
  discoverHistory: discoverSlackThreadHistory,
  threadReader: () => createHomeThreadReader(),
  isLive: slackThreadIsLive,
  // The Activity page's marks: Slack's index is kept per account, the starter is confirmed from the
  // thread root, and the root's ✅/🕒 reactions mirror a Done or Later choice.
  setThreadState,
  threadStarter,
  afterDone: (client: unknown, channelId: string, threadKey: string) => syncThreadDoneMarker(client, channelId, threadKey) as Promise<void>,
  markAllDone: (client: unknown, userId: string, options: BulkDoneOptions) => markAllSlackThreadsDone(client, userId, options),
  openOwnedCount: (userId: string, options: Omit<BulkDoneOptions, "beforeWrite">) => openOwnedSlackThreads(userId, options).length,
  channelThreads,
  readThread,
  // mrkdwn escapes every Slack control sequence, in prose and in code alike (mrkdwn still parses
  // `<!channel>` between backticks); the defang after it is a second net for prose.
  format: (markdown: string) => defangControlSeqs(mdToMrkdwn(markdown)),
  parseId(id: string) {
    const match = /^([A-Z0-9_]{1,32}):(\d{1,13}\.\d{1,6})$/.exec(String(id || ""));
    return match ? { channelId: match[1], threadKey: match[2] } : null;
  },
  progress: startProgress,
  assistantStatus: setAssistantStatus,
  deliver: deliverResult,
  directory: getDirectory,
  recordRequest: (client: unknown, { channelId, threadKey, messageId, userId, assertCurrent }: { channelId: string; threadKey: string; messageId: string; userId: string; assertCurrent?: () => void }) =>
    recordVoiceThreadRequest(client, { channelId, threadTs: threadKey, messageTs: messageId, userId, assertCurrent }),
  indexOpenedThread,
  persona,
  markDone: (client: unknown, { channelId, threadKey, userId, assertCurrent }: { channelId: string; threadKey: string; userId: string; assertCurrent?: () => void }) =>
    completeThreadForCaller(client, { channelId, threadTs: threadKey, userId, assertCurrent }),
  link: (client: unknown, channelId: string, threadKey: string) => forkPermalink(client, channelId, threadKey) as Promise<string>,
  channelLink,
  threadLink,
  deliveryIdentity: (live: SurfaceConnection | null) => slackDeliveryIdentity(live?.workspaceId, live?.botUserId),
  deliverSaved,
  answer: ({ access, channelId, threadKey, authorId, slug, isDM, workspaceId, botUserId, preview, text, footer }: { access: "voice" | "delegated"; channelId: string; threadKey: string; authorId: string; slug: string; isDM: boolean; workspaceId?: string; botUserId?: string; preview?: boolean; text: string; footer?: string }) =>
    slackAnswer({ access, channelId, threadKey, sessionKey: threadKey, authorId, slug, isDM, identity: slackDeliveryIdentity(workspaceId, botUserId), preview, text, footer }),
};
