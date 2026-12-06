// Generated from ui/views/secret-editor.ts by npm run build:ui.
import { delegate } from "../kit/actions.js";
import { h } from "../kit/dom.js";
import { patch } from "../kit/patch.js";
import { markClean } from "../kit/release.js";
import { createStore } from "../kit/store.js";
import { confirmDialog } from "./confirm-dialog.js";
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value) => (typeof value === "string" ? value : "");
// The `vars` of a listing or mutation answer, keeping only the fields the editor shows.
export function readSecretVars(value) {
    if (!isRecord(value))
        throw new TypeError("The variables answer is not an object");
    const vars = Array.isArray(value.vars) ? value.vars : [];
    return vars.filter(isRecord).filter(entry => typeof entry.name === "string" && entry.name).map(entry => ({
        name: entry.name,
        last4: text(entry.last4),
        ...(typeof entry.resolvable === "boolean" ? { resolvable: entry.resolvable } : {}),
        ...(typeof entry.provider === "string" ? { provider: entry.provider } : {}),
        ...(typeof entry.protected === "boolean" ? { protected: entry.protected } : {}),
        ...(typeof entry.exposureReason === "string" ? { exposureReason: entry.exposureReason } : {}),
        hosts: Array.isArray(entry.hosts) ? entry.hosts.filter((host) => typeof host === "string") : [],
        ...(typeof entry.approval === "boolean" ? { approval: entry.approval } : {}),
        setBy: text(entry.setBy),
        ...(typeof entry.setAt === "string" || typeof entry.setAt === "number" ? { setAt: entry.setAt } : {}),
    }));
}
// "3 set", or "none".
export const secretCount = (vars) => (vars.length ? `${vars.length} set` : "none");
// Who set a variable: the stored actor is a bare id (any chat system's) or a plain label; an older
// row may hold a ready-made mention (`<@id>`). A known person is shown by name, the id as its title.
const WRAPPED_MENTION = /^<@([^<>|\s]+)(?:\|[^<>]*)?>$/;
export function setterLabel(setBy, userName) {
    const who = setBy.trim();
    const id = WRAPPED_MENTION.exec(who)?.[1] ?? who;
    const name = id ? userName(id) : "";
    return { text: name || id || "—", title: name ? id : "" };
}
function day(value) {
    if (value === undefined || value === "")
        return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toISOString().slice(0, 10);
}
const SECRET_TITLE = "Programs see a stand-in; the real value is only sent to servers an admin approves. Email and database passwords stay usable automatically. Untick for plain configuration (an id, a region, a URL).";
const HOSTS_TITLE = "Restricts the secret to only these domains: the egress proxy swaps the real value in there and nowhere else, with no approval needed. Leave empty and each new server asks an admin once. Avoid multi-tenant suffixes such as *.vercel.app or *.github.io: they cover other customers' sites too.";
export function mountSecretEditor(root, options) {
    const { api, endpoint } = options;
    const emptyText = options.emptyText ?? "No variables set.";
    const removeBody = options.removeBody ?? "Runs stop receiving it. The value can't be recovered — you would have to issue a new one.";
    const savedText = options.savedText ?? ((name) => `Saved ${name}. It reaches the next run.`);
    let userName = options.userName ?? (() => "");
    const store = createStore({ vars: options.vars ?? [], disabled: options.disabled === true, hint: "", secret: true });
    const left = new AbortController();
    const setVars = (vars, fields = {}) => {
        store.update({ vars, ...fields });
        options.onVars?.(vars);
    };
    function row(entry, disabled) {
        const secret = entry.protected === true;
        const hosts = entry.hosts.join(", ");
        const who = setterLabel(entry.setBy, userName);
        // Egress: a SECRET reaches a container only as a stand-in the proxy swaps on its servers; a
        // READABLE one is injected raw (with the reason: a password-looking name, a URL value, a choice).
        const cell = (content, props = {}) => h("td", { class: props.class ?? "", attrs: { title: props.title || null } }, content);
        return h("tr", { dataset: { key: entry.name } }, cell(h("code", null, entry.name)), cell(`${entry.last4 ? `••••${entry.last4}` : "•••••••"}${entry.resolvable === false ? ` ⚠️ provider "${entry.provider ?? ""}" can't be resolved` : ""}`, { class: "state" }), cell(secret ? "🔒 Secret" : "👁 Readable", { class: secret ? "vars-secret" : "vars-readable",
            title: secret ? "Programs see a stand-in; the real value is sent only to the servers listed." : entry.exposureReason || "Programs get the real value." }), cell(secret ? (hosts || (entry.approval ? "asks an admin on first use" : "—")) : "—", { class: hosts ? "" : "state",
            title: entry.approval ? "Servers an admin approved. A new server asks once, in the conversation's thread." : "" }), cell(who.text, { class: entry.setBy ? "" : "state", title: who.title }), cell(day(entry.setAt), { class: "state" }), h("td", { class: "vars-actions" }, disabled ? null : h("button", { class: "ghost secret-mode", attrs: { type: "button" }, dataset: { action: "mode", name: entry.name } }, secret ? "Make readable" : "Make secret"), !disabled || options.allowRemoval ? h("button", { class: "ghost secret-remove", attrs: { type: "button" }, dataset: { action: "remove", name: entry.name } }, "Remove") : null));
    }
    function view(state) {
        const { vars, disabled } = state;
        return [
            h("div", { class: "secret-list" }, vars.length
                ? h("div", { class: "utable vars-table-wrap" }, h("table", { class: "vars-table" }, h("thead", null, h("tr", null, ["Name", "Value", "Type", "Servers", "Set by", "Updated", ""].map(label => h("th", null, label)))), h("tbody", null, vars.map(entry => row(entry, disabled)))))
                : h("em", { class: "state" }, emptyText)),
            h("form", { class: "secret-add", attrs: { hidden: disabled, autocomplete: "off" } }, h("input", { class: "secret-name", attrs: { type: "text", autocomplete: "off", spellcheck: "false", placeholder: options.namePlaceholder ?? "GH_TOKEN", disabled },
                aria: { label: "Variable name" }, dataset: { action: "fold-name" } }), h("input", { class: "secret-value", attrs: { type: "password", placeholder: "value — stored, never shown again", autocomplete: "new-password", disabled },
                aria: { label: "Variable value" } }), h("label", { class: "toggle", attrs: { title: SECRET_TITLE } }, h("input", { class: "secret-is-secret", attrs: { type: "checkbox", checked: state.secret, disabled }, dataset: { action: "secret" } }), " Secret"), h("input", { class: "secret-hosts", attrs: { type: "text", autocomplete: "off", spellcheck: "false", placeholder: "Allowed domains (optional) — api.example.com", title: HOSTS_TITLE, disabled },
                aria: { label: "Allowed domains" } }), h("button", { class: "ghost secret-save", attrs: { type: "button", disabled }, dataset: { action: "save" } }, "Save variable")),
            h("em", { class: "state secret-hint", attrs: { role: "status" } }, state.hint),
        ];
    }
    const field = (selector) => root.querySelector(selector);
    // Environment variables are UPPER_SNAKE everywhere they are shown and the store folds case on
    // write, so the name is folded visibly as it is typed. The caret stays where it was: ASCII case
    // folding keeps the length.
    function foldName(action) {
        const input = action.element;
        const upper = input.value.toUpperCase();
        if (upper === input.value)
            return;
        const { selectionStart, selectionEnd } = input;
        input.value = upper;
        try {
            input.setSelectionRange(selectionStart, selectionEnd);
        }
        catch { /* selection unsupported here */ }
    }
    async function save() {
        if (store.get().disabled)
            return;
        const nameInput = field(".secret-name"), valueInput = field(".secret-value"), hostsInput = field(".secret-hosts");
        if (!nameInput || !valueInput)
            return;
        const name = nameInput.value.trim().toUpperCase();
        nameInput.value = name; // what gets sent is what the admin can see
        const value = valueInput.value;
        if (!name || !value) {
            store.update({ hint: "Both a name and a value are required." });
            return;
        }
        store.update({ hint: "saving…" });
        try {
            // Secret (hidden: the gateway still keeps an email or database login readable and learns
            // where it may be sent through admin approvals) or readable. Allowed domains restrict a
            // secret to exactly those; sent only when typed, so a rotation keeps the stored list, and
            // naming any makes the variable a secret.
            const hosts = hostsInput ? hostsInput.value.trim() : "";
            const exposure = hosts ? "hidden" : store.get().secret ? "hidden" : "readable";
            const result = await api.put(endpoint(name), { value, exposure, ...(hosts ? { hosts } : {}) }, { signal: left.signal });
            valueInput.value = "";
            nameInput.value = "";
            if (hostsInput)
                hostsInput.value = "";
            const form = nameInput.form;
            if (form)
                markClean(form);
            setVars(readSecretVars(result), { secret: true, hint: savedText(name) });
        }
        catch (error) {
            if (error?.name === "AbortError")
                return;
            store.update({ hint: error?.message || "Couldn't save that variable." });
        }
    }
    // Secret ↔ readable without re-entering the value (the value is never sent or read). Making one
    // readable hands programs the raw value, so it asks first; making it secret again does not, but
    // the gateway may still keep a password or connection string readable.
    async function switchMode(name) {
        const entry = store.get().vars.find(item => item.name === name);
        if (!entry || store.get().disabled)
            return;
        const secret = entry.protected === true;
        if (secret) {
            const ok = await confirmDialog({
                title: `Make ${name} readable?`,
                body: "Programs will receive the real value instead of a stand-in, on every server. Use this for a password, connection string or private key a program needs directly. Runs that already started keep what they have.",
                confirmLabel: "Make readable", danger: true,
            });
            if (!ok || left.signal.aborted)
                return;
        }
        try {
            const vars = readSecretVars(await api.patch(endpoint(name), { exposure: secret ? "readable" : "hidden" }, { signal: left.signal }));
            const after = vars.find(item => item.name === name);
            setVars(vars, { hint: secret
                    ? `${name} is readable. The next run receives the real value.`
                    : after?.protected
                        ? `${name} is secret again. The next run receives a stand-in.`
                        : `${name} stays readable (${after?.exposureReason || "it is used outside HTTPS"}).` });
        }
        catch (error) {
            if (error?.name === "AbortError")
                return;
            store.update({ hint: error?.message || "Couldn't change that variable." });
        }
    }
    async function remove(name) {
        const ok = await confirmDialog({ title: `Remove ${name}?`, body: removeBody, confirmLabel: "Remove", danger: true });
        if (!ok || left.signal.aborted)
            return;
        try {
            setVars(readSecretVars(await api.del(endpoint(name), undefined, { signal: left.signal })), { hint: `Removed ${name}.` });
        }
        catch (error) {
            if (error?.name === "AbortError")
                return;
            store.update({ hint: error?.message || "Couldn't remove that variable." });
        }
    }
    const render = () => { if (!left.signal.aborted)
        patch(root, view(store.get())); };
    const cleanups = [
        store.subscribe(render),
        delegate(root, (name, action) => {
            if (name === "fold-name")
                return foldName(action);
            if (name === "secret")
                return store.update({ secret: action.checked === true });
            if (name === "save")
                return save();
            if (name === "mode")
                return switchMode(action.data.name ?? "");
            if (name === "remove")
                return remove(action.data.name ?? "");
            return undefined;
        }),
    ];
    // Leaving the name field settles it: trimmed and folded.
    root.addEventListener("focusout", event => {
        const target = event.target;
        if (target?.classList?.contains("secret-name"))
            target.value = target.value.trim().toUpperCase();
    }, { signal: left.signal });
    render();
    options.onVars?.(store.get().vars);
    return {
        update(next) {
            if (next.userName)
                userName = next.userName;
            const fields = {};
            if (next.disabled !== undefined)
                fields.disabled = next.disabled;
            if (next.vars)
                setVars(next.vars, fields);
            else
                store.update(fields);
        },
        unmount() {
            left.abort();
            for (const cleanup of cleanups)
                cleanup();
            root.replaceChildren();
        },
    };
}
