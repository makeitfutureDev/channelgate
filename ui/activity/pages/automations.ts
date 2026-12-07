// Activity → Automations: the shared board (ui/views/automation-board.ts) inside the Activity
// chrome, on this session's API. The day range starts from the person's saved one (boot `prefs`)
// and a change is saved to their record. A conversation opens through the session's own redirect,
// which its chat system builds. When the session ends the page stops and says how to get back in.
import { ApiError, type Api } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import { activitySurface } from "../../kit/page.ts";
import { mountAutomationBoard } from "../../views/automation-board.ts";
import { mountChrome, SESSION_ENDED } from "../chrome.ts";

const surface = activitySurface();
const boot = surface.boot!;
const app = document.getElementById("cg-app");
if (!app) throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });

// The session's API, watched: any 401, or the board itself refused, ends the page.
const ended = (method: string, path: string, error: unknown) => error instanceof ApiError
  && (error.status === 401 || (method === "GET" && error.status === 403 && /^\/api\/automations\/(?:board|roi)\?/.test(path)));
const request: Api["request"] = async (method, path, body, options) => {
  try {
    return await surface.api.request(method, path, body, options);
  } catch (error) {
    if (ended(method, path, error)) chrome.end();
    throw error;
  }
};
const api: Api = { ...surface.api, request,
  get: (path, options) => request("GET", path, undefined, options),
  post: (path, body, options) => request("POST", path, body ?? {}, options),
  put: (path, body, options) => request("PUT", path, body ?? {}, options),
  patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
  del: (path, body, options) => request("DELETE", path, body, options) };

const href = (view: string) => boot.pages.find(page => page.view === view)?.href;
const root = h("div", { class: "ab", attrs: { id: "ab-root" } });
chrome.main.append(h("section", { class: "ab-page", aria: { label: "Automations" } },
  h("div", { class: "ab-page-head" }, h("h1", null, "Automations"),
    h("p", null, "Scheduled tasks, reminders, loops and API runs. What didn’t run or didn’t arrive comes first, with how to fix it.")),
  root));

const view = mountAutomationBoard(root, {
  api, page: "board",
  endpoints: { base: "/api/automations", preferences: "/api/automations/preferences", preferencesMethod: "POST" },
  prefs: boot.prefs,
  hrefs: { roi: href("roi") },
  conversationHref: channelId => api.url(`/open-channel/${encodeURIComponent(channelId)}`),
});
chrome.onEnd(() => view.end(SESSION_ENDED));
