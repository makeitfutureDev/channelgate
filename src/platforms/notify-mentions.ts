// The ping a schedule's or reminder's `notify` setting asks for ("channel", "user" + id, "none"),
// rendered in the destination surface's OWN mention form.
//
// Slack's is inline control markup (`<!channel>`, `<@U…>`) that the scheduler writes into its
// mrkdwn text directly. Every other surface needs something else, and copying the Slack markup
// there shows `<!channel>` as literal text and pings nobody:
//
// - Google Chat: an inline Markdown-mode mention in the message text,
//   `<chat-user data-user="users/{id}">`, and `users/all` for the whole space (`broadcast: true`).
// - Microsoft Teams: `<at>Name</at>` in the text plus a matching mention ENTITY; in an Adaptive Card
//   the entity rides the card's `msteams.entities`. Microsoft documents that bots cannot mention a
//   channel, a team or everyone ("Channel and team mentions aren't supported in bot messages"), and
//   the adapter declares `broadcast: false`, so a channel-wide notify on Teams posts the notice with
//   NO ping rather than a fake one.
//
// The mention is gateway-authored from the stored setting (never model text), and is added AFTER
// the notice body passed the surface formatter's control-sequence defanging.
import { capabilitiesFor, formatOutboundFor } from "./registry.js";
import { parseConversationId } from "./ids.js";
import { liveConnector } from "./live.js";
import { normalizeName } from "./format/mentions.js";
import { chatUserMention } from "./format/gchat.js";
import { splitCode } from "./format/code-regions.ts";
import { getUser } from "../config/store.js";

export interface NotifySetting { notify?: string; notifyUserId?: string }
export interface MentionEntity { type: string; text: string; mentioned: { id: string; name: string } }
/** `tag` goes into the text; `mentions` are the entities that must travel with that text (Teams). */
export interface NotifyMention { tag: string; mentions: MentionEntity[] }
interface Directory { map: Map<string, string>; maxWords?: number }
interface DirectoryConnector { directory?: (conversationId: string) => Promise<Directory | null> }
type UserLoader = (id: string) => Promise<{ name?: string } | null | undefined>;

// The whole-conversation ping per mention syntax, only where the surface declares `broadcast`.
const BROADCAST: Record<string, string> = { "inline-id": "<!channel>", gchat: chatUserMention("all") };
const USER_ID = /^[^\s<>]{1,256}$/;

/** Whether this conversation's notices are Slack mrkdwn carrying inline control sequences. */
export function slackNotifyMarkup(conversationId: string): boolean {
  return capabilitiesFor(parseConversationId(conversationId).platform).mentionSyntax === "inline-id";
}

async function rosterOf(connector: DirectoryConnector | null | undefined, rawId: string): Promise<Directory | null> {
  try { return (await connector?.directory?.(rawId)) || null; } catch { return null; }
}

/** The native mention for a notify setting in this conversation, or null when it pings nobody. */
export async function notifyMention(conversationId: string, setting: NotifySetting | null | undefined,
  { connector = undefined, loadUser = getUser }: { connector?: DirectoryConnector | null; loadUser?: UserLoader } = {}): Promise<NotifyMention | null> {
  const { platform, id: rawId } = parseConversationId(conversationId);
  const caps = capabilitiesFor(platform);
  const syntax = String(caps.mentionSyntax || "none");
  if (setting?.notify === "channel") {
    const tag = caps.broadcast === true ? BROADCAST[syntax] : "";
    return tag ? { tag, mentions: [] } : null;
  }
  const userId = String(setting?.notifyUserId || "").trim();
  if (setting?.notify !== "user" || !USER_ID.test(userId)) return null;
  if (syntax === "inline-id") return { tag: `<@${userId}>`, mentions: [] };
  if (syntax !== "gchat" && syntax !== "teams") return null;
  const live = connector === undefined ? liveConnector(platform) : connector;
  let directory: Directory | null = null;
  const roster = async () => (directory ??= await rosterOf(live, rawId));
  let id = userId;
  // A Google Chat person is often stored by email; the space roster maps it to the numeric id
  // an app-authenticated mention addresses. An unmapped email keeps the email form.
  if (syntax === "gchat" && id.includes("@")) id = (await roster())?.map.get(normalizeName(id)) || id;
  let name = "";
  if (syntax === "teams") {
    name = String((await loadUser(userId).catch(() => null))?.name || "").trim();
    if (!name) {
      // A roster key is a lower-cased name; good enough as a label when no user record has one.
      for (const [key, value] of (await roster())?.map || []) if (value === userId && !key.includes("@")) { name = key; break; }
    }
  }
  const formatted = formatOutboundFor(platform, "", { requester: { id, name: name || "Notified person" } });
  const chunk = formatted.chunks.at(-1);
  if (!chunk?.text) return null;
  return { tag: chunk.text, mentions: (chunk.mentions || []) as MentionEntity[] };
}

// Slack control markup inside saved text (a reminder written for Slack, then moved, or an agent
// that wrote `<!channel>` by habit) means nothing on another surface: it becomes the plain word it
// stands for, which pings nobody. Code spans and fences stay byte-exact.
const SLACK_CONTROL = /<!(channel|here|everyone)(?:\|[^>]*)?>|<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g;
export function plainSlackControls(text: string): string {
  return splitCode(String(text ?? "")).map(p => (p.code ? p.text
    : p.text.replace(SLACK_CONTROL, (_m, broadcast, user, label) => `@${broadcast || label || user}`))).join("");
}

/**
 * A gateway notice (standard Markdown) formatted for a non-Slack surface, with the notify mention
 * in front. Returns the text and the entities that must be posted with it.
 */
export function noticeWithMention(conversationId: string, markdown: string, mention: NotifyMention | null = null): { text: string; mentions: MentionEntity[] } {
  const formatted = formatOutboundFor(parseConversationId(conversationId).platform, plainSlackControls(markdown));
  const text = String(formatted.text || markdown || "").trim();
  if (!mention?.tag) return { text, mentions: [] };
  return { text: `${mention.tag} ${text}`, mentions: [...mention.mentions] };
}

/** Prepend the mention to the first chunk of a formatted answer (schedule results). */
export function withNotifyMention<T extends { text: string; chunks: { text: string; mentions?: unknown[] }[] }>(formatted: T, mention: NotifyMention | null): T {
  if (!mention?.tag || !formatted?.chunks?.length) return formatted;
  const [first, ...rest] = formatted.chunks;
  return { ...formatted, text: `${mention.tag} ${formatted.text}`,
    chunks: [{ ...first, text: `${mention.tag} ${first.text}`, mentions: [...mention.mentions, ...(first.mentions || [])] }, ...rest] };
}
