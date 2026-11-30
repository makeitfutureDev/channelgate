// Engine-facing mention text only. Native control text and admission keep their original shape.
import { createMentionResolver } from "./format/mentions.js";
import { normalizeName } from "../slack/directory.js";

export interface InboundMention { token: string; id: string; name?: string; bot?: boolean }
export interface MentionDirectory { map: Map<string, string>; maxWords: number }
const matcher = createMentionResolver({
  normalizeName, render: (id: string) => JSON.stringify(id),
  broadcastNames: ["here", "channel", "everyone", "group", "all", "team"],
});

// Check aliases with the actual outbound matcher, including word limits, punctuation and ambiguity.
// A profile/annotation name alone is insufficient: it may collide or contain unsupported symbols.
function aliasFor(mention: InboundMention, directory?: MentionDirectory | null): string {
  if (!directory?.map.size) return "";
  const candidates = [mention.name || "", ...[...directory.map].filter(([, id]) => id === mention.id).map(([name]) => name)];
  for (const candidate of candidates) {
    const name = candidate.normalize("NFC").replace(/\s+/g, " ").trim();
    if (name && matcher.resolve(`@${name} (user)`, directory) === `${JSON.stringify(mention.id)} (user)`) return name;
  }
  return "";
}

// `withIds: false` renders a round-tripping member as the bare sanctioned "@Name" (automation
// text replayed to a later run, where a visible id invites the model to rebuild a raw token).
export async function renderInboundMentions(
  text: string, mentions: InboundMention[] = [], loadDirectory: () => Promise<MentionDirectory>,
  { withIds = true }: { withIds?: boolean } = {},
): Promise<string> {
  const present = mentions.filter(m => m.token && text.includes(m.token));
  if (!present.length) return text;
  let directory: MentionDirectory | null = null;
  if (present.some(m => !m.bot)) {
    try { directory = await loadDirectory(); } catch { /* roster unavailable: keep a plain identity */ }
  }
  const replacements = new Map<string, string>();
  for (const mention of present) {
    const identities = [...new Set(present.filter(m => m.token === mention.token).map(m => m.id))];
    if (identities.length > 1) {
      replacements.set(mention.token, `(users ${identities.join(", ")}; ambiguous mention)`);
      continue;
    }
    const alias = aliasFor(mention, directory);
    const label = String(mention.name || "").replace(/[\r\n]/g, " ").trim();
    replacements.set(mention.token, mention.bot ? "" : alias ? (withIds ? `@${alias} (user ${mention.id})` : `@${alias}`)
      : `(user ${mention.id}${label ? `; name ${label}` : ""})`);
  }
  // One pass: a replacement name cannot introduce a second provider token for us to interpret.
  const tokens = [...replacements.keys()].sort((a, b) => b.length - a.length);
  const escaped = tokens.map(token => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(escaped.join("|"), "g"), (token: string, offset: number) => {
    const replacement = replacements.get(token)!;
    // Native mentions can sit directly after a word; give @Name a boundary the outbound
    // matcher accepts, while leaving all other source text in place.
    return replacement.startsWith("@") && offset > 0 && /[\p{L}\p{N}_.]/u.test(text[offset - 1])
      ? ` ${replacement}` : replacement;
  }).trim();
}
