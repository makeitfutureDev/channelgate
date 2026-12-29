// Generated from ui/views/automation-board.ts by npm run build:ui.
// The Automations board and the ROI page both dashboards show: one view, mounted by Activity
// (ui/activity/pages/automations.ts and roi.ts) and by the admin dashboard (public/app.js). A port
// of src/web/automation-board.js (which the legacy pages keep using until they retire): the same
// filters, cards, detail, run history, settings form and ROI tables, built with the kit's h() and
// svg(), so every value the server sends is a text node or an attribute, never markup.
//
//   mountAutomationBoard(root, { api, page, endpoints, prefs?, adminConsole?, hrefs?, conversationHref? })
//
// - `api` is the caller's API client: it decides the surface (the Activity session and its
//   X-CG-CSRF, or the admin marker X-CG-Request); this view never names one.
// - `endpoints.base` is where the board lives (`/api/automations` on Activity,
//   `/api/automation-board` on the admin dashboard): GET base/board?days=, GET base/roi?days=,
//   POST base/roi/(skill|default) and POST base/<channel>/<id>/(update|run|acknowledge|delete|roi),
//   GET base/<channel>/<id>/runs. `endpoints.preferences` with `preferencesMethod` saves the
//   person's day ranges (ui/contracts/automations.ts).
// - `prefs` are the person's saved ranges when the caller already has them (Activity's boot);
//   without them the view reads `endpoints.preferences` first. A range is kept on the person's
//   record, never in the browser; where there is no record (an administrator account linked to no
//   chat user) the choice lasts for this tab.
// - `conversationHref(channelId)` is a link that opens a conversation in its chat system (Activity's
//   open redirect), or null; a run links to its thread only through the server's stored `url`.
// - The open automation lives in the hash, `#automation=<conversation>/<id>`, with `&tab=` naming
//   the tab to open (overview, runs or settings: the chat's ⏰ Automation button opens settings).
// - After every load the board reports its "Needs attention" count to the menu's badge
//   (./automation-attention.ts), so the badge follows an acknowledgement at once.
// - A 403 on an organization-wide ROI write (the default rate, a skill's values) is the answer a
//   member gets: the ROI inputs turn read-only for the tab and say who can change them.
import { API_CONVERSATION_ID, AUTOMATION_BOARD_DAYS, AUTOMATION_DEFAULT_PREFERENCES, AUTOMATION_ROI_DAYS, } from "../contracts/automations.js";
import { ApiError } from "../kit/api.js";
import { h, svg } from "../kit/dom.js";
import { markClean, markDirty } from "../kit/release.js";
import { reportAutomationAttention } from "./automation-attention.js";
import { FAILURE_DESTINATION_CHOICES, FAILURE_NOTE, FAILURE_THREAD_PLACEHOLDER, FAILURE_WEBHOOK_HINT, REMINDER_FAILURE_HINT, RESULT_POLICY_HINT, SIMPLE_FAILURE_LABEL, START_CHOICES, failureDestinationOf, failurePayload, failurePingChoices, failureWebhookPlaceholder, notificationFacts, notifyChoices, ownerField, personChoices, } from "./automation-failure.js";
export const REFRESH_MS = 60_000;
function el(tag, attrs, ...kids) {
    const plain = {}, aria = {};
    const listeners = [];
    let className, text, vars;
    for (const [key, value] of Object.entries(attrs ?? {})) {
        if (value === undefined || value === null || value === false)
            continue;
        if (key === "class")
            className = String(value);
        else if (key === "text")
            text = String(value);
        else if (key === "vars")
            vars = value;
        else if (typeof value === "function")
            listeners.push([key.slice(2), value]);
        else if (key.startsWith("aria-"))
            aria[key.slice(5)] = value;
        else
            plain[key] = value;
    }
    const node = h(tag, { class: className, attrs: plain, aria, vars }, text, ...kids);
    for (const [type, listener] of listeners)
        node.addEventListener(type, listener);
    return node;
}
const ICONS = {
    alert: ["M8 2.2 14.5 13.5h-13z", "M8 6.5v3M8 11.4v.1"],
    inbox: ["M2 9.5 4 3.5h8l2 6v3H2z", "M2 9.5h3.5l1 1.5h3l1-1.5H14"],
    x: [["circle", 8, 8, 6], "m5.8 5.8 4.4 4.4M10.2 5.8l-4.4 4.4"],
    check: [["circle", 8, 8, 6], "m5.3 8.2 1.8 1.8 3.6-3.8"],
    pause: ["M6 4v8M10 4v8"],
    user: [["circle", 8, 5.5, 2.6], "M3 13.5c.6-2.6 2.6-3.8 5-3.8s4.4 1.2 5 3.8"],
    layers: ["m8 2 6 3.2-6 3.2-6-3.2z", "m2 8.2 6 3.2 6-3.2M2 11l6 3.2 6-3.2"],
    hash: ["M6 2.5 5 13.5M11 2.5l-1 11M2.8 6h11M2.2 10.5h11"],
    clock: [["circle", 8, 8, 6], "M8 4.8V8l2.3 1.5"],
    send: ["M14 2 7 9M14 2 9.6 14 7 9 2 6.4z"],
    spark: ["M8 2v3M8 11v3M2 8h3M11 8h3M4 4l1.8 1.8M10.2 10.2 12 12M12 4l-1.8 1.8M5.8 10.2 4 12"],
    play: ["M5 3.2v9.6L12.8 8z"],
    edit: ["M10.6 2.8 13.2 5.4 6 12.6l-3.2.6.6-3.2z"],
    dots: [["circle", 3.5, 8, 0.9], ["circle", 8, 8, 0.9], ["circle", 12.5, 8, 0.9]],
    back: ["M13 8H3M7 4 3 8l4 4"],
    search: [["circle", 7, 7, 4.5], "m10.5 10.5 3 3"],
    copy: [["rect", 5.5, 5.5, 8, 8, 1.5], "M3.5 10.5h-1v-8h8v1"],
    ext: ["M9 2.5h4.5V7M13.5 2.5 7 9M11.5 9.5v4h-9v-9h4"],
    task: [["rect", 2.5, 2.5, 11, 11, 2.5], "m5.5 8.2 1.7 1.7 3.4-3.6"],
    bell: ["M4 11.5V7.2a4 4 0 0 1 8 0v4.3l1 1H3z", "M6.6 14h2.8"],
    loop: ["M3 8a5 5 0 0 1 8.6-3.5L13 6M13 8a5 5 0 0 1-8.6 3.5L3 10", "M13 2.5V6H9.5M3 13.5V10h3.5"],
    api: ["M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"],
    refresh: ["M13 8a5 5 0 1 1-1.5-3.6L13 6", "M13 2.5V6H9.5"],
    trend: ["M2 12.5 6 8l2.5 2.5L14 4.5", "M10.5 4.5H14V8"],
    trash: ["M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 9h5.8l.6-9"],
};
function icon(name, cls) {
    const shapes = (ICONS[name] ?? []).map(shape => typeof shape === "string" ? svg("path", { attrs: { d: shape } })
        : shape[0] === "circle" ? svg("circle", { attrs: { cx: shape[1], cy: shape[2], r: shape[3] } })
            : svg("rect", { attrs: { x: shape[1], y: shape[2], width: shape[3], height: shape[4], rx: shape[5] } }));
    return el("span", { class: "ab-ico" + (cls ? " " + cls : ""), "aria-hidden": "true" }, svg("svg", { attrs: { viewBox: "0 0 16 16" } }, shapes));
}
const kindIcon = (kind) => kind === "Reminder" ? "bell" : kind === "Thread loop" ? "loop" : kind === "API" ? "api" : "task";
// ---------------------------------------------------------------------------------------------
// Formatting (pure).
export const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
function span(ms) {
    const m = Math.round(Math.abs(ms) / 60000);
    if (m < 1)
        return "less than a minute";
    if (m < 60)
        return m + "m";
    const hrs = Math.floor(m / 60);
    if (hrs < 24)
        return hrs + "h" + (m % 60 ? " " + (m % 60) + "m" : "");
    const d = Math.floor(hrs / 24);
    return d + "d" + (hrs % 24 && d < 3 ? " " + (hrs % 24) + "h" : "");
}
const rel = (iso) => { if (!iso)
    return ""; const ms = Date.parse(iso) - Date.now(); return ms >= 0 ? "in " + span(ms) : span(ms) + " ago"; };
const stamp = (iso) => iso ? new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";
const shortDate = (iso) => iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" }) : "";
export const money = (n, digits) => typeof n === "number" ? "$" + n.toFixed(digits ?? (n >= 10 ? 2 : n >= 1 ? 2 : 4)) : "—";
// ROI figures: whole dollars from 1,000 up, hours as minutes below one hour, ROI as a multiple.
export const usd = (n) => typeof n !== "number" ? "—" : (n < 0 ? "−" : "") + "$" + Math.abs(n).toLocaleString("en-US", Math.abs(n) >= 1000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const hrs = (n) => typeof n !== "number" ? "—" : n > 0 && n < 1 ? Math.round(n * 60) + " min" : (n >= 100 ? Math.round(n).toLocaleString("en-US") : String(Math.round(n * 10) / 10)) + " h";
export const mult = (n) => typeof n !== "number" ? "—" : (n < 0 ? "−" : "") + Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: Math.abs(n) >= 100 ? 0 : 1 }) + "×";
const netTone = (n) => typeof n !== "number" ? "idle" : n > 0 ? "ok" : n < 0 ? "fail" : "idle";
const pct = (r) => r === null || r === undefined ? "—" : Math.round(r * 100) + "%";
const dur = (ms) => { const s = Math.round((ms || 0) / 1000); return s >= 60 ? Math.floor(s / 60) + "m " + (s % 60) + "s" : s + "s"; };
const initials = (name) => String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join("") || "?";
const windowWords = (days) => days === 1 ? "last 24 hours" : "last " + days + " days";
const RUN_LABEL = { succeeded: "Succeeded", "no-op": "Nothing to do", failed: "Failed", blocked: "Blocked", interrupted: "Interrupted", unreported: "Unreported", completed: "Completed", skipped: "Skipped", running: "Running", queued: "Queued" };
const DELIVERY_LABEL = { delivered: "Delivered", suppressed: "Not posted (by rule)", pending: "Pending", failed: "Not delivered" };
const HEALTH_LABEL = { broken: "Broken", degraded: "Degraded", healthy: "Healthy", paused: "Paused" };
const runTone = (s) => s === "succeeded" || s === "no-op" ? "ok" : s === "running" || s === "queued" ? "live" : s === "blocked" || s === "unreported" ? "warn" : s === "failed" || s === "interrupted" ? "fail" : "idle";
const deliveryTone = (d) => d === "delivered" ? "ok" : d === "failed" ? "fail" : d === "pending" ? "warn" : "idle";
// What each colour of the run strip means, for the detail page's legend (in the order shown).
const STRIP_RUN = { ok: "Succeeded", noop: "Nothing to do", done: "Finished (not judged)", warn: "Blocked or unreported", fail: "Failed", live: "Running", skip: "Skipped" };
const STRIP_DELIVERY = { ok: "Posted", quiet: "Not posted (by rule)", warn: "Pending", fail: "Posting failed", live: "Posting", none: "Nothing posted" };
const runLabel = (s) => RUN_LABEL[s || ""] || s || "";
// A run's own stored link (an https URL the server supplied), or "".
export const storedUrl = (url) => (typeof url === "string" && /^https:\/\/[^\s"'<>]+$/.test(url) ? url : "");
// Run now has one user-facing 503 from the scheduler. Other 503s can come from an upstream service.
export function failureText(error) {
    if (error instanceof ApiError) {
        const body = error.body && typeof error.body === "object" ? error.body : {};
        const said = typeof body.error === "string" ? body.error : "";
        if (error.status === 503 && said === "The chat platform for this conversation is not connected right now.")
            return said;
        if (said && error.status !== 503 && said.length < 300 && !/^(unavailable|forbidden)$/i.test(said) && !/^Activity is unavailable/.test(said))
            return said;
        if (error.status === 401 || error.status === 403)
            return "Your session or access to this conversation has ended. Reload the page.";
        if (error.status === 404)
            return "That automation no longer exists.";
    }
    return "Couldn’t reach the gateway. Try again.";
}
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
// The answers as this view reads them.
export function readBoard(value) {
    if (!isRecord(value) || !Array.isArray(value.automations) || !isRecord(value.kpis) || !isRecord(value.counts) || !isRecord(value.roi))
        throw new TypeError("The board answer is incomplete");
    return { ...value, conversations: Array.isArray(value.conversations) ? value.conversations : [] };
}
export function readRoi(value) {
    if (!isRecord(value) || !isRecord(value.totals) || !isRecord(value.viewer))
        throw new TypeError("The ROI answer is incomplete");
    for (const key of ["automations", "api", "skills"])
        if (!isRecord(value[key]) || !Array.isArray(value[key].items))
            throw new TypeError("The ROI answer is incomplete");
    return value;
}
export function readPreferences(value) {
    const record = isRecord(value) ? value : {};
    const days = AUTOMATION_BOARD_DAYS.includes(Number(record.automationDays)) ? Number(record.automationDays) : AUTOMATION_DEFAULT_PREFERENCES.automationDays;
    const roiDays = AUTOMATION_ROI_DAYS.includes(Number(record.roiDays)) ? Number(record.roiDays) : AUTOMATION_DEFAULT_PREFERENCES.roiDays;
    return { automationDays: days, roiDays };
}
// ---------------------------------------------------------------------------------------------
// The view.
export function mountAutomationBoard(root, options) {
    const { api, endpoints } = options;
    const roiPage = options.page === "roi";
    const hrefs = options.hrefs ?? {};
    const known = options.prefs ? readPreferences(options.prefs) : null;
    const state = {
        board: null, error: "", loading: true, days: known?.automationDays ?? AUTOMATION_DEFAULT_PREFERENCES.automationDays,
        view: "attention", q: "", sort: "urgent", conv: new Set(), trigger: new Set(), kind: new Set(), problem: new Set(), owner: new Set(),
        detail: null, tab: "overview", runs: new Map(), openRun: "", busy: new Set(),
        roi: null, roiDays: known?.roiDays ?? AUTOMATION_DEFAULT_PREFERENCES.roiDays, roiEdit: "", dirty: false,
        // An organization-wide ROI write was refused: this person may not change ROI inputs.
        roiReadOnly: false, ended: "",
    };
    const cleanups = [];
    // ── data ──────────────────────────────────────────────────────────────────────────────────
    async function request(method, path, body) {
        if (state.ended)
            throw new Error(state.ended);
        try {
            return await api.request(method, endpoints.base + path, body);
        }
        catch (error) {
            throw Object.assign(new Error(failureText(error)), { status: error instanceof ApiError ? error.status : 0 });
        }
    }
    const post = (path, body) => request("POST", path, body ?? {});
    const itemPath = (a, action) => "/" + encodeURIComponent(a.channelId || "") + "/" + encodeURIComponent(a.id) + "/" + action;
    async function load(quiet) {
        if (state.ended)
            return;
        if (!quiet) {
            state.loading = true;
            paint();
        }
        try {
            if (roiPage)
                state.roi = readRoi(await request("GET", "/roi?days=" + state.roiDays));
            else {
                state.board = readBoard(await request("GET", "/board?days=" + state.days));
                reportAutomationAttention(state.board.attention);
            }
            state.error = "";
        }
        catch (error) {
            state.error = error.message;
        }
        state.loading = false;
        if (state.detail && state.board && !findItem(state.detail))
            state.detail = null;
        paint();
    }
    const keyOf = (a) => a.channelId + "/" + a.id;
    // An automation whose conversation the agent was removed from is read only for everyone the
    // board shows it to (its creator), whatever their rights would be with the agent there.
    const HELD_RUNS = "Its runs open again once the bot is back in this conversation.";
    const botRef = () => state.board?.botName ? "@" + String(state.board.botName).replace(/^@/, "") : "the bot";
    const heldNote = () => "The bot is no longer in this conversation, so this automation's runs are not posted and it is read only here. Add " + botRef() + " back to the conversation"
        + (state.board?.botName ? " (/invite " + botRef() + ")" : "") + " to change, run or acknowledge it.";
    const refusedTitle = (a) => a.agentAbsent ? "Add the bot back to the conversation first" : "Only the creator or an admin can do this";
    const findItem = (key) => state.board?.automations.find(a => keyOf(a) === key) || null;
    async function loadRuns(a, force) {
        const key = keyOf(a);
        if (state.runs.has(key) && !force)
            return;
        // Its conversation cannot be opened while the agent is out of it (the server refuses it too).
        if (a.agentAbsent) {
            state.runs.set(key, { loading: false, runs: [], error: HELD_RUNS });
            paint();
            return;
        }
        state.runs.set(key, { loading: true, runs: [] });
        paint();
        try {
            state.runs.set(key, { loading: false, runs: (await request("GET", itemPath(a, "runs"))).runs || [] });
        }
        catch (error) {
            state.runs.set(key, { loading: false, runs: [], error: error.message });
        }
        paint();
    }
    // The person's day ranges: saved on their record; a range the server cannot keep (no record to
    // keep it on, or a refused write) still holds for this tab.
    async function readSavedPreferences() {
        try {
            const saved = readPreferences(await api.request("GET", endpoints.preferences));
            state.days = saved.automationDays;
            state.roiDays = saved.roiDays;
        }
        catch { /* the defaults, for this tab */ }
    }
    async function savePreferences(update) {
        try {
            await api.request(endpoints.preferencesMethod, endpoints.preferences, update);
        }
        catch (error) {
            if (error instanceof ApiError && (error.code === "preference_unlinked" || error.status === 409))
                return;
            if (!state.ended)
                toast("The range applies to this page, but it couldn’t be saved: " + failureText(error), "fail");
        }
    }
    function chooseDays(days) { state.days = days; void savePreferences({ days }); void load(true); }
    function chooseRoiDays(days) { state.roiDays = days; void savePreferences({ roiDays: days }); void load(true); }
    // ── toasts and confirmation ───────────────────────────────────────────────────────────────
    const toastHost = el("div", { class: "ab-toasts", role: "status", "aria-live": "polite" });
    function toast(text, tone) {
        const t = el("div", { class: "ab-toast" + (tone ? " ab-" + tone : "") }, text);
        toastHost.append(t);
        setTimeout(() => t.remove(), 5200);
    }
    // A modal <dialog>: an open one holds a reload back (ui/kit/release.ts) until it is answered, and
    // holds the view's repaint back too (a repaint would detach it unanswered); the held paint runs
    // when it closes.
    let heldPaint = false;
    function confirmBox({ title, body, ok, danger }) {
        return new Promise(resolve => {
            let answer = false;
            const okBtn = el("button", { type: "button", class: "ab-btn " + (danger ? "ab-danger" : "ab-primary"), onclick: () => { answer = true; dialog.close(); } }, ok);
            const dialog = el("dialog", { class: "ab-modal", "aria-label": title, onclick: (e) => { if (e.target === dialog)
                    dialog.close(); } }, el("div", { class: "ab-modal-card" }, el("h3", { text: title }), el("p", { text: body }), el("div", { class: "ab-modal-actions" }, el("button", { type: "button", class: "ab-btn", onclick: () => dialog.close() }, "Cancel"), okBtn)));
            dialog.addEventListener("close", () => {
                dialog.remove();
                resolve(answer);
                if (heldPaint) {
                    heldPaint = false;
                    paint();
                }
            });
            root.append(dialog);
            dialog.showModal();
            okBtn.focus();
        });
    }
    // ── actions (every one is re-authorized by the server) ────────────────────────────────────
    async function act(a, action, body, done) {
        const key = keyOf(a) + ":" + action;
        if (state.busy.has(key))
            return;
        state.busy.add(key);
        paint();
        try {
            await post(itemPath(a, action), body || {});
            if (done)
                toast(done, "ok");
            await load(true);
            if (state.runs.has(keyOf(a)))
                void loadRuns(a, true);
        }
        catch (error) {
            toast(error.message, "fail");
        }
        finally {
            state.busy.delete(key);
            paint();
        }
    }
    const setEnabled = (a, enabled) => act(a, "update", { enabled }, enabled ? "“" + a.title + "” is on again." : "“" + a.title + "” is paused.");
    async function runNow(a) {
        const yes = await confirmBox({ title: "Run “" + a.title + "” now?",
            body: "The agent runs this automation again right away and posts the result in " + a.conversation + ". It costs a run" + (a.problem?.key === "interrupted" ? ", and actions the interrupted run already took (emails, updates) can happen twice." : " and may repeat external actions such as emails or record updates."),
            ok: "Run now" });
        if (yes)
            await act(a, "run", {}, "Started. The result is posted in " + a.conversation + " when the run finishes.");
        setTimeout(() => { void load(true); }, 4000);
    }
    async function remove(a) {
        const yes = await confirmBox({ title: "Delete “" + a.title + "”?", body: "It stops running for good. Its run history is kept.", ok: "Delete", danger: true });
        if (!yes)
            return;
        if (state.detail === keyOf(a))
            state.detail = null;
        await act(a, "delete", {}, "Deleted “" + a.title + "”.");
    }
    // Acknowledge: the error was looked at and handled, so the automation shows healthy again.
    // The run history keeps every outcome; only the verdict changes.
    async function acknowledge(a, opts) {
        const { runId, undo, quiet } = opts || {};
        const key = keyOf(a) + ":acknowledge";
        if (state.busy.has(key))
            return false;
        state.busy.add(key);
        if (!quiet)
            paint();
        try {
            const out = await post(itemPath(a, "acknowledge"), { ...(runId ? { runId } : {}), ...(undo ? { undo: true } : {}) });
            if (!quiet) {
                toast(undo ? "The error is open again." : runId ? "Error acknowledged." : (out?.acknowledged ?? 0) > 1 ? plural(out.acknowledged, "error") + " acknowledged on “" + a.title + "”." : "“" + a.title + "” is marked as handled.", "ok");
                await load(true);
                if (state.runs.has(keyOf(a)))
                    void loadRuns(a, true);
            }
            return true;
        }
        catch (error) {
            toast(error.message, "fail");
            return false;
        }
        finally {
            state.busy.delete(key);
            if (!quiet)
                paint();
        }
    }
    async function acknowledgeMany(items) {
        const yes = await confirmBox({ title: "Acknowledge " + plural(items.length, "automation") + "?",
            body: "Marks every open error on " + (items.length === 1 ? "“" + items[0].title + "”" : "these automations") + " as handled, so they show healthy until a new run fails. Nothing runs, and the run history keeps the errors.", ok: "Acknowledge" });
        if (!yes)
            return;
        let done = 0;
        for (const a of items)
            if (await acknowledge(a, { quiet: true }))
                done += 1;
        if (done)
            toast(plural(done, "automation") + " marked as handled.", "ok");
        await load(true);
    }
    const ackBusy = (a) => state.busy.has(keyOf(a) + ":acknowledge");
    function doFixAction(a, action) {
        if (action === "run-now")
            return runNow(a);
        if (action === "enable")
            return setEnabled(a, true);
        if (action === "pause")
            return setEnabled(a, false);
        if (action === "edit")
            return openDetail(a, "settings");
        if (action === "open-runs")
            return openDetail(a, "runs");
        if (action === "details")
            return openDetail(a, "overview");
        return undefined;
    }
    const ACTION_LABEL = { "run-now": "Run now", enable: "Turn back on", pause: "Pause", edit: "Edit instructions", "open-runs": "Open runs" };
    const allowed = (a, action) => action === "open-runs" || action === "details" || (action === "run-now" ? a.canRunNow : a.canEdit);
    function primaryAction(a) {
        // When the first step is something only a person can do (re-invite the bot, renew a login),
        // the button opens the fix steps instead of skipping ahead to a later action.
        if (a.fix?.length && !a.fix[0].action)
            return { action: "details", label: "How to fix" };
        const step = (a.fix || []).find(s => s.action && allowed(a, s.action) && s.action !== "open-runs") || (a.fix || []).find(s => s.action);
        if (!step?.action)
            return null;
        return { action: step.action, label: step.action === "open-runs" ? "Review" : a.problem?.key === "interrupted" && step.action === "enable" ? "Review & turn on" : ACTION_LABEL[step.action] };
    }
    // ── navigation ────────────────────────────────────────────────────────────────────────────
    // The open automation lives in the URL hash, so Back returns to the board and a link opens it.
    // `#automation=<channel/id>` opens one automation; `&tab=settings` (the chat's ⏰ Automation
    // button) opens it on that tab.
    function parseHash(hash) {
        const m = /^#automation=([^&]+)(?:&tab=(overview|runs|settings))?$/.exec(hash || "");
        if (!m)
            return { key: null, tab: "" };
        try {
            return { key: decodeURIComponent(m[1]), tab: m[2] || "" };
        }
        catch {
            return { key: null, tab: "" };
        }
    }
    function openDetail(a, tab) {
        state.detail = keyOf(a);
        state.tab = tab || "overview";
        state.openRun = "";
        const target = "#automation=" + encodeURIComponent(state.detail);
        if (location.hash !== target) {
            try {
                history.pushState(null, "", target);
            }
            catch { /* ignore */ }
        }
        if (state.tab === "runs" || state.tab === "overview")
            void loadRuns(a);
        paint();
        globalThis.scrollTo?.(0, 0);
    }
    function closeDetail() {
        state.detail = null;
        settle();
        if (location.hash) {
            try {
                history.pushState(null, "", location.pathname + location.search);
            }
            catch { /* ignore */ }
        }
        paint();
    }
    function fromHash() {
        if (roiPage || state.ended)
            return;
        const { key, tab } = parseHash(location.hash);
        if (key === state.detail && (!tab || tab === state.tab))
            return;
        state.detail = key;
        state.tab = tab || "overview";
        state.openRun = "";
        const a = key && findItem(key);
        if (a)
            void loadRuns(a);
        paint();
    }
    globalThis.addEventListener("popstate", fromHash);
    globalThis.addEventListener("hashchange", fromHash);
    cleanups.push(() => { globalThis.removeEventListener("popstate", fromHash); globalThis.removeEventListener("hashchange", fromHash); });
    // ── filtering ─────────────────────────────────────────────────────────────────────────────
    const VIEWS = [
        { id: "attention", label: "Needs attention", icon: "alert", test: a => a.attention },
        { id: "not-delivered", label: "Not delivered", icon: "inbox", test: a => a.group === "not-delivered" },
        { id: "failing", label: "Failing", icon: "x", test: a => a.group === "failing" },
        { id: "mine", label: "Created by me", icon: "user", test: a => a.mine },
        { id: "paused", label: "Paused", icon: "pause", test: a => a.health === "paused" },
        { id: "all", label: "Everything", icon: "layers", test: () => true },
    ];
    const TRIGGER_LABEL = { api: "API", scheduled: "Scheduled" };
    const triggerOf = (a) => TRIGGER_LABEL[a.trigger] || "Scheduled";
    const owner = (a) => a.createdByName || (a.kind === "API" ? "API" : a.createdBy ? "Unknown person" : "—");
    function facetsMatch(a, skip) {
        if (skip !== "conv" && state.conv.size && !state.conv.has(a.channelId))
            return false;
        if (skip !== "trigger" && state.trigger.size && !state.trigger.has(triggerOf(a)))
            return false;
        if (skip !== "kind" && state.kind.size && !state.kind.has(a.kind))
            return false;
        if (skip !== "problem" && state.problem.size && !state.problem.has(a.problem?.label || "No problem"))
            return false;
        if (skip !== "owner" && state.owner.size && !state.owner.has(owner(a)))
            return false;
        const q = state.q.trim().toLowerCase();
        if (q && ![a.title, a.conversation, a.instructions, a.problem?.message, a.problem?.label, a.lastRun?.error, a.lastRun?.id, owner(a), a.kind].join("\n").toLowerCase().includes(q))
            return false;
        return true;
    }
    const HEALTH_RANK = { broken: 0, degraded: 1, healthy: 2, paused: 3 };
    const SORTS = {
        urgent: (x, y) => HEALTH_RANK[x.health] - HEALTH_RANK[y.health] || Number(y.group === "not-delivered") - Number(x.group === "not-delivered") || y.streak - x.streak || String(x.problem?.since || "").localeCompare(String(y.problem?.since || "")) || x.title.localeCompare(y.title),
        name: (x, y) => x.title.localeCompare(y.title),
        next: (x, y) => String(x.nextRun || "9").localeCompare(String(y.nextRun || "9")),
        success: (x, y) => (x.stats.successRate ?? 2) - (y.stats.successRate ?? 2),
        cost: (x, y) => y.stats.costUsd - x.stats.costUsd,
        roi: (x, y) => Number(y.roi.configured) - Number(x.roi.configured) || y.roi.valueUsd - x.roi.valueUsd || x.title.localeCompare(y.title),
    };
    function visibleItems() {
        const view = VIEWS.find(v => v.id === state.view) || VIEWS[0];
        return (state.board?.automations || []).filter(a => view.test(a) && facetsMatch(a)).sort(SORTS[state.sort] || SORTS.urgent);
    }
    // ── painting ──────────────────────────────────────────────────────────────────────────────
    const pill = (text, tone) => el("span", { class: "ab-pill ab-" + tone }, el("span"), text);
    function statusPill(a) {
        if (a.health === "paused")
            return pill("Paused", "idle");
        if (a.problem?.key === "undeliverable")
            return pill("Undeliverable", "fail");
        if (a.problem?.outcome === "delivery")
            return pill(a.problem.key === "delivery_retrying" ? "Retrying delivery" : "Not delivered", a.health === "broken" ? "fail" : "warn");
        if (a.problem?.key === "blocked")
            return pill("Blocked", "warn");
        if (a.problem?.key === "interrupted")
            return pill("Interrupted", "fail");
        if (a.problem)
            return pill(a.health === "broken" ? "Failing" : "Degraded", a.health === "broken" ? "fail" : "warn");
        if (a.running)
            return pill("Running", "live");
        return pill(a.lastRun ? "Healthy" : "No runs yet", a.lastRun ? "ok" : "idle");
    }
    function asideNote(a) {
        if (a.agentAbsent)
            return "Bot not in the conversation";
        if (a.streak > 1)
            return a.streak + " in a row";
        if (a.problem?.key === "blocked" && a.problem.since)
            return "Waiting " + span(Date.now() - Date.parse(a.problem.since));
        if (a.health === "paused")
            return "";
        if (a.running)
            return "Running now";
        return "";
    }
    // The two-row strip: each column is one run, oldest first. The top row is the run itself, the
    // bottom row the delivery of its result; both rows are labelled, and the large strip (the detail
    // page) adds a legend of the colours it actually shows.
    function strip(cells, big) {
        const wrap = el("div", { class: "ab-strip ab-strip-labeled" + (big ? " ab-strip-big" : ""), role: "img", "aria-label": "Last " + cells.length + " runs: top row is the run, bottom row the delivery" });
        const top = el("div", { class: "ab-strip-row" }), bottom = el("div", { class: "ab-strip-row" });
        const pad = Math.max(0, 30 - cells.length);
        for (let i = 0; i < pad; i++) {
            top.append(el("span", { class: "c-empty" }));
            bottom.append(el("span", { class: "c-empty" }));
        }
        for (const c of cells) {
            const title = stamp(c.at) + " · " + (RUN_LABEL[c.status] || c.status || "Run") + " · " + (DELIVERY_LABEL[c.deliveryStatus] || "No delivery");
            const t = c.ack ? title + " · Acknowledged" : title;
            top.append(el("span", { class: "c-" + c.run + (c.ack ? " is-ack" : ""), title: t }));
            bottom.append(el("span", { class: "c-" + c.delivery + (c.ack ? " is-ack" : ""), title: t }));
        }
        const line = (label, row) => el("div", { class: "ab-strip-line" }, el("span", { class: "ab-strip-label", text: label }), row);
        wrap.append(line("Run", top), line(big ? "Delivery" : "Sent", bottom), el("div", { class: "ab-strip-line" }, el("span"), el("div", { class: "ab-strip-axis" }, el("span", { text: cells.length ? shortDate(cells[0].at) : "No runs yet" }), el("span", { text: cells.length ? "latest" : "" }))));
        if (big && cells.length) {
            const legend = (label, names, key) => {
                const shown = Object.keys(names).filter((tone) => cells.some((c) => c[key] === tone));
                return shown.length ? el("div", { class: "ab-strip-legend" }, el("span", { class: "ab-strip-legend-title", text: label }), el("div", null, ...shown.map((tone) => el("span", { class: "ab-strip-key" }, el("span", { class: "ab-strip-swatch c-" + tone }), names[tone])))) : null;
            };
            for (const part of [legend("Run", STRIP_RUN, "run"), legend("Delivery", STRIP_DELIVERY, "delivery")])
                if (part)
                    wrap.append(part);
        }
        return wrap;
    }
    function successCell(a) {
        const r = a.stats.successRate;
        const tone = r === null ? "idle" : r >= 0.9 ? "ok" : r >= 0.6 ? "warn" : "fail";
        return el("div", { class: "ab-rate" }, el("strong", { class: "ab-t-" + tone, text: pct(r) }), el("span", { text: state.days === 1 ? "24h success" : state.days + "d success" }));
    }
    // The row's AI cost in the selected window (what the "Most expensive" sort orders by); the
    // tooltip adds the fixed 30-day figure the headline totals are made of.
    function costCell(a) {
        const k = a.stats;
        const tip = [plural(k.runs, "run") + " in this window" + (k.runs ? ", avg " + money(k.costUsd / k.runs) + " / run" : ""),
            a.month ? "Last 30 days: " + money(a.month.costUsd, 2) + " over " + plural(a.month.runs, "run") : "",
            a.lastRun && typeof a.lastRun.costUsd === "number" ? "Last run: " + money(a.lastRun.costUsd) : ""].filter(Boolean).join("\n");
        return el("div", { class: "ab-rate ab-cost", title: tip }, el("strong", { text: money(k.costUsd, 2) }), el("span", { text: (state.days === 1 ? "24h" : state.days + "d") + " AI cost" }));
    }
    // Links out: a conversation through the caller's open link (its chat system builds it; a
    // Ctrl/⌘-click asks for the web client), a run through the link the server stored for its thread.
    const conversationHref = (channelId) => (channelId && channelId !== API_CONVERSATION_ID && options.conversationHref?.(channelId)) || "";
    function conversationLink(channelId, label) {
        const href = conversationHref(channelId);
        if (!href)
            return null;
        return el("a", { class: "ab-link ab-open", href, target: "_blank", title: "Open the conversation · Ctrl/⌘-click opens it in the browser",
            onclick: (e) => { e.stopPropagation(); if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                globalThis.open(href + "?browser=1", "_blank", "noopener");
            } } }, icon("ext"), label);
    }
    function storedLink(url, label) {
        const href = storedUrl(url);
        if (!href)
            return null;
        return el("a", { class: "ab-link ab-open", href, target: "_blank", title: "Open this run's thread", onclick: (e) => e.stopPropagation() }, icon("ext"), label);
    }
    // The last run's own thread when the server stored a link to it, else its conversation.
    // A held item (the agent is no longer in its conversation) links nowhere: the conversation
    // cannot be opened, so a link would only lead to a refusal.
    const lastRunLink = (a) => a.lastRun && !a.agentAbsent ? storedLink(a.lastRun.url, "Open last run") || conversationLink(a.channelId, "Open conversation") : null;
    function toggle(a) {
        const busy = state.busy.has(keyOf(a) + ":update");
        if (a.kind === "API")
            return null;
        const input = el("input", { type: "checkbox", role: "switch", checked: a.enabled, disabled: !a.canEdit || busy, "aria-label": (a.enabled ? "Pause " : "Turn on ") + a.title,
            title: a.canEdit ? (a.enabled ? "On — click to pause" : "Paused — click to turn on") : a.agentAbsent ? "Add the bot back to the conversation first" : "Only the creator or an admin can change this automation",
            onchange: (e) => { e.stopPropagation(); void setEnabled(a, e.target.checked); }, onclick: (e) => e.stopPropagation() });
        return el("label", { class: "ab-switch", onclick: (e) => e.stopPropagation() }, input, el("span"));
    }
    function menu(a) {
        const items = [];
        if (a.canRunNow)
            items.push(["play", "Run now", () => runNow(a)]);
        items.push(["edit", a.canEdit ? "Edit" : "View settings", () => openDetail(a, "settings")]);
        items.push(["clock", "Runs", () => openDetail(a, "runs")]);
        if (a.canAcknowledge && (a.problem || a.openErrors))
            items.push(["check", (a.openErrors ?? 0) > 1 ? "Acknowledge all " + a.openErrors + " errors" : "Acknowledge error", () => acknowledge(a)]);
        const last = a.agentAbsent ? "" : storedUrl(a.lastRun?.url);
        if (last)
            items.push(["ext", "Open last run", () => globalThis.open(last, "_blank", "noopener")]);
        const conv = a.agentAbsent ? "" : conversationHref(a.channelId);
        if (conv)
            items.push(["ext", "Open conversation", () => globalThis.open(conv, "_blank", "noopener")]);
        if (a.canDelete)
            items.push(["trash", "Delete", () => remove(a), true]);
        const details = el("details", { class: "ab-menu", onclick: (e) => e.stopPropagation() });
        details.append(el("summary", { class: "ab-icon-btn", "aria-label": "More actions for " + a.title, title: "More actions" }, icon("dots")));
        const list = el("div", { class: "ab-menu-list", role: "menu" });
        for (const [ic, label, fn, danger] of items)
            list.append(el("button", { type: "button", role: "menuitem", class: danger ? "ab-menu-danger" : "", onclick: () => { details.open = false; void fn(); } }, icon(ic), label));
        details.append(list);
        return details;
    }
    function metaLine(a, full) {
        const parts = [
            el("span", {}, icon("hash"), a.conversation.replace(/^#/, "")),
            el("span", {}, icon("clock"), a.recurrence),
        ];
        if (a.nextRun)
            parts.push(el("span", { class: "ab-next" }, "Next ", el("strong", { text: stamp(a.nextRun) }), " · " + rel(a.nextRun)));
        parts.push(el("span", {}, icon("send"), a.deliveryWords + (a.posting ? " · " + a.posting : "")));
        if (a.engine?.model || a.engine?.engine)
            parts.push(el("span", {}, icon("spark"), a.engine.model || a.engine.engine));
        if (a.roi?.configured)
            parts.push(el("span", { class: "ab-roi-chip", title: "ROI in this window: " + plural(a.roi.counted, "run") + " × " + a.roi.minutes + " min at " + usd(a.roi.effectiveRate) + "/h, against " + usd(a.roi.costUsd) + " AI cost" }, icon("trend"), "Saved " + hrs(a.roi.hoursSaved) + " · " + usd(a.roi.valueUsd) + (a.roi.multiple !== null ? " · " + mult(a.roi.multiple) + " ROI" : "")));
        if (a.createdByName)
            parts.push(el("span", { class: "ab-owner" }, el("span", { class: "ab-avatar", text: initials(a.createdByName) }), a.createdByName + (a.mine ? " (you)" : "")));
        if (full && a.sudo)
            parts.push(el("span", { class: "ab-sudo" }, "Host access"));
        return el("div", { class: "ab-meta" }, parts);
    }
    function card(a) {
        const tone = a.health === "broken" ? "fail" : a.health === "degraded" ? "warn" : a.health === "paused" ? "idle" : "ok";
        const node = el("article", { class: "ab-card ab-edge-" + tone, tabindex: "0", "aria-label": a.title + " — " + HEALTH_LABEL[a.health],
            onclick: () => openDetail(a), onkeydown: (e) => { if (e.key === "Enter" && e.target === node)
                openDetail(a); } });
        const head = el("div", { class: "ab-card-head" }, el("div", { class: "ab-kind" }, icon(kindIcon(a.kind))), el("div", { class: "ab-card-title" }, el("h3", { text: a.title }), statusPill(a), asideNote(a) ? el("span", { class: "ab-aside", text: asideNote(a) }) : null), el("div", { class: "ab-card-strip" }, strip(a.strip)), el("div", { class: "ab-figs" }, successCell(a), costCell(a)));
        node.append(head, metaLine(a));
        const foot = el("div", { class: "ab-card-foot" });
        if (a.problem)
            foot.append(el("p", { class: "ab-problem ab-t-" + (a.health === "broken" ? "fail" : "warn") }, icon(a.problem.outcome === "delivery" ? "inbox" : a.problem.key === "blocked" ? "alert" : "x"), el("span", { text: a.problem.message }), a.problem.code && !["execution", "delivery", "failed"].includes(a.problem.code) ? el("code", { text: a.problem.code }) : null, lastRunLink(a)));
        else if (a.lastRun)
            foot.append(el("p", { class: "ab-last" }, "Last run " + rel(a.lastRun.startedAt) + " · " + runLabel(a.lastRun.status) + (a.lastRun.deliveryStatus ? " · " + (DELIVERY_LABEL[a.lastRun.deliveryStatus] || a.lastRun.deliveryStatus) : ""), lastRunLink(a)));
        else
            foot.append(el("p", { class: "ab-last" }, a.nextRun ? "Hasn't run yet. First run " + rel(a.nextRun) + "." : "No runs recorded yet."));
        const actions = el("div", { class: "ab-card-actions" });
        const primary = a.problem ? primaryAction(a) : null;
        if (primary) {
            const may = allowed(a, primary.action);
            actions.append(el("button", { type: "button", class: "ab-btn ab-primary", disabled: !may || state.busy.has(keyOf(a) + ":" + (primary.action === "run-now" ? "run" : "update")),
                title: may ? "" : refusedTitle(a), onclick: (e) => { e.stopPropagation(); void doFixAction(a, primary.action); } }, primary.label));
        }
        if (a.problem && a.canAcknowledge)
            actions.append(el("button", { type: "button", class: "ab-btn", disabled: ackBusy(a), title: "Already handled? Mark the error as acknowledged so it shows healthy again",
                onclick: (e) => { e.stopPropagation(); void acknowledge(a); } }, icon("check"), "Acknowledge"));
        actions.append(toggle(a) || "", menu(a));
        foot.append(actions);
        node.append(foot);
        return node;
    }
    const GROUPS = [
        { id: "not-delivered", title: "Not delivered", icon: "inbox", tone: "fail", copy: "The run worked, but the answer never reached the conversation" },
        { id: "failing", title: "Failing", icon: "alert", tone: "warn", copy: "Run errors, failing streaks and blocked runs" },
        { id: "healthy", title: "Healthy", icon: "check", tone: "ok", copy: "Running as expected" },
        { id: "paused", title: "Paused", icon: "pause", tone: "idle", copy: "Turned off. Nothing runs until someone turns it back on" },
    ];
    // The fixed headline totals: every run and its AI cost over the last 30 days, whatever window
    // the toolbar selects (the KPI line below follows that window).
    function totalsRow(t) {
        if (!t)
            return null;
        const tile = (label, value, note) => el("div", { class: "ab-total" }, el("p", { class: "ab-side-label", text: label }), el("strong", { text: value }), note ? el("small", { text: note }) : null);
        return el("div", { class: "ab-totals", role: "group", "aria-label": "Last " + t.days + " days" }, tile("Total runs · last " + t.days + " days", t.runs.toLocaleString(), ""), tile("Total AI cost · last " + t.days + " days", money(t.costUsd, 2), t.costLimited ? "from " + shortDate(t.costSince) + ", where cost history starts" : t.runs ? "avg " + money(t.costUsd / t.runs) + " / run" : ""));
    }
    const TONES = [["broken", "fail"], ["degraded", "warn"], ["healthy", "ok"], ["paused", "idle"]];
    function hero(board) {
        const n = board.attention;
        const nd = board.automations.filter(a => a.group === "not-delivered").length;
        const k = board.kpis;
        const total = board.automations.length || 1;
        const bar = el("div", { class: "ab-bar", role: "img", "aria-label": `${board.counts.broken} broken, ${board.counts.degraded} degraded, ${board.counts.healthy} healthy, ${board.counts.paused} paused` });
        for (const [key, tone] of TONES)
            if (board.counts[key])
                bar.append(el("span", { class: "ab-bg-" + tone, vars: { "--ab-flex": board.counts[key] / total } }));
        const legend = el("div", { class: "ab-legend" });
        for (const [key, tone] of TONES) {
            legend.append(el("button", { type: "button", class: "ab-legend-item", onclick: () => { state.view = key === "paused" ? "paused" : key === "healthy" ? "all" : "attention"; paint(); } }, el("span", { class: "ab-bg-" + tone }), el("strong", { text: String(board.counts[key]) }), HEALTH_LABEL[key]));
        }
        const headline = el("h2", { class: "ab-headline" });
        if (n)
            headline.append(el("span", { class: "ab-t-fail", text: String(n) }), " " + (n === 1 ? "automation needs" : "automations need") + " you");
        else
            headline.append(board.automations.length ? "Every automation is running as expected" : "No automations yet");
        if (nd)
            headline.append(el("span", { class: "ab-dot", text: " · " }), el("span", { class: "ab-t-warn", text: String(nd) }), " not delivered");
        const label = state.days === 1 ? "Last 24 hours" : "Last " + state.days + " days";
        const b = (text) => el("strong", { text });
        const kpis = el("p", { class: "ab-kpis" }, label + " ", b(String(k.runs)), " runs · ", b(pct(k.successRate)), " succeeded · ", b(String(k.notDelivered)), " not delivered · ", b(String(k.failed ?? 0)), " failed · ", b(money(k.costUsd, 2)), " spent");
        const main = el("div", { class: "ab-hero-main" }, el("p", { class: "ab-eyebrow" }, el("span", { class: "ab-live" }), "Automation health · " + (board.viewer.adminConsole ? "all conversations" : "conversations you can access") + " · updated " + new Date(board.generatedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })), headline, totalsRow(board.totals), kpis, bar, legend);
        const out = el("section", { class: "ab-hero" }, main);
        out.append(roiBand(board));
        const first = board.automations.filter(a => a.attention).sort(SORTS.urgent)[0];
        if (first) {
            const primary = primaryAction(first);
            out.append(el("aside", { class: "ab-start" }, el("p", { class: "ab-eyebrow" }, icon("spark"), "Start here"), el("h3", { text: first.title }), el("p", { text: first.conversation + " · " + (first.problem?.label ?? "") + (first.problem?.since ? " since " + stamp(first.problem.since) : "") }), el("div", { class: "ab-row" }, primary && allowed(first, primary.action) ? el("button", { type: "button", class: "ab-btn ab-primary", onclick: () => doFixAction(first, primary.action) }, primary.label) : null, el("button", { type: "button", class: "ab-btn", onclick: () => openDetail(first) }, "Details"))));
        }
        return out;
    }
    function roiTiles(t, opts) {
        const o = opts || {};
        const tile = (label, value, note, tone) => el("div", { class: "ab-roi-tile" }, el("p", { class: "ab-side-label", text: label }), el("strong", { class: tone ? "ab-t-" + tone : "", text: value }), note ? el("small", { text: note }) : null);
        return el("div", { class: "ab-roi-tiles" }, tile("Time saved", hrs(t.hoursSaved), o.runsNote || ""), tile("Value of that time", usd(t.valueUsd), o.valueNote || ""), tile(o.costLabel || "AI cost", usd(t.costUsd), o.costNote || ""), tile("Net value", usd(t.netUsd), "value − " + (o.costShort || "AI cost"), netTone(t.netUsd)), tile("ROI", mult(t.multiple), t.multiple === null ? (t.costUsd ? "" : "no AI cost recorded") : "net value ÷ " + (o.costShort || "AI cost"), netTone(t.multiple)));
    }
    // The Automations page's own ROI dashboard: what the automations in scope returned in the
    // window, and how many of them have the two inputs it needs.
    function roiBand(board) {
        const r = board.roi;
        const head = el("div", { class: "ab-row ab-between" }, el("p", { class: "ab-eyebrow" }, icon("trend"), "Return on investment · " + windowWords(board.windowDays) + (r.limited ? " (from " + shortDate(r.since) + ", where cost history starts)" : "")), hrefs.roi ? el("a", { class: "ab-link", href: hrefs.roi }, "Open the ROI page", icon("ext")) : null);
        const band = el("section", { class: "ab-roi-band", "aria-label": "Return on investment" }, head);
        if (!r.configured) {
            band.append(el("p", { class: "ab-muted", text: board.automations.length
                    ? "No automation has ROI values yet. Open an automation and say how many minutes one successful run saves and what an hour of that work costs — the time saved, its value and the ROI appear here."
                    : "ROI appears here once an automation has run and has ROI values." }));
            return band;
        }
        band.append(roiTiles(r, { runsNote: plural(r.counted, "successful run"), costNote: "of those automations" }), el("p", { class: "ab-muted ab-roi-note", text: r.configured + " of " + r.items + " automations have ROI values" + (r.unconfiguredCostUsd ? "; the others cost " + usd(r.unconfiguredCostUsd) + " in this window and are not counted." : ".") }));
        return band;
    }
    // Settings an edit is in progress on: held back from the minute refresh and from a reload.
    function editing(form) { state.dirty = true; markDirty(form); }
    function settle() { state.dirty = false; for (const form of Array.from(root.querySelectorAll("form")))
        markClean(form); }
    // A refused organization-wide ROI write (the default rate, a skill's values): this person may
    // not change ROI inputs. A refused write of one automation's values stays that form's error.
    function refused(error) {
        if (error?.status !== 403)
            return;
        state.roiReadOnly = true;
        state.roiEdit = "";
        settle();
        paint();
    }
    const ROI_READ_ONLY = "Only an organization admin can change these values.";
    // Minutes + hourly rate for one item. `save(body)` posts them; the server re-checks who may.
    function roiForm(input, save, opts) {
        const o = opts || {};
        const form = el("form", { class: "ab-roi-form" });
        const minutes = el("input", { type: "number", min: "0", max: "100000", step: "any", inputmode: "decimal", value: input.minutes || "", placeholder: "0", "aria-label": "Minutes saved per " + (o.unit || "successful run"), oninput: () => editing(form) });
        const rate = el("input", { type: "number", min: "0", max: "100000", step: "any", inputmode: "decimal", value: input.rate || "", placeholder: o.defaultRate ? String(o.defaultRate) + " (default)" : "0", "aria-label": "Hourly rate in US dollars", oninput: () => editing(form) });
        const err = el("p", { class: "ab-form-error", role: "alert", hidden: true });
        const btn = el("button", { type: "submit", class: "ab-btn ab-primary ab-small" }, "Save");
        form.addEventListener("submit", async (e) => {
            e.preventDefault();
            err.hidden = true;
            btn.disabled = true;
            try {
                await save({ minutesSaved: minutes.value === "" ? 0 : Number(minutes.value), hourlyRate: rate.value === "" ? 0 : Number(rate.value) });
                settle();
                state.roiEdit = "";
                toast("ROI values saved.", "ok");
                await load(true);
            }
            catch (error) {
                err.textContent = error.message;
                err.hidden = false;
                btn.disabled = false;
                if (o.orgWide)
                    refused(error);
            }
        });
        form.append(el("label", { class: "ab-field" }, el("span", { text: "Minutes saved per " + (o.unit || "successful run") }), minutes), el("label", { class: "ab-field" }, el("span", { text: "Hourly rate (USD)" }), rate), el("div", { class: "ab-row" }, btn, o.cancel ? el("button", { type: "button", class: "ab-btn ab-small", onclick: () => { settle(); state.roiEdit = ""; paint(); } }, "Cancel") : null), err);
        return form;
    }
    function roiPanel(a) {
        const r = a.roi;
        const panel = el("aside", { class: "ab-panel ab-facts" }, el("h3", { text: "ROI" }));
        if (r.configured)
            panel.append(el("dl", {}, fact("Each successful run saves", r.minutes + " min", el("small", { text: " at " + usd(r.effectiveRate) + "/h" + (r.usesDefaultRate ? " (default rate)" : "") })), fact("Time saved", hrs(r.hoursSaved), el("small", { text: " · " + plural(r.counted, "successful run") + ", " + windowWords(state.days) })), fact("Value", usd(r.valueUsd)), fact("AI cost", usd(r.costUsd)), fact("Net value", el("span", { class: "ab-t-" + netTone(r.netUsd), text: usd(r.netUsd) })), fact("ROI", el("span", { class: "ab-t-" + netTone(r.multiple), text: mult(r.multiple) }), r.multiple === null ? el("small", { text: " no AI cost recorded" }) : null)));
        else
            panel.append(el("p", { class: "ab-muted", text: r.minutes ? "Add an hourly rate (or ask an admin to set the default rate) to see what the saved time is worth."
                    : "Say how many minutes of work one successful run saves and what an hour of that work costs. The board then shows the time saved, its value and the ROI against the AI cost." }));
        if (a.canEditRoi)
            panel.append(roiForm(r, body => post(itemPath(a, "roi"), body), { defaultRate: state.board?.roi.defaultRate }));
        else
            panel.append(el("p", { class: "ab-note", text: "Only " + (a.createdByName || "the person who created it") + " or an admin can change these values." }));
        return panel;
    }
    // The ROI page: totals, where the value comes from, then every item with its inputs.
    function roiTable(title, sec, kind, copy) {
        const o = state.roi;
        const skills = kind === "skill";
        const head = el("tr", {}, ...[skills ? "Skill" : kind === "api" ? "API source" : "Automation", skills ? "Used by" : "Conversation", skills ? "Uses" : "Successful runs", "Saves", "Rate", "Time saved", "Value", "AI cost", "Net", "ROI", ""]
            .map((label, i) => el("th", { scope: "col", class: i >= 2 && i <= 9 ? "ab-num" : "", text: label })));
        const body = el("tbody");
        for (const item of sec.items) {
            const r = item.roi;
            const key = kind + ":" + (item.channelId || "") + "/" + item.id;
            const editable = item.canEditRoi && !state.roiReadOnly;
            const name = !skills && hrefs.board ? el("a", { class: "ab-roi-name", href: hrefs.board + "#automation=" + encodeURIComponent((item.channelId || "") + "/" + item.id), text: item.title }) : el("span", { class: "ab-roi-name", text: item.title });
            const where = skills ? (item.people || item.channels ? plural(item.people || 0, "person").replace("persons", "people") + " · " + plural(item.channels || 0, "conversation") : "—") : item.conversation || "";
            body.append(el("tr", { class: r.configured ? "" : "is-unset" }, el("th", { scope: "row" }, name, !skills && item.kind !== "Task" && item.kind !== "API" ? el("small", { text: " " + item.kind }) : null, item.enabled === false ? el("small", { text: " paused" }) : null), el("td", { text: where }), el("td", { class: "ab-num", text: String(r.counted) }), el("td", { class: "ab-num", text: r.minutes ? r.minutes + " min" : "—" }), el("td", { class: "ab-num", text: r.effectiveRate ? usd(r.effectiveRate) + "/h" + (r.usesDefaultRate ? "*" : "") : "—", title: r.usesDefaultRate ? "The default hourly rate" : "" }), el("td", { class: "ab-num", text: r.minutes ? hrs(r.hoursSaved) : "—" }), el("td", { class: "ab-num", text: r.configured ? usd(r.valueUsd) : "—" }), el("td", { class: "ab-num", text: r.costUsd === null ? "n/a" : usd(r.costUsd), title: r.costUsd === null ? "The AI cost of a skill use is part of its run and is not split out" : "" }), el("td", { class: "ab-num ab-t-" + netTone(r.netUsd), text: usd(r.netUsd) }), el("td", { class: "ab-num ab-t-" + netTone(r.multiple), text: mult(r.multiple) }), el("td", { class: "ab-roi-act" }, editable ? el("button", { type: "button", class: "ab-btn ab-small" + (r.configured ? "" : " ab-primary"), "aria-expanded": String(state.roiEdit === key), "aria-label": (r.configured ? "Edit ROI values of " : "Set ROI values of ") + item.title,
                onclick: () => { state.roiEdit = state.roiEdit === key ? "" : key; settle(); paint(); } }, r.configured ? "Edit" : "Set ROI") : null)));
            if (state.roiEdit === key && editable) {
                const save = (values) => skills ? post("/roi/skill", { slug: item.id, ...values }) : post(itemPath(item, "roi"), values);
                body.append(el("tr", { class: "ab-roi-edit" }, el("td", { colspan: "11" }, roiForm(r, save, { unit: skills ? "use" : "successful run", defaultRate: o.defaultRate, cancel: true, orgWide: skills }))));
            }
        }
        const t = sec.totals;
        return el("section", { class: "ab-panel ab-roi-section", "aria-label": title }, el("div", { class: "ab-row ab-between" }, el("div", {}, el("h3", { text: title }), el("p", { class: "ab-muted", text: copy })), el("p", { class: "ab-roi-sum" }, el("strong", { text: usd(t.valueUsd) }), " value · ", el("strong", { text: hrs(t.hoursSaved) }), " saved" + (t.costKnown && t.configured ? " · " : ""), t.costKnown && t.configured ? el("strong", { class: "ab-t-" + netTone(t.multiple), text: mult(t.multiple) }) : null, t.costKnown && t.configured ? " ROI" : "", el("small", { text: "  " + t.configured + " of " + t.items + " set" }))), sec.items.length ? el("div", { class: "ab-roi-scroll" }, el("table", { class: "ab-roi-table" }, el("thead", {}, head), body))
            : el("p", { class: "ab-muted", text: skills ? "No skill was used in this window." : kind === "api" ? "No API source in the conversations you can see." : "No automations yet." }));
    }
    // What the cost tile counts: every AI run in the window, of which automations and API runs are
    // the attributed part; runs without a price are named, never silently treated as free.
    function roiCostNote(t) {
        const c = t.cost;
        if (!c)
            return "automations and API runs";
        const parts = [(c.scope === "all" ? "every AI run" : "every AI run you can see") + " · " + usd(c.attributedUsd) + " automations & API"];
        if (c.unpricedRuns)
            parts.push(plural(c.unpricedRuns, "run") + " without a price");
        return parts.join(" · ");
    }
    function segment(days, current, label, choose) {
        const seg = el("div", { class: "ab-seg", role: "group", "aria-label": "Time window" });
        for (const d of days)
            seg.append(el("button", { type: "button", class: current === d ? "is-active" : "", "aria-pressed": String(current === d), onclick: () => choose(d) }, label(d)));
        return seg;
    }
    function paintRoi() {
        if (state.loading && !state.roi) {
            root.replaceChildren(el("p", { class: "ab-muted ab-loading", text: "Loading ROI…" }), toastHost);
            return;
        }
        const o = state.roi;
        if (!o) {
            root.replaceChildren(el("div", { class: "ab-empty" }, el("h3", { text: "Couldn’t load ROI" }), el("p", { text: state.error }), el("button", { type: "button", class: "ab-btn", onclick: () => load() }, "Try again")), toastHost);
            return;
        }
        const seg = segment(AUTOMATION_ROI_DAYS, state.roiDays, d => d + "d", chooseRoiDays);
        let rateBox;
        if (o.viewer.isAdmin && !state.roiReadOnly) {
            const box = el("form", { class: "ab-roi-default", title: "Used for every item that has minutes saved but no hourly rate of its own" });
            const rate = el("input", { type: "number", min: "0", max: "100000", step: "any", inputmode: "decimal", value: o.defaultRate || "", placeholder: "0", "aria-label": "Default hourly rate in US dollars", oninput: () => editing(box) });
            box.addEventListener("submit", async (e) => {
                e.preventDefault();
                try {
                    await post("/roi/default", { hourlyRate: rate.value === "" ? 0 : Number(rate.value) });
                    settle();
                    toast("Default hourly rate saved.", "ok");
                    await load(true);
                }
                catch (error) {
                    toast(error.message, "fail");
                    refused(error);
                }
            });
            box.append(el("label", {}, el("span", { text: "Default rate" }), el("span", { class: "ab-roi-money" }, "$", rate, "/h")), el("button", { type: "submit", class: "ab-btn ab-small" }, "Save"));
            rateBox = box;
        }
        else
            rateBox = el("span", { class: "ab-muted ab-roi-rate", text: o.defaultRate ? "Default rate " + usd(o.defaultRate) + "/h" : "No default rate set" });
        const t = o.totals;
        const parts = [["Automations", o.automations.totals.valueUsd, "accent"], ["API runs", o.api.totals.valueUsd, "live"], ["Skills", o.skills.totals.valueUsd, "ok"]];
        const split = el("div", { class: "ab-roi-split" });
        if (t.valueUsd > 0) {
            const bar = el("div", { class: "ab-bar", role: "img", "aria-label": parts.map(([label, v]) => label + " " + usd(v)).join(", ") });
            for (const [, v, tone] of parts)
                if (v > 0)
                    bar.append(el("span", { class: "ab-src-" + tone, vars: { "--ab-flex": v / t.valueUsd } }));
            const legend = el("div", { class: "ab-legend" });
            for (const [label, v, tone] of parts)
                legend.append(el("span", { class: "ab-legend-item" }, el("span", { class: "ab-src-" + tone }), el("strong", { text: usd(v) }), label + " · " + Math.round((v / t.valueUsd) * 100) + "%"));
            split.append(el("p", { class: "ab-side-label", text: "Where the value comes from" }), bar, legend);
        }
        const heroNode = el("section", { class: "ab-hero ab-roi-hero" }, el("div", { class: "ab-hero-main" }, el("p", { class: "ab-eyebrow" }, icon("trend"), "Return on investment · " + (o.viewer.adminConsole ? "all conversations" : o.viewer.isAdmin ? "all conversations you can access, every skill use" : "conversations you can access") + " · " + windowWords(o.windowDays) + (o.limited ? " (from " + shortDate(o.since) + ", where cost history starts)" : "")), el("h2", { class: "ab-headline" }, t.configured ? [el("span", { class: "ab-t-" + netTone(t.netUsd), text: usd(t.netUsd) }), " net value from ", el("span", { text: hrs(t.hoursSaved) }), " of saved work"] : "Set ROI values to see what your automations are worth"), roiTiles(t, { runsNote: t.configured + " of " + t.items + " items have ROI values", valueNote: "automations, API runs and skills", costLabel: "ChannelGate cost", costShort: "total cost", costNote: roiCostNote(t) }), split));
        root.replaceChildren(state.error ? el("p", { class: "ab-banner", text: state.error }) : "", el("div", { class: "ab-toolbar ab-roi-toolbar" }, el("h2", { class: "ab-view-title" }, icon("trend"), "ROI"), rateBox, seg, el("button", { type: "button", class: "ab-icon-btn", title: "Refresh", "aria-label": "Refresh", onclick: () => load(true) }, icon("refresh"))), state.roiReadOnly ? el("p", { class: "ab-note ab-roi-readonly", role: "status", text: ROI_READ_ONLY }) : "", heroNode, roiTable("Automations", o.automations, "automation", "Scheduled tasks, reminders and loops. A run counts when it succeeded and its answer arrived."), roiTable("API runs", o.api, "api", "Runs started over the HTTP run API, by token" + (o.viewer.isAdmin ? "." : " — the ones your own tokens started.")), roiTable("Skills", o.skills, "skill", "One use per run that loaded the skill. A skill’s AI cost is part of its run and is not split out, so skills show value without a cost." + (o.viewer.isAdmin ? "" : " Only an admin sets a skill’s values.")), el("p", { class: "ab-muted ab-roi-note", text: "How it is calculated: time saved = successful runs × minutes saved per run; value = time saved × hourly rate (* = the default rate); net = value − ChannelGate cost; ROI = net ÷ ChannelGate cost. ChannelGate cost is everything the gateway spent on AI in the window and scope — chats, automations, API runs, background jobs and memory reviews — not only the automations’ and API runs’ own cost shown per row. The minutes and rates are estimates people entered. Items without them are listed but not counted." }), toastHost);
    }
    function facet(title, key, values) {
        if (values.length < 2 && !state[key].size)
            return null;
        const box = el("details", { class: "ab-facet", open: true }, el("summary", { text: title }));
        for (const [value, label, count] of values) {
            const id = "ab-f-" + key + "-" + Math.abs([...value].reduce((x, c) => (x * 31 + c.charCodeAt(0)) | 0, 7));
            box.append(el("label", { class: "ab-check", for: id }, el("input", { id, type: "checkbox", checked: state[key].has(value), onchange: (e) => { if (e.target.checked)
                    state[key].add(value);
                else
                    state[key].delete(value); paint(); } }), el("span", { text: label }), el("em", { text: String(count) })));
        }
        return box;
    }
    function counts(key, pick) {
        const map = new Map();
        for (const a of state.board.automations) {
            if (!facetsMatch(a, key))
                continue;
            const [value, label] = pick(a);
            const cur = map.get(value) || [value, label, 0];
            cur[2] += 1;
            map.set(value, cur);
        }
        for (const v of state[key])
            if (!map.has(v))
                map.set(v, [v, key === "conv" ? (state.board.conversations.find(c => c.channelId === v)?.name || v) : v, 0]);
        return [...map.values()].sort((x, y) => y[2] - x[2] || x[1].localeCompare(y[1]));
    }
    function sidebar(board) {
        const search = el("input", { type: "search", class: "ab-search", placeholder: "Search name, error, run id", "aria-label": "Search automations", value: state.q,
            oninput: (e) => { state.q = e.target.value; paintList(); } });
        const views = el("nav", { class: "ab-views", "aria-label": "Views" }, el("p", { class: "ab-side-label", text: "Views" }));
        for (const v of VIEWS) {
            const count = board.automations.filter(a => v.test(a) && facetsMatch(a)).length;
            views.append(el("button", { type: "button", class: "ab-view" + (state.view === v.id ? " is-active" : ""), "aria-pressed": String(state.view === v.id), onclick: () => { state.view = v.id; paint(); } }, icon(v.icon), el("span", { text: v.label }), el("em", { class: v.id === "attention" && count ? "ab-t-fail" : "", text: String(count) })));
        }
        const filters = el("div", { class: "ab-filters" }, el("p", { class: "ab-side-label", text: "Filter" }), facet("Conversation", "conv", counts("conv", a => [a.channelId, a.conversation])), facet("Problem", "problem", counts("problem", a => [a.problem?.label || "No problem", a.problem?.label || "No problem"])), facet("Trigger", "trigger", counts("trigger", a => [triggerOf(a), triggerOf(a)])), facet("Type", "kind", counts("kind", a => [a.kind, a.kind])), facet("Created by", "owner", counts("owner", a => [owner(a), owner(a)])));
        return el("aside", { class: "ab-side" }, el("div", { class: "ab-search-wrap" }, icon("search"), search), views, filters);
    }
    function chips() {
        const out = el("div", { class: "ab-chips" });
        const add = (key, value, label) => out.append(el("button", { type: "button", class: "ab-chip", "aria-label": "Remove filter " + label, onclick: () => { state[key].delete(value); paint(); } }, label, el("strong", { text: "×" })));
        for (const v of state.conv)
            add("conv", v, state.board.conversations.find(c => c.channelId === v)?.name || v);
        for (const key of ["problem", "trigger", "kind", "owner"])
            for (const v of state[key])
                add(key, v, v);
        if (state.q)
            out.append(el("button", { type: "button", class: "ab-chip", onclick: () => { state.q = ""; paint(); } }, "“" + state.q + "”", el("strong", { text: "×" })));
        if (!out.childNodes.length)
            return null;
        out.append(el("button", { type: "button", class: "ab-link", onclick: () => { for (const k of ["conv", "problem", "trigger", "kind", "owner"])
                state[k].clear(); state.q = ""; paint(); } }, "Clear all"));
        return out;
    }
    function toolbar() {
        const view = VIEWS.find(v => v.id === state.view) || VIEWS[0];
        const bulk = state.board ? visibleItems().filter(a => a.problem && a.canAcknowledge) : [];
        const seg = segment(AUTOMATION_BOARD_DAYS, state.days, d => d === 1 ? "24h" : d + "d", chooseDays);
        const sort = el("select", { class: "ab-select", "aria-label": "Sort", onchange: (e) => { state.sort = e.target.value; paintList(); } });
        for (const [v, label] of [["urgent", "Most urgent"], ["next", "Next run"], ["success", "Lowest success"], ["cost", "Most expensive"], ["roi", "Highest value"], ["name", "Name"]])
            sort.append(el("option", { value: v, selected: state.sort === v }, label));
        return el("div", { class: "ab-toolbar" }, el("h2", { class: "ab-view-title" }, icon(view.icon), view.label), el("span", { class: "ab-key", title: "Each square is one run: top row the run, bottom row its delivery" }, el("span", { class: "c-ok" }), el("span", { class: "c-ok" }), " run / delivery"), bulk.length ? el("button", { type: "button", class: "ab-btn ab-small", title: "Mark every open error in this list as handled", onclick: () => acknowledgeMany(bulk) }, icon("check"), "Acknowledge all (" + bulk.length + ")") : null, seg, sort, el("button", { type: "button", class: "ab-icon-btn", title: "Refresh", "aria-label": "Refresh", onclick: () => load(true) }, icon("refresh")));
    }
    let listHost = null;
    function paintList() {
        if (!listHost || !state.board)
            return;
        const items = visibleItems();
        const out = [];
        if (!items.length) {
            const all = state.board.automations.length;
            out.push(el("div", { class: "ab-empty" }, icon(state.view === "attention" && all ? "check" : "layers"), el("h3", { text: !all ? "No automations yet" : state.view === "attention" && !state.q && !state.conv.size ? "Nothing needs you right now" : "No automation matches" }), el("p", { text: !all ? "Ask the agent in any conversation, for example: “every weekday at 9:00, summarize yesterday’s emails”." : state.view === "attention" ? "Every automation in scope ran and delivered as expected." : "Change the view or clear the filters." }), state.view !== "all" && all ? el("button", { type: "button", class: "ab-btn", onclick: () => { state.view = "all"; paint(); } }, "Show everything") : null));
        }
        else {
            for (const g of GROUPS) {
                const inGroup = items.filter(a => a.group === g.id);
                if (!inGroup.length)
                    continue;
                const broken = inGroup.filter(a => a.health === "broken").length, degraded = inGroup.filter(a => a.health === "degraded").length;
                out.push(el("section", { class: "ab-group", "aria-label": g.title }, el("header", { class: "ab-group-head" }, el("span", { class: "ab-group-ico ab-t-" + g.tone }, icon(g.icon)), el("h3", { text: g.title }), el("em", { text: String(inGroup.length) }), el("span", { class: "ab-group-copy", text: g.copy }), broken || degraded ? el("span", { class: "ab-group-sum", text: [broken ? broken + " broken" : "", degraded ? degraded + " degraded" : ""].filter(Boolean).join(" · ") }) : null), inGroup.map(card)));
            }
        }
        listHost.replaceChildren(...out);
    }
    // ── detail ────────────────────────────────────────────────────────────────────────────────
    function fact(label, ...value) { return el("div", { class: "ab-fact" }, el("dt", { text: label }), el("dd", {}, ...value)); }
    function issueCard(a) {
        if (!a.problem) {
            const ack = a.acknowledgement;
            if (ack && a.health !== "paused") {
                return el("section", { class: "ab-panel ab-issue ab-issue-ok" }, el("p", { class: "ab-eyebrow ab-t-ok" }, icon("check"), "Error acknowledged"), el("h3", { text: "Marked as handled" }), el("p", { text: "The last run’s error (" + ack.label + ") was acknowledged" + (ack.byName ? " by " + ack.byName : "") + " " + rel(ack.at) + ". The automation shows healthy until a new run fails." }), a.canAcknowledge ? el("div", { class: "ab-row" }, el("button", { type: "button", class: "ab-btn", disabled: ackBusy(a), onclick: () => acknowledge(a, { runId: ack.runId, undo: true }) }, "Undo"), el("button", { type: "button", class: "ab-btn", onclick: () => openDetail(a, "runs") }, "Open runs")) : null, a.agentAbsent ? el("p", { class: "ab-note", text: heldNote() }) : null);
            }
            return el("section", { class: "ab-panel ab-issue ab-issue-ok" }, el("p", { class: "ab-eyebrow ab-t-ok" }, icon("check"), "No open issue"), el("h3", { text: a.health === "paused" ? "Paused" : a.lastRun ? "Running as expected" : "Waiting for its first run" }), el("p", { text: a.health === "paused" ? "Nothing runs until it is turned back on." + (a.lastRun ? " Its last run " + runLabel(a.lastRun.status).toLowerCase() + " " + rel(a.lastRun.startedAt) + "." : "")
                    : a.lastRun ? "Last run " + rel(a.lastRun.startedAt) + ": " + runLabel(a.lastRun.status) + (a.lastRun.summary ? " — " + a.lastRun.summary : ".") : a.nextRun ? "First run " + rel(a.nextRun) + "." : "" }), a.health === "paused" && a.canEdit ? el("div", { class: "ab-row" }, el("button", { type: "button", class: "ab-btn ab-primary", onclick: () => setEnabled(a, true) }, "Turn back on")) : null, a.agentAbsent ? el("p", { class: "ab-note", text: heldNote() }) : null);
        }
        const tone = a.health === "broken" ? "fail" : "warn";
        const steps = el("ol", { class: "ab-steps" });
        (a.fix || []).forEach(s => {
            const li = el("li", {}, el("h4", { text: s.title }), s.body ? el("p", { text: s.body }) : null);
            if (s.copy) {
                const copy = s.copy;
                li.append(el("div", { class: "ab-copy" }, el("code", { text: copy }), el("button", { type: "button", class: "ab-btn ab-small", onclick: () => { navigator.clipboard?.writeText(copy).then(() => toast("Copied “" + copy + "”."), () => toast("Copy it by hand: " + copy)); } }, icon("copy"), "Copy")));
            }
            if (s.action) {
                const action = s.action;
                const may = allowed(a, action);
                li.append(el("button", { type: "button", class: "ab-btn" + (action === "open-runs" ? "" : " ab-primary"), disabled: !may, title: may ? "" : refusedTitle(a), onclick: () => doFixAction(a, action) }, action === "run-now" ? "Run now (runs the agent again)" : ACTION_LABEL[action]));
            }
            steps.append(li);
        });
        const problem = a.problem;
        return el("section", { class: "ab-panel ab-issue ab-issue-" + tone }, el("div", { class: "ab-issue-top" }, el("p", { class: "ab-eyebrow ab-t-" + tone }, icon(problem.outcome === "delivery" ? "inbox" : "x"), problem.label), pill("Open", tone)), el("h3", { text: problem.key === "webhook_failed" ? "The result didn’t reach the caller’s webhook" : problem.outcome === "delivery" ? "The answer didn’t reach " + a.conversation : problem.label }), el("p", { class: "ab-issue-when" }, problem.since ? "Since " + stamp(problem.since) : "", a.streak > 1 ? " · " + plural(a.streak, "run") + " in a row" : "", a.lastRun?.id ? el("code", { text: a.lastRun.id.slice(0, 8) }) : null), el("p", { class: "ab-issue-msg", text: problem.message }), a.fix?.length ? el("p", { class: "ab-side-label", text: "How to fix" }) : null, steps, a.canAcknowledge ? el("div", { class: "ab-ack" }, el("div", {}, el("h4", { text: "Already handled?" }), el("p", { text: "Acknowledge the error to put the automation back to healthy. Nothing runs, and the run stays in the history. A new failure opens it again." })), el("div", { class: "ab-row" }, a.lastRun?.id && (a.openErrors ?? 0) > 1 ? el("button", { type: "button", class: "ab-btn", disabled: ackBusy(a), onclick: () => acknowledge(a, { runId: a.lastRun.id }) }, "Acknowledge latest") : null, el("button", { type: "button", class: "ab-btn ab-primary", disabled: ackBusy(a), onclick: () => acknowledge(a) }, icon("check"), (a.openErrors ?? 0) > 1 ? "Acknowledge all " + a.openErrors + " errors" : "Acknowledge error"))) : null, a.agentAbsent ? el("p", { class: "ab-note", text: heldNote() })
            : !a.canEdit && a.kind !== "API" ? el("p", { class: "ab-note", text: "Only " + (a.createdByName || "the person who created it") + " or an admin can change or run this automation, because it runs with their accounts." }) : null);
    }
    function keyFacts(a) {
        const notify = notificationFacts(a, state.board?.people?.[a.platform || ""] ?? []);
        const avg = a.stats.runs ? a.stats.costUsd / a.stats.runs : null;
        return el("aside", { class: "ab-panel ab-facts" }, el("h3", { text: "Key facts" }), el("dl", {}, fact("Schedule", a.recurrence, a.timing.cron ? el("code", { text: a.timing.cron }) : null), a.nextRun ? fact("Next run", stamp(a.nextRun), el("small", { text: " " + rel(a.nextRun) })) : fact("Next run", a.kind === "API" ? "When the API is called" : a.enabled ? "None scheduled" : "Paused"), fact("Delivery", a.deliveryWords + " in " + a.conversation + (a.posting ? " · " + a.posting : "")), fact("Notifications", notify), fact("Created by", a.createdByName || (a.kind === "API" ? "API token" : "Unknown") + (a.mine ? " (you)" : "")), fact("Engine", a.engine ? [a.engine.engine, a.engine.model].filter(Boolean).join(" · ") : "Not recorded yet"), fact("Average cost", avg === null ? "—" : money(avg) + " / run"), a.instructions ? fact("Instructions", el("span", { class: "ab-clip", text: a.instructions.slice(0, 280) + (a.instructions.length > 280 ? "…" : "") })) : null));
    }
    // The run API's limits as this source met them: how close it runs to the cap, and what the
    // gateway refused or answered without starting anything.
    function limitsPanel(a) {
        const l = a.limits;
        if (!l)
            return null;
        const win = windowWords(state.days);
        return el("aside", { class: "ab-panel ab-facts" }, el("h3", { text: "API limits" }), el("dl", {}, fact("In flight now", l.inFlight + " from this source", el("small", { text: " · " + l.inFlightAll + " of " + l.cap + " across the gateway" })), fact("Rejected at the limit", el("span", { class: l.rejected ? "ab-t-fail" : "", text: String(l.rejected) }), el("small", { text: " " + win })), fact("Deduplicated", String(l.deduplicated), el("small", { text: " repeated calls, " + win }))));
    }
    function runList(a) {
        const entry = state.runs.get(keyOf(a));
        if (!entry || entry.loading)
            return el("p", { class: "ab-muted", text: "Loading runs…" });
        if (entry.error)
            return el("p", { class: "ab-t-fail", text: entry.error });
        if (!entry.runs.length)
            return el("p", { class: "ab-muted", text: a.kind === "API" ? "No API runs recorded in the last 90 days." : "No runs recorded in the last 90 days." });
        const list = el("ul", { class: "ab-runs" });
        for (const r of entry.runs) {
            const open = state.openRun === r.id;
            const row = el("li", { class: "ab-run" + (open ? " is-open" : "") + (r.acknowledgedAt && r.problem ? " is-ack" : "") });
            const line = el("div", { class: "ab-run-line" });
            row.append(line);
            line.append(el("button", { type: "button", class: "ab-run-head", "aria-expanded": String(open), onclick: () => { state.openRun = open ? "" : r.id; paint(); } }, pill(RUN_LABEL[r.status || ""] || r.status || "Run", runTone(r.status)), r.deliveryStatus && DELIVERY_LABEL[r.deliveryStatus] ? pill(DELIVERY_LABEL[r.deliveryStatus], deliveryTone(r.deliveryStatus)) : el("span"), el("span", { class: "ab-run-when", text: stamp(r.startedAt) }), el("span", { class: "ab-mono", text: r.durationMs ? dur(r.durationMs) : "" }), el("span", { class: "ab-mono", text: typeof r.costUsd === "number" ? money(r.costUsd) : "" }), el("span", { class: "ab-run-trigger", text: r.trigger === "manual" ? "Run now" : r.trigger === "schedule" ? "Scheduled" : r.trigger === "api" ? "API call" : "" })));
            if (r.problem && r.acknowledgedAt)
                line.append(el("span", { class: "ab-run-ack", title: "Acknowledged" + (r.acknowledgedByName ? " by " + r.acknowledgedByName : "") + " · " + stamp(r.acknowledgedAt) }, icon("check"), "Acknowledged", a.canAcknowledge ? el("button", { type: "button", class: "ab-link", disabled: ackBusy(a), "aria-label": "Reopen this run's error", onclick: () => acknowledge(a, { runId: r.id, undo: true }) }, "Undo") : null));
            else if (r.problem && a.canAcknowledge)
                line.append(el("button", { type: "button", class: "ab-btn ab-small ab-run-ack-btn", disabled: ackBusy(a), title: "Mark this run's error as handled", onclick: () => acknowledge(a, { runId: r.id }) }, icon("check"), "Acknowledge"));
            if (open) {
                const body = el("div", { class: "ab-run-body" });
                if (r.problem && r.acknowledgedAt)
                    body.append(el("p", { class: "ab-muted", text: "Acknowledged" + (r.acknowledgedByName ? " by " + r.acknowledgedByName : "") + " on " + stamp(r.acknowledgedAt) + "." }));
                if (r.error)
                    body.append(el("p", { class: "ab-run-error" }, el("strong", { text: (r.errorKind ? r.errorKind.replaceAll("_", " ") : "Error") + ": " }), r.error));
                if (r.deliveryError)
                    body.append(el("p", { class: "ab-run-error" }, el("strong", { text: "Webhook: " }), r.deliveryError));
                if (r.rejectedCount)
                    body.append(el("p", { class: "ab-muted", text: plural(r.rejectedCount, "call") + " refused here because the run API was at its limit of concurrent runs." }));
                if (r.duplicates)
                    body.append(el("p", { class: "ab-muted", text: plural(r.duplicates, "repeated call") + " with the same idempotency key answered with this run instead of starting another." }));
                if (r.request)
                    body.append(el("p", { class: "ab-run-summary" }, el("strong", { text: "Request: " }), r.request));
                if (r.summary)
                    body.append(el("p", { class: "ab-run-summary", text: r.summary }));
                const runLink = storedLink(r.url, "Open this run");
                if (runLink)
                    body.append(el("p", { class: "ab-run-open" }, runLink));
                body.append(el("dl", { class: "ab-run-facts" }, fact("Run id", el("code", { text: r.id })), fact("Engine", [r.engine, r.model].filter(Boolean).join(" · ") || "—"), fact("Tokens in / out", (r.tokensIn ?? "—") + " / " + (r.tokensOut ?? "—")), fact("Tool calls", String(r.toolUseCount ?? "—")), fact("Delivery attempts", String(r.deliveryAttempts ?? "—"))));
                const bad = (r.connections || []).filter(c => c.status !== "available");
                if (bad.length)
                    body.append(el("p", { class: "ab-t-warn", text: "Connections: " + bad.map(c => c.name + " " + c.status).join(", ") }));
                if (r.events?.length) {
                    const tl = el("ol", { class: "ab-timeline" });
                    for (const ev of r.events)
                        tl.append(el("li", { class: /fail|abandon|interrupt|exhaust/.test(ev.kind) ? "is-bad" : /deliver/.test(ev.kind) && !/attempt/.test(ev.kind) ? "is-good" : "" }, el("time", { text: new Date(ev.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) }), el("span", { text: String(ev.kind).replaceAll("_", " ") + (ev.name ? " · " + ev.name : "") + (ev.status ? " (" + ev.status + ")" : "") })));
                    body.append(el("p", { class: "ab-side-label", text: "Timeline" }), tl);
                    if (r.eventsDropped)
                        body.append(el("p", { class: "ab-muted", text: r.eventsDropped + " earlier events not kept." }));
                }
                row.append(body);
            }
            list.append(row);
        }
        return list;
    }
    function cronParts(cron) {
        const m = String(cron || "").trim().split(/\s+/);
        if (m.length !== 5)
            return { freq: "custom" };
        const [mi, hr, dom, mon, dow] = m;
        const num = (v) => /^\d+$/.test(v);
        const time = num(mi) && num(hr) ? String(hr).padStart(2, "0") + ":" + String(mi).padStart(2, "0") : "";
        if (num(mi) && hr === "*" && dom === "*" && mon === "*" && dow === "*")
            return { freq: "hourly", minute: mi };
        if (!time || mon !== "*")
            return { freq: "custom" };
        if (dom === "*" && dow === "*")
            return { freq: "daily", time };
        if (dom === "*" && dow === "1-5")
            return { freq: "weekdays", time };
        if (dom === "*" && /^[0-6]$/.test(dow))
            return { freq: "weekly", time, day: dow };
        if (num(dom) && dow === "*")
            return { freq: "monthly", time, monthDay: dom };
        return { freq: "custom" };
    }
    function localInput(iso) {
        if (!iso)
            return "";
        const d = new Date(iso);
        if (Number.isNaN(d.getTime()))
            return "";
        const p = (n) => String(n).padStart(2, "0");
        return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
    }
    function settingsForm(a) {
        if (a.kind === "API")
            return el("section", { class: "ab-panel" }, el("h3", { text: "Started by the HTTP API" }), el("p", { class: "ab-muted", text: "API runs have no schedule to edit. Manage or revoke the token in Settings → API tokens." }));
        const ro = !a.canEdit;
        const task = a.kind === "Task";
        const form = el("form", { class: "ab-panel ab-form", oninput: () => { if (!ro)
                editing(form); }, onchange: () => { if (!ro)
                editing(form); } });
        const field = (label, control, hint) => el("label", { class: "ab-field" }, el("span", { text: label }), control, hint ? el("small", { text: hint }) : null);
        const name = el("input", { type: "text", maxlength: "200", value: a.title, disabled: ro });
        const prompt = el("textarea", { rows: "8", disabled: ro });
        prompt.value = a.instructions;
        const criteria = el("textarea", { rows: "3", disabled: ro, placeholder: "For example: a summary was posted, or every unread client email has a draft reply." });
        criteria.value = a.successCriteria;
        const parts = cronParts(a.timing.cron);
        const freq = el("select", { disabled: ro });
        for (const [v, label] of [["daily", "Every day"], ["weekdays", "Weekdays"], ["weekly", "Once a week"], ["monthly", "Once a month"], ["hourly", "Every hour"], ["custom", "Custom (cron)"]])
            freq.append(el("option", { value: v, selected: parts.freq === v }, label));
        const time = el("input", { type: "time", value: parts.time || "09:00", disabled: ro });
        const day = el("select", { disabled: ro });
        ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].forEach((d, i) => day.append(el("option", { value: String(i), selected: String(parts.day ?? "1") === String(i) }, d)));
        const monthDay = el("input", { type: "number", min: "1", max: "28", value: parts.monthDay || "1", disabled: ro });
        const minute = el("input", { type: "number", min: "0", max: "59", value: parts.minute || "0", disabled: ro });
        const cron = el("input", { type: "text", value: a.timing.cron, disabled: ro, class: "ab-mono", "aria-label": "Cron expression" });
        const runAt = el("input", { type: "datetime-local", value: localInput(a.timing.runAt), disabled: ro });
        const timingWrap = el("div", { class: "ab-timing" });
        const syncTiming = () => {
            const f = freq.value;
            timingWrap.replaceChildren(...[field("Repeats", freq),
                f !== "hourly" && f !== "custom" ? field("At (server time)", time) : null,
                f === "weekly" ? field("Day", day) : null, f === "monthly" ? field("Day of month", monthDay) : null,
                f === "hourly" ? field("Minutes past the hour", minute) : null, f === "custom" ? field("Cron (minute hour day month weekday)", cron) : null].filter((x) => x !== null));
        };
        freq.addEventListener("change", syncTiming);
        const cronValue = () => {
            const f = freq.value, [hh = "0", mm = "0"] = time.value.split(":");
            const t = Number(mm) + " " + Number(hh);
            return f === "daily" ? t + " * * *" : f === "weekdays" ? t + " * * 1-5" : f === "weekly" ? t + " * * " + day.value : f === "monthly" ? t + " " + Number(monthDay.value) + " * *" : f === "hourly" ? Number(minute.value) + " * * * *" : cron.value.trim();
        };
        const delivery = el("select", { disabled: ro });
        for (const [v, label] of [["standard", "New thread for each run"], ["daily-thread", "One thread per day"], ["channel", "Post in the channel"], ["thread", "Reply in an existing thread"], ["dm-on-match", "DM me only when something is found"]]) {
            if (v === "daily-thread" && a.timing.once)
                continue;
            if (v === "dm-on-match" && !a.hasMatchPrefix)
                continue;
            delivery.append(el("option", { value: v, selected: a.delivery === v }, label));
        }
        const thread = el("input", { type: "text", value: a.deliveryThread, disabled: ro, placeholder: "Thread id in this conversation", class: "ab-mono" });
        const threadWrap = field("Thread", thread);
        const syncDelivery = () => { threadWrap.hidden = delivery.value !== "thread"; };
        delivery.addEventListener("change", syncDelivery);
        const policy = el("select", { disabled: ro });
        for (const [v, label] of [["always", "Every run"], ["on-result", "Only when there is a result"], ["on-failure", "Only when the answer reports a problem"]])
            policy.append(el("option", { value: v, selected: a.resultPolicy === v }, label));
        // Announce the start is a dropdown, as on the legacy board (the former "Silent start" checkbox).
        const start = el("select", { disabled: ro });
        for (const [v, label] of START_CHOICES)
            start.append(el("option", { value: v, selected: (a.executionVisibility === "silent" ? "silent" : "visible") === v }, label));
        // Who gets pinged, as a "who" dropdown plus a people dropdown: nobody types a user id (the
        // legacy board's choices and words, ./automation-failure.ts).
        const people = state.board?.people?.[a.platform || ""] ?? [];
        const personSelect = (current) => {
            const select = el("select", { disabled: ro });
            for (const c of personChoices(people, current, a))
                select.append(el("option", { value: c.value, selected: c.selected, disabled: c.disabled === true }, c.label));
            return select;
        };
        const notify = el("select", { disabled: ro });
        for (const [v, label] of notifyChoices(a.createdByName))
            notify.append(el("option", { value: v, selected: a.notify === v }, label));
        const notifyUser = personSelect(a.notifyUserId);
        const notifyUserWrap = field("Person to ping", notifyUser);
        const syncNotify = () => { notifyUserWrap.hidden = notify.value !== "user"; };
        notify.addEventListener("change", syncNotify);
        // A reminder's or thread loop's one failure switch (a reminder's is on for good).
        const reminder = a.kind === "Reminder";
        const failureSwitch = el("input", { type: "checkbox", checked: a.failureNotify, disabled: ro || (reminder && a.failureNotify) });
        // ── when a run fails (tasks only; the legacy board's section, ./automation-failure.ts) ──
        const failDest = el("select", { disabled: ro });
        const destination = failureDestinationOf(a);
        for (const [v, label] of FAILURE_DESTINATION_CHOICES)
            failDest.append(el("option", { value: v, selected: destination === v }, label));
        const failThread = el("input", { type: "text", value: a.failureThread || "", disabled: ro, placeholder: FAILURE_THREAD_PLACEHOLDER, class: "ab-mono" });
        const failThreadWrap = field("Failure thread", failThread);
        // The saved webhook is never shown: only its host, as the placeholder. An empty field keeps it.
        const failWebhook = el("input", { type: "url", value: "", disabled: ro, maxlength: "2000", class: "ab-mono", placeholder: failureWebhookPlaceholder(a.failureWebhookHost || "") });
        const failWebhookWrap = field("Webhook URL", failWebhook, FAILURE_WEBHOOK_HINT);
        const failPing = el("select", { disabled: ro });
        for (const [v, label] of failurePingChoices(a.createdByName))
            failPing.append(el("option", { value: v, selected: (a.failurePing || "none") === v }, label));
        const failPingUser = personSelect(a.failurePingUserId);
        const failPingUserWrap = field("Person to ping about failures", failPingUser);
        const syncFailure = () => {
            failThreadWrap.hidden = failDest.value !== "thread";
            failWebhookWrap.hidden = failDest.value !== "webhook";
            failPingUserWrap.hidden = failPing.value !== "user";
            failPing.disabled = ro || failDest.value === "none";
        };
        for (const control of [failDest, failPing])
            control.addEventListener("change", syncFailure);
        // The owner: a people dropdown an organization admin changes, read-only for everyone else.
        const ownership = ownerField(a, people, state.board?.viewer, ro);
        const owner = el("select", { disabled: !ownership.editable });
        for (const c of ownership.choices)
            owner.append(el("option", { value: c.value, selected: c.selected, disabled: c.disabled === true }, c.label));
        const sudo = el("input", { type: "checkbox", checked: a.sudo, disabled: ro });
        const err = el("p", { class: "ab-form-error", role: "alert", hidden: true });
        const save = el("button", { type: "submit", class: "ab-btn ab-primary", disabled: ro }, "Save changes");
        form.addEventListener("submit", async (e) => {
            e.preventDefault();
            if (ro)
                return;
            const body = { description: name.value.trim(), prompt: prompt.value, notify: notify.value };
            if (notify.value === "user")
                body.notifyUserId = notifyUser.value;
            if (ownership.editable && owner.value && owner.value !== a.createdBy)
                body.owner = owner.value;
            if (!task && failureSwitch.checked !== a.failureNotify)
                body.failureNotify = failureSwitch.checked;
            if (task)
                Object.assign(body, { successCriteria: criteria.value, delivery: delivery.value, resultPolicy: policy.value, executionVisibility: start.value });
            if (task && delivery.value === "thread")
                body.deliveryThread = thread.value.trim();
            if (task)
                Object.assign(body, failurePayload({ destination: failDest.value, ping: failPing.value, pingUserId: failPingUser.value, thread: failThread.value, webhook: failWebhook.value }));
            if (!a.timing.loop) {
                if (a.timing.once) {
                    if (runAt.value)
                        body.runAt = new Date(runAt.value).toISOString();
                }
                else if (!a.timing.intervalDays)
                    body.cron = cronValue();
            }
            if (options.adminConsole && task && sudo.checked !== a.sudo)
                body.sudo = sudo.checked;
            err.hidden = true;
            save.disabled = true;
            save.textContent = "Saving…";
            try {
                await post(itemPath(a, "update"), body);
                settle();
                toast("Saved “" + (body.description || a.title) + "”.", "ok");
                await load(true);
            }
            catch (error) {
                err.textContent = error.message;
                err.hidden = false;
            }
            finally {
                save.disabled = false;
                save.textContent = "Save changes";
            }
        });
        syncTiming();
        syncDelivery();
        syncNotify();
        syncFailure();
        form.append(...[
            ro ? el("p", { class: "ab-note", text: a.agentAbsent ? heldNote() : "Read only. Only " + (a.createdByName || "the person who created it") + " or an admin can change this automation, because it runs with their accounts." }) : null,
            // On or paused is the header's switch alone, as on the legacy board: the form has no second one.
            el("div", { class: "ab-form-grid" }, field("Name", name), field("Owner", owner, ownership.hint)),
            field(a.kind === "Reminder" ? "Reminder text" : "Instructions", prompt, a.kind === "Reminder" ? "" : "What the agent does on every run. It runs as " + (a.createdByName || "the owner") + ", with their accounts."),
            task ? field("Success criteria", criteria, "How the agent decides a run succeeded. Leave empty to let it judge.") : null,
            el("h4", { class: "ab-form-head", text: "When" }),
            a.timing.loop ? el("p", { class: "ab-muted", text: "A thread loop paces itself in its thread." }) : a.timing.once ? field("Runs once at", runAt) : a.timing.intervalDays ? el("p", { class: "ab-muted", text: a.recurrence + ". Ask the agent to change the interval." }) : timingWrap,
            // Delivery: where the result goes, whether the start is announced and who is pinged, side by
            // side, then what posts and (when chosen) the thread and the person. The legacy board's order.
            el("h4", { class: "ab-form-head", text: task ? "Delivery" : "Notifications" }),
            task ? el("div", { class: "ab-form-grid ab-grid-3" }, field("Where the result goes", delivery), field("Announce the start", start), field("Who gets pinged", notify))
                : el("div", { class: "ab-form-grid ab-grid-3" }, field("Who gets pinged", notify), notifyUserWrap),
            task ? el("div", { class: "ab-form-grid ab-grid-3" }, field("Which results post", policy, RESULT_POLICY_HINT), threadWrap, notifyUserWrap) : null,
            !task ? el("label", { class: "ab-field ab-inline" }, failureSwitch, el("span", { text: SIMPLE_FAILURE_LABEL })) : null,
            !task && reminder && a.failureNotify ? el("p", { class: "ab-muted", text: REMINDER_FAILURE_HINT }) : null,
            task ? el("h4", { class: "ab-form-head", text: "When a run fails" }) : null,
            task ? el("div", { class: "ab-form-grid ab-grid-3" }, field("Post the failure", failDest), field("Ping about the failure", failPing), failPingUserWrap) : null,
            task ? el("div", { class: "ab-form-grid" }, failThreadWrap, failWebhookWrap) : null,
            task ? el("p", { class: "ab-muted", text: FAILURE_NOTE }) : null,
            options.adminConsole && task ? el("label", { class: "ab-field ab-inline" }, sudo, el("span", { text: "Host access (/sudo): runs on the gateway host instead of the container. Creator must be an admin." })) : null,
            err, el("div", { class: "ab-row ab-form-actions" }, save, el("button", { type: "button", class: "ab-btn", onclick: () => { settle(); state.tab = "overview"; paint(); } }, "Cancel"), a.canDelete ? el("button", { type: "button", class: "ab-btn ab-danger ab-push", onclick: () => remove(a) }, icon("trash"), "Delete automation") : null)
        ].filter(x => x !== null));
        return form;
    }
    function detail(a) {
        const tone = a.health === "broken" ? "fail" : a.health === "degraded" ? "warn" : a.health === "paused" ? "idle" : "ok";
        const runsEntry = state.runs.get(keyOf(a));
        const summary = a.problem ? a.problem.message
            : a.health === "paused" ? "Paused. Nothing runs until it is turned back on."
                : a.lastRun ? "Running as expected. Last run " + rel(a.lastRun.startedAt) + "." : "No runs yet.";
        const actions = el("div", { class: "ab-detail-actions" }, toggle(a) ? el("span", { class: "ab-toggle-label" }, toggle(a), a.enabled ? "On" : "Paused") : null, a.canRunNow ? el("button", { type: "button", class: "ab-btn", disabled: state.busy.has(keyOf(a) + ":run"), onclick: () => runNow(a) }, icon("play"), "Run now") : null, a.kind !== "API" ? el("button", { type: "button", class: "ab-btn", onclick: () => { state.tab = "settings"; paint(); } }, icon("edit"), a.canEdit ? "Edit" : "Settings") : null, menu(a));
        const k = a.stats;
        const stats = el("div", { class: "ab-stats" }, el("div", { class: "ab-stat ab-stat-strip" }, el("p", { class: "ab-side-label", text: "Last " + Math.max(a.strip.length, 1) + " runs" }), strip(a.strip, true)), el("div", { class: "ab-stat" }, el("p", { class: "ab-side-label", text: (state.days === 1 ? "24h" : state.days + "-day") + " success" }), el("strong", { class: "ab-t-" + (k.successRate === null ? "idle" : k.successRate >= 0.9 ? "ok" : k.successRate >= 0.6 ? "warn" : "fail"), text: pct(k.successRate) }), el("small", { text: plural(k.runs, "run") })), el("div", { class: "ab-stat" }, el("p", { class: "ab-side-label", text: "Next run" }), el("strong", { text: a.nextRun ? rel(a.nextRun) : a.kind === "API" ? "On call" : "—" }), el("small", { text: a.nextRun ? stamp(a.nextRun) : a.enabled ? "" : "Paused" })), el("div", { class: "ab-stat" }, el("p", { class: "ab-side-label", text: "Not delivered" }), el("strong", { class: k.notDelivered ? "ab-t-fail" : "", text: String(k.notDelivered) }), el("small", { text: "in this window" })), el("div", { class: "ab-stat" }, el("p", { class: "ab-side-label", text: "Spent" }), el("strong", { text: money(k.costUsd, 2) }), el("small", { text: k.runs ? "avg " + money(k.costUsd / k.runs) + " / run" : "" })));
        const tabs = el("div", { class: "ab-tabs", role: "tablist" });
        for (const [id, label, count] of [["overview", "Overview", null], ["runs", "Runs", runsEntry && !runsEntry.loading ? runsEntry.runs.length : null], ["settings", a.canEdit ? "Settings" : "Settings (read only)", null]]) {
            tabs.append(el("button", { type: "button", role: "tab", class: state.tab === id ? "is-active" : "", "aria-selected": String(state.tab === id), onclick: () => { state.tab = id; if (id !== "settings")
                    void loadRuns(a); paint(); } }, label, count !== null && count !== undefined ? el("em", { text: String(count) }) : null, id === "overview" && a.problem ? el("em", { class: "ab-bg-" + tone, text: "1" }) : null));
        }
        const body = state.tab === "runs" ? el("section", { class: "ab-panel" }, el("div", { class: "ab-row ab-between" }, el("h3", { text: "Recent runs" }), el("div", { class: "ab-row" }, a.canAcknowledge && a.openErrors ? el("button", { type: "button", class: "ab-btn ab-small", disabled: ackBusy(a), onclick: () => acknowledge(a) }, icon("check"), a.openErrors > 1 ? "Acknowledge all " + a.openErrors + " errors" : "Acknowledge error") : null, el("button", { type: "button", class: "ab-btn ab-small", onclick: () => loadRuns(a, true) }, icon("refresh"), "Refresh"))), runList(a))
            : state.tab === "settings" ? settingsForm(a)
                : el("div", { class: "ab-overview" }, issueCard(a), el("div", { class: "ab-side-stack" }, keyFacts(a), roiPanel(a), limitsPanel(a)));
        return el("div", { class: "ab-detail" }, el("button", { type: "button", class: "ab-link ab-back", onclick: closeDetail }, icon("back"), "All automations"), el("section", { class: "ab-panel ab-detail-head ab-edge-" + tone }, el("div", { class: "ab-detail-top" }, el("div", { class: "ab-kind ab-kind-lg" }, icon(kindIcon(a.kind))), el("div", { class: "ab-detail-title" }, el("h2", {}, a.title, " ", statusPill(a), asideNote(a) ? el("span", { class: "ab-aside", text: asideNote(a) }) : null), metaLine(a, true)), actions), el("p", { class: "ab-detail-summary", text: summary }), stats), tabs, body);
    }
    // ── frame ─────────────────────────────────────────────────────────────────────────────────
    function paint() {
        if (state.ended) {
            root.replaceChildren(el("p", { class: "ab-banner ab-ended", role: "alert", text: state.ended }));
            return;
        }
        if (root.querySelector("dialog[open]")) {
            heldPaint = true;
            return;
        }
        if (roiPage)
            return paintRoi();
        const active = document.activeElement;
        const keepFocus = active?.classList?.contains("ab-search") ? active.selectionStart : null;
        listHost = null;
        if (state.loading && !state.board) {
            root.replaceChildren(el("p", { class: "ab-muted ab-loading", text: "Loading automations…" }), toastHost);
            return;
        }
        if (!state.board) {
            root.replaceChildren(el("div", { class: "ab-empty" }, el("h3", { text: "Couldn’t load automations" }), el("p", { text: state.error }), el("button", { type: "button", class: "ab-btn", onclick: () => load() }, "Try again")), toastHost);
            return;
        }
        const a = state.detail ? findItem(state.detail) : null;
        if (a) {
            root.replaceChildren(detail(a), toastHost);
            return;
        }
        listHost = el("div", { class: "ab-list" });
        root.replaceChildren(state.error ? el("p", { class: "ab-banner", text: state.error }) : "", hero(state.board), el("div", { class: "ab-body" }, sidebar(state.board), el("div", { class: "ab-main" }, toolbar(), chips() || "", listHost)), toastHost);
        paintList();
        if (keepFocus !== null && keepFocus !== undefined) {
            const s = root.querySelector(".ab-search");
            s?.focus();
            try {
                s?.setSelectionRange(keepFocus, keepFocus);
            }
            catch { /* ignore */ }
        }
    }
    root.classList.add("ab");
    if (!roiPage) {
        const opened = parseHash(location.hash);
        state.detail = opened.key;
        if (opened.tab)
            state.tab = opened.tab;
    }
    paint();
    void (known ? Promise.resolve() : readSavedPreferences()).then(() => load()).then(() => {
        const a = state.detail && findItem(state.detail);
        if (a)
            void loadRuns(a);
    });
    const timer = setInterval(() => {
        if (document.visibilityState !== "hidden" && !state.dirty && !state.ended && !root.querySelector(".ab-form :focus, .ab-roi-form :focus, .ab-roi-default :focus, dialog[open]"))
            void load(true);
    }, REFRESH_MS);
    cleanups.push(() => clearInterval(timer));
    return {
        refresh: () => load(true),
        end(message) {
            if (state.ended)
                return;
            state.ended = message;
            settle();
            for (const dialog of Array.from(root.querySelectorAll("dialog")))
                dialog.close();
            state.board = null;
            state.roi = null;
            state.runs.clear();
            state.detail = null;
            paint();
        },
        unmount() {
            for (const cleanup of cleanups.splice(0))
                cleanup();
            state.ended = state.ended || "This page was closed.";
            settle();
            root.replaceChildren();
        },
    };
}
