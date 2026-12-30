// Generated from ui/admin-pages/channels/model.ts by npm run build:ui.
// Admin → Conversations list: what the list reads and how it names, colours, filters and links a
// row. Pure functions (no DOM), ported from the legacy list in public/app.js and the address rules
// of public/admin-routes.js, so the release and the shell agree on every address.
//
// A row is kept as the very object the answer carried: the admin shell's conversation editors
// share the list's arrays and edit a row in place (a direct message's template, say), and the list
// then paints again from the same objects, as the legacy page did.
export const FILTERS = [["all", "All"], ["channels", "Channels"], ["dms", "DMs"], ["templates", "Templates"]];
export const isFilter = (value) => FILTERS.some(([id]) => id === value);
// The conversation templates (their editors are the shell's: public/admin-conversation-templates.js).
export const TEMPLATES = [
    { id: "channel", title: "New channel template" },
    { id: "user", title: "User DM template" },
    { id: "admin", title: "Admin DM template" },
];
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
// Rows of an answer's list: records with a string channelId, kept as they are.
function rows(value, key, what) {
    if (!isRecord(value) || !Array.isArray(value[key]))
        throw new TypeError(`The ${what} list is not a list`);
    return value[key].filter((row) => isRecord(row) && typeof row.channelId === "string");
}
export const readChannels = (value) => rows(value, "channels", "channel");
export const readDms = (value) => rows(value, "dms", "direct message");
// The DM templates of a settings answer (each template's stored flags).
export function readDmTemplates(value) {
    const templates = isRecord(value) && isRecord(value.dmTemplates) ? value.dmTemplates : {};
    return Object.fromEntries(Object.entries(templates).filter(([, meta]) => isRecord(meta)));
}
// The dashboard's per-conversation cost over the last 30 days.
export function readCosts(value) {
    const byId = {}, bySlug = {};
    const list = isRecord(value) && Array.isArray(value.byChannel) ? value.byChannel : [];
    for (const row of list) {
        if (!isRecord(row))
            continue;
        const cost = typeof row.cost === "number" && Number.isFinite(row.cost) ? row.cost : 0;
        if (row.channelId != null)
            byId[String(row.channelId)] = cost;
        if (row.slug)
            bySlug[String(row.slug)] = cost;
    }
    return { byId, bySlug };
}
export function costFor(costs, channelId, slug) {
    if (!costs)
        return null;
    const value = Object.hasOwn(costs.byId, channelId) ? costs.byId[channelId] : slug && Object.hasOwn(costs.bySlug, slug) ? costs.bySlug[slug] : undefined;
    return value == null ? null : value;
}
// "$12" for a cost of at least a dollar, rounded; nothing below that (the list stays quiet).
export function costText(cost) {
    const dollars = cost == null ? null : Math.round(cost);
    return dollars && dollars >= 1 ? `$${dollars.toLocaleString()}` : "";
}
// ── Capability (the row's dot and sub-line) ────────────────────────────────────────────────────
const PROFILE_LABEL = { read: "Read-only", worker: "Worker", admin: "Admin" };
export function profileOf(meta = {}) {
    if (meta.adminMode)
        return "admin";
    if (meta.allowBash || meta.autoMode)
        return "worker";
    return "read";
}
// The capability colour of a meta: read, worker or full (an Admin conversation).
export function capKey(meta = {}) {
    const profile = profileOf(meta);
    return profile === "admin" ? "full" : profile;
}
// "Worker · Auto · approved-domain network", as the legacy list said it.
export function capLabel(meta = {}) {
    const base = [PROFILE_LABEL[profileOf(meta)], meta.autoMode ? "Auto" : "", meta.cleanMode ? "Clean" : ""].filter(Boolean).join(" · ");
    if (meta.adminMode)
        return `${base} · unrestricted network`;
    if (!meta.allowNetwork)
        return base;
    return `${base} · approved-domain network`;
}
export function dmTemplateName(template) {
    return template === "admin" ? "Admin template" : template === "custom" ? "Custom" : "User template";
}
// The flags a direct message runs with: its own when custom, else its template's.
export function dmCapMeta(dm, templates) {
    return dm.template === "custom" ? dm.meta || {} : (Object.hasOwn(templates, dm.template ?? "") ? templates[dm.template] : undefined) || {};
}
// ── Linked working folders ─────────────────────────────────────────────────────────────────────
const hashName = (name) => (String(name || "").startsWith("#") ? String(name) : `#${name}`);
export function workDirConflictSummary(conflict) {
    const others = Array.isArray(conflict?.conversations) ? conflict.conversations : [];
    if (!others.length)
        return "";
    const names = others.map(item => (item.isDM || item.type === "im" ? item.name || item.slug : hashName(item.name || item.slug)));
    return `Working folder setup is linked with ${names.join(", ")}`;
}
// ── Addresses (public/admin-routes.js) ─────────────────────────────────────────────────────────
export const LIST_PATH = "/conversations";
// The ids the gateway issues: a bare id, or "<prefix>:" and the chat system's own id (which may
// hold ':', '@', '.' and '/'); never only dots. In step with public/admin-routes.js.
const CONVERSATION_ID_SHAPE = /^(?:[a-z0-9]+:[A-Za-z0-9._:@/-]+|[A-Za-z0-9._-]+)$/;
const MAX_CONVERSATION_ID_CHARS = 400;
export function isConversationIdShape(id) {
    return id.length <= MAX_CONVERSATION_ID_CHARS && CONVERSATION_ID_SHAPE.test(id) && !/^\.+$/.test(id);
}
// The id as one path segment: percent-encoded, ':' and '@' left readable ("C123",
// "gchat:spaces%2FAAA", "teams:19:x@thread.tacv2").
export function conversationIdSegment(id) {
    return encodeURIComponent(id).replace(/%3A/gi, ":").replace(/%40/g, "@");
}
export function pathForConversation(kind, channelId) {
    const type = String(kind || "").toLowerCase();
    const id = String(channelId || "");
    if (type === "template" && ["channel", "user", "admin"].includes(id))
        return `${LIST_PATH}/template/${id}`;
    if (!["channel", "dm", "group"].includes(type) || !isConversationIdShape(id))
        return LIST_PATH;
    return `${LIST_PATH}/${type}/${conversationIdSegment(id)}`;
}
export function kindForChannel(channel) {
    const type = String(channel?.type || "").toLowerCase();
    if (channel?.isDM || type === "im")
        return "dm";
    if (["group", "mpim"].includes(type))
        return "group";
    return "channel";
}
// The address of a list key: "tpl:<id>", "dm:<channelId>" or "ch:<channelId>".
export function pathForKey(key, channels) {
    if (key?.startsWith("tpl:"))
        return pathForConversation("template", key.slice(4));
    if (key?.startsWith("dm:"))
        return pathForConversation("dm", key.slice(3));
    if (key?.startsWith("ch:")) {
        const channelId = key.slice(3);
        return pathForConversation(kindForChannel(channels.find(item => item.channelId === channelId)), channelId);
    }
    return LIST_PATH;
}
// ── Sorting and search ─────────────────────────────────────────────────────────────────────────
const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" });
const has = (value, query) => String(value || "").toLowerCase().includes(query);
export function channelsShown(channels, query, matches, nameOf) {
    return channels
        .filter(matches)
        .filter(c => !query || nameOf(c).toLowerCase().includes(query) || has(c.name, query) || has(c.slug, query) || has(c.channelId, query))
        // Same name: the live conversation before an archived one.
        .sort((a, b) => byName(a.name || a.slug || "", b.name || b.slug || "") || Number(Boolean(a.meta?.archived)) - Number(Boolean(b.meta?.archived)));
}
// ── Archived conversations and names shared by more than one ──────────────────────────────────
// gateway/conversation-presence.ts: the chat system archived or deleted the conversation itself.
export const CLOSED_IN_CHAT_SYSTEM = "conversation_archived";
export const closedInChatSystem = (meta) => Boolean(meta?.archived && meta.archivedReason === CLOSED_IN_CHAT_SYSTEM);
// What the editor says about an archived conversation: why, and what brings it back.
export function archivedNote(meta) {
    if (!meta?.archived)
        return "";
    return closedInChatSystem(meta)
        ? "Archived or deleted in its chat system — unarchive it there to resume configuration updates"
        : "Archived — re-invite the bot to resume configuration updates";
}
// Public or private, in words, from the stored conversation type ("" when it says neither).
export function conversationKindLabel(type) {
    return type === "group" ? "private" : type === "channel" ? "public" : type === "mpim" ? "group DM" : "";
}
// The names (as `nameOf` shows them) that more than one channel carries: an archived channel
// replaced by a new one of the same name, or same-named channels on two chat systems.
export function sharedChannelNames(channels, nameOf) {
    const seen = new Set(), shared = new Set();
    for (const row of channels) {
        const name = nameOf(row).toLowerCase();
        (seen.has(name) ? shared : seen).add(name);
    }
    return shared;
}
// The list's second line for a channel: its state and, when its name is not unique, what tells
// it apart (public or private, and its id).
export function channelSubLabel(row, stateText, nameShared) {
    if (!nameShared)
        return stateText;
    return [stateText, conversationKindLabel(row.type), row.channelId].filter(Boolean).join(" · ");
}
export function dmsShown(dms, query, matches) {
    return dms
        .filter(matches)
        .filter(d => !query || has(d.userName, query) || has(d.dmUserId, query) || has(d.slug, query))
        .sort((a, b) => byName(a.userName || a.slug || "", b.userName || b.slug || ""));
}
export const AGENT_DESCRIPTION = "directory.description", AGENT_EXAMPLES = "directory.examples", AGENT_HIDDEN = "directory.hidden";
// Example tasks as the editor's textarea holds them: one per line, blank lines dropped.
export const exampleLines = (text) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
// The profile the layer's three views show, or null when it sent none of them (an older gateway,
// a failed read, or a conversation that is no directory entry).
export function agentProfileOf(views) {
    const description = views.get(AGENT_DESCRIPTION), examples = views.get(AGENT_EXAMPLES), hidden = views.get(AGENT_HIDDEN);
    if (!description || !examples || !hidden)
        return null;
    return {
        description: typeof description.value === "string" ? description.value : "",
        examples: typeof examples.value === "string" ? exampleLines(examples.value) : [],
        hidden: hidden.value === true,
    };
}
