// Generated from ui/admin-pages/skills/model.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
export const TABS = [
    ["usage", "Usage"], ["organization", "Organization"], ["templates", "Templates"], ["catalog", "Catalog"],
    ["review", "Review"], ["sources", "Sources"], ["sync", "Sync settings"], ["mcp", "MCP"],
];
export const isTab = (value) => TABS.some(([tab]) => tab === value);
export function initialState() {
    return {
        tab: "usage", loaded: false, loadError: "",
        overview: null, catalog: null, catalogAll: null, profiles: null,
        selected: "", detail: null, fileView: null,
        query: "", queryDraft: "", owner: "", source: "", category: "",
        enabled: "all", missingSkillMd: "all", discoverable: "all", mandatory: "all", assigned: "all",
        sourceSelected: "", sourceSkills: [], sourceQuery: "", sourceQueryDraft: "",
        newSkill: false, sourceModal: false,
        editTemplate: null, picker: { selected: [], query: "", source: "", status: "" },
        usageChannel: "", usageDays: 30, usage: null, usageQuery: "", usageQueryDraft: "", usageView: "skill",
        newToken: null, drafts: {}, message: "", error: "",
    };
}
export const SEARCH_BOXES = Object.freeze({
    "skills-q": { draft: "queryDraft", committed: "query", reload: true },
    "source-skills-q": { draft: "sourceQueryDraft", committed: "sourceQuery" },
    "usage-q": { draft: "usageQueryDraft", committed: "usageQuery" },
});
export const isSearchId = (id) => Object.hasOwn(SEARCH_BOXES, id);
export function searchBox(state, id, { label, placeholder }) {
    const box = SEARCH_BOXES[id];
    const pending = String(state[box.draft] || "") !== String(state[box.committed] || "");
    return [
        h("input", { attrs: { type: "search", id, placeholder, autocomplete: "off", value: state[box.draft] || "" }, aria: { label }, dataset: { action: "search-draft" } }),
        h("button", { class: ["ghost", "skills-search-go", pending && "pending"], attrs: { type: "button", title: "Press Enter or click to search" }, dataset: { action: "search", search: id } }, "Search"),
    ];
}
// ---------------------------------------------------------------------------------------------
// Form fields: a field's value is the person's draft, or the stored value until they change it.
export const draftOf = (state, id, fallback) => (Object.hasOwn(state.drafts, id) ? state.drafts[id] : fallback);
export function textField(state, id, fallback, attrs = {}) {
    return h("input", { attrs: { id, ...attrs, value: draftOf(state, id, fallback) }, dataset: { action: "draft" } });
}
// A password field is never controlled: what is typed stays in the field (never in an attribute
// or in the page's state) and is read from it when used.
export function secretField(id, placeholder, extra = {}) {
    return h("input", { attrs: { id, type: "password", autocomplete: "off", placeholder }, dataset: extra });
}
export function selectField(state, id, fallback, options, extra = {}) {
    const value = draftOf(state, id, fallback);
    return h("select", { attrs: { id, title: extra.title }, aria: extra.aria, dataset: { action: "draft" } }, options.map(([option, label]) => h("option", { attrs: { value: option, selected: option === value } }, label)));
}
export const withoutDrafts = (state, ...prefixes) => Object.fromEntries(Object.entries(state.drafts).filter(([id]) => !prefixes.some(prefix => id === prefix || id.startsWith(prefix))));
// ---------------------------------------------------------------------------------------------
// Wording shared by the panels.
export const fmtWhen = (ts) => (ts ? String(ts).replace("T", " ").slice(0, 16) : "—");
export const ownerKindLabel = (kind) => (kind === "local" ? "Gateway-owned" : String(kind ?? ""));
export const ownerLabel = (skill) => (skill.ownerKind === "git" ? `git source #${skill.sourceId}` : ownerKindLabel(skill.ownerKind));
// "#channel" for a channel id (the section key), falling back to the id itself.
export function channelLabel(state, channelId) {
    const channel = (state.profiles || []).find(c => c.channelId === channelId);
    return channel ? `#${channel.name || channel.slug}` : channelId;
}
export const pill = (text, title) => [" ", h("span", { class: "pill", attrs: { title } }, text)];
