// Generated from ui/admin-pages/api.ts by npm run build:ui.
import { delegate } from "../kit/actions.js";
import { h, svg } from "../kit/dom.js";
import { patch } from "../kit/patch.js";
import { createStore } from "../kit/store.js";
import { confirmDialog, infoDialog } from "../views/confirm-dialog.js";
import { authentication, endpoints, list, makeMessageTrigger, makeQuickStart, overview, startRun, status, stop, webhook } from "./api/reference.js";
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
export function readApiSettings(value) {
    if (!isRecord(value))
        throw new TypeError("The settings answer is not an object");
    return {
        publicUrl: text(value.publicUrl),
        hasApiKey: value.hasApiKey === true,
        hasStoredApiKey: value.hasStoredApiKey === true,
        apiKeyLast4: text(value.apiKeyLast4),
        settingsVersion: text(value.settingsVersion),
    };
}
export function readChannelTokens(value) {
    if (!isRecord(value))
        throw new TypeError("The tokens answer is not an object");
    return (Array.isArray(value.tokens) ? value.tokens : []).filter(isRecord).map(token => ({
        id: text(token.id),
        prefix: text(token.prefix),
        last4: text(token.last4),
        name: text(token.name),
        conversation: text(token.channelName) || text(token.slug),
        createdBy: text(token.createdBy),
        createdAt: text(token.createdAt),
        lastUsedAt: text(token.lastUsedAt),
        revoked: Boolean(token.revoked),
    }));
}
// "2026-12-01 10:20", or "never".
const when = (value) => (value ? value.slice(0, 16).replace("T", " ") : "never");
// The masked forms of a token: from its last four characters, or from the revealed value.
const maskFromLast4 = (last4) => "•".repeat(8) + last4;
export function maskToken(token) {
    if (!token)
        return "";
    if (token.length <= 6)
        return "•".repeat(token.length);
    const dots = Math.min(12, Math.max(4, token.length - 7));
    return token.slice(0, 3) + "•".repeat(dots) + token.slice(-4);
}
const LEGACY_HASH = "#api-legacy-token";
const eye = (off) => svg("svg", { attrs: { viewBox: "0 0 16 16", width: 16, height: 16, fill: "none", stroke: "currentColor", "stroke-width": 1.5 }, aria: { hidden: true } }, off
    ? svg("path", { attrs: { d: "M6.4 3.7A6.7 6.7 0 0 1 8 3.5c4.5 0 7 4.5 7 4.5a12.4 12.4 0 0 1-2 2.5M3.4 4.8A12.4 12.4 0 0 0 1 8s2.5 4.5 7 4.5a6.7 6.7 0 0 0 2.5-.5M2 2l12 12" } })
    : [svg("path", { attrs: { d: "M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8Z" } }), svg("circle", { attrs: { cx: 8, cy: 8, r: 2 } })]);
export function mountAdmin(root, surface, host = {}) {
    const { api } = surface;
    const left = new AbortController();
    const store = createStore({ settings: null, attempted: false, fresh: false, threads: host.threads?.(null) ?? null,
        tokens: null, tokensFailed: false, full: "", revealed: false, message: "" });
    // Each opening of the view; an answer for an earlier one is dropped.
    let visit = 0;
    // The organization-wide token's field shows this; a property only, so a revealed value is never
    // an attribute of the page.
    const display = (state) => (state.revealed && state.full ? state.full : state.full ? maskToken(state.full) : maskFromLast4(state.settings?.apiKeyLast4 ?? ""));
    function legacyCard(state) {
        const settings = state.settings;
        const shown = state.fresh && settings?.hasApiKey === true;
        const canReveal = typeof host.revealToken === "function";
        return h("section", { class: "setcard", attrs: { id: "api-legacy-token", hidden: !shown } }, !shown || !settings ? null : [
            h("h4", null, "Organization-wide token · deprecated"),
            h("p", { class: "desc" }, "This token can start runs as an admin in every conversation. Migrate existing automations to channel tokens."),
            settings.hasStoredApiKey
                ? [
                    h("label", { class: "field" }, h("span", null, "API token"), h("span", { class: "reveal-wrap" }, h("input", { attrs: { type: "text", readonly: true, autocomplete: "off" } }), canReveal ? h("button", { class: "reveal-btn", attrs: { type: "button", title: state.revealed ? "Hide" : "Reveal" }, aria: { label: state.revealed ? "Hide" : "Reveal" },
                        dataset: { action: "reveal" } }, eye(state.revealed)) : null)),
                    h("div", { class: "card-foot" }, canReveal ? h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "copy" } }, "Copy token") : null, h("button", { class: "ghost", attrs: { type: "button" }, dataset: { action: "revoke-key" } }, "Revoke token")),
                    h("span", { class: "saved", attrs: { role: "status" } }, state.message),
                ]
                : h("p", { class: "desc" }, `••••${settings.apiKeyLast4} · To revoke this token, remove CG_API_KEY from the daemon environment and restart it.`),
        ]);
    }
    function tokenRows(state) {
        const note = (message) => h("tr", null, h("td", { class: "hint", attrs: { colspan: 6 } }, message));
        if (state.tokensFailed)
            return note("Sign in to see channel tokens.");
        if (!state.tokens)
            return note("Loading…");
        if (!state.tokens.length)
            return note("No channel tokens yet. In a conversation, ask the agent: “create an API token for this channel”.");
        return state.tokens.map(token => h("tr", { class: token.revoked ? "muted" : "", dataset: { key: token.id } }, h("td", null, h("code", null, `${token.prefix}…${token.last4}`), ` ${token.name}`, token.revoked ? [" ", h("em", null, "(revoked)")] : null), h("td", null, token.conversation), h("td", null, h("code", null, token.createdBy)), h("td", null, when(token.createdAt)), h("td", null, when(token.lastUsedAt)), h("td", null, token.revoked ? null : h("button", { class: "ghost apitok-revoke", attrs: { type: "button" }, dataset: { action: "revoke-token", id: token.id } }, "Revoke"))));
    }
    function view(state) {
        const url = state.settings?.publicUrl ? state.settings.publicUrl.replace(/\/+$/, "") : location.origin;
        return [
            h("div", { class: "view-head" }, h("h2", null, "HTTP run API"), h("p", { class: "hint" }, "Start a run from an automation and retrieve its result by polling or webhook.")),
            h("div", { class: "apidoc" }, overview(state.attempted ? url : "…"), endpoints(), authentication(tokenRows(state)), legacyCard(state), startRun(state.attempted ? url : "https://your-gateway", state.threads), status(), list(), stop(), webhook(), makeQuickStart(state.attempted ? url : "https://your-gateway", state.threads), makeMessageTrigger(state.threads)),
        ];
    }
    function render() {
        if (left.signal.aborted)
            return;
        const state = store.get();
        patch(root, view(state));
        const field = root.querySelector("#api-legacy-token input");
        if (field) {
            const value = display(state);
            if (field.value !== value)
                field.value = value;
        }
    }
    const settingsChanged = (settings, from) => host.settingsChanged?.({ hasApiKey: settings.hasApiKey, settingsVersion: settings.settingsVersion }, from);
    const threadsOf = (raw) => host.threads?.(raw) ?? null;
    async function loadTokens(turn) {
        try {
            const tokens = readChannelTokens(await api.get("/api/api-tokens", { signal: left.signal }));
            if (turn === visit)
                store.update({ tokens, tokensFailed: false });
        }
        catch (error) {
            if (turn === visit && error?.name !== "AbortError")
                store.update({ tokensFailed: true });
        }
    }
    // Settings first, then the tokens, as the legacy view read them.
    async function load() {
        if (left.signal.aborted)
            return;
        const turn = ++visit;
        store.update({ fresh: false, full: "", revealed: false, message: "" });
        let raw = null, settings = null;
        try {
            raw = await api.get("/api/settings", { signal: left.signal });
            settings = readApiSettings(raw);
        }
        catch {
            settings = null;
        }
        if (turn !== visit || left.signal.aborted)
            return;
        store.update({ settings, attempted: true, fresh: true, threads: threadsOf(settings ? raw : null) });
        if (settings) {
            settingsChanged(settings);
            if (settings.hasApiKey && location.hash === LEGACY_HASH)
                queueMicrotask(() => queueMicrotask(() => root.querySelector("#api-legacy-token")?.scrollIntoView()));
        }
        await loadTokens(turn);
    }
    // Leaving the view drops the organization token's card and anything revealed in it.
    function hidden() {
        visit++;
        store.update({ fresh: false, full: "", revealed: false, message: "" });
    }
    async function reveal() {
        const state = store.get();
        if (!host.revealToken)
            return;
        if (!state.revealed && !state.full) {
            const turn = visit;
            let full;
            try {
                full = await host.revealToken();
            }
            catch (error) {
                const message = error?.message;
                if (message)
                    await infoDialog({ title: "Couldn't reveal", body: message, confirmLabel: "OK" });
                return;
            }
            if (turn !== visit || !full)
                return;
            store.update({ full, revealed: true });
            return;
        }
        store.update({ revealed: !state.revealed });
    }
    async function copy() {
        if (!host.revealToken)
            return;
        const turn = visit;
        try {
            const value = await host.revealToken();
            if (value && turn === visit) {
                await navigator.clipboard.writeText(value);
                store.update({ message: "Token copied." });
            }
        }
        catch (error) {
            if (turn === visit)
                store.update({ message: error?.message ?? "" });
        }
    }
    async function revokeKey() {
        const settings = store.get().settings;
        if (!settings)
            return;
        const ok = await confirmDialog({ title: "Revoke the organization-wide token?", body: "Automations using this stored token will lose access.", confirmLabel: "Revoke", danger: true });
        const turn = visit;
        if (!ok || left.signal.aborted)
            return;
        try {
            const raw = await api.put("/api/settings", { clearApiKey: true, settingsVersion: settings.settingsVersion, connectSlack: false }, { signal: left.signal });
            const next = readApiSettings(raw);
            settingsChanged(next, settings.settingsVersion);
            if (turn === visit)
                store.update({ settings: next, threads: threadsOf(raw), full: "", revealed: false, message: "" });
        }
        catch (error) {
            if (error?.name === "AbortError")
                return;
            const refused = error;
            if (refused.status === 409 && turn === visit) {
                let current = null;
                try {
                    current = readApiSettings(refused.body);
                }
                catch {
                    current = null;
                }
                if (current) {
                    settingsChanged(current);
                    store.update({ settings: current, threads: threadsOf(refused.body), full: "", revealed: false, message: "" });
                }
                await infoDialog({ title: "Settings changed", body: "The token was not revoked. Review the current token before trying again." });
            }
            else if (turn === visit) {
                store.update({ message: refused.message ?? "" });
            }
        }
    }
    async function revokeToken(action) {
        const id = action.data.id ?? "";
        const turn = visit;
        try {
            await api.post(`/api/api-tokens/${encodeURIComponent(id)}/revoke`, {}, { signal: left.signal });
        }
        catch (error) {
            if (error?.name === "AbortError")
                return;
            await infoDialog({ title: "Could not revoke", body: error?.message ?? String(error) });
            return;
        }
        await loadTokens(turn);
    }
    const cleanups = [
        store.subscribe(render),
        delegate(root, (name, action) => {
            if (name === "reveal")
                return reveal();
            if (name === "copy")
                return copy();
            if (name === "revoke-key")
                return revokeKey();
            if (name === "revoke-token")
                return revokeToken(action);
            return undefined;
        }),
    ];
    // The admin shell keeps a left page mounted and marks its section's `active` class: leaving is
    // seen here (opening again is shown()).
    const isShown = () => !root.classList.contains("view") || root.classList.contains("active");
    let wasShown = isShown();
    const observer = new MutationObserver(() => {
        const now = isShown();
        if (now === wasShown)
            return;
        wasShown = now;
        if (!now)
            hidden();
    });
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    cleanups.push(() => observer.disconnect());
    render();
    void load();
    return {
        refresh: load,
        shown: load,
        unmount() {
            left.abort();
            for (const cleanup of cleanups)
                cleanup();
            root.replaceChildren();
        },
    };
}
