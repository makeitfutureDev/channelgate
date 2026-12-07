// Generated from ui/activity/feed/compose.ts by npm run build:ui.
import { ApiError } from "../../kit/api.js";
import { h } from "../../kit/dom.js";
import { ensureStyles } from "../../kit/styles.js";
import { openThreadSettings } from "../../views/thread-settings.js";
import { mountCallOverlay } from "../call-overlay.js";
import { SESSION_ENDED } from "../chrome.js";
import { commentsPart } from "./comments.js";
import { completionPart, rowChanges } from "./completion.js";
import { pagingPart } from "./paging.js";
import { pinsPart } from "./pins.js";
import { mountQuickMeters } from "./quick-meters.js";
import { rowKey } from "./rows.js";
import { feedStream, LIVE_CLASS, LIVE_TEXT } from "./stream.js";
import { mountFeedTable } from "./table.js";
// The stylesheet of this module's own controls (the Settings icon, the Actions column's width,
// the meters' tooltip position). It is this module's sibling, so the release lists it for every
// page that imports this module and the shell links it up front; the call below only adds it for
// a page that loads this module later.
export const LIVE_STYLES = "activity/feed/compose.css";
// A row's Call and Settings, with the row's other links (the table's `links` slot). Actions:
// `call-open`, `thread-settings` (data-row: the row's key).
export function rowToolsPart(options) {
    let feed = null;
    const rowOf = (key) => feed?.state().rows.find(row => rowKey(row) === key) ?? null;
    function links(row) {
        if (!feed || feed.state().ended)
            return null;
        const key = rowKey(row), title = row.title || "Untitled conversation";
        return [
            options.call && row.call === true ? h("button", {
                class: "call-link", attrs: { type: "button", title: "Call the agent about this conversation" }, aria: { label: `Call the agent: ${title}` },
                dataset: { key: "call", action: "call-open", row: key },
            }, "Call the agent") : null,
            row.channelId && row.threadTs ? h("button", {
                class: "toggle", attrs: { type: "button", title: "Thread settings: harness, model and effort" }, aria: { label: `Settings: ${title}`, haspopup: "dialog" },
                dataset: { key: "settings", action: "thread-settings", row: key, operation: "settings", state: "settings" },
            }, "Settings") : null,
        ];
    }
    return {
        slots: { links },
        // Not awaited: neither keeps the button busy.
        actions: {
            "call-open": (_current, action) => {
                const row = rowOf(action.data.row ?? "");
                if (row && options.call)
                    void options.call.open({ channelId: row.channelId, threadTs: row.threadTs, channelName: row.channelName, title: row.title || "Untitled conversation" });
            },
            "thread-settings": (_current, action) => {
                const row = rowOf(action.data.row ?? "");
                if (row)
                    options.settings({ channelId: row.channelId, threadTs: row.threadTs, title: row.title || "Untitled conversation" });
            },
        },
        attach(current) {
            feed = current;
            return () => { feed = null; };
        },
    };
}
// The session's API, watched: `ends(method, status)` decides which refusals end the session.
function watched(api, ends, end) {
    const request = async (method, path, body, options) => {
        try {
            return await api.request(method, path, body, options);
        }
        catch (error) {
            if (error instanceof ApiError && ends(method, error.status))
                end();
            throw error;
        }
    };
    return {
        ...api,
        request,
        get: (path, options) => request("GET", path, undefined, options),
        post: (path, body, options) => request("POST", path, body ?? {}, options),
        put: (path, body, options) => request("PUT", path, body ?? {}, options),
        patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
        del: (path, body, options) => request("DELETE", path, body, options),
    };
}
export function mountFeed(chrome, surface) {
    const boot = surface.boot;
    if (!boot)
        throw new TypeError("The Activity feed needs the Activity boot facts");
    void ensureStyles([LIVE_STYLES]).catch(error => console.error(error));
    const end = () => chrome.end();
    // The header: the meters after the agent's name, the Call button before the menu button.
    const meters = mountQuickMeters({ api: watched(surface.api, (method, status) => status === 401 || (method === "GET" && status === 403), end), list: "/api/subscriptions" });
    const menu = chrome.header.querySelector("#page-menu");
    chrome.header.insertBefore(meters.list, menu);
    chrome.header.insertBefore(meters.notice, menu);
    const call = boot.voice ? mountCallOverlay(document.body, surface) : null;
    if (call)
        chrome.header.insertBefore(call.button, chrome.header.querySelector("#nav-toggle"));
    // The connection badge, as the stream sees it.
    const badge = chrome.header.querySelector("#connection");
    const badgeText = chrome.header.querySelector("#connection-text");
    const paintBadge = (status) => {
        if (!badge || !badgeText)
            return;
        badge.className = `connection ${LIVE_CLASS[status]}`;
        badgeText.textContent = LIVE_TEXT[status];
    };
    // A thread's Settings: only an unauthorized answer ends the session; a thread that is no longer
    // the person's is the dialog's to say.
    const settingsApi = watched(surface.api, (_method, status) => status === 401, end);
    let settings = null;
    const root = h("div", { attrs: { id: "activity-view" } });
    chrome.main.append(root);
    const changes = rowChanges();
    const stream = feedStream(surface, { onStatus: paintBadge, onEnded: end });
    const table = mountFeedTable(root, {
        api: surface.api, feed: boot.feed, onEnded: end,
        parts: [
            completionPart(changes, { platforms: boot.platforms }),
            pinsPart(changes),
            commentsPart({ max: boot.feed.columns.commentMax }),
            pagingPart(),
            rowToolsPart({ call, settings: target => { settings = openThreadSettings(settingsApi, target); } }),
            stream,
        ],
    });
    chrome.onEnd(() => {
        stream.stop();
        table.end(SESSION_ENDED);
        meters.end();
        settings?.close();
        paintBadge("ended");
    });
    return {
        table, stream, meters, call,
        unmount() {
            table.unmount();
            meters.unmount();
            call?.unmount();
            settings?.close();
            root.remove();
        },
    };
}
