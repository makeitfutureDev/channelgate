// The feed's filters and search: which rows a filter shows, the counts on each filter, the bar above
// the table (the status filter as tabs and, on a narrow screen, a menu; Group by; Columns; search)
// and the words of an empty view. Pure helpers plus views; the table (./table.ts) owns the state.
import type { FeedRow } from "../../contracts/feed.ts";
import { type Child, h } from "../../kit/dom.ts";

export const FILTERS = [
  ["active", "Active"], ["working", "Working"], ["waiting", "Waiting"], ["error", "Error"], ["idle", "Idle"],
  ["later", "Later"], ["done", "Completed"], ["open", "All open"], ["hidden", "Hidden"],
] as const;
export type FeedFilter = typeof FILTERS[number][0];
const FILTER_IDS: ReadonlySet<string> = new Set(FILTERS.map(([id]) => id));
export const isFilter = (value: unknown): value is FeedFilter => typeof value === "string" && FILTER_IDS.has(value);

// A row's status as the feed shows it.
export const STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  working: "Working", waiting: "Waiting", error: "Error", done: "Done", later: "Later", idle: "Idle",
});
// The statuses a filter tab marks with its colour dot.
const DOTTED: ReadonlySet<string> = new Set(["working", "waiting", "error", "idle", "later", "done"]);

// The server's feed group a filter reads from ("Load more" widens that group's window).
export const feedGroupOf = (filter: FeedFilter) => (filter === "hidden" ? "hidden" : filter === "done" ? "done" : "open");

// A pinned row is listed in the Pinned section, whatever its status, except in Completed and
// Hidden and once the viewer closed it themselves.
export const isPinned = (row: FeedRow, filter: FeedFilter) => filter !== "done" && !row.hidden
  && !(row.status === "done" && row.dismissed) && (row.pinned || row.channelPinned);

const normal = (value: string) => value.trim().toLocaleLowerCase();

// Whether a row belongs in the filter and matches the search (title, last message, conversation or comment).
export function matches(row: FeedRow, filter: FeedFilter, query: string): boolean {
  if (Boolean(row.hidden) !== (filter === "hidden")) return false;
  if (filter === "active" && row.status === "done" && row.dismissed) return false;
  if (filter !== "hidden" && !isPinned(row, filter)) {
    if (filter === "active" && row.status === "later") return false;
    if (filter === "open" && row.status === "done") return false;
    if (filter !== "active" && filter !== "open" && row.status !== filter) return false;
  }
  const wanted = normal(query);
  return !wanted || normal(`${row.title || ""} ${row.lastUserMessage || ""} ${row.channelName || ""} ${row.comment || ""}`).includes(wanted);
}

export type FilterCounts = Record<FeedFilter, number>;

// The number on each filter: the loaded rows, raised to the server's true totals when it sent them
// (the snapshot is a window of the newest rows).
export function countRows(rows: readonly FeedRow[], server: Readonly<Record<string, number>> | null): FilterCounts {
  const counts = Object.fromEntries(FILTERS.map(([id]) => [id, 0])) as FilterCounts;
  for (const row of rows) {
    if (row.hidden) { counts.hidden++; continue; }
    if (Object.hasOwn(counts, row.status)) counts[row.status as FeedFilter]++;
    if (row.status !== "done") counts.open++;
    if (row.status !== "later" && !(row.status === "done" && row.dismissed)) counts.active++;
  }
  if (server) for (const id of Object.keys(counts) as FeedFilter[]) {
    if (Number.isSafeInteger(server[id])) counts[id] = Math.max(counts[id], server[id]);
  }
  return counts;
}

const GROUP_NOUNS: Readonly<Record<string, string>> = Object.freeze({ open: "open conversations", done: "completed conversations", hidden: "hidden conversations" });
const groupOfRow = (row: FeedRow) => (row.hidden ? "hidden" : row.status === "done" ? "done" : "open");

// The one line the feed shows when the server's list was cut (`beyond`: per feed group, the threads
// past the thread indexes' bound, counted but not loaded): how many of the filter's group are
// loaded of how many there are, and how to reach the rest. "" when nothing of that group was cut.
export function cutText(rows: readonly FeedRow[], counts: Readonly<FilterCounts>, beyond: Readonly<Record<string, number>> | null | undefined, filter: FeedFilter): string {
  const group = feedGroupOf(filter);
  const left = Number(beyond?.[group]);
  if (!Number.isSafeInteger(left) || left <= 0) return "";
  const loaded = rows.filter(row => groupOfRow(row) === group).length;
  const total = Math.max(group === "hidden" ? counts.hidden : group === "done" ? counts.done : counts.open, loaded + left);
  const n = (value: number) => value.toLocaleString("en-US");
  return `Showing the newest ${n(loaded)} of ${n(total)} ${GROUP_NOUNS[group]}. Search looks through all of them; Load more shows older ones.`;
}

// The rows a search shows: the loaded ones, plus the server search's matches that are not loaded
// (GET /api/threads/search reads every thread, past the window and past the indexes' bound). A
// loaded row wins: the live feed's copy of a thread is the newer one.
export function withFound(rows: readonly FeedRow[], found: readonly FeedRow[]): FeedRow[] {
  if (!found.length) return [...rows];
  const key = (row: FeedRow) => `${row.channelId}\u0000${row.threadTs}`;
  const loaded = new Set(rows.map(key));
  return [...rows, ...found.filter(row => !loaded.has(key(row)))];
}

export const summaryText = (counts: FilterCounts) =>
  `${counts.active} visible · ${counts.done} done · ${counts.later} later · ${counts.working} working · ${counts.waiting} waiting`;

// What an empty view says.
export function emptyText(loaded: boolean, searching: boolean, filter: FeedFilter): { title: string; copy: string } {
  if (!loaded) return { title: "Loading your activity…", copy: "Your latest conversations will appear here." };
  if (searching) return { title: "No matching conversations", copy: "Try a different title or channel name." };
  if (filter === "hidden") return { title: "No hidden conversations", copy: "Hide only affects your list. Show a conversation here or send a new message to bring it back." };
  if (filter === "later") return { title: "Nothing saved for later", copy: "Use Delay for later or the agent’s 👎 button to postpone a conversation. Resume it when you’re ready." };
  if (filter === "done") return { title: "No completed conversations", copy: "Completed conversations appear here. Work you complete yourself leaves Active; work completed by others stays there until you Hide it." };
  return { title: "You’re all caught up", copy: "Conversations matching this view will appear as activity arrives." };
}

export interface FilterBarProps {
  filter: FeedFilter;
  counts: FilterCounts;
  query: string;
  ended: boolean;
  // The saved column layout is not known yet (no snapshot): the Columns button waits for it.
  columnsUnknown?: boolean;
  // The Group by control (./groups.ts groupBySelect).
  grouping: Child;
}

// The bar above the table. Actions: `filter` (a tab, data-filter), `filter-select` (the narrow
// screen's menu), `search` (input), `columns-open` (the Columns button).
export function filterBar(props: FilterBarProps): HTMLElement {
  const { filter, counts, query, ended } = props;
  return h("div", { class: "bar" },
    h("div", { class: "filter-pick" },
      h("label", { class: "search-label", attrs: { for: "filter-select" } }, "Show conversations"),
      h("select", { attrs: { id: "filter-select", disabled: ended }, dataset: { action: "filter-select" } },
        FILTERS.map(([id, label]) => h("option", { attrs: { value: id, selected: id === filter }, dataset: { label } }, `${label} · ${counts[id]}`)))),
    h("div", { class: "filters", attrs: { id: "filters", role: "group" }, aria: { label: "Filter by status" } },
      FILTERS.map(([id, label]) => h("button", {
        class: `s-${id}`, attrs: { type: "button", disabled: ended }, dataset: { action: "filter", filter: id }, aria: { pressed: id === filter },
      }, DOTTED.has(id) ? h("span", { class: "filter-dot", aria: { hidden: true } }) : null, label, h("span", null, String(counts[id]))))),
    props.grouping,
    h("button", { class: "bar-button", attrs: { id: "columns-quick", type: "button", title: "Move, hide or resize columns", disabled: ended || Boolean(props.columnsUnknown) }, aria: { haspopup: "dialog" }, dataset: { action: "columns-open" } }, "Columns"),
    h("div", { class: "search-wrap" },
      h("label", { class: "search-label", attrs: { for: "search" } }, "Search conversations or channels"),
      h("input", { attrs: { type: "search", id: "search", placeholder: "Filter threads…", autocomplete: "off", maxlength: 300, value: query, disabled: ended }, dataset: { action: "search" } })));
}
