// One feed row: the conversation's title, the last message a person sent the agent there, its
// conversation, its status with a running clock, how long ago it last moved, and its open link. Everything a row says about its chat system is a fact
// the server declared (ui/contracts/feed.ts): the open link's text (`openLabel`) and tooltip
// (`openTitle`), the chat system's name (`platformLabel`), whether a Ctrl/⌘-click has a browser
// alternative (`canOpenInBrowser`, then the same link with `?browser=1`), and the conversation's
// own link (`channelHref`; without one the conversation's name is plain text). Every link is one of
// this session's own open redirects; the server decides at click time where it leads.
//
// The comment cell, the row's other links and controls, and the controls beside the conversation
// are slots the feed's action modules fill (./table.ts FeedSlots).
import type { FeedPinnedChannel, FeedRow, FeedSnapshot } from "../../contracts/feed.ts";
import { type Child, h } from "../../kit/dom.ts";
import { formatAgo, formatDateTime, formatDuration } from "../../kit/format.ts";
import { STATUS_LABELS } from "./filters.ts";
import type { Placed } from "./groups.ts";
import type { Layout } from "./columns.ts";

// A row's identity: its conversation and thread.
export const rowKey = (row: Pick<FeedRow, "channelId" | "threadTs">) => JSON.stringify([row.channelId, row.threadTs]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, fallback = "") => (typeof value === "string" ? value : fallback);

// A row as the page uses it: the identity is required; an unknown status reads as idle.
export function readRow(value: unknown): FeedRow | null {
  if (!isRecord(value) || typeof value.channelId !== "string" || typeof value.threadTs !== "string") return null;
  const status = typeof value.status === "string" && Object.hasOwn(STATUS_LABELS, value.status) ? value.status : "idle";
  const label = text(value.platformLabel).trim();
  return {
    ...(value as unknown as FeedRow),
    status, comment: text(value.comment), title: text(value.title), lastUserMessage: text(value.lastUserMessage), channelName: text(value.channelName), url: text(value.url),
    platform: text(value.platform), platformLabel: label,
    openLabel: text(value.openLabel).trim() || (label ? `Open in ${label}` : "Open"),
    openTitle: text(value.openTitle).trim() || text(value.openLabel).trim() || (label ? `Open in ${label}` : "Open"),
    canOpenInBrowser: value.canOpenInBrowser === true,
    channelHref: typeof value.channelHref === "string" && value.channelHref ? value.channelHref : undefined,
  };
}

// A feed answer, or an error when it is not one.
export function readSnapshot(value: unknown): FeedSnapshot {
  if (!isRecord(value) || !Array.isArray(value.rows)) throw new TypeError("The feed answer has no rows");
  const rows = value.rows.map(readRow).filter((row): row is FeedRow => row !== null);
  const pinnedChannels = Array.isArray(value.pinnedChannels) ? value.pinnedChannels.filter((entry): entry is FeedPinnedChannel =>
    isRecord(entry) && typeof entry.channelId === "string" && typeof entry.channelName === "string") : [];
  return { ...(value as unknown as FeedSnapshot), rows, pinnedChannels,
    counts: isRecord(value.counts) ? value.counts as Record<string, number> : undefined,
    more: isRecord(value.more) ? value.more as Record<string, boolean> : {} };
}

// One of this session's open redirects (`<base>/open/…` or `<base>/open-channel/…`), as a same-
// origin path with no query or fragment; "" for anything else.
export function ownLink(value: unknown, prefixes: readonly string[]): string {
  if (typeof value !== "string" || !value) return "";
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin || url.search || url.hash || url.username || url.password) return "";
    return prefixes.some(prefix => url.pathname.startsWith(prefix)) ? url.pathname : "";
  } catch { return ""; }
}

// The browser alternative of an open link.
export const browserHref = (href: string) => `${href}?browser=1`;

// A link to an open redirect. With a browser alternative it opens in place (the chat system's app)
// and a Ctrl/⌘-click asks for the web client (action `open-link`); without one it opens a new tab.
function openAnchor(className: string, href: string, canOpenInBrowser: boolean, props: { label?: string; title: string; key?: string }, ...children: Child[]): HTMLElement {
  if (!href) return h("a", { class: className, attrs: { title: props.title }, aria: { disabled: true }, dataset: props.key ? { key: props.key } : undefined }, ...children);
  return h("a", {
    class: className,
    attrs: { href, target: canOpenInBrowser ? "_self" : "_blank", title: props.title },
    aria: props.label ? { label: props.label } : undefined,
    dataset: { ...(props.key ? { key: props.key } : {}), ...(canOpenInBrowser ? { action: "open-link", browser: "1" } : {}) },
  }, ...children);
}

// What a conversation's link says: its name and chat system, and the browser alternative. A name
// the server already suffixed with its chat system ("Finance desk · <label>") does not repeat it;
// a name that merely ends with the chat system's words still names it.
export function conversationLinkText(name: string, platformLabel: string, canOpenInBrowser: boolean): { label: string; title: string } {
  const where = platformLabel && !name.endsWith(` · ${platformLabel}`) ? ` in ${platformLabel}` : "";
  const label = `Open ${name}${where}`;
  return { label, title: canOpenInBrowser ? `${label} · Ctrl/⌘-click opens it in the browser` : label };
}

// A conversation's name: a link to its own redirect when the chat system gives one, else text.
export function conversationName(entry: { channelName: string; platformLabel: string; channelHref?: string }, href: string, canOpenInBrowser: boolean, className = "channel-link"): HTMLElement {
  const name = entry.channelName || "Conversation";
  if (!href) return h("span", { class: [className, "channel-name"], attrs: { title: name } }, name);
  const { label, title } = conversationLinkText(name, entry.platformLabel, canOpenInBrowser);
  return openAnchor(className, href, canOpenInBrowser, { label, title }, name);
}

export interface RowSlots {
  comment?: (row: FeedRow) => Child;
  links?: (row: FeedRow) => Child;
  controls?: (row: FeedRow) => Child;
  channel?: (row: FeedRow) => Child;
  heading?: (placed: Placed) => Child;
}

export interface RowContext {
  layout: Layout;
  // The session's open redirect prefixes: `<base>/open/` and `<base>/open-channel/`.
  threadPrefix: string;
  channelPrefix: string;
  grouping: string;
  // Rows whose narrow-screen action list is unfolded.
  expanded: ReadonlySet<string>;
  slots: RowSlots;
  now: number;
}

// The clock text of a working row, and the pill's tooltip.
export const elapsedText = (since: number, now: number) => (since ? formatDuration(now - since) : "");
export const agoText = (stamp: number, now: number) => (stamp ? formatAgo(stamp, now) : "—");

export function rowView(placed: Placed, ctx: RowContext): HTMLElement {
  const { row } = placed, key = rowKey(row);
  const title = row.title || "Untitled conversation";
  const href = ownLink(row.url, [ctx.threadPrefix]);
  const channelHref = ownLink(row.channelHref, [ctx.channelPrefix]);
  const since = row.status === "working" && Number.isSafeInteger(Number(row.workingSinceMs)) && Number(row.workingSinceMs) > 0 ? Number(row.workingSinceMs) : 0;
  const stamp = Number(row.lastMessageMs) > 0 && Number.isFinite(new Date(Number(row.lastMessageMs)).getTime()) ? Number(row.lastMessageMs) : 0;
  // The status label is cut with an ellipsis when its cell is narrower (activity/layout.css), so the
  // pill's tooltip leads with the whole label.
  const label = [STATUS_LABELS[row.status], row.turnState?.label].filter(Boolean).join(" · ");
  const detail = [label, since && `Running for ${formatDuration(ctx.now - since)}`, row.turnState?.detail].filter(Boolean).join("\n");
  const expanded = ctx.expanded.has(key);
  const cells: Record<string, () => HTMLElement> = {
    conversation: () => h("td", { class: "thread-cell" },
      openAnchor("thread-title", href, row.canOpenInBrowser, { title }, title)),
    // The whole preview is the cell's tooltip; a thread with none recorded yet shows a dash.
    message: () => h("td", { class: "message-cell", dataset: { empty: row.lastUserMessage ? null : "" } }, row.lastUserMessage
      ? h("span", { class: "message-text", attrs: { title: row.lastUserMessage } }, row.lastUserMessage)
      : h("span", { class: "message-none", attrs: { title: "No message recorded yet. The next message sent to the agent in this conversation appears here." } }, "—")),
    comment: () => h("td", { class: "comment-cell" }, ctx.slots.comment?.(row)),
    channel: () => h("td", { class: "channel-cell" }, conversationName(row, channelHref, row.canOpenInBrowser), ctx.slots.channel?.(row)),
    status: () => h("td", { class: "status-cell" },
      h("span", { class: ["pill", row.status], attrs: { title: detail || null } },
        h("span", { class: "status-dot", aria: { hidden: true } }),
        h("span", { class: "pill-label" }, label),
        h("span", { class: "elapsed", attrs: { hidden: !since }, dataset: { since: since || null } }, elapsedText(since, ctx.now)))),
    last: () => h("td", { class: "time-cell" }, h("time", {
      attrs: stamp ? { datetime: new Date(stamp).toISOString(), title: formatDateTime(stamp) } : undefined, dataset: { stamp: stamp || null },
    }, agoText(stamp, ctx.now))),
    // Narrow screens show the open link; More unfolds the rest of the row's actions.
    actions: () => h("td", { class: "actions" },
      h("div", { class: "action-links" },
        openAnchor("open-link", href, row.canOpenInBrowser, { label: `${row.openLabel}: ${title}`, title: row.openTitle }, row.openLabel),
        ctx.slots.links?.(row)),
      h("div", { class: "action-state" }, ctx.slots.controls?.(row)),
      h("button", { class: "more-toggle", attrs: { type: "button", title: expanded ? "Fewer actions" : "More actions" }, aria: { expanded },
        dataset: { action: "row-more", row: key } }, expanded ? "Fewer actions" : "More actions")),
  };
  const byChannel = ctx.grouping === "channel";
  // A card's heading is drawn by the row's ::before; the conversation's link lies over it.
  const headingLink = byChannel && placed.heading !== null && channelHref
    ? (() => { const node = conversationName(row, channelHref, row.canOpenInBrowser, "channel-link group-open"); node.dataset.key = "group-open"; return node; })() : null;
  const heading = placed.heading !== null ? ctx.slots.heading?.(placed) : null;
  return h("tr", {
    class: ["row", `s-${row.status}`],
    dataset: { key, group: placed.heading, hue: placed.hue, groupEnd: placed.last ? "" : null, more: expanded ? "" : null, platform: row.platform || null },
  }, ctx.layout.order.map(id => {
    const cell = (cells[id] ?? (() => h("td")))();
    cell.dataset.key = id;
    if (ctx.layout.hidden.has(id)) cell.hidden = true;
    return cell;
  }), headingLink, heading);
}
