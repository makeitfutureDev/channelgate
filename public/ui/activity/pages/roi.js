// Generated from ui/activity/pages/roi.ts by npm run build:ui.
// Activity → ROI: the shared view's ROI page (ui/views/automation-board.ts) inside the Activity
// chrome, on this session's API: what automations, API runs and skills are worth. The day range
// starts from the person's saved one (boot `prefs`) and a change is saved to their record. A row
// opens its automation on the board. When the session ends the page stops and says how to get back in.
import { ApiError } from "../../kit/api.js";
import { h } from "../../kit/dom.js";
import { activitySurface } from "../../kit/page.js";
import { mountAutomationBoard } from "../../views/automation-board.js";
import { mountChrome, SESSION_ENDED } from "../chrome.js";
const surface = activitySurface();
const boot = surface.boot;
const app = document.getElementById("cg-app");
if (!app)
    throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });
// The session's API, watched: any 401, or the board itself refused, ends the page.
const ended = (method, path, error) => error instanceof ApiError
    && (error.status === 401 || (method === "GET" && error.status === 403 && /^\/api\/automations\/(?:board|roi)\?/.test(path)));
const request = async (method, path, body, options) => {
    try {
        return await surface.api.request(method, path, body, options);
    }
    catch (error) {
        if (ended(method, path, error))
            chrome.end();
        throw error;
    }
};
const api = { ...surface.api, request,
    get: (path, options) => request("GET", path, undefined, options),
    post: (path, body, options) => request("POST", path, body ?? {}, options),
    put: (path, body, options) => request("PUT", path, body ?? {}, options),
    patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
    del: (path, body, options) => request("DELETE", path, body, options) };
const href = (view) => boot.pages.find(page => page.view === view)?.href;
const root = h("div", { class: "ab", attrs: { id: "ab-root" } });
chrome.main.append(h("section", { class: "ab-page", aria: { label: "ROI" } }, h("div", { class: "ab-page-head" }, h("h1", null, "ROI"), h("p", null, "What automations, API runs and skills are worth: the time each successful run or use saves, at an hourly rate, against what the runs cost.")), root));
const view = mountAutomationBoard(root, {
    api, page: "roi",
    endpoints: { base: "/api/automations", preferences: "/api/automations/preferences", preferencesMethod: "POST" },
    prefs: boot.prefs,
    hrefs: { board: href("automations") },
});
chrome.onEnd(() => view.end(SESSION_ENDED));
