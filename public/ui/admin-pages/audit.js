// Generated from ui/admin-pages/audit.ts by npm run build:ui.
import {} from "../kit/actions.js";
import { h, svg } from "../kit/dom.js";
import { definePage, resource } from "../kit/page.js";
import { describeEvent, eventLabel, isAdminEvent } from "../views/admin-events.js";
import { engineDisplayName, readEngineManifests } from "../views/engine-names.js";
const RUNS_PAGE = 50;
const EVENTS_PAGE = 25;
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function readAudit(value) {
    if (!isRecord(value))
        throw new TypeError("The activity answer is not an object");
    return { usage: (Array.isArray(value.usage) ? value.usage : []).filter(isRecord), summary: isRecord(value.summary) ? value.summary : {} };
}
function readEvents(value) {
    if (!isRecord(value))
        throw new TypeError("The events answer is not an object");
    return { events: (Array.isArray(value.events) ? value.events : []).filter(isRecord) };
}
const data = {
    audit: resource("/api/audit?limit=1000", { validate: readAudit }),
    events: resource("/api/audit/events?limit=500", { validate: readEvents }),
    // Only the engine manifests, for the engines' names.
    engines: resource("/api/settings", { validate: readEngineManifests }),
};
// ---------------------------------------------------------------------------------------------
// Formatting, as the other admin views write it.
// Whole dollars from $100, two decimals for ordinary amounts, four below a dollar.
export function usd(value) {
    if (value === null || value === undefined)
        return "—";
    const amount = Number(value);
    if (Math.abs(amount) >= 100)
        return "$" + Math.round(amount).toLocaleString();
    if (Math.abs(amount) >= 1)
        return "$" + amount.toFixed(2);
    return "$" + amount.toFixed(4);
}
const count = (value) => Number(value || 0).toLocaleString();
// "820 ms" · "4.3 s" · "2m 05s"; nothing measured is an em dash.
export function duration(value) {
    const ms = Number(value);
    if (!Number.isFinite(ms) || ms <= 0)
        return "—";
    if (ms < 1000)
        return Math.round(ms) + " ms";
    const s = ms / 1000;
    if (s < 60)
        return s.toFixed(1) + " s";
    const m = Math.floor(s / 60);
    return `${m}m ${String(Math.round(s - m * 60)).padStart(2, "0")}s`;
}
const when = (value) => new Date(value).toLocaleString();
// ---------------------------------------------------------------------------------------------
// The runs.
const conversationOf = (run) => run.channelName || run.slug || "?";
const authorOf = (run) => run.authorName || run.authorId || "?";
// The filter choices the fetched runs offer: conversations by slug, people by id, engines by id.
function optionsOf(runs, label) {
    const channels = new Map(), users = new Map(), engines = new Set();
    for (const run of runs) {
        if (run.slug && !channels.has(run.slug))
            channels.set(run.slug, run.channelName || run.slug);
        if (run.authorId && !users.has(run.authorId))
            users.set(run.authorId, run.authorName || run.authorId);
        if (run.engine)
            engines.add(run.engine);
    }
    const byLabel = (a, b) => String(a[1]).localeCompare(String(b[1]), undefined, { sensitivity: "base" });
    return {
        channels: [...channels.entries()].sort(byLabel),
        users: [...users.entries()].sort(byLabel),
        engines: [...engines].sort().map(engine => [engine, label(engine)]),
    };
}
// A filter's value, or "" when the fetched runs no longer offer it.
const chosen = (value, entries) => (entries.some(([id]) => id === value) ? value : "");
function select(id, action, value, entries, all) {
    return h("select", { class: "audit-filter", attrs: { id }, dataset: { action } }, h("option", { attrs: { value: "", selected: value === "" } }, all), entries.map(([id, label]) => h("option", { attrs: { value: id, selected: value === id } }, label)));
}
function filtered(state, runs, options) {
    const q = state.q.trim().toLowerCase();
    const channel = chosen(state.channel, options.channels), user = chosen(state.user, options.users), engine = chosen(state.engine, options.engines);
    return runs.filter(run => {
        if (channel && (run.slug || "") !== channel)
            return false;
        if (user && (run.authorId || "") !== user)
            return false;
        if (engine && (run.engine || "") !== engine)
            return false;
        if (q && !`${run.channelName || run.slug || ""} ${run.authorName || run.authorId || ""}`.toLowerCase().includes(q))
            return false;
        return true;
    });
}
function runsTable(ctx, runs, label) {
    if (!runs.length)
        return h("div", { class: "utable" }, h("table", null, h("tbody", null, h("tr", null, h("td", { class: "audit-empty", attrs: { colspan: 6 } }, "No runs match.")))));
    const shown = runs.slice(0, ctx.state.shown);
    const estimated = runs.some(run => run.costEstimated);
    return [
        h("div", { class: "utable" }, h("table", null, h("thead", null, h("tr", null, h("th", null, "Time"), h("th", null, "Conversation"), h("th", null, "Author"), h("th", null, "Engine"), h("th", { class: "audit-right" }, "Tokens"), h("th", { class: "audit-right" }, "Est. API value"))), h("tbody", null, shown.map((run, index) => h("tr", { class: "audit-row", attrs: { tabindex: 0 }, dataset: { index, action: "open-run" } }, h("td", { class: "num audit-time" }, when(run.ts)), h("td", null, conversationOf(run)), h("td", null, authorOf(run)), h("td", null, h("code", null, (label(run.engine ?? "") || "?") + (run.taskKind && run.taskKind !== "interactive" ? " · " + run.taskKind : ""))), h("td", { class: "num audit-right" }, count((run.tokensIn || 0) + (run.tokensOut || 0))), h("td", { class: "num audit-right" }, run.costUSD == null ? "—" : usd(run.costUSD) + (run.costEstimated ? "*" : ""))))))),
        h("div", { class: "audit-foot" }, runs.length > ctx.state.shown ? h("button", { class: "ghost", attrs: { id: "audit-more", type: "button" }, dataset: { action: "more" } }, "Show more") : null, h("span", { class: "audit-count" }, `Showing ${shown.length} of ${count(runs.length)} runs${estimated ? " · * = estimated standard API-equivalent" : ""}`)),
    ];
}
// ---------------------------------------------------------------------------------------------
// The events.
function eventsTable(ctx) {
    const answer = ctx.data.events;
    if (answer.status === "error") {
        return h("div", { class: "utable events-table" }, h("table", null, h("tbody", null, h("tr", null, h("td", { class: "audit-empty", attrs: { colspan: 5 } }, `Couldn't load events: ${answer.error?.message ?? ""}`)))));
    }
    if (!answer.value)
        return null;
    const events = ctx.state.adminOnly ? answer.value.events.filter(isAdminEvent) : answer.value.events;
    const shown = events.slice(0, ctx.state.eventsShown);
    return [
        h("div", { class: "utable events-table" }, h("table", null, h("thead", null, h("tr", null, h("th", null, "Time"), h("th", null, "Event"), h("th", null, "Conversation"), h("th", null, "Who"), h("th", null, "What changed"))), h("tbody", null, shown.length
            ? shown.map(event => h("tr", null, h("td", { class: "num audit-time" }, when(event.ts)), h("td", { class: "audit-kind" }, eventLabel(event.event)), h("td", null, String(event.slug || event.channel || "—")), h("td", null, String(event.actor || event.author || "—")), h("td", { class: "audit-what" }, describeEvent(event))))
            : h("tr", null, h("td", { class: "audit-empty", attrs: { colspan: 5 } }, "No events recorded yet."))))),
        h("div", { class: "audit-foot" }, events.length > ctx.state.eventsShown ? h("button", { class: "ghost", attrs: { id: "events-more", type: "button" }, dataset: { action: "more-events" } }, "Show more") : null, h("button", { class: "ghost", attrs: { id: "events-scope", type: "button" }, dataset: { action: "scope" } }, ctx.state.adminOnly ? "Show all events" : "Admin & security only"), h("span", { class: "audit-count" }, `Showing ${shown.length} of ${count(events.length)} events`)),
    ];
}
// ---------------------------------------------------------------------------------------------
// A run's detail: the full ledger record, read-only.
function detailRows(run, label) {
    const conversation = conversationOf(run), author = authorOf(run);
    const tokensIn = run.tokensIn || 0, tokensOut = run.tokensOut || 0;
    return [
        ["Time", when(run.ts)],
        ["Conversation", conversation + (run.slug && run.slug !== conversation ? ` · ${run.slug}` : "")],
        ["Author", author + (run.authorId && run.authorId !== author ? ` · ${run.authorId}` : "")],
        ["Engine", (label(run.engine ?? "") || "?") + (run.model ? " · " + run.model : "")],
        ["Task", run.taskKind || "interactive"],
        ["Tokens", `${count(tokensIn + tokensOut)} total · ${count(tokensIn)} in · ${count(tokensOut)} out`],
        ["Estimated API value", run.costUSD == null ? "—" : usd(run.costUSD) + (run.costEstimated ? " · estimated" : "")],
        ["Duration", duration(run.durationMs)],
    ];
}
function detailDialog(run, label) {
    return h("dialog", { class: "modal-card session-card audit-session", attrs: { id: "session-modal" }, aria: { labelledby: "session-title" }, dataset: { action: "detail-backdrop" } }, h("div", { class: "session-head" }, h("h3", { attrs: { id: "session-title" } }, "Session detail"), h("button", { class: "ghost icon-btn", attrs: { id: "session-close", type: "button", title: "Close" }, aria: { label: "Close" }, dataset: { action: "close-detail" } }, "✕")), h("div", { class: "sess-detail", attrs: { id: "session-detail" } }, run
        ? detailRows(run, label).map(([key, value]) => h("div", { class: "sd-row" }, h("span", { class: "sd-k" }, key), h("span", { class: "sd-v" }, value)))
        : null));
}
// ---------------------------------------------------------------------------------------------
// The page.
const REFRESH_ICON = () => svg("svg", { attrs: { viewBox: "0 0 24 24", width: 15, height: 15, fill: "none", stroke: "currentColor", "stroke-width": 2,
        "stroke-linecap": "round", "stroke-linejoin": "round" }, aria: { hidden: true } }, svg("path", { attrs: { d: "M21 12a9 9 0 1 1-2.64-6.36" } }), svg("path", { attrs: { d: "M21 3v6h-6" } }));
function view(ctx) {
    const { state } = ctx;
    const audit = ctx.data.audit;
    const manifests = ctx.data.engines.value;
    const label = (id) => engineDisplayName(manifests, id);
    const runs = audit.status === "error" ? [] : audit.value?.usage ?? [];
    const options = optionsOf(runs, label);
    const summary = audit.value?.summary ?? {};
    return [
        h("div", { class: "view-head dash-head" }, h("div", null, h("h2", null, "Activity"), h("p", { class: "hint" }, "Full run history — newest first.")), h("div", { class: "dash-tools" }, h("button", { class: "ghost icon-btn", attrs: { id: "audit-refresh", type: "button", title: "Refresh" }, aria: { label: "Refresh" }, dataset: { action: "refresh" } }, REFRESH_ICON()))),
        h("div", { class: "audit-totals", attrs: { id: "audit-summary" } }, audit.status === "error"
            ? `Couldn't load activity: ${audit.error?.message ?? ""}`
            : audit.value
                ? `${count(summary.totalRuns)} runs all-time · ${count(summary.totalTokens)} tokens · ${usd(summary.totalCostUSD)} estimated standard API-equivalent`
                : "Loading…"),
        h("div", { class: "audit-filters" }, h("input", { class: "audit-search", attrs: { id: "audit-q", type: "search", placeholder: "Search conversation or author…", autocomplete: "off", value: state.q }, dataset: { action: "search" } }), select("audit-channel", "channel", chosen(state.channel, options.channels), options.channels, "All conversations"), select("audit-user", "user", chosen(state.user, options.users), options.users, "All users"), select("audit-engine", "engine", chosen(state.engine, options.engines), options.engines, "All engines")),
        h("div", { attrs: { id: "audit-runs" } }, audit.value && audit.status !== "error" ? runsTable(ctx, filtered(state, runs, options), label) : null),
        h("div", { class: "audit-events-head" }, h("h3", null, "Admin & security events"), h("p", { class: "hint" }, "Configuration and security changes — who changed what, newest first.")),
        h("div", { attrs: { id: "audit-events" } }, eventsTable(ctx)),
        detailDialog(state.detail, label),
    ];
}
const dialogOf = (ctx) => ctx.root.querySelector("dialog#session-modal");
function openRun(ctx, index) {
    const answer = ctx.data.audit.value;
    if (!answer)
        return;
    const label = (id) => engineDisplayName(ctx.data.engines.value, id);
    const run = filtered(ctx.state, answer.usage, optionsOf(answer.usage, label)).slice(0, ctx.state.shown)[index];
    if (!run)
        return;
    ctx.set({ detail: run });
    // After the render this change queues.
    queueMicrotask(() => {
        const dialog = dialogOf(ctx);
        if (!dialog || ctx.signal.aborted)
            return;
        if (!dialog.open)
            dialog.showModal();
        dialog.querySelector("#session-close")?.focus();
    });
}
// Shown: the admin shell's section of this view is the active one (a page mounted anywhere else is
// always shown).
const shown = (root) => !root.classList.contains("view") || root.classList.contains("active");
function reload(ctx) {
    ctx.set({ shown: RUNS_PAGE, eventsShown: EVENTS_PAGE });
    return ctx.refresh();
}
const filter = (field) => (ctx, action) => ctx.set({ [field]: action.value, shown: RUNS_PAGE });
export default definePage({
    id: "audit",
    data,
    initial: { q: "", channel: "", user: "", engine: "", shown: RUNS_PAGE, eventsShown: EVENTS_PAGE, adminOnly: true, detail: null },
    view,
    actions: {
        refresh: ctx => reload(ctx),
        search: (ctx, action) => ctx.set({ q: action.value, shown: RUNS_PAGE }),
        channel: filter("channel"),
        user: filter("user"),
        engine: filter("engine"),
        more: ctx => ctx.set(state => ({ shown: state.shown + RUNS_PAGE })),
        "more-events": ctx => ctx.set(state => ({ eventsShown: state.eventsShown + EVENTS_PAGE })),
        scope: ctx => ctx.set(state => ({ adminOnly: !state.adminOnly, eventsShown: EVENTS_PAGE })),
        "open-run": (ctx, action) => openRun(ctx, Number(action.data.index)),
        "close-detail": ctx => dialogOf(ctx)?.close(),
        // A click on the backdrop (outside the card) closes the detail.
        "detail-backdrop": (_ctx, action) => {
            const event = action.event;
            if (event.target !== action.element)
                return;
            const box = action.element.getBoundingClientRect();
            const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
            if (!inside)
                action.element.close();
        },
    },
    enter(ctx) {
        const { root, signal } = ctx;
        // A run row opens from the keyboard too (a click is its kit action).
        root.addEventListener("keydown", event => {
            const key = event.key;
            const target = event.target;
            const row = target?.nodeType === Node.ELEMENT_NODE && target.matches("tr.audit-row") ? target : null;
            if (!row || (key !== "Enter" && key !== " "))
                return;
            event.preventDefault();
            openRun(ctx, Number(row.dataset.index));
        }, { signal });
        // Opened again: the latest runs and events, from the first page. Hidden (another view, Back):
        // the run's detail closes, or its hidden modal would leave the rest of the admin inert.
        let wasShown = shown(root);
        const observer = new MutationObserver(() => {
            const now = shown(root);
            if (now === wasShown)
                return;
            wasShown = now;
            if (now)
                void reload(ctx);
            else
                dialogOf(ctx)?.close();
        });
        observer.observe(root, { attributes: true, attributeFilter: ["class"] });
        signal.addEventListener("abort", () => { observer.disconnect(); dialogOf(ctx)?.close(); }, { once: true });
    },
});
