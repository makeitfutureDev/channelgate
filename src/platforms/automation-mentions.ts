// Model-authored automation text (a saved schedule prompt, title or reminder body) is replayed to
// a LATER engine turn or posted unattended. A provider-native mention token in it — Slack
// `<@U…>`, Google Chat `<users/…>`, Teams `<at>…</at>` — is copied verbatim by that later run and,
// because outbound formatting defangs every model-authored control sequence, delivered as escaped
// literal text that pings nobody (QA PL-04: the agent rebuilt `<@U…>` from the inbound
// "@Name (user U…)" identity and saved it in the schedule prompt).
//
// At the automation boundary such tokens are rewritten into the sanctioned engine-facing form: a
// member whose name round-trips through the outbound matcher becomes the bare "@Name", anything
// else keeps a plain, non-pinging identity. This NEVER creates a live mention by itself — the
// ping still comes only from the outbound resolver's exact directory match at delivery, so
// "model-authored control sequences never ping" stays true. Code spans and fences are left
// byte-exact, and broadcast tokens (`<!channel>`) are not touched (they stay defanged on output).
import { renderInboundMentions, type InboundMention, type MentionDirectory } from "./inbound-mentions.ts";
import { capabilitiesFor } from "./registry.js";
import { parseConversationId } from "./ids.js";
import { liveConnector } from "./live.js";
import { splitCode } from "./format/code-regions.ts";
import { normalizeName } from "./format/mentions.js";

const EMPTY: MentionDirectory = { map: new Map(), maxWords: 1 };
const TOKEN_RE: Record<string, RegExp> = {
  "inline-id": /<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g,
  gchat: /<users\/([A-Za-z0-9_-]+)>/g,
  teams: /<at\b[^>]*>([^<]*)<\/at>/gi,
};

type Loader = () => Promise<MentionDirectory>;

/** Provider-native user mention tokens in `text` for a platform's `mentionSyntax`. */
export function nativeMentionTokens(text: string, syntax: string): InboundMention[] {
  const re = TOKEN_RE[syntax];
  if (!re || !text) return [];
  return [...String(text).matchAll(new RegExp(re.source, re.flags))].map(([token, a, b]) => syntax === "teams"
    // Teams tags carry only display text; the id is looked up from the roster below.
    ? { token, id: "", name: String(a || "").trim() }
    : { token, id: a, ...(b ? { name: b } : {}) });
}

/** Rewrite native mention tokens in automation text into "@Name" / a plain identity. */
export async function nameAutomationMentions(text: string, syntax: string, loadDirectory: Loader): Promise<string> {
  const source = String(text ?? "");
  const pieces = splitCode(source);
  const tokens = pieces.filter(p => !p.code).flatMap(p => nativeMentionTokens(p.text, syntax));
  if (!tokens.length) return source;
  let directory: MentionDirectory = EMPTY;
  try { directory = (await loadDirectory()) || EMPTY; } catch { /* roster unavailable: plain identities */ }
  const load = async () => directory;
  const out: string[] = [];
  for (const piece of pieces) {
    if (piece.code) { out.push(piece.text); continue; }
    const found = nativeMentionTokens(piece.text, syntax).map(m => m.id || !m.name ? m
      : { ...m, id: directory.map.get(normalizeName(m.name)) || "" });
    // An id-less Teams tag whose name is not in the roster can only stay readable text.
    let textPiece = piece.text;
    for (const m of found.filter(m => !m.id)) textPiece = textPiece.split(m.token).join(m.name || "");
    const known = found.filter(m => m.id);
    // renderInboundMentions trims; keep this piece's own surrounding whitespace.
    const lead = /^\s*/.exec(textPiece)![0], trail = /\s*$/.exec(textPiece)![0];
    out.push(known.length && textPiece.trim()
      ? lead + await renderInboundMentions(textPiece, known, load, { withIds: false }) + trail
      : textPiece);
  }
  return out.join("");
}

/** The same rewrite for a stored conversation id, using that platform's live roster. */
export async function nameConversationMentions(text: string, conversationId: string,
  { connector = undefined }: { connector?: { directory?: (id: string) => Promise<MentionDirectory> } | null } = {}): Promise<string> {
  const { platform, id } = parseConversationId(conversationId);
  const syntax = String(capabilitiesFor(platform)?.mentionSyntax || "none");
  if (!TOKEN_RE[syntax] || !text) return String(text ?? "");
  const live = connector === undefined ? liveConnector(platform) : connector;
  return nameAutomationMentions(text, syntax, async () => (await live?.directory?.(id)) || EMPTY);
}
