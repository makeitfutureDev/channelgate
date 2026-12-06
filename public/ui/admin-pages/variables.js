// Generated from ui/admin-pages/variables.ts by npm run build:ui.
import { fragment, h } from "../kit/dom.js";
import { mountSecretEditor, readSecretVars, secretCount } from "../views/secret-editor.js";
export const LIST = "/api/org-secrets";
export const variablePath = (name) => `${LIST}/${encodeURIComponent(name)}`;
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
// Whether the license lets the organization add or replace variables.
export function readEntitlement(value) {
    if (!isRecord(value))
        throw new TypeError("The license answer is not an object");
    return isRecord(value.features) && value.features.organizationVariables === true;
}
// The user directory as id → name; nothing else of a user record is kept.
export function readUserNames(value) {
    const users = isRecord(value) && isRecord(value.users) ? value.users : {};
    const names = new Map();
    for (const [id, user] of Object.entries(users))
        if (isRecord(user) && typeof user.name === "string" && user.name)
            names.set(id, user.name);
    return names;
}
export function mountAdmin(root, surface) {
    const { api } = surface;
    const left = new AbortController();
    const count = h("em", { class: "state secret-state" });
    const host = h("div", { attrs: { id: "org-secrets-editor" } });
    const status = h("p", { class: "state", attrs: { id: "org-secrets-status", role: "status" } });
    root.replaceChildren(fragment(h("div", { class: "view-head" }, h("h2", null, "Variables")), h("article", { class: "setcard", attrs: { id: "org-secrets-card" } }, h("h3", null, "Organization variables ", count), h("p", { class: "desc" }, "Shared across conversations. Conversation variables take precedence. Enter a new value to replace a stored one."), host, status)));
    let editor = null;
    let generation = 0;
    async function load() {
        if (left.signal.aborted)
            return;
        const turn = ++generation;
        const signal = left.signal;
        let entitled, vars, names;
        try {
            const [license, list, users] = await Promise.all([
                api.get("/api/license", { signal }),
                api.get(LIST, { signal }),
                // Names only; a directory that cannot be read leaves the ids.
                api.get("/api/users", { signal }).catch(() => null),
            ]);
            entitled = readEntitlement(license);
            vars = readSecretVars(list);
            names = readUserNames(users);
        }
        catch (error) {
            if (turn !== generation || signal.aborted || error?.name === "AbortError")
                return;
            status.textContent = "Could not load organization variables. " + (error?.message ?? "");
            return;
        }
        if (turn !== generation || signal.aborted)
            return;
        status.textContent = entitled ? "" : "Enterprise is required to add or replace organization variables.";
        const userName = (id) => names.get(id) ?? "";
        if (editor) {
            editor.update({ vars, disabled: !entitled, userName });
            return;
        }
        editor = mountSecretEditor(host, {
            api,
            endpoint: variablePath,
            vars,
            disabled: !entitled,
            allowRemoval: true,
            userName,
            namePlaceholder: "GH_TOKEN",
            emptyText: "No organization variables set.",
            removeBody: "EVERY conversation stops receiving it on its next run. The value can't be recovered — you would have to issue a new one.",
            savedText: (name) => `Saved ${name}. Every conversation's next run receives it.`,
            onVars: (current) => { count.textContent = secretCount(current); },
        });
    }
    void load();
    return {
        refresh: load,
        shown: load,
        unmount() {
            left.abort();
            editor?.unmount();
            root.replaceChildren();
        },
    };
}
