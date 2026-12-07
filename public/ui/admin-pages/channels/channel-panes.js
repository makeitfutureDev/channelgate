// Generated from ui/admin-pages/channels/channel-panes.ts by npm run build:ui.
import { fragment, h } from "../../kit/dom.js";
import { describeDriveSyncResult, vpnStatusText } from "./detail-model.js";
import { errorText, toggleRow } from "./editor.js";
const channelPath = (channelId, rest) => `/api/channels/${encodeURIComponent(channelId)}/${rest}`;
export function vpnControls(api, channelId) {
    const toggle = h("input", { class: "ch-vpn-enabled", attrs: { type: "checkbox", disabled: true } });
    const status = h("p", { class: "state ch-vpn-state", attrs: { role: "status" }, aria: { live: "polite" } }, "Loading VPN status…");
    const errorBox = h("p", { class: "state ch-vpn-error", attrs: { role: "alert", hidden: true } });
    const refreshButton = h("button", { class: "btn ch-vpn-refresh", attrs: { type: "button" } }, "Refresh VPN status");
    const element = h("div", { class: "ch-vpn-controls" }, toggleRow(toggle, "VPN", "Start or stop this channel’s configured VPN service. Changes apply immediately."), status, errorBox, refreshButton);
    const endpoint = channelPath(channelId, "vpn");
    let snapshot = null;
    let pending = false;
    let timer;
    const paint = () => {
        const canStop = Boolean(snapshot?.enabled || snapshot?.running);
        toggle.checked = canStop;
        const cannotStart = !snapshot?.allowNetwork || Boolean(snapshot?.missingSecrets?.length);
        toggle.disabled = pending || !snapshot?.configured || Boolean(snapshot?.busy) || snapshot?.state === "unavailable" || (!canStop && cannotStart);
        refreshButton.disabled = pending;
        if (snapshot)
            status.textContent = vpnStatusText(snapshot);
    };
    const scheduleRefresh = () => {
        clearTimeout(timer);
        if (element.isConnected && ["starting", "stopping"].includes(snapshot?.state ?? "")) {
            timer = setTimeout(() => { if (element.isConnected)
                void request(); }, 2000);
        }
    };
    async function request(enabled) {
        if (pending || !element.isConnected)
            return;
        pending = true;
        clearTimeout(timer);
        errorBox.hidden = true;
        paint();
        try {
            snapshot = typeof enabled === "boolean" ? await api.put(endpoint, { enabled }) : await api.get(endpoint);
        }
        catch (error) {
            errorBox.textContent = `VPN request failed: ${errorText(error)}`;
            errorBox.hidden = false;
            if (typeof enabled === "boolean") {
                // A lost response may follow an accepted write: reconcile before offering another toggle.
                try {
                    snapshot = await api.get(endpoint);
                }
                catch {
                    snapshot = null;
                }
            }
            else {
                snapshot = null;
            }
            if (!snapshot)
                status.textContent = "VPN status unavailable. Refresh to retry.";
        }
        finally {
            pending = false;
            paint();
            scheduleRefresh();
        }
    }
    toggle.addEventListener("change", () => { void request(toggle.checked); });
    refreshButton.addEventListener("click", () => { void request(); });
    return { element, start: () => { void request(); }, refresh: request };
}
// The link field with Test, Sync now and Resync. Test checks the typed link; Sync now and Resync use
// the SAVED one (`saved()`), and say so when the field holds another.
export function driveSync(context, channelId, saved) {
    const { api } = context;
    const input = h("input", { class: "ch-syncdrive", attrs: { type: "text", placeholder: "https://drive.google.com/drive/folders/…" } });
    const test = h("button", { class: "ch-synctest ghost", attrs: { type: "button" } }, "Test");
    const now = h("button", { class: "ch-syncnow ghost", attrs: { type: "button", title: "Run this channel's two-way sync now instead of waiting for the next scheduled sweep (uses the saved link)" } }, "Sync now");
    const resync = h("button", { class: "ch-syncresync ghost", attrs: { type: "button", title: "Recover a sync that stopped because its sync state is damaged: a full resync that merges both sides (files deleted on only one side since the last good sync can come back)" } }, "Resync");
    const result = h("span", { class: "hint ch-synctest-result" });
    const row = h("div", { class: "row" }, input, test, now, resync);
    test.addEventListener("click", async () => {
        const link = input.value.trim();
        if (!link) {
            result.textContent = "Enter a Drive folder link first.";
            return;
        }
        result.textContent = "Testing…";
        try {
            const answer = await api.post(channelPath(channelId, "sync-test"), { syncDriveFolder: link });
            result.textContent = answer.ok ? "✓ Connected — service account can see the folder." : `✗ ${answer.output || "connection failed"}`;
        }
        catch (error) {
            result.textContent = "✗ " + errorText(error);
        }
    });
    // Poll the channel's sync status until its pass finishes (or the card closes).
    const poll = async () => {
        const started = Date.now();
        while (row.isConnected) {
            const status = await api.get(channelPath(channelId, "sync-status"));
            if (!status.running) {
                result.textContent = describeDriveSyncResult(status.last) || "Sync finished.";
                return;
            }
            result.textContent = `⏳ Syncing… ${Math.round((Date.now() - started) / 1000)}s`;
            await new Promise(resolve => setTimeout(resolve, 3000));
        }
    };
    const start = async (full) => {
        const link = saved().trim();
        if (!link) {
            result.textContent = "Save a Drive folder link first.";
            return;
        }
        if (input.value.trim() !== link) {
            result.textContent = "Save the changed Drive link first — Sync now uses the saved one.";
            return;
        }
        if (full && !window.confirm("Resync merges the channel folder and the Drive folder from scratch. Use it only when the sync has stopped because its state is damaged.\n\nFiles deleted on only one side since the last good sync can come back. Continue?"))
            return;
        const button = full ? resync : now;
        button.disabled = true;
        result.textContent = full ? "Starting resync…" : "Starting sync…";
        try {
            const answer = await api.post(channelPath(channelId, "sync-now"), full ? { resync: true } : {});
            if (!answer.ok) {
                result.textContent = `✗ ${answer.error || "sync not started"}`;
                return;
            }
            if (answer.busy)
                result.textContent = "A sync pass is already running — waiting for it…";
            await poll();
        }
        catch (error) {
            result.textContent = "✗ " + errorText(error);
        }
        finally {
            button.disabled = false;
        }
    };
    now.addEventListener("click", () => { void start(false); });
    resync.addEventListener("click", () => { void start(true); });
    return { row, input, result, buttons: [test, now, resync] };
}
// One row per entry (path, mode, Browse, Remove), read back on Save; an empty path row is dropped
// there rather than refused here.
export function extraFolders(context, saved, markDirty) {
    const list = h("div", { class: "ch-extrafolders" });
    const add = h("button", { class: "ch-extrafolder-add ghost", attrs: { type: "button" } }, "Add folder…");
    const addRow = (entry = { path: "", mode: "rw" }) => {
        const input = h("input", { class: "ch-extrafolder-path", attrs: { type: "text", placeholder: "/absolute/path/to/folder" } });
        input.value = entry.path || "";
        const mode = h("select", { class: "ch-extrafolder-mode" }, h("option", { attrs: { value: "rw" } }, "read-write"), h("option", { attrs: { value: "ro" } }, "read-only"));
        mode.value = entry.mode === "ro" ? "ro" : "rw";
        const browse = h("button", { class: "ghost", attrs: { type: "button" } }, "Browse…");
        browse.addEventListener("click", () => context.host.pickFolder?.(input));
        const remove = h("button", { class: "ghost", attrs: { type: "button" } }, "Remove");
        const row = h("div", { class: "row ch-extrafolder" }, input, mode, browse, remove);
        remove.addEventListener("click", () => { row.remove(); markDirty(); });
        list.append(row);
        return input;
    };
    for (const entry of saved)
        addRow(entry);
    add.addEventListener("click", () => { addRow().focus(); markDirty(); });
    return {
        list, add,
        values: () => [...list.querySelectorAll(".ch-extrafolder")].map(row => ({
            path: row.querySelector(".ch-extrafolder-path").value.trim(),
            mode: row.querySelector(".ch-extrafolder-mode").value,
        })).filter(entry => entry.path),
    };
}
export function memoryPane(api, channelId) {
    const text = h("textarea", { class: "ch-memory-text editor-text", attrs: {
            rows: 18, spellcheck: "false",
            placeholder: "No MEMORY.md yet — the agent seeds the index as it learns durable facts (one concise line per fact; longer notes go to memory/<topic>.md files). You can seed lines here too.",
        } });
    const hint = h("p", { class: "hint ch-memory-hint editor-hint" }, "Loading…");
    const saved = h("span", { class: "saved ch-memory-saved" });
    const save = h("button", { class: "ch-memory-save ghost", attrs: { type: "button" } }, "Save");
    const pane = h("div", { class: "subpane", dataset: { pane: "memory" } }, h("div", { class: "editor-card" }, h("div", { class: "editor-toolbar" }, h("span", { class: "editor-file" }, h("code", null, "MEMORY.md")), h("span", { class: "spacer" }), saved, save), hint, text));
    let loaded = false;
    const load = async () => {
        if (loaded)
            return;
        loaded = true;
        try {
            const answer = await api.get(channelPath(channelId, "memory"));
            text.value = answer.content || "";
            const parts = answer.enabled
                ? ["Markdown is the portable source of truth. Fresh sessions receive only a compact catalog; the agent uses ", h("code", null, "search_channel_memory"),
                    " and ", h("code", null, "read_channel_memory"), " to load relevant passages through a derived SQLite FTS5 index."]
                : ["Folder memory is ", h("strong", null, "off"), " for this channel (turn it on in Runtime to have the agent use it). You can still edit the file here."];
            parts.push(" ", h("strong", null, String(answer.facts || 0)), ` durable facts · ${answer.used || 0} index characters · uncapped storage.`);
            if (answer.topics?.length)
                parts.push(" Topic files: ", answer.topics.map((topic, index) => [index ? " " : "", h("code", null, `memory/${topic}`)]), ".");
            parts.push(" ", h("code", null, answer.path || ""));
            hint.replaceChildren(fragment(parts));
        }
        catch (error) {
            loaded = false; // a later tab click retries
            hint.textContent = "Couldn't load memory: " + errorText(error);
        }
    };
    save.addEventListener("click", async () => {
        saved.textContent = "saving…";
        try {
            await api.put(channelPath(channelId, "memory"), { content: text.value });
            saved.textContent = "✓ saved";
            setTimeout(() => { saved.textContent = ""; }, 4000);
            loaded = false; // refresh the meter and topics
            void load();
        }
        catch (error) {
            saved.textContent = "✗ " + errorText(error);
        }
    });
    return { pane, load };
}
export function instructionsPane(context, channelId) {
    const { api, copy } = context;
    const text = h("textarea", { class: "ch-instructions-text editor-text", attrs: { rows: 18, spellcheck: "false", placeholder: copy.instructionsPlaceholder } });
    const hint = h("p", { class: "hint ch-instructions-hint editor-hint" }, "Loading…");
    const saved = h("span", { class: "saved ch-instructions-saved" });
    const save = h("button", { class: "ch-instructions-save ghost", attrs: { type: "button" } }, "Save");
    const globalLink = h("a", { class: "ch-ins-global-link", attrs: { href: "#" } }, "edit in Settings → Agent defaults");
    const globalText = h("pre", { class: "ch-ins-global" });
    const globalWrap = h("div", { class: "ch-ins-global-wrap" }, h("div", { class: "hint ch-ins-global-head" }, "Added on top by the gateway (this conversation's mode + network switches, then the global instructions) — ", globalLink), globalText);
    const pane = h("div", { class: "subpane", dataset: { pane: "instructions" } }, h("div", { class: "editor-card" }, h("div", { class: "editor-toolbar" }, h("span", { class: "editor-file" }, h("code", null, "CLAUDE.md")), h("span", { class: "spacer" }), saved, save), hint, globalWrap, text));
    let loaded = false;
    let hash = "";
    const load = async () => {
        if (loaded)
            return;
        loaded = true;
        try {
            const answer = await api.get(channelPath(channelId, "instructions"));
            hash = answer.hash || "";
            text.value = answer.channel || "";
            globalText.textContent = answer.global || "";
            globalWrap.hidden = Boolean(answer.customFolder || !answer.global);
            hint.replaceChildren(fragment(answer.customFolder
                ? ["Custom working folder — you're editing the ", h("strong", null, "project's own"), " ", h("code", null, "CLAUDE.md"), " directly (no gateway-managed block here). "]
                : `This channel's own standing instructions — ${copy.instructionsHint} `, h("code", null, answer.path || "")));
        }
        catch (error) {
            loaded = false; // a later tab click retries
            hint.textContent = "Couldn't load instructions: " + errorText(error);
        }
    };
    globalLink.addEventListener("click", event => {
        event.preventDefault();
        context.host.openSettings?.("agents-instructions");
    });
    save.addEventListener("click", async () => {
        saved.textContent = "saving…";
        try {
            const answer = await api.put(channelPath(channelId, "instructions"), { channel: text.value, hash });
            hash = answer.hash || "";
            saved.textContent = "✓ saved";
            setTimeout(() => { saved.textContent = ""; }, 2500);
        }
        catch (error) {
            saved.textContent = "✗ " + errorText(error);
            // A conflict (409): read the hash and the managed block again; the textarea keeps the text.
            try {
                const answer = await api.get(channelPath(channelId, "instructions"));
                hash = answer.hash || "";
                globalText.textContent = answer.global || "";
            }
            catch { /* leave as is */ }
        }
    });
    return { pane, load };
}
