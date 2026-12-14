// Tier-1 Slack reads via the workspace BOT token — deliberately scoped to ONE channel id by the
// caller (the current conversation's channel). Safe without per-user login because the requesting
// user is, by definition, a member of the channel they're talking in, and the bot is too — so this
// exposes nothing the user couldn't already scroll to. NEVER call these with an arbitrary channel
// id from the model; the gateway tool pins the id to CG_CHANNEL_ID. Cross-channel/workspace search
// is the per-user (xoxp) path instead — see oauth.js + the injected Slack hosted MCP.
import { resolveSlackConfig } from "../config/settings.js";
import { appendSlackTables } from "./block-content.js";
import { collectSlackFiles } from "./attachments.js";
import { platformOfConversation } from "../platforms/ids.js";
import { isSlackTs } from "../platforms/thread-keys.ts";
import { slackSenderName } from "./sender-name.ts";

const API = "https://slack.com/api";

function botToken() {
  return resolveSlackConfig().botToken || "";
}

// Exported for the download path (files.info); every caller still pins the channel id itself.
export async function botApiCall(method, params) {
  return callForm(method, params);
}

async function callForm(method, params) {
  const token = botToken();
  if (!token) throw new Error("Slack bot token isn't configured — an admin must set it in the gateway Settings (admin UI).");
  const res = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Bearer ${token}` },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(friendly(method, data.error));
  return data;
}

function friendly(method, error) {
  const map = {
    not_in_channel: "the bot isn't in this channel — add it here first.",
    channel_not_found: "channel not found.",
    missing_scope: "the bot is missing a history scope for this channel type.",
  };
  return map[error] || `Slack ${method} failed: ${error || "unknown error"}`;
}

// Process-lifetime cache of user id → display name (users.info is cheap but repeats add up).
const nameCache = new Map();
async function resolveNames(ids) {
  const miss = [...new Set(ids)].filter((id) => id && !nameCache.has(id));
  await Promise.all(
    miss.map(async (id) => {
      try {
        const d = await callForm("users.info", { user: id });
        const u = d.user || {};
        nameCache.set(id, u.profile?.display_name || u.real_name || u.name || id);
      } catch {
        nameCache.set(id, id);
      }
    })
  );
  return (id) => nameCache.get(id) || id;
}

export function shapeMessages(messages, nameOf) {
  return messages.map((m) => ({
    ts: m.ts,
    user: m.user || m.bot_id || "",
    name: slackSenderName(m, nameOf),
    text: appendSlackTables(m.text || "", m),
    threadTs: m.thread_ts || "",
    replyCount: m.reply_count || 0,
    files: collectSlackFiles(m).map((file) => ({
      id: file.id ? String(file.id) : "",
      name: file.name ? String(file.name) : "",
      mimetype: file.mimetype ? String(file.mimetype) : "",
      size: Number.isFinite(file.size) && file.size >= 0 ? file.size : null,
    })),
  }));
}

// Recent top-level messages in ONE channel (most recent first from Slack; returned oldest→newest).
export async function channelHistory(channelId, limit = 30) {
  const data = await callForm("conversations.history", { channel: channelId, limit: Math.min(Math.max(limit, 1), 100) });
  const msgs = data.messages || [];
  const nameOf = await resolveNames(msgs.map((m) => m.user));
  return shapeMessages(msgs, nameOf).reverse();
}

// At most limit messages in ONE channel: parent first, then the earliest replies.
export async function threadReplies(channelId, threadTs, limit = 50) {
  const maxMessages = Math.trunc(Math.min(Math.max(limit, 1), 200));
  const data = await callForm("conversations.replies", { channel: channelId, ts: threadTs, limit: maxMessages });
  // Slack may include the parent in addition to its reply limit. Bound the whole returned list
  // before shaping or resolving profiles so the tool's limit includes that parent.
  const msgs = (data.messages || []).slice(0, maxMessages);
  const nameOf = await resolveNames(msgs.map((m) => m.user));
  return shapeMessages(msgs, nameOf);
}

// The Slack connector's `readHistory` (src/platforms/slack.js), for the neutral
// `conversation_history` tool: the channel's recent top-level messages, or one thread of it, as
// the rows every chat system returns ({ createTime, sender, text, thread, replies, attachments }).
// The conversation is the signed run's, passed by the tool; a conversation of another chat system
// never reaches Slack. Same bounds as before: 100 messages for the channel, 200 for a thread.
export async function readSlackHistory({ conversationId, threadKey = "", limit = 30 } = {}) {
  const channelId = String(conversationId || "").trim();
  if (!channelId || platformOfConversation(channelId) !== "slack") throw new Error("This is not a Slack conversation.");
  const thread = String(threadKey || "").trim();
  if (thread && !isSlackTs(thread)) throw new Error("That is not a Slack thread: pass the thread_ts shown in an earlier result (like 1700000000.000100).");
  const rows = thread ? await threadReplies(channelId, thread, limit) : await channelHistory(channelId, limit);
  return rows.map((m) => ({
    createTime: m.ts ? new Date(Number(m.ts) * 1000).toISOString() : "",
    sender: m.name,
    text: m.text,
    // A parent with replies names its thread (its own ts), which is the handle a later read passes.
    ...(m.replyCount ? { thread: m.ts, replies: m.replyCount } : {}),
    attachments: (m.files || []).map((file) => ({ name: file.name || file.id, id: file.id, type: file.mimetype, ...(Number.isFinite(file.size) ? { size: file.size } : {}) })),
  }));
}
