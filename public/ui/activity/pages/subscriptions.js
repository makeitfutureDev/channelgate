// Generated from ui/activity/pages/subscriptions.ts by npm run build:ui.
// Activity → Subscriptions: the shared Subscriptions view (ui/views/subscriptions.ts) inside the
// Activity chrome, on this session's API. An organization administrator also gets Make default;
// the server decides that live on every request, the boot fact only decides what is offered.
// When the session ends (an API call or the stream says so) the page stops and says how to get
// back in, in words that fit every chat system.
import { ApiError } from "../../kit/api.js";
import { activitySurface } from "../../kit/page.js";
import { mountSubscriptions } from "../../views/subscriptions.js";
import { mountChrome, SESSION_ENDED } from "../chrome.js";
const surface = activitySurface();
const boot = surface.boot;
const app = document.getElementById("cg-app");
if (!app)
    throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface);
// The session's API, watched: a read refused as unauthorized, or any 401, ends the page.
const ended = (method, error) => error instanceof ApiError
    && (error.status === 401 || (method === "GET" && error.status === 403));
const request = async (method, path, body, options) => {
    try {
        return await surface.api.request(method, path, body, options);
    }
    catch (error) {
        if (ended(method, error))
            chrome.end();
        throw error;
    }
};
const api = {
    ...surface.api,
    request,
    get: (path, options) => request("GET", path, undefined, options),
    post: (path, body, options) => request("POST", path, body ?? {}, options),
    put: (path, body, options) => request("PUT", path, body ?? {}, options),
    patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
    del: (path, body, options) => request("DELETE", path, body, options),
};
// A hard-coded conversation's chat system is named only when the person has more than one.
const platformLabel = (id) => (boot.platforms.length > 1 ? boot.platforms.find(platform => platform.id === id)?.label ?? "" : "");
const view = mountSubscriptions(chrome.main, {
    api,
    endpoints: { list: "/api/subscriptions", makeDefault: engine => `/api/subscriptions/${encodeURIComponent(engine)}/default` },
    isAdmin: boot.features.admin,
    platformLabel,
});
chrome.onEnd(() => view.end(SESSION_ENDED));
