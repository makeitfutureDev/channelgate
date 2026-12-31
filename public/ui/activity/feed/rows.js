// Generated from ui/activity/feed/rows.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { formatAgo, formatDateTime, formatDuration } from "../../kit/format.js";
import { STATUS_LABELS } from "./filters.js";
// A row's identity: its conversation and thread.
export const rowKey = (row) => JSON.stringify([row.channelId, row.threadTs]);
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value, fallback = "") => (typeof value === "string" ? value : fallback);
// A row as the page uses it: the identity is required; an unknown status reads as idle.
export function readRow(value) {
    if (!isRecord(value) || typeof value.channelId !== "string" || typeof value.threadTs !== "string")
        return null;
    const status = typeof value.status === "string" && Object.hasOwn(STATUS_LABELS, value.status) ? value.status : "idle";
    const label = text(value.platformLabel).trim();
    return {
        ...value,
        status, comment: text(value.comment), title: text(value.title), lastUserMessage: text(value.lastUserMessage), channelName: text(value.channelName), url: text(value.url),
        platform: text(value.platform), platformLabel: label,
        openLabel: text(value.openLabel).trim() || (label ? `Open in ${label}` : "Open"),
        openTitle: text(value.openTitle).trim() || text(value.openLabel).trim() || (label ? `Open in ${label}` : "Open"),
        canOpenInBrowser: value.canOpenInBrowser === true,
        channelHref: typeof value.channelHref === "string" && value.channelHref ? value.channelHref : undefined,
    };
}
// A feed answer, or an error when it is not one.
export function readSnapshot(value) {
    if (!isRecord(value) || !Array.isArray(value.rows))
        throw new TypeError("The feed answer has no rows");
    const rows = value.rows.map(readRow).filter((row) => row !== null);
    const pinnedChannels = Array.isArray(value.pinnedChannels) ? value.pinnedChannels.filter((entry) => isRecord(entry) && typeof entry.channelId === "string" && typeof entry.channelName === "string") : [];
    return { ...value, rows, pinnedChannels,
        counts: isRecord(value.counts) ? value.counts : undefined,
        more: isRecord(value.more) ? value.more : {} };
}
// One of this session's open redirects (`<base>/open/…` or `<base>/open-channel/…`), as a same-
// origin path with no query or fragment; "" for anything else.
export function ownLink(value, prefixes) {
    if (typeof value !== "string" || !value)
        return "";
    try {
        const url = new URL(value, location.origin);
        if (url.origin !== location.origin || url.search || url.hash || url.username || url.password)
            return "";
        return prefixes.some(prefix => url.pathname.startsWith(prefix)) ? url.pathname : "";
    }
    catch {
        return "";
    }
}
// The browser alternative of an open link.
export const browserHref = (href) => `${href}?browser=1`;
// A link to an open redirect. With a browser alternative it opens in place (the chat system's app)
// and a Ctrl/⌘-click asks for the web client (action `open-link`); without one it opens a new tab.
function openAnchor(className, href, canOpenInBrowser, props, ...children) {
    if (!href)
        return h("a", { class: className, attrs: { title: props.title }, aria: { disabled: true }, dataset: props.key ? { key: props.key } : undefined }, ...children);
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
export function conversationLinkText(name, platformLabel, canOpenInBrowser) {
    const where = platformLabel && !name.endsWith(` · ${platformLabel}`) ? ` in ${platformLabel}` : "";
    const label = `Open ${name}${where}`;
    return { label, title: canOpenInBrowser ? `${label} · Ctrl/⌘-click opens it in the browser` : label };
}
// A conversation's name: a link to its own redirect when the chat system gives one, else text.
export function conversationName(entry, href, canOpenInBrowser, className = "channel-link") {
    const name = entry.channelName || "Conversation";
    if (!href)
        return h("span", { class: [className, "channel-name"], attrs: { title: name } }, name);
    const { label, title } = conversationLinkText(name, entry.platformLabel, canOpenInBrowser);
    return openAnchor(className, href, canOpenInBrowser, { label, title }, name);
}
// The clock text of a working row, and the pill's tooltip.
export const elapsedText = (since, now) => (since ? formatDuration(now - since) : "");
export const agoText = (stamp, now) => (stamp ? formatAgo(stamp, now) : "—");
export function rowView(placed, ctx) {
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
    const cells = {
        conversation: () => h("td", { class: "thread-cell" }, openAnchor("thread-title", href, row.canOpenInBrowser, { title }, title)),
        // The whole preview is the cell's tooltip; a thread with none recorded yet shows a dash.
        message: () => h("td", { class: "message-cell", dataset: { empty: row.lastUserMessage ? null : "" } }, row.lastUserMessage
            ? h("span", { class: "message-text", attrs: { title: row.lastUserMessage } }, row.lastUserMessage)
            : h("span", { class: "message-none", attrs: { title: "No message recorded yet. The next message sent to the agent in this conversation appears here." } }, "—")),
        comment: () => h("td", { class: "comment-cell" }, ctx.slots.comment?.(row)),
        channel: () => h("td", { class: "channel-cell" }, conversationName(row, channelHref, row.canOpenInBrowser), ctx.slots.channel?.(row)),
        status: () => h("td", { class: "status-cell" }, h("span", { class: ["pill", row.status], attrs: { title: detail || null } }, h("span", { class: "status-dot", aria: { hidden: true } }), h("span", { class: "pill-label" }, label), h("span", { class: "elapsed", attrs: { hidden: !since }, dataset: { since: since || null } }, elapsedText(since, ctx.now)))),
        last: () => h("td", { class: "time-cell" }, h("time", {
            attrs: stamp ? { datetime: new Date(stamp).toISOString(), title: formatDateTime(stamp) } : undefined, dataset: { stamp: stamp || null },
        }, agoText(stamp, ctx.now))),
        // Narrow screens show the open link; More unfolds the rest of the row's actions.
        actions: () => h("td", { class: "actions" }, h("div", { class: "action-links" }, openAnchor("open-link", href, row.canOpenInBrowser, { label: `${row.openLabel}: ${title}`, title: row.openTitle }, row.openLabel), ctx.slots.links?.(row)), h("div", { class: "action-state" }, ctx.slots.controls?.(row)), h("button", { class: "more-toggle", attrs: { type: "button", title: expanded ? "Fewer actions" : "More actions" }, aria: { expanded },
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
        if (ctx.layout.hidden.has(id))
            cell.hidden = true;
        return cell;
    }), headingLink, heading);
}
