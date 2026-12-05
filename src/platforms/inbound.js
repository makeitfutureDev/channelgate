// The one shape every transport hands the gateway.
//
// Slack's pipeline eats a raw Slack event today; Google Chat and Teams events look nothing like it
// and nothing like each other. Rather than teach the pipeline three dialects, each transport
// normalizes into this record and the gateway reads only these fields. It is deliberately the
// SMALLEST set that answers the gating questions the daemon actually asks: who spoke, where, in
// which thread, were we addressed, and what came attached.
//
// `conversationId` is the QUALIFIED id (`gchat:spaces/AAA`, `teams:19:…`) — the value stored in the
// channels/sessions tables. `rawConversationId` is the same id in the platform's own wire format,
// which is what an API call must use. Mixing those two up is the bug this pair of fields exists to
// prevent.
import { qualifyConversationId } from "./ids.js";
import { requirePlatform } from "./registry.js";

// "dm" = 1:1 with the bot · "group" = unnamed multi-person chat · "channel" = a named space/channel.
// The gate that matters downstream is dm-vs-not: a DM needs no mention, everything else does.
const KINDS = new Set(["dm", "group", "channel"]);

// ISO time or "": a value that is not a time is no time, never a guess.
const sentTime = (value) => {
  const ms = typeof value === "string" && value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
};

export function makeInbound({
  platform,
  conversationId,
  conversationName = "",
  kind = "channel",
  threadKey = "",
  // The message is a reply INSIDE a thread (not the message that started it, not a flat chat).
  threadReply = false,
  messageId = "",
  replyToId = "",
  userId = "",
  userName = "",
  userEmail = "",
  // The author is an app or bot (another agent), not a person.
  fromApp = false,
  text = "",
  // Optional engine-only source and provider mention metadata. `text` remains the control input.
  promptText = null,
  mentions = /** @type {import("./inbound-mentions.ts").InboundMention[]} */ ([]),
  mentionsBot = false,
  trigger = "message",
  reactionAction = "",
  attachments = [],
  // When the chat system says this message (edit, reaction) was sent, in any Date-parsable form;
  // "" when the transport has no such time. Lets the gateway tell a message delivered now from
  // one accepted earlier and replayed (gateway/conversation-presence.ts).
  sentAt = "",
  raw = null,
} = {}) {
  requirePlatform(platform); // unknown platform is a programming error, not a degraded message
  const rawConversationId = String(conversationId || "").trim();
  if (!rawConversationId) throw new TypeError(`${platform} inbound message has no conversation id`);
  if (!KINDS.has(kind)) throw new TypeError(`${platform} inbound message has unknown kind "${kind}"`);
  return {
    platform,
    conversationId: qualifyConversationId(platform, rawConversationId),
    rawConversationId,
    conversationName: String(conversationName || ""),
    kind,
    isDM: kind === "dm",
    // A platform-native thread handle (Chat thread name, Teams reply-chain id) or "" for a flat
    // conversation. The gateway's session key is derived from it, never parsed out of it.
    threadKey: String(threadKey || ""),
    threadReply: threadReply === true,
    messageId: String(messageId || ""),
    // A quoted message ID, distinct from a native thread address.
    replyToId: String(replyToId || ""),
    userId: String(userId || ""),
    userName: String(userName || ""),
    userEmail: String(userEmail || ""),
    fromApp: fromApp === true,
    text: String(text || ""),
    promptText: promptText == null ? null : String(promptText),
    mentions: Array.isArray(mentions) ? mentions : [],
    // Whether the bot was explicitly addressed. Outside a DM this is the gate: no mention, no run.
    mentionsBot: Boolean(mentionsBot),
    trigger: ["message", "edit", "reaction"].includes(trigger) ? trigger : "message",
    // Explicit reaction intent is separate from the reacted message text. `reopen` is a removed ✅.
    reactionAction: trigger === "reaction" && ["engage", "stop", "ack", "reopen"].includes(reactionAction) ? reactionAction : "",
    // [{ name, contentType, size, download() -> Promise<Buffer> }] — lazy, because most inbound
    // messages carry none and a download is a network call we should not make until the message has
    // passed authorization.
    attachments: Array.isArray(attachments) ? attachments : [],
    sentAt: sentTime(sentAt),
    raw,
  };
}
