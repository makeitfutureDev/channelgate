// Voice auto-start on Slack: a person who opted in (`voiceAutoStart` on their own user record, off
// by default) can send a voice clip as a reply in a thread THIS agent is already working in, and
// the agent starts without an @mention or a 🤖 reaction. The rule is the shared one
// (src/platforms/voice-auto-start.ts): never a top-level channel message (that would answer every
// clip anyone posts), never a DM (DMs already need no mention), and never a thread where another
// agent spoke last — two agents in one thread must not both pick up the same clip. This file only
// describes a Slack event in the rule's terms and answers "who spoke last" from Slack's own thread
// replies, which also show other apps' posts. Who may talk is checked right after, by the
// pipeline's own admission (message-pipeline.js), as for a mention.
import { decideVoiceAutoStart, isVoiceClipCandidate } from "../platforms/voice-auto-start.ts";
import { isOwnSlackPost } from "../gateway/slack-own-posts.ts";

const SCAN_PAGE = 200; // Slack's recommended conversations.replies page size
const SCAN_MAX_PAGES = 5; // bounded walk; a longer thread fails closed (mention to engage)
const USER_MENTION_RE = /<@[UW][A-Z0-9]+(?:\|[^>]*)?>/;

// A Slack message event in the shared rule's terms. Only a plain message or a file share is a new
// message; any `<@U…>` token in its text is a mention of a person (a mention of this bot would
// already have started it).
function slackVoiceClipFacts(event) {
  return {
    platform: "slack",
    userId: String(event.user || ""),
    fromApp: Boolean(event.bot_id || event.app_id),
    newMessage: [undefined, "file_share"].includes(event.subtype),
    isDM: event.channel_type === "im",
    threadReply: Boolean(event.thread_ts) && event.thread_ts !== event.ts,
    mentionsPerson: USER_MENTION_RE.test(String(event.text || "")),
    attachments: Array.isArray(event.files) ? event.files.map((file) => ({ name: file?.name || file?.path, contentType: file?.mimetype })) : [],
  };
}

/**
 * Cheap, synchronous shape check: is this an un-mentioned voice-clip reply inside a channel or
 * group thread? Everything that needs the database or the Slack API comes after it.
 */
export function isVoiceAutoStartCandidate(event = {}) {
  if (!event || typeof event !== "object") return false;
  return isVoiceClipCandidate(slackVoiceClipFacts(event));
}

/**
 * Did THIS bot post the most recent agent message in the thread? Our own posts carry
 * `user === botUserId` — or, for a request posted under a person's name, our bot id and no user
 * (isOwnSlackPost); another app's carry its own bot_id/app_id. A thread this bot never spoke in,
 * one where another agent spoke after it, an unreadable thread and a thread longer than the
 * bounded walk all answer false.
 */
export async function isLatestAgentInThread(client, { channelId, threadTs, botUserId, excludeTs = "" } = {}) {
  if (!client?.conversations?.replies || !channelId || !threadTs || !botUserId) return false;
  let last = "";
  let cursor = "";
  try {
    for (let page = 0; page < SCAN_MAX_PAGES; page += 1) {
      const response = await client.conversations.replies({ channel: channelId, ts: threadTs, limit: SCAN_PAGE, ...(cursor ? { cursor } : {}) });
      for (const message of response?.messages || []) {
        if (!message || (excludeTs && message.ts === excludeTs)) continue;
        if (isOwnSlackPost(message, botUserId)) last = "self";
        else if (message.bot_id || message.app_id || message.subtype === "bot_message") last = "other";
      }
      cursor = response?.response_metadata?.next_cursor || "";
      if (!cursor) return last === "self";
    }
    return false;
  } catch (error) {
    console.error("[slack] voice auto-start thread check failed:", String(error?.message || error).slice(0, 300));
    return false;
  }
}

/** Should this un-mentioned message start a turn under the author's voice auto-start setting? */
export async function shouldAutoStartVoice(event, client, { botUserId = "", loadUser } = {}) {
  if (!botUserId || !isVoiceAutoStartCandidate(event)) return false;
  const decision = await decideVoiceAutoStart(slackVoiceClipFacts(event), {
    loadUser,
    agentAnsweredLast: () => isLatestAgentInThread(client, { channelId: event.channel, threadTs: event.thread_ts, botUserId, excludeTs: event.ts }),
  });
  return decision.start;
}
