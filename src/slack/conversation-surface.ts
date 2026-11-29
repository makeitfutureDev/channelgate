// Slack's side of "a person works with their own conversations from elsewhere" — the contract in
// src/platforms/conversation-surface.ts. Everything here is a thin name for a Slack module that
// already owns the behavior, so the gateway core (voice calls, the direct-message conversation
// tools) never imports a Slack file itself.
import { accessContext, activityThreadSnapshot } from "./home-threads.js";
import { startProgress } from "./progress.js";
import { deliverResult } from "./deliver.js";
import { getDirectory } from "./directory.js";
import { mdToMrkdwn } from "./format.js";
import { forkPermalink } from "./fork-thread.js";
import { completeThreadForCaller, recordVoiceThreadRequest } from "./thread-done-action.js";
import { indexSlackVoiceThread } from "../gateway/slack-threads.js";
import { transportManager } from "../platforms/live.js";
import { slackAnswer, slackDeliveryIdentity } from "../gateway/turn-answer.ts";

const MESSAGE_CHARS = 600;
const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);

type SlackClient = {
  conversations?: { replies?: (args: Record<string, unknown>) => Promise<{ ok?: boolean; messages?: Array<Record<string, string>> }> };
  auth?: { test?: () => Promise<{ ok?: boolean; user_id?: string }> };
};

async function readThread(client: unknown, channelId: string, threadKey: string, { limit = 40, botUserId = "" }: { limit?: number; botUserId?: string } = {}) {
  const slack = client as SlackClient;
  if (typeof slack?.conversations?.replies !== "function") return [];
  const page = await slack.conversations.replies({ channel: channelId, ts: threadKey, limit: Math.min(Math.max(limit, 1), 100) });
  if (page?.ok === false || !Array.isArray(page?.messages)) return [];
  return page.messages.slice(-limit).map((message) => ({
    ts: String(message.ts || ""),
    from: message.bot_id || (botUserId && message.user === botUserId) ? "agent" : String(message.user || "someone"),
    text: clean(message.text, MESSAGE_CHARS),
  })).filter((row) => row.text);
}

// A request the gateway posts for an admitted person is not an arbitrary bot root. Its creator is
// saved now so Activity and Done can verify the bot-authored root later; without a verified bot
// identity nothing is saved and completion fails closed.
async function indexOpenedThread(client: unknown, { channelId, slug, threadKey, creatorId, botUserId = "", title }: { channelId: string; slug: string; threadKey: string; creatorId: string; botUserId?: string; title: string }) {
  let bot = botUserId;
  const slack = client as SlackClient;
  if (!bot && typeof slack?.auth?.test === "function") {
    try { const identity = await slack.auth.test(); if (identity?.ok !== false) bot = identity?.user_id || ""; } catch { /* fail closed below */ }
  }
  if (bot) indexSlackVoiceThread({ channelId, slug, threadTs: threadKey, creatorId, botUserId: bot, title });
}

// The workspace's live client, as boot registered it (src/platforms/boot.js).
function connection() {
  const manager = transportManager("slack");
  const state = manager?.snapshot?.();
  const client = state?.connected ? manager.getClient?.() : null;
  return client ? { client, workspaceId: String(state.teamId || ""), botUserId: String(state.botUserId || "") } : null;
}

export const slackConversationSurface = {
  connection,
  access: accessContext,
  snapshot: activityThreadSnapshot,
  readThread,
  format: (markdown: string) => mdToMrkdwn(markdown),
  parseId(id: string) {
    const match = /^([A-Z0-9_]{1,32}):(\d{1,13}\.\d{1,6})$/.exec(String(id || ""));
    return match ? { channelId: match[1], threadKey: match[2] } : null;
  },
  progress: startProgress,
  deliver: deliverResult,
  directory: getDirectory,
  recordRequest: (client: unknown, { channelId, threadKey, messageId, userId, assertCurrent }: { channelId: string; threadKey: string; messageId: string; userId: string; assertCurrent?: () => void }) =>
    recordVoiceThreadRequest(client, { channelId, threadTs: threadKey, messageTs: messageId, userId, assertCurrent }),
  indexOpenedThread,
  markDone: (client: unknown, { channelId, threadKey, userId, assertCurrent }: { channelId: string; threadKey: string; userId: string; assertCurrent?: () => void }) =>
    completeThreadForCaller(client, { channelId, threadTs: threadKey, userId, assertCurrent }),
  link: (client: unknown, channelId: string, threadKey: string) => forkPermalink(client, channelId, threadKey) as Promise<string>,
  answer: ({ access, channelId, threadKey, authorId, slug, isDM, workspaceId, botUserId, preview, text, footer }: { access: "voice" | "delegated"; channelId: string; threadKey: string; authorId: string; slug: string; isDM: boolean; workspaceId?: string; botUserId?: string; preview?: boolean; text: string; footer?: string }) =>
    slackAnswer({ access, channelId, threadKey, sessionKey: threadKey, authorId, slug, isDM, identity: slackDeliveryIdentity(workspaceId, botUserId), preview, text, footer }),
};
