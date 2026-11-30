// Slack delivers a URL the user typed or pasted as mrkdwn display markup — `<https://x.dev/>` or
// `<https://x.dev/|x.dev>`, with `&`, `<` and `>` HTML-escaped inside. An engine that copies that
// markup verbatim into a URL-typed Slack List cell makes Slack store the literal string, and the
// native link then opens `app.slack.com/client/…/%3Chttps://…%3E` (QA fire85, Codex). The List
// tool boundary unwraps it here so the product does not depend on the engine stripping it.
//
// Only a value that is EXACTLY one http(s) link token is unwrapped. Mentions (`<@U…>`), channel
// links (`<#C…>`), special tokens (`<!here>`), other schemes and ordinary text pass through
// unchanged, as does anything that is not a string.

export interface SlackLinkMarkup {
  url: string;
  /** Display text after `|`, omitted when absent or when it only restates the URL. */
  label?: string;
}

const LINK_TOKEN_RE = /^\s*<(https?:\/\/[^\s<>|]+)(?:\|([^<>]*))?>\s*$/i;

function decodeEntities(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// Slack's own label for a pasted bare URL is the URL without scheme (and usually without the
// trailing slash); that carries no information beyond the URL itself.
function restatesUrl(label: string, url: string): boolean {
  const bare = (s: string) => s.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  return bare(label) === bare(url);
}

/** Parse a whole-value Slack http(s) link token; null when `value` is anything else. */
export function parseSlackLinkMarkup(value: unknown): SlackLinkMarkup | null {
  if (typeof value !== "string") return null;
  const match = LINK_TOKEN_RE.exec(value);
  if (!match) return null;
  const url = decodeEntities(match[1]);
  const label = match[2] == null ? "" : decodeEntities(match[2]).trim();
  return label && !restatesUrl(label, url) ? { url, label } : { url };
}

/** The bare URL for a Slack link token; every other value is returned unchanged. */
export function stripSlackLinkMarkup<T>(value: T): T | string {
  return parseSlackLinkMarkup(value)?.url ?? value;
}
