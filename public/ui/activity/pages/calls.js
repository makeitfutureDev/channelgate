// Generated from ui/activity/pages/calls.ts by npm run build:ui.
import { ApiError } from "../../kit/api.js";
import { h } from "../../kit/dom.js";
import { activitySurface, definePage, mountPage } from "../../kit/page.js";
import { mountChrome, SESSION_ENDED } from "../chrome.js";
const surface = activitySurface();
const boot = surface.boot;
const app = document.getElementById("cg-app");
if (!app)
    throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });
// The session's API, watched: a 401 (the session is gone) ends the page. A 403 does not: the
// server answers it both when access ended and while the session's chat system is disconnected.
const ended = (error) => error instanceof ApiError && error.status === 401;
const request = async (method, path, body, options) => {
    try {
        return await surface.api.request(method, path, body, options);
    }
    catch (error) {
        if (ended(error))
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
const watched = { kind: surface.kind, release: surface.release, boot: surface.boot, api, listen: surface.listen };
const LOAD_FAILED = "Couldn’t load call history. Please try again.";
const UNAVAILABLE = "Call history is unavailable right now: your chat system may be briefly disconnected, or your access may have changed. Please try again in a moment.";
const EMPTY = "No calls recorded yet. Calls completed after this update will appear here.";
// ---------------------------------------------------------------------------------------------
// Values.
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value) => (typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "");
const count = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
function readList(value) {
    if (!isRecord(value) || !Array.isArray(value.calls))
        throw new TypeError("The calls are not a list");
    return {
        calls: value.calls.filter(isRecord).filter(call => typeof call.id === "string" && call.id).map(call => ({
            id: call.id, startedMs: count(call.startedMs), durationMs: count(call.durationMs),
            costUSD: typeof call.costUSD === "number" && Number.isFinite(call.costUSD) ? call.costUSD : null, threadCount: count(call.threadCount),
        })),
        nextCursor: typeof value.nextCursor === "string" && value.nextCursor ? value.nextCursor : null,
    };
}
function readDetail(value) {
    if (!isRecord(value))
        throw new TypeError("The call is not an object");
    return {
        summary: text(value.summary), reason: text(value.reason),
        threads: (Array.isArray(value.threads) ? value.threads : []).filter(isRecord).map(thread => ({
            channelName: text(thread.channelName), title: text(thread.title), threadTs: text(thread.threadTs),
            durationMs: count(thread.durationMs), accessible: thread.accessible === true,
        })),
    };
}
// "1m 5s", "1h 0m 12s": the server-rendered Calls page's clock.
function duration(ms) {
    const seconds = Math.floor(ms / 1000);
    return `${seconds >= 3600 ? `${Math.floor(seconds / 3600)}h ` : ""}${Math.floor(seconds % 3600 / 60)}m ${seconds % 60}s`;
}
const cost = (value) => (value === null ? "Cost outside your plan’s history window" : `~$${value.toFixed(4)} voice`);
// Why a read failed, in words for the person (an ended session says so on its own).
const refusal = (error) => (error instanceof ApiError && error.status === 403 ? UNAVAILABLE : LOAD_FAILED);
const aborted = (error) => error?.name === "AbortError";
// ---------------------------------------------------------------------------------------------
// Requests.
async function loadCalls(ctx, reset) {
    if (ctx.state.loading || ctx.state.ended)
        return;
    const cursor = reset ? null : ctx.state.nextCursor;
    ctx.set({ loading: true, notice: "Loading calls…" });
    try {
        const data = readList(await api.get(`/api/calls${cursor ? `?before=${encodeURIComponent(cursor)}` : ""}`, { signal: ctx.signal }));
        if (ctx.state.ended)
            return;
        ctx.set(state => {
            const calls = reset ? data.calls : [...state.calls, ...data.calls];
            return {
                calls, nextCursor: data.nextCursor, loading: false, notice: calls.length ? "" : EMPTY,
                ...(reset ? { generation: state.generation + 1, details: {} } : {}),
            };
        });
    }
    catch (error) {
        if (ctx.state.ended || aborted(error))
            return;
        ctx.set({ loading: false, notice: refusal(error) });
    }
}
// A call's summary, read once: an opened call that is loading or loaded is not read again.
async function loadDetail(ctx, id) {
    const current = ctx.state.details[id];
    if (ctx.state.ended || current?.status === "loading" || current?.status === "ready")
        return;
    const generation = ctx.state.generation;
    const put = (detail) => ctx.set(state => (state.generation === generation ? { details: { ...state.details, [id]: detail } } : {}));
    put({ status: "loading" });
    try {
        const data = readDetail(await api.get(`/api/calls/${encodeURIComponent(id)}`, { signal: ctx.signal }));
        if (!ctx.state.ended)
            put({ status: "ready", data });
    }
    catch (error) {
        if (ctx.state.ended || aborted(error))
            return;
        put({ status: "error", message: refusal(error) });
    }
}
// ---------------------------------------------------------------------------------------------
// Views.
function threadItem(call, thread, index) {
    const label = `${thread.channelName}${thread.title ? ` — ${thread.title}` : ""} · ${thread.threadTs}`;
    const here = h("span", null, ` · ${duration(thread.durationMs)} here`);
    if (thread.accessible === true) {
        const href = `${boot.base}/calls/${encodeURIComponent(call.id)}/thread/${index}`;
        return h("li", null, h("a", { attrs: { href, target: "_blank", rel: "noopener noreferrer" } }, label), here);
    }
    // Lost access (or unknown): show what the call visited, never a link to it.
    return h("li", null, h("span", { class: "call-history-thread-unavailable" }, label), h("span", null, " · no longer accessible"), here);
}
function detailView(call, detail) {
    if (!detail)
        return [];
    if (detail.status === "loading")
        return ["Loading summary…"];
    if (detail.status === "error") {
        return [h("p", null, detail.message),
            h("button", { attrs: { type: "button" }, dataset: { action: "call-retry", call: call.id } }, "Retry summary")];
    }
    const { data } = detail;
    return [
        h("h2", null, "Call summary"),
        h("p", { class: "call-history-summary" }, data.summary),
        data.reason ? h("p", null, `Ended: ${data.reason}`) : null,
        h("h2", null, "Threads visited"),
        data.threads.length ? h("ul", null, data.threads.map((thread, index) => threadItem(call, thread, index))) : h("p", null, "This call did not enter a thread."),
    ];
}
function card(state, call) {
    const started = new Date(call.startedMs);
    return h("details", { class: "call-history-card", dataset: { key: `${state.generation}:${call.id}`, call: call.id } }, h("summary", null, h("time", { attrs: { datetime: started.toISOString() } }, started.toLocaleString()), h("span", null, duration(call.durationMs)), h("span", null, cost(call.costUSD)), h("span", null, `${call.threadCount} thread${call.threadCount === 1 ? "" : "s"}`)), h("div", { class: "call-history-detail" }, detailView(call, state.details[call.id])));
}
function view(state) {
    // A new Refresh button once the session has ended: the one that ended it may still be busy, and
    // the kit re-enables a busy button when its action settles.
    const refresh = h("button", { class: "order-button", attrs: { id: "calls-refresh", type: "button", disabled: state.loading || state.ended }, dataset: { action: "calls-refresh", key: state.ended ? "refresh-ended" : "refresh" } }, "Refresh");
    return h("section", { class: "calls-page", aria: { label: "Call history" } }, h("div", { class: "calls-head" }, h("h1", null, "Calls"), refresh), h("p", { class: "calls-copy" }, "Your completed calls · estimated voice cost in USD. Agent tasks dispatched during a call are billed separately. Expand a call for its summary and thread posts."), h("p", { class: "calls-copy" }, "History starts with calls completed after this update."), h("p", { attrs: { id: "calls-status", role: "status" }, aria: { live: "polite" } }, state.ended ? [SESSION_ENDED, " ", h("a", { class: "calls-signin", attrs: { href: "/activity/login" } }, "Sign in")] : state.notice), h("div", { attrs: { id: "call-history" } }, state.ended ? [] : state.calls.map(call => card(state, call))), h("button", { class: "order-button", attrs: { id: "calls-more", type: "button", hidden: state.ended || state.nextCursor === null, disabled: state.loading }, dataset: { action: "calls-more" } }, "Load older calls"));
}
// ---------------------------------------------------------------------------------------------
// The page.
// A call is read when it is opened. `toggle` does not bubble, so the page listens while capturing.
let onToggle = null;
const page = definePage({
    id: "calls",
    data: {},
    initial: { calls: [], nextCursor: null, loading: false, notice: "Loading calls…", generation: 0, details: {}, ended: false },
    view: ctx => view(ctx.state),
    actions: {
        "calls-refresh": ctx => loadCalls(ctx, true),
        "calls-more": ctx => loadCalls(ctx, false),
        "call-retry": (ctx, action) => loadDetail(ctx, action.data.call ?? ""),
    },
    enter(ctx) {
        onToggle = event => {
            const details = event.target;
            if (details?.localName !== "details" || !details.classList.contains("call-history-card") || !details.open)
                return;
            const id = details.dataset.call;
            if (id)
                void loadDetail(ctx, id);
        };
        ctx.root.addEventListener("toggle", onToggle, true);
        return loadCalls(ctx, true);
    },
    leave(ctx) {
        if (onToggle)
            ctx.root.removeEventListener("toggle", onToggle, true);
    },
});
const mounted = mountPage(chrome.main, page, watched);
// Nothing of the person's calls stays on screen once the session has ended.
chrome.onEnd(() => mounted.ctx.set({ ended: true, calls: [], nextCursor: null, details: {}, loading: false, notice: "" }));
