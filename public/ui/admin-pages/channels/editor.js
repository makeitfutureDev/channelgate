// Generated from ui/admin-pages/channels/editor.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { markClean, markDirty } from "../../kit/release.js";
import { confirmDialog } from "../../views/confirm-dialog.js";
import { budgetText, captureGrantMcpSelection, mcpKeyFor, mcpEntryId, } from "./detail-model.js";
export const DEFAULT_EDITOR_COPY = {
    networkNote: "tells the engine whether this channel is meant to use the network; the container itself stays on the bridge network until the egress proxy ships — editable by admins and channel managers in the conversation's Access settings",
    manageHelp: {
        admins: "Only gateway admins can edit the conversation's Access page. Other authorized users can edit the ordinary Settings tabs. (Default.)",
        custom: "Only named channel managers and organization admins can edit the conversation's Access settings. Edit the named manager list in the conversation's Access settings.",
        members: "Any approved channel member can edit the conversation's Access settings: Read-only/Worker/Admin mode, Auto, Clean, network, access policy and named users/managers. Permission bypass still requires an admin author. Work-dir stays admin-only.",
    },
    environmentNote: "Write-only: a stored value is never shown again, here or in the chat. To replace one, set it again.",
    instructionsHint: "persistent, never overwritten by the gateway; you can also ask the agent in the chat to add a rule.",
    instructionsPlaceholder: "This channel's own standing instructions. They persist across sessions and are never overwritten by the gateway — the managed block above is added on top automatically. You can also ask the agent in the chat to add a rule here.",
};
// Controls that save through their OWN request are never part of a card's "Unsaved changes".
export const SELF_SAVING_CONTROLS = ".channel-env-card, .ch-vpn-controls, .ch-codex-login, .admin-access-card, .lic-form, .lic-panel, .ch-licenses-card";
export const errorText = (error) => error?.message || String(error);
export function savebar(context, saveClass) {
    const message = h("span", { class: "msg" }, "Unsaved changes");
    const discard = h("button", { class: "ghost discard", attrs: { type: "button" } }, "Discard");
    const save = h("button", { class: saveClass, attrs: { type: "button" } }, "Save changes");
    const element = h("div", { class: "savebar detail-savebar", attrs: { hidden: true } }, message, h("span", { class: "spacer" }), discard, save);
    return {
        element, message, save, discard,
        dirty() {
            if (context.dirty.value)
                return;
            context.dirty.mark();
            element.hidden = false;
            message.textContent = "Unsaved changes";
            message.classList.remove("clean");
        },
        saved(text, hideAfter) {
            context.dirty.clean();
            message.textContent = text;
            message.classList.add("clean");
            setTimeout(() => { if (!context.dirty.value)
                element.hidden = true; }, hideAfter);
        },
        failed(error) {
            message.textContent = "Couldn't save: " + errorText(error);
            message.classList.remove("clean");
        },
    };
}
// Any change in `card` outside `exempt` marks the editor dirty.
export function trackEdits(card, exempt, mark) {
    const onEdit = (event) => { if (!event.target?.closest?.(exempt))
        mark(); };
    card.addEventListener("input", onEdit);
    card.addEventListener("change", onEdit);
}
// The editor's unsaved state, kept where the kit's reload contract sees it.
export function dirtyState(pane) {
    let value = false;
    return {
        mark() { value = true; markDirty(pane); },
        clean() { value = false; markClean(pane); },
        get value() { return value; },
    };
}
// ── Checklists ─────────────────────────────────────────────────────────────────────────────────
// A label per item: its checkbox (ticked when selected or inherited, disabled when locked) and its
// text, with an optional badge and reason. An empty list says "none available".
export function checkboxList(container, items, selected) {
    if (!items.length) {
        container.classList.add("empty");
        container.replaceChildren("none available");
        return;
    }
    container.classList.remove("empty");
    container.replaceChildren(...items.map(item => {
        const input = h("input", { attrs: { type: "checkbox", value: item.value, disabled: Boolean(item.locked) }, dataset: { inherited: item.inherited ? "1" : null } });
        input.checked = selected.includes(item.value) || Boolean(item.inherited);
        const text = item.badge
            ? [item.label, " ", h("span", { class: "off-badge" }, item.badge), item.reason ? [" ", h("span", null, item.reason)] : null]
            : [item.label];
        return h("label", null, input, " ", h("span", null, text, item.note ? [" ", h("span", { class: "mcp-note" }, item.note)] : null));
    }));
}
export const checkedValues = (container) => [...container.querySelectorAll("input:checked")].map(input => input.value);
export const explicitCheckedValues = (container) => [...container.querySelectorAll('input:checked:not([data-inherited="1"])')].map(input => input.value);
// "N of M enabled" under a checklist.
export function updateChecksCount(box, count) {
    if (!count)
        return;
    const total = box.querySelectorAll('input[type="checkbox"]').length;
    const on = box.querySelectorAll("input:checked").length;
    count.textContent = total ? `${on} of ${total} enabled` : "";
}
// A filter box that hides the labels it does not match, and a live count.
export function wireChecksTools(box, filter, count) {
    filter?.addEventListener("input", () => {
        const query = filter.value.trim().toLowerCase();
        for (const label of box.querySelectorAll("label"))
            label.hidden = Boolean(query) && !(label.textContent ?? "").toLowerCase().includes(query);
    });
    box.addEventListener("change", () => updateChecksCount(box, count));
    updateChecksCount(box, count);
}
// ── The Cloud MCP box ──────────────────────────────────────────────────────────────────────────
// The ONE list of selected connections every harness reads, and, in a conversation whose channel
// account keeps its own, that account's list. A saved entry the catalog no longer offers is kept
// (marked unavailable) so an unrelated save round-trips it; the server revalidates every save.
const catalogs = new Map();
const catalogLoads = new Map();
function catalogKey(list, channelId) {
    return list === "codex-channel" ? `codex-channel:${channelId}` : list;
}
function loadCatalog(api, list, channelId) {
    const key = catalogKey(list, channelId);
    const known = catalogs.get(key);
    if (known)
        return Promise.resolve(known);
    let load = catalogLoads.get(key);
    if (!load) {
        const url = `/api/mcp/available?engine=${encodeURIComponent(list)}${channelId && list === "codex-channel" ? `&channelId=${encodeURIComponent(channelId)}` : ""}`;
        load = api.get(url).then(result => {
            // A row of the one list carries its key as `id`; keep it as `key`.
            const rows = Array.isArray(result?.servers) ? result.servers.map(row => (list === "connections" ? { ...row, key: row.id } : row)) : [];
            catalogs.set(key, rows);
            return rows;
        }).finally(() => { catalogLoads.delete(key); });
        catalogLoads.set(key, load);
    }
    return load;
}
// A new gateway Codex sign-in can change what Codex opens: the one list's catalog is read again
// the next time a box shows it (the shell says so with a "mcp-catalog-changed" document event).
export function forgetMcpCatalog() {
    catalogs.delete("connections");
}
export function mcpBox(api, box, count, saved) {
    let channelId = "";
    let painted = false;
    let loading = false;
    let originals = { connections: [], "codex-channel": [] };
    let state = { connections: [], "codex-channel": [] };
    const lists = () => ["connections", ...(channelId ? ["codex-channel"] : [])];
    function initialize(next) {
        originals = { connections: [...(next.connections ?? [])], "codex-channel": [...(next["codex-channel"] ?? [])] };
        state = {
            connections: originals.connections.map(entry => mcpKeyFor("connections", entry)).filter(Boolean),
            "codex-channel": originals["codex-channel"].map(mcpEntryId).filter(Boolean),
        };
    }
    // Before the first paint the box holds no checkboxes: reading them would erase the saved selection.
    function capture() {
        if (!painted)
            return;
        for (const list of lists()) {
            const visible = [...box.querySelectorAll(`input[type="checkbox"][data-mcp-engine="${list}"]:checked`)].map(input => input.value);
            state = captureGrantMcpSelection(state, list, visible, loading);
        }
    }
    function withSaved(list) {
        const merged = [...(catalogs.get(catalogKey(list, channelId)) ?? [])];
        const wanted = new Set(state[list]);
        const known = new Set(merged.map(entry => mcpKeyFor(list, entry)));
        for (const original of originals[list]) {
            const id = mcpKeyFor(list, original);
            if (!id || !wanted.has(id) || known.has(id))
                continue;
            merged.push({ ...original, key: id, connected: false, selectable: false, admissionReason: "is no longer available in the host catalog" });
            known.add(id);
        }
        return merged;
    }
    function item(list, entry, selected) {
        const value = mcpKeyFor(list, entry);
        const name = String(entry.name ?? "");
        // Which harness cannot open it, beside the entry (src/gateway/connection-availability.ts).
        const note = entry.note ? String(entry.note) : undefined;
        if (entry.selectable === false)
            return { value, label: name, locked: !selected.includes(value), badge: "unavailable", reason: String(entry.admissionReason || "no admissible transport"), note };
        if (!entry.connected)
            return { value, label: name, badge: "offline", note };
        return { value, label: name, note };
    }
    function paint() {
        box.classList.remove("empty");
        box.replaceChildren(...lists().map(list => {
            const checks = h("div");
            const selected = state[list];
            checkboxList(checks, withSaved(list).map(entry => item(list, entry, selected)), selected);
            for (const input of checks.querySelectorAll('input[type="checkbox"]'))
                input.dataset.mcpEngine = list;
            return h("section", { class: "mcp-engine-group" }, h("h5", null, list === "codex-channel" ? "Codex (channel account)" : "Connections (every harness)"), checks);
        }));
        painted = true;
    }
    box.addEventListener("change", capture);
    initialize(saved);
    return {
        async show(nextChannel = "") {
            capture();
            channelId = nextChannel;
            const missing = lists().filter(list => !catalogs.has(catalogKey(list, channelId)));
            if (missing.length) {
                loading = true;
                box.classList.add("empty");
                box.replaceChildren("loading MCP lists…");
                painted = false;
                updateChecksCount(box, count);
                await Promise.all(missing.map(async (list) => {
                    try {
                        await loadCatalog(api, list, list === "codex-channel" ? channelId : "");
                    }
                    catch {
                        catalogs.set(catalogKey(list, channelId), []);
                    }
                }));
                if (!box.isConnected || channelId !== nextChannel)
                    return;
            }
            loading = false;
            paint();
            updateChecksCount(box, count);
        },
        reset(next) {
            initialize(next);
            if (!loading)
                paint();
            updateChecksCount(box, count);
        },
        selected(list) {
            capture();
            const available = withSaved(list);
            return state[list].map(id => {
                const entry = available.find(candidate => mcpKeyFor(list, candidate) === id);
                const original = originals[list].find(candidate => mcpKeyFor(list, candidate) === id);
                if (entry?.selectable === false && original)
                    return original;
                if (list === "connections")
                    return entry?.selection || original || null;
                return entry ?? null;
            }).filter((entry) => Boolean(entry));
        },
    };
}
// ── Skill template select ──────────────────────────────────────────────────────────────────────
// "none" and each template with its skill count; a stored template the catalog no longer has stays
// selected as "(unavailable)". `state` says how many skills the chosen one includes.
const templateStates = new WeakMap();
export function fillSkillTemplateSelect(select, templates, value, state) {
    const options = [h("option", { attrs: { value: "" } }, "none"), ...templates.map(t => h("option", { attrs: { value: t.slug } }, `${t.name} (${(t.resolved || []).length})`))];
    if (value && !templates.some(t => t.slug === value))
        options.push(h("option", { attrs: { value } }, `${value} (unavailable)`));
    select.replaceChildren(...options);
    select.value = value;
    const paint = () => {
        const template = templates.find(t => t.slug === select.value);
        if (state)
            state.textContent = template ? `${(template.resolved || []).length} skills included` : "";
    };
    if (!templateStates.has(select))
        select.addEventListener("change", () => templateStates.get(select)?.());
    templateStates.set(select, paint);
    paint();
}
// ── Budget ─────────────────────────────────────────────────────────────────────────────────────
// Budgets are conversation-local and administered here, outside shared workspace/template policy.
export function showBudgetStatus(api, element, channelId) {
    api.get(`/api/channels/${encodeURIComponent(channelId)}/budget`).then(budget => {
        element.textContent = budgetText(budget);
    }).catch(() => { element.textContent = "Budget usage unavailable. Reopen this conversation to retry."; });
}
export function readBudgetInput(input) {
    if (!input.checkValidity())
        throw new Error("Enter a positive monthly USD budget, or leave it blank for unlimited.");
    return input.value === "" ? null : Number(input.value);
}
const settingsPath = (channelId) => `/api/channels/${encodeURIComponent(channelId)}/settings`;
// The views of one group, by key. Only a view that says which values it accepts is kept: an older
// gateway's answer, or a failed read, leaves the map empty and the editor's own rules stand.
export async function layerViews(api, channelId, group) {
    try {
        const body = await api.get(`${settingsPath(channelId)}?scope=channel&group=${encodeURIComponent(group)}`);
        const views = (Array.isArray(body?.settings) ? body.settings : []);
        return new Map(views.filter(view => typeof view?.key === "string" && "accepts" in view).map(view => [view.key, {
                key: view.key,
                value: view.value,
                options: Array.isArray(view.options) ? view.options : null,
                accepts: Array.isArray(view.accepts) ? view.accepts : null,
                editable: view.editable === true,
                reason: typeof view.reason === "string" ? view.reason : "",
            }]));
    }
    catch {
        return new Map();
    }
}
// The values the layer lists for one setting under a draft of the form (the stored value it keeps
// listed included); null when it could not be read.
export async function layerOptions(api, channelId, key, draft) {
    try {
        const body = await api.get(`${settingsPath(channelId)}/options?scope=channel&key=${encodeURIComponent(key)}&draft=${encodeURIComponent(JSON.stringify(draft))}`);
        if (!Array.isArray(body?.options))
            return null;
        return body.options.filter(option => typeof option?.value === "string").map(option => option.value);
    }
    catch {
        return null;
    }
}
// ── Mode cards ─────────────────────────────────────────────────────────────────────────────────
export function capCard(cap, title, text, danger = false) {
    return h("button", { class: ["cap-card", danger && "danger"], attrs: { type: "button" }, dataset: { cap } }, h("h5", null, title), h("p", null, text));
}
// A switch row: its checkbox, the switch and its text.
export function toggleRow(input, title, note, className = "") {
    return h("label", { class: ["togglerow", className] }, input, h("span", { class: "switch" }), h("span", { class: "t" }, h("strong", null, title), h("small", null, note)));
}
export const confirmWith = (host) => (options) => (host.confirm ? host.confirm(options) : confirmDialog(options));
