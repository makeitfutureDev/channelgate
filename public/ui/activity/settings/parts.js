// Generated from ui/activity/settings/parts.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { formatDate } from "../../kit/format.js";
// ---------------------------------------------------------------------------------------------
// Values.
export const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
export const text = (value) => (typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "");
export const list = (value) => (Array.isArray(value) ? value.filter(isRecord) : []);
// A stored date (epoch milliseconds or an ISO string) as "Dec 6, 2026", or "" when there is none.
export function when(value) {
    if (value === null || value === undefined || value === "" || value === 0)
        return "";
    const date = new Date(typeof value === "number" ? value : String(value));
    return Number.isFinite(date.getTime()) ? formatDate(date) : "";
}
// ---------------------------------------------------------------------------------------------
// Building blocks.
export function card(title, description = "", ...children) {
    return h("section", { class: "settings-card" }, h("h2", null, title), description ? h("p", { class: "settings-copy" }, description) : null, children);
}
export function copy(value) {
    return h("p", { class: "settings-copy" }, value);
}
export function empty(value) {
    return h("p", { class: "settings-empty" }, value);
}
export function row(primary, secondary, actions = [], key) {
    return h("div", { class: "settings-row", dataset: key ? { key } : undefined }, h("div", { class: "settings-row-text" }, h("div", { class: "settings-row-title" }, primary), secondary ? h("div", { class: "settings-row-meta" }, secondary) : null), h("div", { class: "settings-row-actions" }, actions));
}
// A button that runs the section action `action`; `data` travels as data-* attributes.
export function button(label, action, { kind = "", data = {}, disabled = false } = {}) {
    return h("button", { class: ["settings-button", kind], attrs: { type: "button", disabled }, dataset: { action, ...data } }, label);
}
// An On/Off row with the button that flips it.
export function toggle(on, action, locked) {
    return row(on ? "On" : "Off", "", [button(on ? "Turn off" : "Turn on", action, { kind: on ? "" : "primary", data: { enabled: String(!on) }, disabled: locked })]);
}
export function input(name, { type = "text", placeholder = "", value, max = 300, multiline = false, secret = false, disabled = false } = {}) {
    const hidden = secret || type === "password";
    const attrs = { name, placeholder, maxlength: max, autocomplete: type === "password" ? "new-password" : "off", spellcheck: "false", disabled };
    const dataset = hidden ? { secret: "1" } : undefined;
    if (multiline)
        return h("textarea", { class: "settings-input", attrs, dataset }, hidden ? "" : value ?? "");
    return h("input", { class: "settings-input", attrs: { ...attrs, type, ...(hidden || value === undefined ? {} : { value }) }, dataset });
}
// A select; with `action` it runs that section action on change.
export function select(name, options, current, labels, { disabled = false, action } = {}) {
    return h("select", { class: "settings-input", attrs: { name, disabled }, dataset: action ? { action } : undefined }, options.map(value => h("option", { attrs: { value, selected: value === current } }, Object.hasOwn(labels, value) ? labels[value] : value)));
}
export function field(label, control, hint = "") {
    return h("label", { class: "settings-field" }, h("span", { class: "settings-label" }, label), control, hint ? h("span", { class: "settings-hint" }, hint) : null);
}
// A form that runs the section action `action` on submit. `id` names it (a refusal is shown
// beside it) and, with the edited item, keys it, so switching between adding and editing builds a
// fresh form rather than reusing one that holds typed text.
export function form(id, key, fields, submit, action, { cancel, locked, state }) {
    const error = state.formError?.form === id ? state.formError.message : "";
    return h("form", { class: "settings-form", attrs: { novalidate: true }, dataset: { action, form: id, key: `${id}:${key}` } }, fields, h("p", { class: "settings-error", attrs: { role: "alert" } }, error), h("div", { class: "settings-form-actions" }, cancel ? button("Cancel", cancel, { kind: "ghost", disabled: locked }) : null, h("button", { class: "settings-button primary", attrs: { type: "submit", disabled: locked } }, submit)));
}
// A field's value: what was typed into the form when it was last sent, else `fallback`.
export function drafted(state, form, name, fallback) {
    const draft = state.draft?.form === form ? state.draft.values : null;
    return draft && Object.hasOwn(draft, name) ? draft[name] : fallback;
}
// A submitted form's field, as text.
export function value(action, name) {
    const raw = action.values?.[name];
    return Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
}
// A submitted checkbox: present (checked) or not.
export const checked = (action, name) => action.values !== undefined && Object.hasOwn(action.values, name);
// The form a submit action came from.
export const formOf = (action) => (action.element.localName === "form" ? action.element : null);
// Empty a form's write-only fields.
export function clearSecrets(form) {
    for (const control of Array.from(form?.querySelectorAll("[data-secret]") ?? []))
        control.value = "";
}
