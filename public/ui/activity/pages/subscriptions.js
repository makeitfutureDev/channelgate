// Generated from ui/activity/pages/subscriptions.ts by npm run build:ui.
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
// The session's API, watched: a read refused as unauthorized, or any 401, ends the page. Make
// default's preview is the exception: its 403 may only say the owner is no longer an administrator.
// The view shows the refusal, asks nothing and reads the list again, whose 403 ends the page when
// the session itself is gone.
const PREVIEW = /^\/api\/subscriptions\/[^/]+\/default-preview$/;
const ended = (method, path, error) => error instanceof ApiError
    && (error.status === 401 || (method === "GET" && error.status === 403 && !PREVIEW.test(path)));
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
const api = {
    ...surface.api,
    request,
    get: (path, options) => request("GET", path, undefined, options),
    post: (path, body, options) => request("POST", path, body ?? {}, options),
    put: (path, body, options) => request("PUT", path, body ?? {}, options),
    patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
    del: (path, body, options) => request("DELETE", path, body, options),
};
// A hard-coded conversation's chat system is named unless it is the person's only one, so two
// conversations of one name on different chat systems never look alike. The name is the one the
// answer declares, else the person's own chat system's label, else the stored id (a chat system the
// person has no account on, until the server declares names).
const platformLabel = (item) => {
    const own = boot.platforms;
    if (own.length === 1 && own[0].id === item.platform)
        return "";
    const declared = typeof item.platformLabel === "string" ? item.platformLabel.trim() : "";
    return declared || own.find(platform => platform.id === item.platform)?.label || item.platform;
};
const view = mountSubscriptions(chrome.main, {
    api,
    endpoints: {
        list: "/api/subscriptions",
        makeDefault: engine => `/api/subscriptions/${encodeURIComponent(engine)}/default`,
        preview: engine => `/api/subscriptions/${encodeURIComponent(engine)}/default-preview`,
    },
    isAdmin: boot.features.admin,
    platformLabel,
});
chrome.onEnd(() => view.end(SESSION_ENDED));
