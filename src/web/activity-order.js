export const DEFAULT_ACTIVITY_GROUP_ORDER = Object.freeze(["error", "waiting", "working", "idle"]);

export function validActivityGroupOrder(value) {
  return Array.isArray(value) && value.length === DEFAULT_ACTIVITY_GROUP_ORDER.length
    && new Set(value).size === value.length && value.every((status) => DEFAULT_ACTIVITY_GROUP_ORDER.includes(status));
}

export function activityGroupOrder(value) {
  return [...(validActivityGroupOrder(value) ? value : DEFAULT_ACTIVITY_GROUP_ORDER)];
}

export function activityGroupOrderVersion(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

// Activity colour scheme preference: "system" follows the browser, the others pin one theme.
export const ACTIVITY_THEMES = Object.freeze(["system", "dark", "light"]);

export function activityTheme(value) {
  return ACTIVITY_THEMES.includes(value) ? value : "system";
}

export const DEFAULT_ACTIVITY_GROUPING = "channel";

export const ACTIVITY_GROUPINGS = Object.freeze(["status", "channel"]);

export function activityGrouping(value) {
  return ACTIVITY_GROUPINGS.includes(value) ? value : DEFAULT_ACTIVITY_GROUPING;
}

// Activity table columns: the viewer's own order and widths. Every id is a fixed column; widths
// are whole pixels within a per-column floor so a header can never collapse beyond reach.
// Actions keeps room for seven 28px buttons and their six 4px gaps on desktop.
// The feed's columns: `message` is the last message a person sent the agent in the thread
// (src/gateway/thread-user-message-store.ts), beside the conversation it belongs to.
export const ACTIVITY_FEED_COLUMNS = Object.freeze(["conversation", "message", "comment", "channel", "status", "last", "actions"]);
// The six the older server-rendered page draws (activity-page.js, frozen): it never learned
// `message`, so its layouts are read and answered in this set (olderActivityColumns).
export const ACTIVITY_COLUMNS = Object.freeze(["conversation", "comment", "channel", "status", "last", "actions"]);
export const ACTIVITY_COLUMN_MIN_WIDTHS = Object.freeze({ conversation: 120, message: 80, comment: 80, channel: 60, status: 80, last: 40, actions: 220 });
export const ACTIVITY_COLUMN_MAX_WIDTH = 1600;
// What Actions' floor was while a row had six buttons (before the thread's Settings).
const FORMER_ACTIONS_MIN_WIDTH = 188;

const isPermutation = (value, ids) => Array.isArray(value) && value.length === ids.length
  && new Set(value).size === value.length && value.every((id) => ids.includes(id));

export function validActivityColumnOrder(value) {
  return isPermutation(value, ACTIVITY_FEED_COLUMNS);
}

// An order as it is stored: today's, or one of the older page's six columns (a layout saved
// before `message` existed, or posted by that page) completed with the columns it lacks. Each
// goes after the column that precedes it in `kept` (the viewer's stored order, so the older page
// saving its six never moves the seventh), else where the default order has it. Null for
// anything else.
export function completeActivityColumnOrder(value, kept = ACTIVITY_FEED_COLUMNS) {
  if (validActivityColumnOrder(value)) return [...value];
  if (!isPermutation(value, ACTIVITY_COLUMNS)) return null;
  const order = [...value], from = validActivityColumnOrder(kept) ? kept : ACTIVITY_FEED_COLUMNS;
  for (const id of from) if (!order.includes(id)) order.splice(order.indexOf(from[from.indexOf(id) - 1]) + 1, 0, id);
  return order;
}

// A layout as the older page reads it: its own six columns in the viewer's order. Widths and
// hidden columns pass through, so that page sends back the ones it does not draw.
export function olderActivityColumns(layout) {
  return { ...layout, order: layout.order.filter((id) => ACTIVITY_COLUMNS.includes(id)) };
}

export function validActivityColumnWidths(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.entries(value).every(([id, width]) => Object.hasOwn(ACTIVITY_COLUMN_MIN_WIDTHS, id)
    && Number.isSafeInteger(width) && width >= ACTIVITY_COLUMN_MIN_WIDTHS[id] && width <= ACTIVITY_COLUMN_MAX_WIDTH);
}

// Columns a viewer may switch off. The conversation and its actions always stay.
export const ACTIVITY_HIDEABLE_COLUMNS = Object.freeze(["message", "comment", "channel", "status", "last"]);

export function validActivityColumnHidden(value) {
  return Array.isArray(value) && new Set(value).size === value.length && value.every((id) => ACTIVITY_HIDEABLE_COLUMNS.includes(id));
}

// A stored layout from the older six-column set gains the columns added since; a damaged record
// falls back field by field.
export function activityColumns(value) {
  const order = completeActivityColumnOrder(value?.order) ?? [...ACTIVITY_FEED_COLUMNS];
  // An Actions width saved under the six-button floor is raised to today's, so that layout
  // keeps its other widths instead of being read as damaged.
  const stored = value?.widths;
  const raised = stored && typeof stored === "object" && Object.getPrototypeOf(stored) === Object.prototype
    && Number.isSafeInteger(stored.actions) && stored.actions >= FORMER_ACTIONS_MIN_WIDTH && stored.actions < ACTIVITY_COLUMN_MIN_WIDTHS.actions
    ? { ...stored, actions: ACTIVITY_COLUMN_MIN_WIDTHS.actions } : stored;
  const widths = validActivityColumnWidths(raised) ? { ...raised } : {};
  const hidden = validActivityColumnHidden(value?.hidden) ? [...value.hidden] : [];
  return { order, widths, hidden };
}

// Each viewer keeps one column layout for computers and one for touch screens (phones and
// tablets), so arranging the table on an iPad never rearranges it on the desktop.
export const ACTIVITY_COLUMN_DEVICES = Object.freeze(["desktop", "touch"]);

export function activityColumnDevice(value) {
  return ACTIVITY_COLUMN_DEVICES.includes(value) ? value : "desktop";
}

// Private per-viewer comments on their own conversations, keyed like pins.
export const ACTIVITY_COMMENT_MAX = 500;
export const ACTIVITY_COMMENT_LIMIT = 2000;

export function normalizeActivityComment(value) {
  if (typeof value !== "string") return null;
  // One line: control characters (including newlines) become spaces; the result is trimmed.
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
  return [...text].length <= ACTIVITY_COMMENT_MAX ? text : null;
}

export function activityComments(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const comments = {};
  for (const [key, text] of Object.entries(value)) if (typeof text === "string" && text) comments[key] = text;
  return comments;
}
