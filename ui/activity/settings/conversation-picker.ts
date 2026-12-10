// Activity → Settings, channel scope: the conversation selector under the scope switch. A button
// shows the conversation picked (its mark, name, chat system and red count); it opens a list of
// the person's conversations, searchable, with the ones that need attention first, then their own
// direct messages, then channels and group conversations. Picking one keeps the section shown
// when that conversation has it.
//
// A conversation's mark is neutral: "@" for direct messages, "#" for the rest, toned by the chat
// system's position among the person's chat systems (the page never names a chat system; its
// label is the server's). The list closes on a pick, on a click outside it and on Escape (the
// page's own key listener).
import type { ActivityPlatformFacts } from "../../contracts/boot.ts";
import type { ChannelSummary } from "../../contracts/channels.ts";
import { type Child, h } from "../../kit/dom.ts";
import { attentionBadge, conversationAttention, type SettingsAttention } from "../../views/settings-attention.ts";
import type { SectionId } from "./nav.ts";

export const PICKER_ID = "channels-conversation";
export const PICKER_SEARCH_ID = "channels-picker-search";

export interface PickerState {
  list: ChannelSummary[] | null;
  channelId: string;
  query: string;
  pickerOpen: boolean;
  section: SectionId;
  attention: SettingsAttention;
}

export interface PickerEnv {
  platforms: readonly ActivityPlatformFacts[];
  href(channelId: string, section: SectionId): string;
  // The section a conversation opens on when it is picked from `section`.
  sectionFor(channel: ChannelSummary, section: SectionId): SectionId;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What needs attention in one conversation, in words ("" when nothing does). */
export function attentionWords(attention: SettingsAttention, channelId: string): string {
  const counts = conversationAttention(attention, channelId);
  return [
    counts.connections ? `${plural(counts.connections, "connection needs", "connections need")} reconnecting` : "",
    counts.skills ? `${plural(counts.skills, "skill request", "skill requests")} waiting` : "",
  ].filter(Boolean).join(" · ");
}
const needs = (attention: SettingsAttention, channelId: string) => {
  const counts = conversationAttention(attention, channelId);
  return counts.connections + counts.skills;
};

/** A conversation's neutral mark. */
export function conversationMark(platforms: readonly ActivityPlatformFacts[], channel: Pick<ChannelSummary, "personal" | "platform"> | null, size = ""): HTMLElement {
  const index = channel ? platforms.findIndex(platform => platform.id === channel.platform) : -1;
  return h("span", { class: ["conversation-mark", `tone-${index < 0 ? "none" : index % 4}`, size], aria: { hidden: true } }, !channel ? "…" : channel.personal ? "@" : "#");
}

// The chat system's label, unless the name already ends with it.
function platformLine(channel: ChannelSummary, fallback: string): string {
  const label = channel.platformLabel || "";
  if (!label || channel.name.endsWith(label)) return fallback;
  return fallback ? `${label} · ${fallback}` : label;
}

export function conversationPicker(state: PickerState, env: PickerEnv, locked: boolean): Child {
  const list = state.list ?? [];
  const current = list.find(channel => channel.channelId === state.channelId) ?? null;
  const open = state.pickerOpen && !locked && Boolean(state.list);
  const count = state.channelId ? needs(state.attention, state.channelId) : 0;
  const subOf = (channel: ChannelSummary) => attentionWords(state.attention, channel.channelId)
    || platformLine(channel, channel.personal ? "Your direct messages" : "Channel");
  const button = h("button", {
    class: "conversation-picker-button", attrs: { id: PICKER_ID, type: "button", disabled: locked || !state.list },
    aria: { haspopup: "listbox", expanded: open, label: current ? `Conversation: ${current.name}. Change conversation` : "Choose a conversation" },
    dataset: { action: "channel-picker-toggle" },
  },
  conversationMark(env.platforms, current),
  h("span", { class: "conversation-picker-text" },
    h("span", { class: "conversation-picker-name" }, current?.name ?? (state.list ? "Choose a conversation" : "Loading…")),
    h("span", { class: "conversation-picker-meta" }, current ? platformLine(current, current.personal ? "Your direct messages" : "Channel") : `${list.length} ${list.length === 1 ? "conversation" : "conversations"}`)),
  attentionBadge(count),
  h("span", { class: "conversation-picker-chevron", aria: { hidden: true } }, "▾"));
  if (!open) return h("div", { class: "conversation-picker" }, button);

  const terms = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = list.filter(channel => terms.every(term => `${channel.name} ${channel.platformLabel}`.toLowerCase().includes(term)));
  const urgent = shown.filter(channel => needs(state.attention, channel.channelId) > 0);
  const calm = shown.filter(channel => needs(state.attention, channel.channelId) === 0);
  const row = (channel: ChannelSummary) => {
    const selected = channel.channelId === state.channelId;
    return h("a", {
      class: ["conversation-option", selected ? "selected" : ""], attrs: { href: env.href(channel.channelId, env.sectionFor(channel, state.section)), role: "option" },
      aria: { selected }, dataset: { action: "channel-choose", channel: channel.channelId, key: channel.channelId },
    },
    conversationMark(env.platforms, channel),
    h("span", { class: "conversation-picker-text" },
      h("span", { class: "conversation-picker-name" }, channel.name),
      h("span", { class: ["conversation-picker-meta", needs(state.attention, channel.channelId) ? "urgent" : ""] }, subOf(channel))),
    attentionBadge(needs(state.attention, channel.channelId)));
  };
  const group = (id: string, label: string, items: ChannelSummary[]) => (items.length
    ? h("div", { class: "conversation-group", attrs: { role: "group" }, aria: { label }, dataset: { key: `group:${id}` } },
      h("p", { class: "conversation-group-heading" }, label), items.map(row))
    : null);
  return h("div", { class: "conversation-picker open" },
    button,
    h("div", { class: "conversation-picker-backdrop", dataset: { action: "channel-picker-close" } }),
    h("div", { class: "conversation-picker-list", attrs: { id: "channels-conversation-list", role: "listbox" }, aria: { label: "Your conversations" } },
      h("input", {
        class: "settings-input conversation-picker-search",
        attrs: { id: PICKER_SEARCH_ID, type: "search", placeholder: "Search conversations…", maxlength: 80, value: state.query, autocomplete: "off" },
        aria: { label: "Search your conversations" }, dataset: { action: "channels-search" },
      }),
      !list.length ? h("p", { class: "conversation-picker-empty" }, "There is no conversation to set up yet. Message the agent in a channel or directly, and it appears here.") : null,
      list.length && !shown.length ? h("p", { class: "conversation-picker-empty" }, "No conversation matches your search.") : null,
      group("attention", "Needs attention", urgent),
      group("own", "Your direct messages", calm.filter(channel => channel.personal)),
      group("shared", "Channels and group conversations", calm.filter(channel => !channel.personal))));
}
