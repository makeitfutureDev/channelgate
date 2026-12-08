// Generated from ui/activity/pages/settings.ts by npm run build:ui.
import { ApiError } from "../../kit/api.js";
import { h } from "../../kit/dom.js";
import { activitySurface, definePage, mountPage } from "../../kit/page.js";
import { platformCopy } from "../../kit/platform-copy.js";
import { mountChrome, SESSION_ENDED } from "../chrome.js";
import { DISCARD_SKILLS, emptySkillPicker, skillsDirty } from "../skill-picker.js";
import { connections, initialConnections, stopConnections } from "../settings/connections.js";
import { email } from "../settings/email.js";
import { currentTheme, general } from "../settings/general.js";
import { mcps } from "../settings/mcps.js";
import { initialSection, MOVED_SECTIONS, pageSections, SECTION_GROUPS, sectionById, settingsSections } from "../settings/nav.js";
import { clearSecrets, empty, formOf, isRecord, text } from "../settings/parts.js";
import { skills } from "../settings/skills.js";
import { ssh } from "../settings/ssh.js";
import { variables } from "../settings/variables.js";
import { voice } from "../settings/voice.js";
const surface = activitySurface();
const boot = surface.boot;
const app = document.getElementById("cg-app");
if (!app)
    throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });
// The session's API, watched: any 401, the settings themselves refused, or a change refused with
// no field it is about (an origin or CSRF mismatch, access ended: a refusal of the change itself
// always names its field, "" included), ends the page. (A conversation's API tokens refused is
// about that conversation, not the session.)
const ended = (method, path, error) => error instanceof ApiError
    && (error.status === 401 || (path === "/api/settings" && error.status === 403
        && (method === "GET" || !(isRecord(error.body) && Object.hasOwn(error.body, "field")))));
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
const watched = { kind: surface.kind, release: surface.release, boot: surface.boot, api, listen: surface.listen };
const SECTIONS = { general, voice, connections, email, mcps, variables, skills, ssh };
const sectionOf = (id) => SECTIONS[id] ?? general;
// Unsaved skill ticks are thrown away only when the person agrees.
const leaveOk = (state) => state.section !== "skills" || !skillsDirty(state.skills) || !globalThis.confirm || globalThis.confirm(DISCARD_SKILLS);
const platforms = platformCopy(boot.platforms);
const LOAD_FAILED = "Settings couldn’t load. Refresh the page to try again.";
const NOT_SAVED = "That change couldn’t be saved. Please try again.";
// The answer as this page reads it: the parts it shows, each defaulted when missing.
function readSettings(value) {
    if (!isRecord(value) || !isRecord(value.account))
        throw new TypeError("The settings have no account");
    const part = (key, fallback) => (isRecord(value[key]) ? value[key] : fallback);
    const links = part("connections", {});
    return {
        ...value,
        account: { id: text(value.account.id), name: text(value.account.name), role: text(value.account.role) },
        general: part("general", {}),
        connections: { composioMode: links.composioMode === "sdk" ? "sdk" : "personal", composio: isRecord(links.composio) ? links.composio : {}, email: Array.isArray(links.email) ? links.email : [] },
        mcps: part("mcps", { limit: 0, servers: [] }),
        variables: Array.isArray(value.variables) ? value.variables : [],
        ssh: part("ssh", { max: 0, keys: [] }),
    };
}
// Why a change was refused, in the server's words when it gave a reason for this form.
function refusalOf(error) {
    if (error instanceof ApiError && isRecord(error.body) && typeof error.body.error === "string" && error.body.error
        && (error.status === 400 || (error.status === 403 && Object.hasOwn(error.body, "field"))))
        return error.body.error;
    return NOT_SAVED;
}
function settingsPage(ctx) {
    return {
        api, boot,
        state: () => ctx.state,
        set: fields => ctx.set(fields),
        confirm: question => !globalThis.confirm || globalThis.confirm(question),
        async send(change, from) {
            if (ctx.state.busy || ctx.state.ended)
                return false;
            const form = from ? formOf(from) : null;
            const id = form?.dataset.form ?? "";
            // What was typed, kept for a refusal; never a write-only field.
            const secret = new Set(Array.from(form?.querySelectorAll("[data-secret]") ?? []).map(control => control.name));
            const typed = Object.fromEntries(Object.entries(from?.values ?? {}).filter(([name, typedValue]) => !secret.has(name) && typeof typedValue === "string"));
            ctx.set({ busy: true, notice: "", noticeKind: "", formError: null, draft: id ? { form: id, values: typed } : null });
            // The value is in the request now: the page keeps no copy of it.
            clearSecrets(form);
            try {
                const answer = await api.post("/api/settings", change);
                const settings = readSettings(isRecord(answer) ? answer.settings : null);
                form?.reset();
                ctx.set({ settings, busy: false, editing: null, draft: null, notice: text(answer.notice) || "Saved.", noticeKind: "ok" });
                return true;
            }
            catch (error) {
                if (chrome.ended || ctx.state.ended)
                    return false;
                const message = refusalOf(error);
                ctx.set(id ? { busy: false, formError: { form: id, message } } : { busy: false, notice: message, noticeKind: "error" });
                return false;
            }
        },
    };
}
function open(ctx, id) {
    const section = sectionById(boot.features, id);
    if (!section)
        return;
    // Keep the section shown when the person keeps their unsaved ticks.
    if (section.id !== ctx.state.section && !leaveOk(ctx.state))
        return void ctx.set({});
    ctx.set({ section: section.id, editing: null, notice: "", noticeKind: "", formError: null, draft: null });
    globalThis.history?.replaceState?.(null, "", boot.base + section.path);
    const entered = sectionOf(section.id).enter?.(settingsPage(ctx));
    if (entered instanceof Promise)
        entered.catch(error => console.error(error));
}
async function load(ctx) {
    try {
        const settings = readSettings(await api.get("/api/settings", { signal: ctx.signal }));
        ctx.set({ settings, loadFailed: false });
    }
    catch (error) {
        if (error?.name === "AbortError" || chrome.ended)
            return;
        ctx.set({ loadFailed: true, notice: LOAD_FAILED, noticeKind: "error" });
    }
}
function status(state) {
    const message = state.ended ? SESSION_ENDED : state.notice;
    const kind = state.ended ? "error" : state.noticeKind;
    return h("div", { class: ["settings-status", kind], attrs: { id: "settings-status", role: "status", hidden: !message }, aria: { live: "polite" } }, message, state.ended ? [" ", h("a", { class: "settings-signin", attrs: { href: "/activity/login" } }, "Sign in")] : null);
}
function view(state) {
    const current = state.section;
    const listed = settingsSections(boot.features);
    const nav = h("nav", { class: "settings-nav", attrs: { id: "settings-nav" }, aria: { label: "Settings sections" } }, SECTION_GROUPS.map(group => {
        const sections = listed.filter(section => section.group === group.id);
        if (!sections.length)
            return null;
        return h("div", { class: "settings-nav-group", attrs: { role: "group" }, aria: group.label ? { label: group.label } : undefined, dataset: { key: `group:${group.id}`, group: group.id } }, group.label ? h("p", { class: "settings-nav-heading" }, group.label) : null, sections.map(section => h("a", {
            class: "settings-tab", attrs: { href: boot.base + section.path },
            aria: section.id === current ? { current: "page" } : undefined,
            dataset: { section: section.id, key: section.id, ...(section.page ? {} : { action: "section" }) },
        }, section.label)));
    }));
    const locked = state.busy || state.ended;
    let body = [];
    if (state.ended)
        body = [];
    else if (!state.settings)
        body = [empty(state.loadFailed ? "" : "Loading your settings…")];
    else
        body = sectionOf(current).view({ state, data: state.settings, boot, platforms, locked });
    return h("section", { class: "settings-page", aria: { label: "Settings" } }, h("div", { class: "settings-head" }, h("h1", null, "Settings"), h("p", { class: "settings-copy" }, "Your own preferences and connections. They follow you into every conversation; nobody else's runs use them. A conversation's own setup is on the Channels page.")), status(state), h("div", { class: "settings-layout" }, nav, h("div", { class: "settings-panel", attrs: { id: "settings-panel" }, aria: { busy: state.busy }, dataset: { section: current } }, body)));
}
// Every section's actions, by name, plus the page's own.
const sectionActions = {};
for (const section of Object.values(SECTIONS))
    Object.assign(sectionActions, section.actions ?? {});
// A section's action. A form whose change was refused still holds what the person typed: its
// submit ends in a quiet rejection (an AbortError, which the kit does not report) so the kit keeps
// the form dirty, and a revoked release blocks instead of reloading the tab under it.
function run(ctx, handler, action) {
    if (ctx.state.ended)
        return undefined;
    const result = handler(settingsPage(ctx), action);
    if (action.type !== "submit" || !(result instanceof Promise))
        return result;
    return result.then(saved => {
        if (saved === false && !ctx.state.ended && !chrome.ended)
            throw new DOMException("The change was refused; the form keeps what was typed", "AbortError");
        return saved;
    });
}
let hashListener = null;
let unloadGuard = null;
let themeWatch = null;
const page = definePage({
    id: "settings",
    data: {},
    initial: {
        section: initialSection(boot.features, location.hash, boot.sub),
        settings: null, loadFailed: false, busy: false, ended: false, notice: "", noticeKind: "", editing: null, formError: null, draft: null,
        theme: currentTheme(),
        tokens: { channels: null, channelId: "", list: null, loading: false, message: "" },
        connections: initialConnections(boot.sub.connectionsNew),
        skills: emptySkillPicker(),
    },
    view: ctx => view(ctx.state),
    actions: {
        ...Object.fromEntries(Object.entries(sectionActions).map(([name, handler]) => [name, (ctx, action) => run(ctx, handler, action)])),
        section: (ctx, action) => { if (!ctx.state.ended)
            open(ctx, (action.data.section ?? "general")); },
        "cancel-edit": ctx => ctx.set({ editing: null, formError: null, draft: null }),
    },
    enter(ctx) {
        // A section that moved to another page: an older link opens it there.
        const named = String(location.hash || "").replace(/^#/, "");
        if (Object.hasOwn(MOVED_SECTIONS, named)) {
            location.replace(boot.base + MOVED_SECTIONS[named]);
            return undefined;
        }
        unloadGuard = event => { if (!ctx.state.ended && ctx.state.section === "skills" && skillsDirty(ctx.state.skills)) {
            event.preventDefault();
            event.returnValue = "";
        } };
        globalThis.addEventListener("beforeunload", unloadGuard);
        // Back/forward and edited links change only the hash: follow them without a reload.
        hashListener = () => {
            const next = String(location.hash || "").replace(/^#/, "");
            if (Object.hasOwn(MOVED_SECTIONS, next))
                return void location.replace(boot.base + MOVED_SECTIONS[next]);
            if (next !== ctx.state.section && pageSections(boot.features).some(section => section.id === next))
                open(ctx, next);
        };
        globalThis.addEventListener("hashchange", hashListener);
        // The header's theme switch and General's select show one choice.
        themeWatch = new MutationObserver(() => { if (ctx.state.theme !== currentTheme())
            ctx.set({ theme: currentTheme() }); });
        themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        const entered = sectionOf(ctx.state.section).enter?.(settingsPage(ctx));
        if (entered instanceof Promise)
            entered.catch(error => console.error(error));
        return load(ctx);
    },
    leave() {
        if (hashListener)
            globalThis.removeEventListener("hashchange", hashListener);
        if (unloadGuard)
            globalThis.removeEventListener("beforeunload", unloadGuard);
        themeWatch?.disconnect();
    },
});
const mounted = mountPage(chrome.main, page, watched);
// Nothing of the person's settings stays on screen once the session has ended.
chrome.onEnd(() => {
    stopConnections();
    mounted.ctx.set({ ended: true, busy: false, settings: null, editing: null, draft: null, formError: null,
        tokens: { channels: null, channelId: "", list: null, loading: false, message: "" }, connections: initialConnections(false), skills: emptySkillPicker() });
    // The page's own dialogs only: the kit's release messages stay.
    for (const dialog of Array.from(document.querySelectorAll("dialog[open]:not([data-cg-kit])")))
        dialog.close();
});
