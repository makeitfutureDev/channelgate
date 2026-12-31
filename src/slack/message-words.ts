// A Slack message's text as plain words, for a one-line preview (Activity's "Last message"
// column). Slack delivers what a person typed as display markup: `<@U…>` for a mention,
// `<https://x.dev|x.dev>` for a link, `<#C…|name>` for a channel, and `&amp;`, `&lt;`, `&gt;` for
// the three characters the markup reserves. A mention is dropped, as the thread's title drops it
// (the preview names no account id); a link reads as its label, or its address without one; a
// channel reads as `#name`. Everything else is the person's own text.

export function slackMessageWords(text: unknown): string {
  if (typeof text !== "string" || !text) return "";
  return decodeEntities(text
    .replace(/<@[A-Z0-9]+(?:\|[^<>]*)?>/g, "")
    .replace(/<#[A-Z0-9]+\|([^<>]+)>/g, "#$1")
    .replace(/<((?:https?:\/\/|mailto:)[^\s<>|]+)\|([^<>]*)>/gi, (_all, url: string, label: string) => label.trim() || url)
    .replace(/<((?:https?:\/\/|mailto:)[^\s<>|]+)>/gi, "$1"));
}

function decodeEntities(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
