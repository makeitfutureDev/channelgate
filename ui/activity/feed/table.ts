// The Activity feed's table: the filter bar, the Pinned section, the conversations, the empty state
// and the footer, with the group order and Columns dialogs. It reads the feed (GET /api/threads, or
// a snapshot handed to accept() by the live stream), filters, searches, groups and lays it out, and
// saves the viewer's own grouping, group order and column layout to their account. The constants
// come from the server (boot.feed); nothing here names a chat system: a row says what its chat
// system offers (./rows.ts).
//
//   const feed = mountFeedTable(root, { api, feed: boot.feed, parts, onEnded });
//   feed.accept(snapshot); feed.refresh(); feed.end(message); feed.unmount();
//
// The feed's action modules (pins, comments, completion, paging) and the live stream build on it
// as `parts` (FeedPart): `slots` (content they add to a row, a heading, the Pinned section and the
// footer), `actions` (the `data-action` names they handle, with this table's controller),
// `adjustRow` (a pending change shown over every snapshot until it is saved) and `attach` (what
// they install on the feed's root once it is mounted).
import type { ActivityBoot } from "../../contracts/boot.ts";
import type { FeedColumnDevice, FeedColumnsAnswer, FeedGroupByAnswer, FeedGroupOrderAnswer, FeedPinnedChannel, FeedRow, FeedSnapshot } from "../../contracts/feed.ts";
import { type ActionEvent, delegate } from "../../kit/actions.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { plural } from "../../kit/format.ts";
import { patch } from "../../kit/patch.ts";
import { SESSION_ENDED } from "../chrome.ts";
import {
  type AcceptedLayout, clampWidth, columnDevice, columnsDialog, defaultLayout, headerRow, installColumnGestures, keyedWidth, type Layout,
  layoutBody, layoutFromSnapshot, movedOrder, paintTables, tableVars, toLayout, validColumnOrder,
} from "./columns.ts";
import { countRows, cutText, emptyText, type FeedFilter, filterBar, isFilter, matches, summaryText, withFound } from "./filters.ts";
import { arrange, type Arranged, type Grouping, groupBySelect, isGrouping, isSavedGrouping, orderDialog, validOrder, versionOf } from "./groups.ts";
import { agoText, browserHref, elapsedText, readSnapshot, type RowSlots, rowKey, rowView } from "./rows.ts";

export interface FeedState {
  rows: FeedRow[];
  serverCounts: Record<string, number> | null;
  more: Record<string, boolean>;
  // Per feed group, the threads past the server's bound: counted, not loaded (the cut line).
  beyond: Record<string, number>;
  // The server search's matches (GET /api/threads/search) for `foundQuery`: shown with the loaded
  // rows while the search box still holds that query.
  found: FeedRow[];
  foundQuery: string;
  pinnedChannels: FeedPinnedChannel[];
  loaded: boolean;
  unavailable: boolean;
  lastUpdated: number;
  filter: FeedFilter;
  query: string;
  // Words of the ended session; "" while it runs.
  ended: string;
  // Why the feed could not refresh, and what the last action said.
  message: string;
  actionMessage: string;
  groupBy: Grouping;
  groupByVersion: number;
  completedGroupBy: Grouping;
  savingGrouping: boolean;
  groupOrder: string[];
  groupOrderVersion: number;
  orderDraft: string[];
  // The order the open dialog's draft was copied from: while the draft still equals it, the person
  // has not moved anything, and a newer saved order replaces both.
  orderBase: string[];
  savingOrder: boolean;
  orderError: string;
  layout: Layout;
  layoutVersion: number;
  layoutSource: FeedColumnDevice | "";
  columnsDraft: Layout | null;
  // The layout the open Columns dialog's draft was copied from (the Group order rule: an untouched
  // draft follows a newer saved layout, a changed one is the person's).
  columnsBase: Layout | null;
  savingColumns: boolean;
  columnsError: string;
  expanded: Set<string>;
}

// What a slot or an action module sees and may do.
export interface FeedController {
  readonly api: Api;
  readonly root: Element;
  state(): Readonly<FeedState>;
  // The rows the current filter and search show, as arranged on screen.
  arranged(): Arranged;
  update(fields: Partial<FeedState> | ((state: FeedState) => Partial<FeedState>)): void;
  // Discard snapshots requested before a write (they would undo it).
  invalidate(): void;
  refresh(): Promise<void>;
  accept(snapshot: unknown): boolean;
  // Calls the API; a refusal that says the session is over ends the feed.
  call<T>(request: () => Promise<T>): Promise<T>;
  end(message?: string): void;
  isBusy(): boolean;
}

export interface FeedSlots extends RowSlots {
  pinned?: (feed: FeedController) => Child;
  belowTable?: (feed: FeedController) => Child;
  footer?: (feed: FeedController) => Child;
  dialogs?: (feed: FeedController) => Child;
}

export type FeedAction = (feed: FeedController, action: ActionEvent) => unknown;

// What an action module adds to the feed. `attach` runs once the feed is mounted (before its first
// render) and returns what removes its listeners.
export interface FeedPart {
  slots?: FeedSlots;
  actions?: Record<string, FeedAction>;
  adjustRow?: (row: FeedRow) => FeedRow;
  attach?: (feed: FeedController) => () => void;
}

const SLOT_NAMES = ["comment", "links", "controls", "channel", "heading", "pinned", "belowTable", "footer", "dialogs"] as const;
const isEmpty = (child: Child) => child === null || child === undefined || child === false || (Array.isArray(child) && child.length === 0);

// Several parts as one: a slot shows each part's content in turn (nothing when none has any), the
// actions are joined (a name two parts handle is an error), the row adjustments apply in order and
// `attach` attaches every part.
export function combineParts(parts: readonly FeedPart[]): Required<FeedPart> & { slots: FeedSlots } {
  const slots: Record<string, (...args: never[]) => Child> = {};
  for (const name of SLOT_NAMES) {
    const fills = parts.map(part => part.slots?.[name] as ((...args: never[]) => Child) | undefined).filter(fill => fill !== undefined);
    if (fills.length === 1) slots[name] = fills[0];
    else if (fills.length > 1) slots[name] = (...args: never[]) => {
      const out = fills.map(fill => fill(...args)).filter(child => !isEmpty(child));
      return out.length ? out : null;
    };
  }
  const actions: Record<string, FeedAction> = {};
  for (const part of parts) for (const [name, handler] of Object.entries(part.actions ?? {})) {
    if (Object.hasOwn(actions, name)) throw new TypeError(`Two parts of the feed handle ${JSON.stringify(name)}`);
    actions[name] = handler;
  }
  const adjusts = parts.map(part => part.adjustRow).filter(adjust => adjust !== undefined);
  return {
    slots: slots as FeedSlots,
    actions,
    adjustRow: row => adjusts.reduce((current, adjust) => adjust(current), row),
    attach(feed) {
      const detach = parts.map(part => part.attach?.(feed));
      return () => { for (const off of detach) off?.(); };
    },
  };
}

export interface FeedTableOptions {
  api: Api;
  feed: ActivityBoot["feed"];
  // The column layout's device; by default what the screen is.
  device?: FeedColumnDevice;
  slots?: FeedSlots;
  actions?: Record<string, FeedAction>;
  adjustRow?: (row: FeedRow) => FeedRow;
  // The action modules' parts, after `slots`, `actions` and `adjustRow` (./pins.ts, …).
  parts?: readonly FeedPart[];
  // The session ended (an API call was refused as unauthorized); by default the feed ends itself.
  onEnded?: () => void;
  // Fetch the feed on mount (default true).
  load?: boolean;
}

export interface FeedTable extends FeedController {
  unmount(): void;
}

const REFRESH_FAILED = "Activity couldn’t refresh. We’ll try again automatically.";
const UNAVAILABLE = "Some activity is temporarily unavailable. We’ll keep trying to refresh it.";
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
const sameOrder = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((status, index) => status === b[index]);
const sameLayout = (a: Layout, b: Layout) => sameOrder(a.order, b.order) && sameOrder([...a.hidden].sort(), [...b.hidden].sort())
  && sameOrder(Object.keys(a.widths).sort(), Object.keys(b.widths).sort()) && Object.keys(a.widths).every(id => a.widths[id] === b.widths[id]);
const copyLayout = (layout: Layout): Layout => ({ order: [...layout.order], widths: { ...layout.widths }, hidden: new Set(layout.hidden) });
const isCountRecord = (value: unknown): value is Record<string, number> => typeof value === "object" && value !== null && !Array.isArray(value)
  && Object.values(value).every(count => Number.isSafeInteger(count));
// How long the search box must rest before the server search runs.
const SEARCH_DELAY_MS = 300;

export function mountFeedTable(root: Element, options: FeedTableOptions): FeedTable {
  const { api, feed: facts } = options;
  const meta = facts.columns;
  const device = options.device ?? columnDevice();
  const combined = combineParts([{ slots: options.slots, actions: options.actions, adjustRow: options.adjustRow }, ...(options.parts ?? [])]);
  const slots = combined.slots;
  const defaults = [...facts.defaultGroupOrder];
  const threadPrefix = api.url("/open/"), channelPrefix = api.url("/open-channel/");
  const left = new AbortController();
  let state: FeedState = {
    rows: [], serverCounts: null, more: {}, beyond: {}, found: [], foundQuery: "", pinnedChannels: [], loaded: false, unavailable: false, lastUpdated: 0,
    filter: "active", query: "", ended: "", message: "", actionMessage: "",
    groupBy: isSavedGrouping(facts.defaultGrouping) ? facts.defaultGrouping : "channel", groupByVersion: -1, completedGroupBy: "none", savingGrouping: false,
    groupOrder: [...defaults], groupOrderVersion: -1, orderDraft: [], orderBase: [], savingOrder: false, orderError: "",
    layout: defaultLayout(meta), layoutVersion: -1, layoutSource: "", columnsDraft: null, columnsBase: null, savingColumns: false, columnsError: "",
    expanded: new Set(),
  };
  // A snapshot is applied only when no write happened since it was requested.
  let revision = 0, requestId = 0;
  // A column gesture, a save in flight or one waiting for the keys to stop owns the layout.
  let gesture: "resizing" | "dragging" | null = null, columnSaves = 0, columnSeq = 0;
  let columnTimer: ReturnType<typeof setTimeout> | null = null;
  let queued = false;
  let arrangedCache: Arranged | null = null;

  const grouping = (): Grouping => (state.filter === "done" ? state.completedGroupBy : state.groupBy);
  function arranged(): Arranged {
    if (!arrangedCache) {
      const searched = state.query.trim() !== "" && state.foundQuery === state.query.trim();
      const pool = searched ? withFound(state.rows, state.found) : state.rows;
      const shown = state.ended ? [] : pool.filter(row => matches(row, state.filter, state.query));
      arrangedCache = arrange(shown, { filter: state.filter, grouping: grouping(), order: state.groupOrder });
    }
    return arrangedCache;
  }
  function update(fields: Partial<FeedState> | ((current: FeedState) => Partial<FeedState>)): void {
    state = { ...state, ...(typeof fields === "function" ? fields(state) : fields) };
    arrangedCache = null;
    if (!queued) { queued = true; queueMicrotask(renderNow); }
  }

  const controller: FeedController = {
    api, root,
    state: () => state,
    arranged,
    update,
    invalidate: () => { revision++; },
    refresh,
    accept,
    call,
    end,
    isBusy: () => gesture !== null || columnSaves > 0 || columnTimer !== null,
  };

  // ---------------------------------------------------------------------------------------------
  // The view.

  function table(id: string, bodyId: string, rows: Arranged["pinned"], label: string | null, cards: boolean): HTMLElement {
    const now = Date.now();
    const ctx = { layout: state.layout, threadPrefix, channelPrefix, grouping: grouping(), expanded: state.expanded, slots, now };
    return h("table", {
      attrs: { id, hidden: id === "table" && rows.length === 0 }, aria: label ? { label } : undefined,
      dataset: { feedTable: "", cards: cards ? "" : null }, vars: tableVars(state.layout),
    }, headerRow(state.layout, meta, device),
    h("tbody", { attrs: { id: bodyId }, dataset: { groupBy: grouping(), cards: cards ? "" : null } }, rows.map(placed => rowView(placed, ctx))));
  }

  function view(): Child {
    const ended = Boolean(state.ended);
    const counts = countRows(state.rows, state.serverCounts);
    const { pinned, ordinary } = arranged();
    const byChannel = grouping() === "channel";
    const searching = state.query.trim() !== "";
    const empty = emptyText(state.loaded, searching, state.filter);
    const shown = pinned.length + ordinary.length;
    const pinnedExtra = ended ? null : slots.pinned?.(controller) ?? null;
    const notice = state.ended || state.actionMessage || state.message || (state.unavailable ? UNAVAILABLE : "");
    // The server's list was cut at its bound: one line says how many are loaded of how many, and how to reach the rest.
    const cut = ended || !state.loaded ? "" : cutText(state.rows, counts, state.beyond, state.filter);
    // Until the first snapshot the saved group order and column layout are unknown: a dialog opened
    // then would offer the defaults, and saving it would overwrite the person's own.
    const orderUnknown = !state.loaded, columnsUnknown = !state.loaded;
    return [
      orderDialog({ draft: state.orderDraft, saving: state.savingOrder, error: state.orderError }),
      columnsDialog({ draft: state.columnsDraft, meta, device, saving: state.savingColumns, error: state.columnsError }),
      slots.dialogs?.(controller),
      h("section", { aria: { label: "Conversations" } },
        filterBar({ filter: state.filter, counts, query: state.query, ended, columnsUnknown,
          grouping: groupBySelect({ grouping: grouping(), completed: state.filter === "done", disabled: ended || state.savingGrouping }) }),
        h("div", { class: "notice", attrs: { id: "notice", role: "alert", hidden: !notice } }, notice),
        h("p", { class: "feed-cut", attrs: { id: "feed-cut", role: "status", hidden: !cut } }, cut),
        h("section", { class: "pinned-section", attrs: { id: "pinned-section", hidden: pinned.length === 0 && !pinnedExtra }, aria: { labelledby: "pinned-title" } },
          h("h2", { class: "pinned-heading", attrs: { id: "pinned-title" } }, "Pinned conversations ", h("span", { attrs: { id: "pinned-count" } }, String(pinned.length))),
          pinnedExtra,
          table("pinned-table", "pinned-threads", pinned, "Pinned conversations", byChannel)),
        table("table", "threads", ordinary, null, byChannel),
        ended ? null : slots.belowTable?.(controller),
        h("div", { class: "empty", attrs: { id: "empty", role: "status", hidden: shown > 0 || ended } },
          h("div", { class: "empty-symbol", aria: { hidden: true } }, "◎"),
          h("h2", { attrs: { id: "empty-title" } }, empty.title),
          h("p", { attrs: { id: "empty-copy" } }, empty.copy))),
      h("footer", { class: "footer" },
        h("div", { class: "footer-actions" },
          h("span", { class: "summary", attrs: { id: "summary" } }, state.loaded ? summaryText(counts) : "Loading activity…"),
          h("button", { class: "link-button", attrs: { id: "group-order", type: "button", disabled: ended || orderUnknown }, aria: { haspopup: "dialog" }, dataset: { action: "order-open" } }, "⇅ Group order"),
          h("button", { class: "link-button", attrs: { id: "columns-button", type: "button", disabled: ended || columnsUnknown }, aria: { haspopup: "dialog" }, dataset: { action: "columns-open" } }, "▤ Columns"),
          ended ? null : slots.footer?.(controller)),
        h("div", { class: "footer-actions" },
          h("span", { attrs: { id: "result-count" } }, ended ? "" : plural(shown, "conversation")),
          h("span", { attrs: { id: "updated" } }, state.lastUpdated ? `Updated ${timeFormat.format(state.lastUpdated)}` : "Waiting for updates"))),
    ];
  }

  function renderNow(): void {
    queued = false;
    if (left.signal.aborted) return;
    patch(root, view());
  }

  // ---------------------------------------------------------------------------------------------
  // The feed.

  function ending(error: unknown): boolean {
    if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) return false;
    if (options.onEnded) options.onEnded(); else end();
    return true;
  }
  async function call<T>(request: () => Promise<T>): Promise<T> {
    try { return await request(); } catch (error) { ending(error); throw error; }
  }

  function accept(value: unknown): boolean {
    if (state.ended || left.signal.aborted) return false;
    let data: FeedSnapshot;
    try { data = readSnapshot(value); } catch { return false; }
    const fields: Partial<FeedState> = {
      rows: data.rows.map(row => combined.adjustRow(row)),
      serverCounts: data.counts ?? null, more: data.more ?? {}, beyond: isCountRecord(data.beyond) ? data.beyond : {}, pinnedChannels: data.pinnedChannels ?? [],
      loaded: true, unavailable: Boolean(data.unavailable), message: "", lastUpdated: Date.now(),
    };
    const orderVersion = versionOf(data.groupOrderVersion);
    if (validOrder(data.groupOrder, defaults) && orderVersion >= state.groupOrderVersion) {
      Object.assign(fields, { groupOrder: [...data.groupOrder], groupOrderVersion: orderVersion });
      // An open dialog the person has not touched follows the saved order; a changed draft is theirs.
      if (state.orderDraft.length && !state.savingOrder && sameOrder(state.orderDraft, state.orderBase)) {
        Object.assign(fields, { orderDraft: [...data.groupOrder], orderBase: [...data.groupOrder] });
      }
    }
    const groupByVersion = versionOf(data.groupByVersion);
    if (isSavedGrouping(data.groupBy) && groupByVersion >= state.groupByVersion && !state.savingGrouping) Object.assign(fields, { groupBy: data.groupBy, groupByVersion });
    if (!controller.isBusy()) {
      const accepted: AcceptedLayout | null = layoutFromSnapshot(data, meta, device, { version: state.layoutVersion, source: state.layoutSource });
      if (accepted) {
        Object.assign(fields, { layout: accepted.layout, layoutVersion: accepted.version, layoutSource: accepted.source });
        if (state.columnsDraft && state.columnsBase && !state.savingColumns && sameLayout(state.columnsDraft, state.columnsBase)) {
          Object.assign(fields, { columnsDraft: copyLayout(accepted.layout), columnsBase: copyLayout(accepted.layout) });
        }
      }
    }
    revision++;
    update(fields);
    return true;
  }

  async function refresh(): Promise<void> {
    if (state.ended || left.signal.aborted) return;
    const started = revision, id = ++requestId;
    const current = () => !state.ended && started === revision && id === requestId;
    try {
      const data = await api.get("/api/threads", { signal: left.signal });
      // A newer snapshot or write always wins over an older request.
      if (current() && !accept(data)) throw new TypeError("The feed answer is not a feed");
    } catch (error) {
      if (left.signal.aborted || (error as Error)?.name === "AbortError" || ending(error) || !current()) return;
      update({ message: REFRESH_FAILED });
    }
  }

  // The search box reads the loaded rows at once; once it rests, the server searches EVERY thread
  // (GET /api/threads/search: past the window and past the indexes' bound) and its matches join
  // the loaded rows while the box still holds that query. A newer query wins over an older answer.
  let searchTimer: ReturnType<typeof setTimeout> | null = null, searchId = 0;
  function searchSoon(): void {
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = null;
    const query = state.query.trim();
    if (!query) { searchId++; if (state.found.length || state.foundQuery) update({ found: [], foundQuery: "" }); return; }
    searchTimer = setTimeout(() => { searchTimer = null; void searchServer(query); }, SEARCH_DELAY_MS);
  }
  async function searchServer(query: string): Promise<void> {
    if (state.ended || left.signal.aborted) return;
    const id = ++searchId;
    try {
      const data = readSnapshot(await call(() => api.get(`/api/threads/search?q=${encodeURIComponent(query)}`, { signal: left.signal })));
      if (id !== searchId || state.ended || state.query.trim() !== query) return;
      update({ found: data.rows.map(row => combined.adjustRow(row)), foundQuery: query });
    } catch {
      // The loaded rows still answer the search; the server's matches are an addition.
    }
  }

  function end(message: string = SESSION_ENDED): void {
    if (state.ended) return;
    revision++;
    if (columnTimer !== null) { clearTimeout(columnTimer); columnTimer = null; }
    if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
    searchId++;
    for (const dialog of Array.from(root.querySelectorAll<HTMLDialogElement>("dialog[open]"))) dialog.close();
    update({ ended: message || SESSION_ENDED, rows: [], serverCounts: null, more: {}, beyond: {}, found: [], foundQuery: "", pinnedChannels: [], query: "", lastUpdated: 0,
      actionMessage: "", message: "", orderDraft: [], orderBase: [], columnsDraft: null, columnsBase: null, expanded: new Set() });
  }

  // ---------------------------------------------------------------------------------------------
  // Grouping and group order.

  async function saveGrouping(selected: string): Promise<void> {
    if (state.ended || state.savingGrouping) return;
    if (state.filter === "done") {
      if (isGrouping(selected)) update({ completedGroupBy: selected });
      return;
    }
    if (!isSavedGrouping(selected)) return;
    const before = state.groupBy;
    update({ savingGrouping: true, actionMessage: "", groupBy: selected });
    try {
      const answer = await call(() => api.post<FeedGroupByAnswer>("/api/group-by", { groupBy: selected }));
      if (state.ended) return;
      if (!isSavedGrouping(answer?.groupBy)) throw new TypeError("invalid grouping");
      revision++;
      const version = versionOf(answer.groupByVersion);
      if (version >= state.groupByVersion) update({ groupBy: answer.groupBy, groupByVersion: version });
    } catch {
      if (!state.ended) update({ actionMessage: "That grouping couldn’t be saved. Please try again.", groupBy: before });
    } finally {
      update({ savingGrouping: false });
    }
  }

  const dialog = (id: string) => root.querySelector<HTMLDialogElement>(`#${id}`);
  function openDialog(id: string, fields: Partial<FeedState>): void {
    update(fields);
    renderNow();
    const node = dialog(id);
    if (node && !node.open) node.showModal();
  }
  // Keeps the focus on a move button that moved with its item (or on its twin once it is disabled).
  function refocus(action: string, field: "status" | "column", id: string, direction: number): void {
    renderNow();
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>(`[data-action="${action}"]`)).filter(button => button.dataset[field] === id);
    (buttons.find(button => button.dataset.direction === String(direction) && !button.disabled) ?? buttons.find(button => !button.disabled))?.focus();
  }

  async function saveOrder(): Promise<void> {
    if (state.savingOrder || state.ended) return;
    update({ savingOrder: true, orderError: "" });
    try {
      const answer = await call(() => api.post<FeedGroupOrderAnswer>("/api/group-order", { groupOrder: state.orderDraft }));
      if (state.ended) return;
      if (!validOrder(answer?.groupOrder, defaults)) throw new TypeError("invalid order");
      revision++; // An older snapshot in flight must not overwrite the saved order.
      const version = versionOf(answer.groupOrderVersion);
      update(version >= state.groupOrderVersion ? { groupOrder: [...answer.groupOrder], groupOrderVersion: version, savingOrder: false } : { savingOrder: false });
      dialog("order-dialog")?.close();
    } catch {
      if (!state.ended) update({ orderError: "That order couldn’t be saved. Please try again." });
    } finally {
      update({ savingOrder: false });
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Columns.

  async function saveColumns(layout: Layout = state.layout): Promise<boolean> {
    if (state.ended) return false;
    const seq = ++columnSeq;
    columnSaves++;
    try {
      const answer = await call(() => api.post<FeedColumnsAnswer>("/api/columns", layoutBody(layout, device)));
      if (state.ended) return false;
      if (!validColumnOrder(answer?.columns?.order, meta)) throw new TypeError("invalid columns");
      revision++; // An older snapshot in flight must not overwrite the saved layout.
      if (seq === columnSeq && gesture === null) {
        update({ layout: toLayout(answer.columns, meta), layoutVersion: Number.isSafeInteger(answer.columnsVersion) ? answer.columnsVersion : state.layoutVersion, layoutSource: device });
      }
      return true;
    } catch {
      if (!state.ended) update({ actionMessage: "That column layout couldn’t be saved. Please try again." });
      return false;
    } finally {
      columnSaves--;
    }
  }
  // Keyboard resizing saves once the keys stop, not on every step.
  function saveColumnsSoon(): void {
    if (columnTimer !== null) clearTimeout(columnTimer);
    columnTimer = setTimeout(() => { columnTimer = null; void saveColumns(); }, 600);
  }
  // A width change painted at once (every row follows its header) and kept in the state.
  function setWidth(id: string, width: number | undefined): void {
    const widths = { ...state.layout.widths };
    if (width === undefined) delete widths[id]; else widths[id] = clampWidth(meta, id, width);
    state = { ...state, layout: { ...state.layout, widths } };
    arrangedCache = null;
    paintTables(root, state.layout);
  }

  const cleanups: (() => void)[] = [];
  cleanups.push(installColumnGestures(root, {
    device: () => device,
    ended: () => Boolean(state.ended),
    hasWidth: id => Object.hasOwn(state.layout.widths, id),
    resize: setWidth,
    move(id, target, after) {
      const order = movedOrder(state.layout.order, id, target, after);
      if (!order) return;
      update({ layout: { ...state.layout, order } });
      void saveColumns();
    },
    settle(changed) {
      update({});
      if (changed) void saveColumns();
    },
    busy(next) { gesture = next; },
  }));

  // ---------------------------------------------------------------------------------------------
  // Actions.

  const handlers: Record<string, (action: ActionEvent) => unknown> = {
    filter: action => { if (!state.ended && isFilter(action.data.filter)) update({ filter: action.data.filter }); },
    "filter-select": action => { if (!state.ended && isFilter(action.value)) update({ filter: action.value }); },
    search: action => {
      if (state.ended) return;
      update({ query: action.value });
      searchSoon();
    },
    "group-by": action => saveGrouping(action.value),
    "order-open": () => { if (!state.ended && state.loaded) openDialog("order-dialog", { orderDraft: [...state.groupOrder], orderBase: [...state.groupOrder], orderError: "" }); },
    "order-move": action => {
      if (state.savingOrder || state.ended) return;
      const status = action.data.status ?? "", direction = Number(action.data.direction);
      const draft = [...state.orderDraft], index = draft.indexOf(status), next = index + direction;
      if (index < 0 || next < 0 || next >= draft.length) return;
      [draft[index], draft[next]] = [draft[next], draft[index]];
      update({ orderDraft: draft });
      refocus("order-move", "status", status, direction);
    },
    "order-reset": () => { if (!state.savingOrder && !state.ended) update({ orderDraft: [...defaults] }); },
    "order-cancel": () => { if (!state.savingOrder) dialog("order-dialog")?.close(); },
    "order-save": () => saveOrder(),
    "columns-open": () => { if (!state.ended && state.loaded) openDialog("columns-dialog", { columnsDraft: copyLayout(state.layout), columnsBase: copyLayout(state.layout), columnsError: "" }); },
    "column-move": action => {
      const draft = state.columnsDraft;
      if (!draft || state.savingColumns || state.ended) return;
      const id = action.data.column ?? "", direction = Number(action.data.direction);
      const order = [...draft.order], index = order.indexOf(id), next = index + direction;
      if (index < 0 || next < 0 || next >= order.length) return;
      [order[index], order[next]] = [order[next], order[index]];
      update({ columnsDraft: { ...draft, order } });
      refocus("column-move", "column", id, direction);
    },
    "column-show": action => {
      const draft = state.columnsDraft, id = action.data.column ?? "";
      if (!draft || state.savingColumns || state.ended || !meta.hideable.includes(id)) return;
      const hidden = new Set(draft.hidden);
      if (hidden.has(id)) hidden.delete(id); else hidden.add(id);
      update({ columnsDraft: { ...draft, hidden } });
    },
    "columns-reset": () => { if (!state.savingColumns && !state.ended && state.columnsDraft) update({ columnsDraft: defaultLayout(meta) }); },
    "columns-cancel": () => { if (!state.savingColumns) dialog("columns-dialog")?.close(); },
    "columns-save": async () => {
      const draft = state.columnsDraft;
      if (!draft || state.savingColumns || state.ended) return;
      const previous = copyLayout(state.layout);
      update({ savingColumns: true, columnsError: "", layout: copyLayout(draft) });
      const saved = await saveColumns(draft);
      if (saved) { update({ savingColumns: false }); dialog("columns-dialog")?.close(); return; }
      update({ savingColumns: false, ...(state.ended ? {} : { layout: previous, actionMessage: "", columnsError: "That column layout couldn’t be saved. Please try again." }) });
    },
    "column-resize-key": action => {
      const th = action.element.closest<HTMLElement>("th[data-col]"), id = th?.dataset.col ?? "";
      if (!th || !id || state.ended) return;
      const width = keyedWidth(action.key ?? "", (action.event as KeyboardEvent).shiftKey, state.layout.widths[id] ?? th.getBoundingClientRect().width, meta, id);
      if (width === null) return;
      action.event.preventDefault();
      setWidth(id, width);
      saveColumnsSoon();
    },
    "row-more": action => {
      const key = action.data.row ?? "", expanded = new Set(state.expanded);
      if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
      update({ expanded });
    },
    // An open link with a browser alternative: in place (the chat system's app), or with Ctrl/⌘
    // the same redirect asking for the web client, in a new tab.
    "open-link": action => {
      const href = action.element.getAttribute("href");
      if (!href) return;
      const event = action.event as MouseEvent;
      if ((event.ctrlKey || event.metaKey) && action.data.browser === "1") globalThis.open(browserHref(href), "_blank", "noopener,noreferrer");
      else location.assign(href);
    },
  };
  for (const [name, handler] of Object.entries(combined.actions)) {
    if (Object.hasOwn(handlers, name)) throw new TypeError(`The feed table already handles ${JSON.stringify(name)}`);
    handlers[name] = action => handler(controller, action);
  }
  cleanups.push(delegate(root, (name, action) => {
    const handler = handlers[name];
    if (!handler) { console.warn(`The feed has no action ${JSON.stringify(name)}`); return undefined; }
    return handler(action);
  }));
  // A dialog closed by Escape is cancelled, except while it saves; a closed one drops its draft.
  const cancel = (event: Event) => {
    const id = (event.target as Element | null)?.id;
    if ((id === "order-dialog" && state.savingOrder) || (id === "columns-dialog" && state.savingColumns)) event.preventDefault();
  };
  const closed = (event: Event) => {
    const id = (event.target as Element | null)?.id;
    if (id === "order-dialog" && !state.savingOrder) update({ orderDraft: [], orderBase: [], orderError: "" });
    if (id === "columns-dialog" && !state.savingColumns) update({ columnsDraft: null, columnsBase: null, columnsError: "" });
  };
  root.addEventListener("cancel", cancel, true);
  root.addEventListener("close", closed, true);
  cleanups.push(() => { root.removeEventListener("cancel", cancel, true); root.removeEventListener("close", closed, true); });

  // The clocks tick in place: a working row's elapsed time and every row's age.
  const ticker = setInterval(() => {
    if (state.ended || document.hidden) return;
    const now = Date.now();
    for (const node of Array.from(root.querySelectorAll<HTMLElement>(".elapsed[data-since]"))) {
      const since = Number(node.dataset.since);
      if (since > 0) node.textContent = elapsedText(since, now);
    }
    for (const node of Array.from(root.querySelectorAll<HTMLElement>("time[data-stamp]"))) {
      const stamp = Number(node.dataset.stamp);
      if (stamp > 0) node.textContent = agoText(stamp, now);
    }
  }, 1000);
  cleanups.push(() => clearInterval(ticker));

  cleanups.push(combined.attach(controller));
  renderNow();
  if (options.load !== false) void refresh();

  return {
    ...controller,
    unmount() {
      if (left.signal.aborted) return;
      left.abort();
      if (columnTimer !== null) clearTimeout(columnTimer);
      if (searchTimer !== null) clearTimeout(searchTimer);
      for (const cleanup of cleanups.splice(0)) cleanup();
      root.replaceChildren();
    },
  };
}

// Re-exported for the action modules: the identity of a row.
export { rowKey };
