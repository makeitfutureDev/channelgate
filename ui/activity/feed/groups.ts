// How the feed groups its rows: by status (in the viewer's saved group order) or by conversation (a
// card per conversation, the most recently active first), each group labelled on its first row;
// Completed can also show no groups. Plus the Group by control and the group order dialog. The
// grouping and the order are the viewer's own, saved to their account (POST /api/group-by and
// /api/group-order); a version number keeps an older snapshot from undoing a newer save.
import type { FeedRow } from "../../contracts/feed.ts";
import { h } from "../../kit/dom.ts";
import { type FeedFilter, isPinned, STATUS_LABELS } from "./filters.ts";

export type Grouping = "status" | "channel" | "none";
// What the server saves; Completed's "none" stays in the page.
export const SAVED_GROUPINGS: readonly Grouping[] = ["status", "channel"];
export const isSavedGrouping = (value: unknown): value is Grouping => SAVED_GROUPINGS.includes(value as Grouping);
export const isGrouping = (value: unknown): value is Grouping => value === "none" || isSavedGrouping(value);

// A preference's version: a newer save (a higher version) wins over an older snapshot.
export const versionOf = (value: unknown) => (Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0);

// The status groups' order: every default status exactly once.
export function validOrder(value: unknown, defaults: readonly string[]): value is string[] {
  return Array.isArray(value) && value.length === defaults.length && new Set(value).size === value.length
    && value.every(status => defaults.includes(status));
}

export interface Placed {
  row: FeedRow;
  // The group's label ("Waiting · 2", "#launch · 3") on the first row of a group.
  heading: string | null;
  // A conversation card's colour (0 to 7), and whether this row closes the card.
  hue: number | null;
  last: boolean;
}

export interface Arranged {
  grouping: Grouping;
  pinned: Placed[];
  ordinary: Placed[];
}

const channelName = (row: FeedRow) => String(row.channelName || "Conversation");
const channelHue = (id: string) => {
  let hash = 0;
  for (const char of String(id)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 8;
};
const newest = (a: FeedRow, b: FeedRow) => (Number(b.lastMessageMs) || 0) - (Number(a.lastMessageMs) || 0);

// Orders and labels the rows a filter shows (`rows` already filtered): pinned rows first in their
// own section, then the others; within each, conversation cards by their newest row, status
// groups in the saved order (Later, then Done, last), and the newest rows first (Completed: the
// most recently completed).
export function arrange(rows: readonly FeedRow[], { filter, grouping, order }: { filter: FeedFilter; grouping: Grouping; order: readonly string[] }): Arranged {
  const rank = (status: string) => (status === "done" ? order.length + 1 : status === "later" ? order.length : order.indexOf(status));
  const latest = filter === "done" ? (a: FeedRow, b: FeedRow) => (Number(b.completedMs) || 0) - (Number(a.completedMs) || 0) || newest(a, b) : newest;
  const byChannel = grouping === "channel";
  // Cards rank by their newest row, per section, so ordinary rows never reorder pinned cards.
  const channelActivity = (section: readonly FeedRow[]) => {
    const activity = new Map<string, number>();
    for (const row of section) activity.set(row.channelId, Math.max(activity.get(row.channelId) || 0, Number(row.lastMessageMs) || 0));
    return (a: FeedRow, b: FeedRow) => (activity.get(b.channelId)! - activity.get(a.channelId)!)
      || channelName(a).localeCompare(channelName(b)) || a.channelId.localeCompare(b.channelId);
  };
  const pinned = rows.filter(row => isPinned(row, filter));
  const ordinary = rows.filter(row => !isPinned(row, filter));
  const pinnedCards = channelActivity(pinned), ordinaryCards = channelActivity(ordinary);
  ordinary.sort((a, b) => (byChannel ? ordinaryCards(a, b) : 0) || rank(a.status) - rank(b.status) || latest(a, b));
  // Own pins lead the rows a pinned conversation brings along, within each card.
  pinned.sort((a, b) => (byChannel ? pinnedCards(a, b) : 0) || Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    || (byChannel ? rank(a.status) - rank(b.status) : 0) || latest(a, b));
  const keyOf = (row: FeedRow) => (byChannel ? row.channelId : row.status);
  const place = (section: FeedRow[], grouped: boolean): Placed[] => {
    const sizes = new Map<string, number>();
    for (const row of section) sizes.set(keyOf(row), (sizes.get(keyOf(row)) || 0) + 1);
    // A steady hue per conversation, nudged when it would match the card right above it.
    const hues = new Map<string, number>();
    let previous = -1;
    if (byChannel) for (const row of section) {
      if (hues.has(row.channelId)) continue;
      let hue = channelHue(row.channelId);
      if (hue === previous) hue = (hue + 1) % 8;
      hues.set(row.channelId, hue);
      previous = hue;
    }
    return section.map((row, index) => {
      const first = index === 0 || keyOf(section[index - 1]) !== keyOf(row);
      const last = index === section.length - 1 || keyOf(section[index + 1]) !== keyOf(row);
      const heading = grouped && grouping !== "none" && first
        ? `${byChannel ? channelName(row) : STATUS_LABELS[row.status] ?? row.status} · ${sizes.get(keyOf(row))}` : null;
      return { row, heading, hue: grouped && byChannel ? hues.get(row.channelId)! : null, last: grouped && byChannel && last };
    });
  };
  // Pinned rows are grouped only as conversation cards; by status they stay one list.
  return { grouping, pinned: place(pinned, byChannel), ordinary: place(ordinary, true) };
}

// The Group by control. Completed also offers None, kept in the page only. Action: `group-by`.
export function groupBySelect({ grouping, completed, disabled }: { grouping: Grouping; completed: boolean; disabled: boolean }): HTMLElement {
  return h("div", { class: "grouping" },
    h("label", { attrs: { for: "group-by" } }, "Group by"),
    h("select", { attrs: { id: "group-by", disabled }, dataset: { action: "group-by" } },
      h("option", { attrs: { id: "group-none", value: "none", hidden: !completed, disabled: !completed, selected: grouping === "none" } }, "None"),
      h("option", { attrs: { value: "channel", selected: grouping === "channel" } }, "Channel"),
      h("option", { attrs: { value: "status", selected: grouping === "status" } }, "Status")));
}

export interface OrderDialogProps {
  // The order being arranged (empty while the dialog is closed).
  draft: readonly string[];
  saving: boolean;
  error: string;
}

// The group order dialog. Actions: `order-move` (data-status, data-direction -1 or 1),
// `order-reset`, `order-cancel`, `order-save`.
export function orderDialog({ draft, saving, error }: OrderDialogProps): HTMLElement {
  const label = (status: string) => STATUS_LABELS[status] ?? status;
  return h("dialog", { class: "order-dialog", attrs: { id: "order-dialog" }, aria: { labelledby: "order-title", describedby: "order-description" } },
    h("h2", { attrs: { id: "order-title" } }, "Arrange status groups"),
    h("p", { attrs: { id: "order-description" } }, "Move groups up or down. Newest conversations appear first within each group. Your order is saved to your account."),
    h("ol", { class: "order-list", attrs: { id: "order-list" } }, draft.map((status, index) => h("li", { dataset: { key: status } },
      h("span", { class: "order-label" }, label(status)),
      h("div", { class: "order-moves" }, ([-1, 1] as const).map(direction => h("button", {
        class: "order-move", attrs: { type: "button", disabled: saving || (direction < 0 ? index === 0 : index === draft.length - 1) },
        dataset: { action: "order-move", status, direction }, aria: { label: `Move ${label(status)} ${direction < 0 ? "up" : "down"}` },
      }, direction < 0 ? "↑" : "↓")))))),
    h("button", { attrs: { id: "order-reset", type: "button", disabled: saving }, dataset: { action: "order-reset" } }, "Reset to default"),
    h("p", { class: "order-error", attrs: { id: "order-error", role: "alert" } }, error),
    h("div", { class: "order-footer" },
      h("button", { attrs: { id: "order-cancel", type: "button", disabled: saving }, dataset: { action: "order-cancel" } }, "Cancel"),
      h("button", { class: "order-save", attrs: { id: "order-save", type: "button", disabled: saving }, dataset: { action: "order-save" } }, saving ? "Saving…" : "Save order")));
}
