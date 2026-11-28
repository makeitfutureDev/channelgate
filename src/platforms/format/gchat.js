// Outbound formatter for Google Chat.
//
// Every text write is sent with `markupSyntax: MARKUP_SYNTAX_MARKDOWN` (googlechat/api.js), so a
// reply renders as standard Markdown — bold, italic, strikethrough, code, links, lists, quotes,
// pipe tables and `#`–`###` headings — whatever syntax the operator's Chat app defaults to. The
// capability descriptor decides what degrades (googlechat.js); deeper headings are clamped.
//
// Line breaks: Chat's Markdown follows CommonMark, where a single newline inside a paragraph is a
// SOFT break rendered as a space — a live probe (2026-11-28) showed "line A\nline B" arrive as
// "line A line B". A model (and the gateway's own notices) writes a newline meaning a new line, so
// prose newlines become hard breaks (two trailing spaces, also invisible in Chat syntax).
//
// SECURITY: in Markdown mode `<chat-user data-user="users/{id}">` creates a REAL mention and
// `users/all` pings the whole space; the Chat-syntax form `<users/{id}>` does the same in older
// apps. Model output is untrusted, so every such sequence is defanged — case-insensitively, since
// the Markdown form is an HTML tag — before any sanctioned mention is inserted, exactly the contract
// slack/format.js enforces for `<!channel>`. The other `chat-*` tags (emoji, citations) are
// defanged too: only the gateway decides what the app's message annotates.
import { degradeMarkdown, chunkText, mapProse } from "./degrade.js";
import { createMentionResolver } from "./mentions.js";

// The `<` that opens such a sequence becomes a FULL-WIDTH less-than sign (U+FF1C): visible and
// readable, and no tag or annotation in either syntax. A live probe (2026-11-28) confirmed it
// creates no mention where the raw tag did. It replaced a zero-width space after `<`, which also
// parsed as nothing but is an invisible character some clients draw as a box; a backslash escape
// works only in Markdown mode, and a client whose markupSyntax was refused falls back to Chat
// syntax. Inline code spans are left verbatim (a code span is literal text in both syntaxes).
export const DEFANGED_LT = "\uFF1C";
const DANGEROUS = /<(?=\s*\/?\s*(?:users\/|chat-[a-z]))/gi;

export function defangChatControlSeqs(text) {
  if (!text) return text || "";
  return text
    .split(/(`[^`]*`)/)
    .map((s) => (s.startsWith("`") && s.endsWith("`") ? s : s.replace(DANGEROUS, DEFANGED_LT)))
    .join("");
}

// Prose newlines → CommonMark hard breaks (see the header). Blank lines, fenced code and lines
// that already end in a hard break are left alone; a break at the end of a block is ignored by
// CommonMark, so tables, headings and list items are unaffected.
export function hardLineBreaks(markdown) {
  return mapProse(markdown, (prose) => {
    const lines = prose.split("\n");
    return lines.map((line, i) => {
      const next = lines[i + 1];
      if (next == null || !line.trim() || !next.trim() || / {2,}$|\\$/.test(line)) return line;
      return `${line.replace(/[ \t]+$/, "")}  `;
    }).join("\n");
  });
}

// The sanctioned mention markup, for an id the gateway itself resolved (never model text).
export function chatUserMention(user) {
  const id = String(user || '').replace(/^users\//, '');
  if (/^[A-Za-z0-9_-]+$/.test(id)) return `<chat-user data-user="users/${id}">`;
  if (/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(id)) return `<chat-user data-email="${id}">`;
  return '';
}

export function createChatMentionResolver(normalizeName) {
  return createMentionResolver({
    normalizeName,
    // Markdown mode's id-based mention. The user id is the bare numeric id.
    render: (id) => chatUserMention(id),
    defang: defangChatControlSeqs,
    // `all` is Chat's space-wide broadcast; the Slack words are kept reserved too so a directory
    // that happens to contain a user literally named "Channel" can never become a broadcast.
    broadcastNames: ["all", "here", "channel", "everyone", "group"],
  });
}

// Google Chat's per-message text cap.
export const MAX_CHAT_MESSAGE_CHARS = 4_096;

export function formatChatOutbound(markdown, { capabilities = {}, directory = null, normalizeName = null, requester = null } = {}) {
  const degraded = degradeMarkdown(markdown, capabilities, {
    bold: (t) => `**${t}**`,
    link: (label, url) => `[${label}](${url})`,
  });
  const defanged = defangChatControlSeqs(hardLineBreaks(degraded));
  const resolved = normalizeName && directory?.map?.size
    ? createChatMentionResolver(normalizeName).resolve(defanged, directory)
    : defanged;
  let text = resolved.trim();
  // The requester comes from authenticated intake. Add the mention after defanging model text.
  const mention = chatUserMention(requester?.id);
  if (mention) text += `${text ? '\n\n' : ''}${mention}`;
  // Chat mentions are inline in the text, so every chunk is self-contained and carries no entities.
  return { text, chunks: chunkText(text, capabilities.maxMessageChars || MAX_CHAT_MESSAGE_CHARS).map((c) => ({ text: c, mentions: [] })) };
}
