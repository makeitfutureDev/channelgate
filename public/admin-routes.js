// Canonical admin-page routes of the browser router. Keep view ids aligned with the data-view
// attributes and #view-* section ids in index.html. The server does not import this module: it
// serves the admin shell for any view-shaped path (src/web/app.js), and the router shows its
// not-found state for a path no view claims. Pages the served dashboard release adds (the shell's
// #cg-ui-release adminPages) take part through the `pages` argument; a release page claims its
// view id and its paths ahead of the legacy view of the same id.
export const ADMIN_VIEWS = Object.freeze({
  dashboard: Object.freeze({ path: "/overview", title: "Overview" }),
  channels: Object.freeze({ path: "/conversations", title: "Conversations" }),
  users: Object.freeze({ path: "/users", title: "Users" }),
  departments: Object.freeze({ path: "/departments", title: "Departments" }),
  schedules: Object.freeze({ path: "/automations", title: "Automations" }),
  roi: Object.freeze({ path: "/roi", title: "ROI" }),
  audit: Object.freeze({ path: "/activity", title: "Activity" }),
  variables: Object.freeze({ path: "/variables", title: "Variables" }),
  skills: Object.freeze({ path: "/skills", title: "Skills" }),
  api: Object.freeze({ path: "/api-docs", title: "HTTP run API" }),
  settings: Object.freeze({ path: "/settings", title: "Settings" }),
  "system-health": Object.freeze({ path: "/system-health", title: "System health" }),
  subscriptions: Object.freeze({ path: "/subscriptions", title: "Subscriptions" }),
});

export const ADMIN_VIEW_PATHS = Object.freeze(Object.values(ADMIN_VIEWS).map(({ path }) => path));
// A conversation's address carries its id as ONE path segment, percent-encoded (encodeURIComponent,
// with ':' and '@' left readable): a bare id ("C123", "mpdm-a.b-1") is unchanged, a namespaced one
// keeps its "<prefix>:" and has every '/' escaped ("gchat:spaces%2FAAA", "teams:19:x@thread.tacv2").
// Keep the segment and the id shape in step with src/web/admin-paths.ts and
// ui/admin-pages/channels/model.ts.
export const ADMIN_CONVERSATION_PATH_RE = /^\/conversations\/(?:(channel|dm|group)\/([A-Za-z0-9._:@%-]+)|template\/(channel|user|admin))\/?$/;
// The ids the gateway issues (src/platforms/ids.js): a bare id, or "<prefix>:" (the adapter
// contract's prefix shape) and the chat system's own id, which may hold ':', '@', '.' and '/'.
// Never only dots, so a segment can never be "." or "..".
const CONVERSATION_ID_SHAPE = /^(?:[a-z0-9]+:[A-Za-z0-9._:@/-]+|[A-Za-z0-9._-]+)$/;
const MAX_CONVERSATION_ID_CHARS = 400;

export function isConversationIdShape(id) {
  const value = String(id ?? "");
  return value.length <= MAX_CONVERSATION_ID_CHARS && CONVERSATION_ID_SHAPE.test(value) && !/^\.+$/.test(value);
}

export function conversationIdSegment(id) {
  return encodeURIComponent(String(id)).replace(/%3A/gi, ":").replace(/%40/g, "@");
}

function conversationIdFromSegment(segment) {
  let id;
  try { id = decodeURIComponent(segment); } catch { return ""; }
  return isConversationIdShape(id) ? id : "";
}

const VIEW_BY_PATH = new Map(Object.entries(ADMIN_VIEWS).map(([view, { path }]) => [path, view]));

function normalizePath(pathname) {
  const path = String(pathname || "/").replace(/\/+$/, "");
  return path || "/";
}

// A release page's own paths as admin URLs ("ops/runs" → "/ops/runs"). The dashboard's home ("")
// stays Overview's.
function pagePaths(page) {
  return (Array.isArray(page?.paths) ? page.paths : []).filter((path) => typeof path === "string" && path).map((path) => `/${path}`);
}

export function releasePageFor(view, pages = []) {
  return pages.find((page) => page?.view === view && pagePaths(page).length) || null;
}

export function viewForPath(pathname, pages = []) {
  const path = normalizePath(pathname);
  if (path === "/" || path === "/index.html") return "dashboard";
  const page = pages.find((candidate) => pagePaths(candidate).includes(path));
  if (page) return page.view;
  if (conversationRouteForPath(path)) return "channels";
  return VIEW_BY_PATH.get(path) || null;
}

export function pathForView(view, pages = []) {
  return pagePaths(releasePageFor(view, pages))[0] || ADMIN_VIEWS[view]?.path || ADMIN_VIEWS.dashboard.path;
}

export function titleForView(view, pages = []) {
  return releasePageFor(view, pages)?.label || ADMIN_VIEWS[view]?.title || ADMIN_VIEWS.dashboard.title;
}

export function pathForConversation(kind, channelId) {
  const type = String(kind || "").toLowerCase();
  const id = String(channelId || "");
  if (type === "template" && ["channel", "user", "admin"].includes(id)) return `/conversations/template/${id}`;
  if (!["channel", "dm", "group"].includes(type) || !isConversationIdShape(id)) return ADMIN_VIEWS.channels.path;
  return `${ADMIN_VIEWS.channels.path}/${type}/${conversationIdSegment(id)}`;
}

export function conversationKindForChannel(channel) {
  const type = String(channel?.type || "").toLowerCase();
  if (channel?.isDM || type === "im") return "dm";
  if (["group", "mpim"].includes(type)) return "group";
  return "channel";
}

export function conversationRouteForPath(pathname) {
  const match = ADMIN_CONVERSATION_PATH_RE.exec(normalizePath(pathname));
  if (!match) return null;
  const [, kind, segment, template] = match;
  if (template) return { kind: "template", template, key: `tpl:${template}` };
  const channelId = conversationIdFromSegment(segment);
  if (!channelId) return null;
  return {
    kind,
    channelId,
    key: `${kind === "dm" ? "dm" : "ch"}:${channelId}`,
  };
}
