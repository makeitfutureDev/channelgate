// Generated from ui/views/composio-inventory.ts by npm run build:ui.
import { fragment, h } from "../kit/dom.js";
const SOURCES = {
    user: "Personal connections · composio-user",
    channel: "Channel connections · composio-agent",
    "sdk-user": "Personal connections · composio-user · SDK",
    "sdk-channel": "Channel connections · composio-agent · SDK",
    "none-dm": "Direct message · personal connections only",
};
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value) => (typeof value === "string" ? value : "");
// The answer, keeping only the fields the inventory shows.
export function readComposioInventory(value) {
    if (!isRecord(value))
        throw new TypeError("The Composio inventory is not an object");
    return {
        state: text(value.state), source: text(value.source), mode: text(value.mode), message: text(value.message),
        ...(typeof value.checkedAt === "string" || typeof value.checkedAt === "number" ? { checkedAt: value.checkedAt } : {}),
        accounts: (Array.isArray(value.accounts) ? value.accounts : []).filter(isRecord).map(account => ({
            app: text(account.app), id: text(account.id), alias: text(account.alias), account: text(account.account),
            accountType: text(account.accountType), status: text(account.status), isDefault: account.isDefault === true,
        })),
    };
}
// The inventory's content: where it comes from, the provider's message, and one row per account.
export function composioInventoryView(result) {
    const accounts = result.accounts ?? [];
    const count = `${new Set(accounts.map(account => account.app)).size} apps · ${accounts.length} accounts`;
    const stamp = result.checkedAt !== undefined && result.checkedAt !== "" ? new Date(result.checkedAt) : null;
    const checked = stamp && Number.isFinite(stamp.getTime()) ? ` · Checked ${stamp.toLocaleTimeString()}` : "";
    const source = (result.source && Object.hasOwn(SOURCES, result.source) ? SOURCES[result.source] : "") || "Composio connections";
    return [
        h("p", { class: "desc" }, source),
        h("p", { class: "state" }, result.message || ""),
        accounts.length
            ? [
                h("p", { class: "state" }, count + checked),
                h("div", { class: "composio-table-wrap" }, h("table", { class: "composio-table" }, h("thead", null, h("tr", null, ["Application", "Account", "Status"].map(label => h("th", { attrs: { scope: "col" } }, label)))), h("tbody", null, accounts.map(account => {
                    const label = account.alias || account.account || account.id || "Account label unavailable";
                    const details = [account.alias && account.account ? account.account : "", account.id, account.accountType].filter(Boolean);
                    return h("tr", null, h("td", null, account.app || "Unknown app"), h("td", null, h("strong", null, label), account.isDefault ? [" ", h("small", null, "· default")] : null, details.length ? [h("br"), h("small", null, details.join(" · "))] : null), h("td", null, account.status || "UNKNOWN"));
                })))),
            ]
            : result.state === "ready" ? h("p", { class: "state" }, "No accounts reported by Composio.") : null,
        result.mode === "personal" ? h("p", { class: "hint" }, "Shows the apps and accounts Composio publishes for this key. Inactive or unpublished connections may not appear.") : null,
    ];
}
// Mount the inventory in `root` and load it (unless `autoLoad` is false). Returns the loader:
// `load(true)` asks the provider again.
export function mountComposioInventory(root, endpoint, { api, autoLoad = true }) {
    const button = h("button", { class: "ghost composio-refresh", attrs: { type: "button" } }, "Refresh connections");
    const output = h("div", { class: "composio-inventory-result", attrs: { role: "status" }, aria: { live: "polite" } }, h("p", { class: "state" }, "Open this section to load connections."));
    root.replaceChildren(h("div", { class: "card-foot" }, h("h4", null, "Connected Composio apps"), button), output);
    let loading = false;
    let loaded = false;
    let refreshPending = false;
    const load = async (refresh = false) => {
        if (loading) {
            // Saving a new key while the previous lookup runs must not leave the old inventory shown.
            if (refresh)
                refreshPending = true;
            return;
        }
        if (loaded && !refresh)
            return;
        loading = true;
        button.disabled = true;
        output.textContent = "Loading Composio apps and accounts…";
        try {
            const result = readComposioInventory(await api.get(endpoint + (refresh ? "?refresh=1" : "")));
            if (!refreshPending) {
                output.replaceChildren(fragment(composioInventoryView(result)));
                loaded = true;
            }
        }
        catch {
            if (!refreshPending)
                output.textContent = "Could not load Composio connections. Try Refresh connections.";
        }
        finally {
            loading = false;
            button.disabled = false;
            if (refreshPending) {
                refreshPending = false;
                void load(true);
            }
        }
    };
    button.addEventListener("click", () => void load(true));
    if (autoLoad)
        void load();
    return load;
}
