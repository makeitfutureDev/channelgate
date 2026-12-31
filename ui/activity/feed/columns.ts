// The feed table's columns: the viewer's own order, hidden columns and pixel widths, one layout for
// computers and one for phones and tablets (a touch screen without its own starts from the
// computer's order and hidden columns, at the default widths). The ids, the hideable ones, the
// width bounds and the comment length come from the server (boot.feed.columns, the same constants
// its validators use); labels and default tracks are the page's.
//
// On a computer a header is dragged to move it and its edge dragged to resize it (double-click the
// edge to reset; the edge is also a focusable separator: ←/→, Shift for larger steps, Home resets).
// On a touch screen dragging fights scrolling, so the Columns dialog moves and hides them there.
import type { ActivityBoot } from "../../contracts/boot.ts";
import type { FeedColumnDevice, FeedColumnLayout, FeedSnapshot } from "../../contracts/feed.ts";
import { h } from "../../kit/dom.ts";
import { versionOf } from "./groups.ts";

export type ColumnMeta = ActivityBoot["feed"]["columns"];

export const COLUMN_LABELS: Readonly<Record<string, string>> = Object.freeze({
  conversation: "Conversation", message: "Last message", comment: "Comment", channel: "Channel", status: "Status", last: "Last", actions: "Actions",
});
// The default track of each column when the viewer has not resized it.
export const COLUMN_TEMPLATES: Readonly<Record<string, string>> = Object.freeze({
  conversation: "minmax(0,1.6fr)", message: "minmax(var(--col-message-min),1.3fr)", comment: "minmax(var(--col-comment-min),1fr)", channel: "var(--col-channel)",
  status: "124px", last: "44px", actions: "var(--col-actions)",
});
// The narrowest each default track can get: a row is never narrower than their sum, so the table
// scrolls instead of letting cells spill out.
export const COLUMN_FLOORS: Readonly<Record<string, string>> = Object.freeze({
  conversation: "0px", message: "var(--col-message-min)", comment: "var(--col-comment-min)", channel: "var(--col-channel-min)",
  status: "124px", last: "44px", actions: "var(--col-actions)",
});
const labelOf = (id: string) => COLUMN_LABELS[id] ?? id;

// Phones and tablets keep a layout of their own.
export function columnDevice(): FeedColumnDevice {
  return globalThis.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true ? "touch" : "desktop";
}

export interface Layout { order: string[]; widths: Record<string, number>; hidden: Set<string> }

export const defaultLayout = (meta: ColumnMeta): Layout => ({ order: [...meta.ids], widths: {}, hidden: new Set() });

export function validColumnOrder(value: unknown, meta: ColumnMeta): value is string[] {
  return Array.isArray(value) && value.length === meta.ids.length && new Set(value).size === value.length && value.every(id => meta.ids.includes(id));
}

export function clampWidth(meta: ColumnMeta, id: string, width: number): number {
  return Math.min(meta.max, Math.max(meta.min[id] ?? 0, Math.round(width)));
}

// Only widths the server would accept: a resizable column, a whole number within its bounds.
export function cleanWidths(value: unknown, meta: ColumnMeta): Record<string, number> {
  const widths: Record<string, number> = {};
  if (value && typeof value === "object") for (const id of Object.keys(meta.min)) {
    const width = (value as Record<string, unknown>)[id];
    if (Object.hasOwn(value, id) && Number.isSafeInteger(width) && clampWidth(meta, id, width as number) === width) widths[id] = width as number;
  }
  return widths;
}

export const cleanHidden = (value: unknown, meta: ColumnMeta) =>
  new Set(Array.isArray(value) ? value.filter((id): id is string => meta.hideable.includes(id)) : []);

export const toLayout = (value: FeedColumnLayout, meta: ColumnMeta, { widths = true } = {}): Layout =>
  ({ order: [...value.order], widths: widths ? cleanWidths(value.widths, meta) : {}, hidden: cleanHidden(value.hidden, meta) });

// What a POST /api/columns sends.
export const layoutBody = (layout: Layout, device: FeedColumnDevice) =>
  ({ device, order: [...layout.order], widths: { ...layout.widths }, hidden: [...layout.hidden] });

export interface AcceptedLayout { layout: Layout; version: number; source: FeedColumnDevice }

// The layout a snapshot carries for this device, or null when the one shown stays: the snapshot's
// is older than the one shown, or it is the computer's while this touch screen shows its own.
export function layoutFromSnapshot(data: FeedSnapshot, meta: ColumnMeta, device: FeedColumnDevice,
  current: { version: number; source: FeedColumnDevice | "" }): AcceptedLayout | null {
  if (!data?.columns) return null;
  const own = device === "touch" && Boolean(data.columnsTouch) && validColumnOrder(data.columnsTouch!.order, meta);
  const layout = own ? data.columnsTouch! : data.columns, source: FeedColumnDevice = own ? "touch" : "desktop";
  const version = versionOf(own ? data.columnsTouchVersion : data.columnsVersion);
  if (!validColumnOrder(layout.order, meta) || (source === current.source && version < current.version) || (current.source === "touch" && source !== "touch")) return null;
  // Widths sized for a computer would push a tablet's columns off screen.
  return { layout: toLayout(layout, meta, { widths: own || device === "desktop" }), version, source };
}

export const shownColumns = (layout: Layout) => layout.order.filter(id => !layout.hidden.has(id));

// The CSS custom properties both tables carry: the grid tracks, the row's floor and the gap count.
// With every flexible column at a fixed width, a trailing empty track takes up the slack so a group
// heading still spans the row.
export function tableVars(layout: Layout): Record<string, string> {
  const shown = shownColumns(layout);
  const tracks = shown.map(id => (Object.hasOwn(layout.widths, id) ? `${layout.widths[id]}px` : COLUMN_TEMPLATES[id] ?? "auto"));
  const template = tracks.some(track => /fr\b/.test(track)) ? tracks : [...tracks, "minmax(0,1fr)"];
  const floor = `calc(${shown.map(id => (Object.hasOwn(layout.widths, id) ? `${layout.widths[id]}px` : COLUMN_FLOORS[id] ?? "0px")).join(" + ")})`;
  return { "--cols": template.join(" "), "--tracks-min": floor, "--track-gaps": String(template.length - 1) };
}

// Paints a layout's tracks on every feed table at once (a resize in progress, before it is saved).
export function paintTables(root: Element, layout: Layout): void {
  const vars = tableVars(layout);
  for (const table of Array.from(root.querySelectorAll<HTMLElement>("table[data-feed-table]"))) {
    for (const [name, value] of Object.entries(vars)) table.style.setProperty(name, value);
  }
}

// A table's header: every column in the layout's order, hidden ones hidden, each draggable on a
// computer, and a resizable column's edge. Action: `column-resize-key` (keydown on an edge).
export function headerRow(layout: Layout, meta: ColumnMeta, device: FeedColumnDevice): HTMLElement {
  return h("thead", null, h("tr", null, layout.order.map(id => h("th", {
    attrs: { scope: "col", draggable: device === "desktop" ? "true" : "false", hidden: layout.hidden.has(id),
      title: device === "desktop" ? `Drag to move the ${labelOf(id)} column` : "Use Columns to move or hide columns" },
    dataset: { key: id, col: id },
  }, h("span", { class: "col-label" }, labelOf(id)),
  Object.hasOwn(meta.min, id) ? h("span", {
    class: "col-resize", attrs: { role: "separator", tabindex: 0, title: "Drag to resize · double-click to reset" },
    aria: { orientation: "vertical", label: `Resize the ${labelOf(id)} column` }, dataset: { action: "column-resize-key", event: "keydown" },
  }) : null))));
}

export interface ColumnsDialogProps {
  draft: Layout | null;
  meta: ColumnMeta;
  device: FeedColumnDevice;
  saving: boolean;
  error: string;
}

// The Columns dialog. Actions: `column-move` (data-column, data-direction -1 or 1), `column-show`
// (data-column), `columns-reset`, `columns-cancel`, `columns-save`.
export function columnsDialog({ draft, meta, device, saving, error }: ColumnsDialogProps): HTMLElement {
  const order = draft?.order ?? [];
  return h("dialog", { class: "order-dialog", attrs: { id: "columns-dialog" }, aria: { labelledby: "columns-title", describedby: "columns-description" } },
    h("h2", { attrs: { id: "columns-title" } }, "Arrange columns"),
    h("p", { attrs: { id: "columns-description" } }, "Move columns up or down, or hide the ones you don’t need. On a computer you can also drag a column header to move it and drag its edge to resize it."),
    h("p", { class: "columns-device", attrs: { id: "columns-device" } }, device === "touch"
      ? "This layout is for phones and tablets. Your computer keeps its own." : "This layout is for computers. Phones and tablets keep their own."),
    h("ol", { class: "order-list", attrs: { id: "columns-list" } }, order.map((id, index) => {
      // Optional columns get a Show switch; the conversation and its actions always stay.
      const visible = !draft!.hidden.has(id);
      return h("li", { dataset: { key: id, hidden: visible ? "" : "1" } },
        h("span", { class: "order-label" }, labelOf(id)),
        h("div", { class: "order-moves" }, ([-1, 1] as const).map(direction => h("button", {
          class: "order-move", attrs: { type: "button", disabled: saving || (direction < 0 ? index === 0 : index === order.length - 1) },
          dataset: { action: "column-move", column: id, direction }, aria: { label: `Move ${labelOf(id)} ${direction < 0 ? "left" : "right"}` },
        }, direction < 0 ? "↑" : "↓"))),
        meta.hideable.includes(id) ? h("button", {
          class: "order-show", attrs: { type: "button", disabled: saving }, dataset: { action: "column-show", column: id },
          aria: { pressed: visible, label: `${visible ? "Hide" : "Show"} the ${labelOf(id)} column` },
        }, visible ? "Shown" : "Hidden") : null);
    })),
    h("button", { attrs: { id: "columns-reset", type: "button", disabled: saving }, dataset: { action: "columns-reset" } }, "Reset order and widths"),
    h("p", { class: "order-error", attrs: { id: "columns-error", role: "alert" } }, error),
    h("div", { class: "order-footer" },
      h("button", { attrs: { id: "columns-cancel", type: "button", disabled: saving }, dataset: { action: "columns-cancel" } }, "Cancel"),
      h("button", { class: "order-save", attrs: { id: "columns-save", type: "button", disabled: saving }, dataset: { action: "columns-save" } }, saving ? "Saving…" : "Save columns")));
}

// Moves column `id` before (or after) `target`; null when nothing would change.
export function movedOrder(order: readonly string[], id: string, target: string, after: boolean): string[] | null {
  if (id === target || !order.includes(id) || !order.includes(target)) return null;
  const next = order.filter(item => item !== id);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, id);
  return next.join() === order.join() ? null : next;
}

export interface ColumnGestures {
  device(): FeedColumnDevice;
  ended(): boolean;
  // Whether the viewer set the column's width (only such a column can be reset).
  hasWidth(id: string): boolean;
  // A resize in progress (undefined resets the column); painted at once, saved by `settle`.
  resize(id: string, width: number | undefined): void;
  // A drag dropped `id` beside `target`.
  move(id: string, target: string, after: boolean): void;
  // The gesture ended; save what it changed.
  settle(changed: boolean): void;
  busy(state: "resizing" | "dragging" | null): void;
}

// The header gestures, as listeners on the feed's root (dragging and resizing are not among the
// kit's delegated events). Returns the function that removes them.
export function installColumnGestures(root: Element, gestures: ColumnGestures): () => void {
  let resizing: { id: string; handle: HTMLElement; th: HTMLElement; startX: number; start: number; moved: boolean } | null = null;
  let dragging: string | null = null;
  const thOf = (target: EventTarget | null) => (target as Element | null)?.closest?.<HTMLElement>("th[data-col]") ?? null;
  const handleOf = (target: EventTarget | null) => (target as Element | null)?.closest?.<HTMLElement>(".col-resize") ?? null;
  const clearDrop = () => {
    for (const th of Array.from(root.querySelectorAll<HTMLElement>("th[data-drop],th[data-dragging]"))) { delete th.dataset.drop; delete th.dataset.dragging; }
  };

  const listeners: [string, (event: any) => void][] = [
    ["pointerdown", (event: PointerEvent) => {
      const handle = handleOf(event.target), th = handle && thOf(handle);
      if (!handle || !th || gestures.ended() || event.button > 0) return;
      event.preventDefault();
      handle.setPointerCapture?.(event.pointerId);
      handle.dataset.active = "";
      th.draggable = false; // A resize must never become a column drag.
      document.documentElement.classList.add("col-resizing");
      resizing = { id: th.dataset.col!, handle, th, startX: event.clientX, start: th.getBoundingClientRect().width, moved: false };
      gestures.busy("resizing");
    }],
    ["pointermove", (event: PointerEvent) => {
      if (!resizing) return;
      if (Math.abs(event.clientX - resizing.startX) < 2 && !resizing.moved) return;
      resizing.moved = true;
      gestures.resize(resizing.id, resizing.start + event.clientX - resizing.startX);
    }],
    ...(["pointerup", "pointercancel", "lostpointercapture"].map(type => [type, () => {
      if (!resizing) return;
      const { handle, th, moved } = resizing;
      delete handle.dataset.active;
      th.draggable = gestures.device() === "desktop";
      document.documentElement.classList.remove("col-resizing");
      resizing = null;
      gestures.busy(null);
      gestures.settle(moved);
    }] as [string, () => void])),
    ["dblclick", (event: MouseEvent) => {
      const th = handleOf(event.target) && thOf(event.target);
      if (!th || gestures.ended() || !gestures.hasWidth(th.dataset.col!)) return;
      gestures.resize(th.dataset.col!, undefined);
      gestures.settle(true);
    }],
    ["dragstart", (event: DragEvent) => {
      const th = thOf(event.target);
      if (!th || resizing || gestures.ended() || gestures.device() !== "desktop") { if (th) event.preventDefault(); return; }
      dragging = th.dataset.col!;
      th.dataset.dragging = "";
      event.dataTransfer?.setData("text/plain", dragging);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      gestures.busy("dragging");
    }],
    ["dragover", (event: DragEvent) => {
      const th = thOf(event.target);
      if (!dragging || !th) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      for (const other of Array.from(root.querySelectorAll<HTMLElement>("th[data-drop]"))) if (other !== th) delete other.dataset.drop;
      const box = th.getBoundingClientRect();
      th.dataset.drop = th.dataset.col === dragging ? "" : event.clientX > box.left + box.width / 2 ? "after" : "before";
    }],
    ["dragleave", (event: DragEvent) => {
      const th = thOf(event.target);
      if (th && !th.contains(event.relatedTarget as Node | null)) delete th.dataset.drop;
    }],
    ["drop", (event: DragEvent) => {
      const th = thOf(event.target);
      if (!dragging || !th) return;
      event.preventDefault();
      const id = dragging, after = th.dataset.drop === "after";
      clearDrop();
      dragging = null;
      gestures.busy(null);
      gestures.move(id, th.dataset.col!, after);
    }],
    ["dragend", () => {
      clearDrop();
      if (dragging) { dragging = null; gestures.busy(null); }
    }],
  ];
  for (const [type, listener] of listeners) root.addEventListener(type, listener);
  return () => { for (const [type, listener] of listeners) root.removeEventListener(type, listener); };
}

// A keyboard step on a column's edge: the new width, undefined to reset, or null for another key.
export function keyedWidth(key: string, shift: boolean, current: number, meta: ColumnMeta, id: string): number | undefined | null {
  if (key === "Home") return undefined;
  if (key !== "ArrowLeft" && key !== "ArrowRight") return null;
  return clampWidth(meta, id, current + (key === "ArrowRight" ? 1 : -1) * (shift ? 64 : 16));
}
