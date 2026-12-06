import { teamsReactionAction } from "../../config/chat-config/teams-reactions.ts";
// Bot Framework activity → the gateway's neutral inbound record.
import { activityConversationName } from "./conversation-name.js";
import { makeInbound } from "../inbound.js";

// Hosts a Teams attachment may legitimately be fetched from. The download URL arrives inside the
// activity — i.e. from the network — and is fetched by the daemon, so an unconstrained URL is an
// SSRF primitive pointed at whatever the daemon can reach (including the admin UI on localhost).
const DOWNLOAD_HOST_RE = /(^|\.)((sharepoint|sharepoint-df)\.com|svc\.ms|office\.com|officeapps\.live\.com|microsoft\.com|onedrive\.com|1drv\.ms)$/i;

export function isAllowedDownloadUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || ""));
  } catch {
    return false;
  }
  return url.protocol === "https:" && DOWNLOAD_HOST_RE.test(url.hostname);
}

// Teams mirrors the message body as a text/html attachment on EVERY message and delivers cards as
// application/vnd.microsoft.card.*; neither is a file the user sent.
function isRealFile(contentType, contentUrl) {
  const type = String(contentType || "").toLowerCase();
  if (type.startsWith("application/vnd.microsoft.card")) return false;
  if ((type === "text/html" || type === "text/plain") && !contentUrl) return false;
  return true;
}

// `<at>Bot Name</at>` is how Teams renders a mention inside the text. It has to come out before the
// text reaches the model, or every prompt starts with the bot's own display name.
export function stripMentionTags(text) {
  return String(text || "").replace(/<at\b[^>]*>[^<]*<\/at>/gi, " ").replace(/[ \t]{2,}/g, " ").trim();
}

// A channel reply-chain is addressed as "<channelId>;messageid=<rootId>". The suffix is the thread;
// the part before it is the conversation.
export function splitConversationId(raw) {
  const value = String(raw || "");
  const at = value.indexOf(";messageid=");
  if (at === -1) return { conversationId: value, threadKey: "" };
  return { conversationId: value.slice(0, at), threadKey: value.slice(at + ";messageid=".length) };
}

const KINDS = { personal: "dm", groupchat: "group", channel: "channel" };

// Current Teams SDK: quotedReply entity. Older clients use a schema.skype.com/Reply
// blockquote, sometimes carried only in the mirrored HTML attachment. Never infer a reference
// from an ordinary quote, nested itemid, or a quote explicitly marked invalid/deleted.
export function quotedReplyId(activity) {
  const quotes = (Array.isArray(activity.entities) ? activity.entities : []).filter(e => e?.type === "quotedReply");
  if (quotes.length) {
    if (quotes.length !== 1) return "";
    const quote = quotes[0].quotedReply;
    return quote?.isReplyDeleted || quote?.validatedMessageReference === false || typeof quote?.messageId !== "string"
      ? "" : quote.messageId.trim();
  }
  const texts = [activity.text, ...(Array.isArray(activity.attachments) ? activity.attachments : [])
    .filter(a => a.contentType === "text/html" && typeof a.content === "string").map(a => a.content)];
  const ids = new Set();
  for (const text of texts) {
    for (const match of String(text || "").matchAll(/<blockquote\b([^>]*)>/gi)) {
      const attributes = Object.create(null);
      for (const attr of match[1].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        attributes[attr[1].toLowerCase()] = attr[2] ?? attr[3];
      }
      if (attributes.itemtype === "http://schema.skype.com/Reply" && attributes.itemid) ids.add(attributes.itemid);
    }
  }
  return ids.size === 1 ? [...ids][0] : "";
}

export function normalizeActivity(activity, { botId = "", fetchImpl = fetch, resolveFile = null, activationReactions } = {}) {
  const type = String(activity?.type || "").toLowerCase();
  const edit = type === "messageupdate" && activity.channelData?.eventType === "editMessage";
  const actions = type === "messagereaction" ? [...new Set((activity.reactionsAdded || []).map(r => teamsReactionAction(r?.type, activationReactions)).filter(Boolean))] : [];
  // A removed ✅ reopens what that ✅ dismissed. Other removals (robot, Stop) mean nothing.
  const reopened = type === "messagereaction" && !(activity.reactionsAdded || []).length
    && (activity.reactionsRemoved || []).some(r => teamsReactionAction(r?.type, activationReactions) === "ack");
  if (reopened) actions.push("reopen");
  // A mixed control payload must not choose one destructive action arbitrarily.
  if (actions.length > 1) return null;
  const reactionAction = actions[0] || "";
  const reaction = Boolean(reactionAction);
  if (type !== "message" && !edit && !reaction) return null;
  if (reaction && !activity.replyToId) return null;
  const from = activity.from || {};
  // Our own echo. Bot Service delivers the bot's own messages back on some configurations, and
  // answering one is an infinite loop with a bill attached.
  if (botId && String(from.id || "") === String(botId)) return null;

  const conversation = activity.conversation || {};
  const { conversationId, threadKey } = splitConversationId(conversation.id);
  const kind = KINDS[String(conversation.conversationType || "").toLowerCase()] || "dm";

  const mentions = (activity.entities || []).filter((e) => String(e?.type || "").toLowerCase() === "mention");
  const mentionsBot = Boolean(botId) && mentions.some((m) => String(m?.mentioned?.id || "") === String(botId));

  return makeInbound({
    platform: "msteams",
    conversationId,
    conversationName: activityConversationName(activity),
    kind,
    // In a channel the user's own message is the root a reply must thread under; a 1:1 or group
    // chat is flat, so nothing is carried and replies land in the chat itself.
    threadKey: threadKey || (kind === "channel" ? String((reaction ? activity.replyToId : activity.id) || "") : ""),
    // A channel reply-chain message other than its root (the root's address names itself).
    threadReply: !reaction && kind === "channel" && Boolean(threadKey) && Boolean(activity.id) && threadKey !== String(activity.id),
    messageId: String(activity.id || ""),
    trigger: reaction ? "reaction" : edit ? "edit" : "message",
    reactionAction,
    // Teams SDK quoted replies carry an entity; text markup alone is not a trustworthy
    // reference. Ignore ambiguous multiple quotes and quotes explicitly marked deleted.
    replyToId: reaction ? String(activity.replyToId) : quotedReplyId(activity),
    // The Bot Framework id (`29:…`) is the one that can address a message or open a 1:1; the Entra
    // object id is the one an operator recognizes. Both are kept — `userId` is the addressable one.
    userId: String(from.id || ""),
    userName: String(from.name || ""),
    // Teams does not put an email on the `from` account; a UPN needs a roster read, which the bot
    // may not be consented for. Left empty rather than guessed.
    userEmail: "",
    // Bot Framework marks an app's account with the "bot" role (another agent; our own is dropped above).
    fromApp: String(from.role || "").toLowerCase() === "bot",
    text: reaction ? "Continue the task from this message." : stripMentionTags(activity.text),
    promptText: reaction ? null : String(activity.text || ""),
    mentions: reaction ? [] : mentions.map(m => ({ token: String(m.text || ""), id: String(m.mentioned?.id || ""),
      name: String(m.mentioned?.name || ""), bot: String(m.mentioned?.id || "") === String(botId) })),
    mentionsBot,
    attachments: normalizeAttachments(activity.attachments, fetchImpl, resolveFile),
    sentAt: activity.timestamp,
    raw: {
      activity,
      aadObjectId: String(from.aadObjectId || ""),
      tenantId: String(conversation.tenantId || activity.channelData?.tenant?.id || ""),
      serviceUrl: String(activity.serviceUrl || ""),
      teamId: String(activity.channelData?.team?.id || ""),
    },
  });
}

function normalizeAttachments(list, fetchImpl, resolveFile) {
  const out = [];
  for (const att of Array.isArray(list) ? list : []) {
    const contentType = String(att?.contentType || "");
    const contentUrl = att?.contentUrl || "";
    if (!isRealFile(contentType, contentUrl)) continue;

    // The consent-free path: Teams hands 1:1 uploads to the bot with a pre-authenticated download
    // URL and the real file type. Channel files live in SharePoint and need Graph application
    // permissions we do not ask for — those arrive without downloadUrl and stay undownloadable,
    // which is exactly what `attachmentsIn: "partial"` declares.
    if (contentType === "application/vnd.microsoft.teams.file.download.info") {
      const content = att.content || {};
      const url = content.downloadUrl || content.download_url || "";
      out.push({
        name: String(att.name || "attachment"),
        contentType: String(content.fileType ? `application/${content.fileType}` : "application/octet-stream"),
        download: isAllowedDownloadUrl(url) ? () => fetchBytes(url, fetchImpl) : null,
      });
      continue;
    }
    // Graph reference attachments stay lazy: the ingest author/channel authorization gate runs
    // before download() can ask Graph for metadata or file bytes.
    if (contentType.toLowerCase() === "reference") {
      out.push({ name: String(att.name || "attachment"), contentType: "application/octet-stream",
        download: typeof resolveFile === "function" ? resolveFile({ contentUrl: String(contentUrl) }) : null });
      continue;
    }
    out.push({
      name: String(att?.name || "attachment"),
      contentType: contentType || "application/octet-stream",
      download: isAllowedDownloadUrl(contentUrl) ? () => fetchBytes(contentUrl, fetchImpl) : null,
    });
  }
  return out;
}

// Hands back the Response itself, not its bytes: the attachment sink streams the body into the
// channel folder under the shared cap, so a large upload never sits in the daemon's memory.
async function fetchBytes(url, fetchImpl) {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`Teams attachment download failed (${res.status})`);
  return res;
}

export function isRobotReaction(value) {
  // Teams names these Smile robot and Heart eyes robot in its reaction picker/reference.
  // Keep the existing Unicode/legacy spellings for older event payloads.
  return teamsReactionAction(value) === "engage";
}
