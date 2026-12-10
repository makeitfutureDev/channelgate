// Generated from ui/activity/settings/conversation-picker.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { attentionBadge, conversationAttention } from "../../views/settings-attention.js";
export const PICKER_ID = "channels-conversation";
export const PICKER_SEARCH_ID = "channels-picker-search";
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
/** What needs attention in one conversation, in words ("" when nothing does). */
export function attentionWords(attention, channelId) {
    const counts = conversationAttention(attention, channelId);
    return [
        counts.connections ? `${plural(counts.connections, "connection needs", "connections need")} reconnecting` : "",
        counts.skills ? `${plural(counts.skills, "skill request", "skill requests")} waiting` : "",
    ].filter(Boolean).join(" · ");
}
const needs = (attention, channelId) => {
    const counts = conversationAttention(attention, channelId);
    return counts.connections + counts.skills;
};
/** A conversation's neutral mark. */
export function conversationMark(platforms, channel, size = "") {
    const index = channel ? platforms.findIndex(platform => platform.id === channel.platform) : -1;
    return h("span", { class: ["conversation-mark", `tone-${index < 0 ? "none" : index % 4}`, size], aria: { hidden: true } }, !channel ? "…" : channel.personal ? "@" : "#");
}
// The chat system's label, unless the name already ends with it.
function platformLine(channel, fallback) {
    const label = channel.platformLabel || "";
    if (!label || channel.name.endsWith(label))
        return fallback;
    return fallback ? `${label} · ${fallback}` : label;
}
export function conversationPicker(state, env, locked) {
    const list = state.list ?? [];
    const current = list.find(channel => channel.channelId === state.channelId) ?? null;
    const open = state.pickerOpen && !locked && Boolean(state.list);
    const count = state.channelId ? needs(state.attention, state.channelId) : 0;
    const subOf = (channel) => attentionWords(state.attention, channel.channelId)
        || platformLine(channel, channel.personal ? "Your direct messages" : "Channel");
    const button = h("button", {
        class: "conversation-picker-button", attrs: { id: PICKER_ID, type: "button", disabled: locked || !state.list },
        aria: { haspopup: "listbox", expanded: open, label: current ? `Conversation: ${current.name}. Change conversation` : "Choose a conversation" },
        dataset: { action: "channel-picker-toggle" },
    }, conversationMark(env.platforms, current), h("span", { class: "conversation-picker-text" }, h("span", { class: "conversation-picker-name" }, current?.name ?? (state.list ? "Choose a conversation" : "Loading…")), h("span", { class: "conversation-picker-meta" }, current ? platformLine(current, current.personal ? "Your direct messages" : "Channel") : `${list.length} ${list.length === 1 ? "conversation" : "conversations"}`)), attentionBadge(count), h("span", { class: "conversation-picker-chevron", aria: { hidden: true } }, "▾"));
    if (!open)
        return h("div", { class: "conversation-picker" }, button);
    const terms = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = list.filter(channel => terms.every(term => `${channel.name} ${channel.platformLabel}`.toLowerCase().includes(term)));
    const urgent = shown.filter(channel => needs(state.attention, channel.channelId) > 0);
    const calm = shown.filter(channel => needs(state.attention, channel.channelId) === 0);
    const row = (channel) => {
        const selected = channel.channelId === state.channelId;
        return h("a", {
            class: ["conversation-option", selected ? "selected" : ""], attrs: { href: env.href(channel.channelId, env.sectionFor(channel, state.section)), role: "option" },
            aria: { selected }, dataset: { action: "channel-choose", channel: channel.channelId, key: channel.channelId },
        }, conversationMark(env.platforms, channel), h("span", { class: "conversation-picker-text" }, h("span", { class: "conversation-picker-name" }, channel.name), h("span", { class: ["conversation-picker-meta", needs(state.attention, channel.channelId) ? "urgent" : ""] }, subOf(channel))), attentionBadge(needs(state.attention, channel.channelId)));
    };
    const group = (id, label, items) => (items.length
        ? h("div", { class: "conversation-group", attrs: { role: "group" }, aria: { label }, dataset: { key: `group:${id}` } }, h("p", { class: "conversation-group-heading" }, label), items.map(row))
        : null);
    return h("div", { class: "conversation-picker open" }, button, h("div", { class: "conversation-picker-backdrop", dataset: { action: "channel-picker-close" } }), h("div", { class: "conversation-picker-list", attrs: { id: "channels-conversation-list", role: "listbox" }, aria: { label: "Your conversations" } }, h("input", {
        class: "settings-input conversation-picker-search",
        attrs: { id: PICKER_SEARCH_ID, type: "search", placeholder: "Search conversations…", maxlength: 80, value: state.query, autocomplete: "off" },
        aria: { label: "Search your conversations" }, dataset: { action: "channels-search" },
    }), !list.length ? h("p", { class: "conversation-picker-empty" }, "There is no conversation to set up yet. Message the agent in a channel or directly, and it appears here.") : null, list.length && !shown.length ? h("p", { class: "conversation-picker-empty" }, "No conversation matches your search.") : null, group("attention", "Needs attention", urgent), group("own", "Your direct messages", calm.filter(channel => channel.personal)), group("shared", "Channels and group conversations", calm.filter(channel => !channel.personal))));
}
