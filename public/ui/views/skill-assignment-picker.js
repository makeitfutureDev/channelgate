// Generated from ui/views/skill-assignment-picker.ts by npm run build:ui.
// The skill assignment picker as a kit view: which skills and plugins are active for a template
// or a conversation, and the catalog to add more from. A port of public/skill-assignment-picker.js:
// explicit selections stay separate from inherited grants, so changing a template never silently
// rewrites a conversation's own saved list.
//
// The picker holds no state of its own: the page keeps `PickerState` (the selection, the search,
// the source filter and the last change's status line) and renders `skillAssignmentPicker(config,
// state)`. Its controls carry the page's action names (`config.actions`); `pickerChange` applies
// an Add or Remove. An open row's details survive a re-render (the kit's patch keeps a <details>
// the person opened), and so do the lists' scroll positions.
import { h } from "../kit/dom.js";
import { pluginBadge, pluginSummary } from "./plugin-summary.js";
const key = (slug) => String(slug).toLowerCase();
const unique = (slugs) => [...new Map(slugs.map(slug => [key(slug), slug])).values()];
const sourceKey = (skill) => (skill.sourceId != null ? `source:${skill.sourceId}` : `owner:${skill.ownerKind || "local"}`);
export function pickerState(selected = []) {
    return { selected: unique(selected), query: "", source: "", status: "" };
}
export function assignmentGroups({ skills = [], selected = [], inherited = [] }) {
    const catalog = new Map(skills.map(skill => [key(skill.slug), skill]));
    const seen = new Set();
    const rows = (slugs) => unique(slugs).filter(slug => {
        if (seen.has(key(slug)))
            return false;
        seen.add(key(slug));
        return true;
    }).map(slug => catalog.get(key(slug)) || { slug, name: slug, unavailable: true });
    const groups = inherited.map(group => ({ ...group, locked: true, skills: rows(group.slugs || []) }));
    const own = rows(selected);
    const available = skills.filter(skill => !seen.has(key(skill.slug)) && !skill.deleted && skill.enabled !== false && !skill.unavailable && skill.visibility !== "personal" && (skill.currentRevisionId != null || skill.pinnedRevisionId != null));
    const sort = (items) => items.sort((a, b) => (a.name || a.slug).localeCompare(b.name || b.slug));
    return { groups: groups.map(group => ({ ...group, skills: sort(group.skills) })), own: sort(own), available: sort([...available]) };
}
function sourceLabel(config, skill) {
    const source = config.sources.find(s => String(s.id) === String(skill.sourceId));
    return source?.label || source?.url
        || { local: "Gateway-owned skills", bundled: "Built-in skills", folder: "Host folders" }[skill.ownerKind ?? ""]
        || (skill.sourceId != null ? `Source #${skill.sourceId}` : "Gateway-owned skills");
}
// An Add or Remove of `slug`, or null when the skill is not on the list it would move from.
export function pickerChange(config, state, op, slug) {
    const model = assignmentGroups({ skills: config.skills, selected: state.selected, inherited: config.inherited });
    const add = op === "add";
    if (!(add ? model.available : model.own).some(skill => key(skill.slug) === key(slug)))
        return null;
    const selected = add ? unique([...state.selected, slug]) : state.selected.filter(s => key(s) !== key(slug));
    return { selected, status: `${add ? "Added" : "Removed"} ${slug}. Save to apply changes.` };
}
export function skillAssignmentPicker(config, state) {
    const model = assignmentGroups({ skills: config.skills, selected: state.selected, inherited: config.inherited });
    const q = state.query.trim().toLowerCase();
    const sources = new Map(config.skills.map(skill => [sourceKey(skill), sourceLabel(config, skill)]));
    const source = sources.has(state.source) ? state.source : "";
    const matches = (s) => (!q || `${s.name || ""} ${s.slug} ${s.description || ""}`.toLowerCase().includes(q)) && (!source || sourceKey(s) === source);
    const row = (s, op) => {
        // A personal skill never loads for a whole conversation (src/gateway/access-grants.js).
        const status = s.visibility === "personal" ? "Personal skill · not loaded here — only its author can use it; remove it"
            : s.unavailable ? "Not in the current catalog · saved selection kept"
                : s.deleted || s.enabled === false ? "Disabled · saved selection kept"
                    : s.currentRevisionId == null && s.pinnedRevisionId == null ? "Awaiting approval" : sourceLabel(config, s);
        const name = s.name || s.slug;
        return h("div", { class: "skill-assignment-row", dataset: { key: `${op ?? "included"}:${key(s.slug)}`, skill: s.slug } }, h("details", { dataset: { pickerDetails: s.slug } }, h("summary", { attrs: { title: `${name} · ${s.slug} · ${status}` } }, h("span", { class: "skill-assignment-identity" }, h("strong", null, name), pluginBadge(s), s.name && s.name !== s.slug ? h("code", null, s.slug) : null, h("span", { class: "skill-assignment-source" }, status))), h("div", { class: "skill-assignment-description" }, h("p", null, s.description || "No description available."), pluginSummary(s), h("dl", null, h("dt", null, "Name"), h("dd", null, name), h("dt", null, "Slug"), h("dd", null, s.slug), h("dt", null, "Source"), h("dd", null, status), s.version ? [h("dt", null, "Version"), h("dd", null, s.version)] : null))), op
            ? h("button", { class: "ghost", attrs: { type: "button" }, aria: { label: `${op === "add" ? "Add" : "Remove"} ${s.slug}` }, dataset: { action: op === "add" ? config.actions.add : config.actions.remove, slug: s.slug } }, op === "add" ? "+ Add" : "Remove")
            : h("span", { class: "skill-assignment-locked", attrs: { title: "Managed by its inherited grant" } }, "Included"));
    };
    const group = (g, op) => {
        const visible = g.skills.filter(matches);
        return h("section", { class: "skill-assignment-group", dataset: { group: g.id || "selected" } }, h("h4", null, `${g.label} `, h("span", null, visible.length === g.skills.length ? String(g.skills.length) : `${visible.length} / ${g.skills.length}`), g.locked ? [" ", h("span", { class: "skill-assignment-locked" }, "Locked")] : null), g.note ? h("p", { class: "skills-note" }, g.note) : null, h("div", { class: "skill-assignment-list" }, visible.length
            ? visible.map(s => row(s, op))
            : h("p", { class: "skill-assignment-empty" }, g.skills.length ? "No matching active skills." : "No skills in this group.")));
    };
    const available = model.available.filter(matches);
    const activeCount = model.own.length + model.groups.reduce((n, g) => n + g.skills.length, 0);
    return h("div", { class: "skill-assignment", attrs: { id: config.id } }, h("div", { class: "skill-assignment-filters" }, h("label", { class: "field" }, h("span", null, "Search skills and plugins"), h("input", { attrs: { type: "search", placeholder: "Search by name or description…", autocomplete: "off", value: state.query }, dataset: { pickerQuery: true, action: config.actions.query } })), h("label", { class: "field" }, h("span", null, "Source"), h("select", { aria: { label: "Skill source" }, dataset: { pickerSource: true, action: config.actions.source } }, h("option", { attrs: { value: "", selected: source === "" } }, "All sources"), [...sources].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => h("option", { attrs: { value, selected: source === value } }, label))))), h("div", { class: "skill-assignment-columns" }, h("section", { class: "skill-assignment-panel" }, h("h3", null, "Active skills and plugins ", h("span", { dataset: { activeCount: true } }, String(activeCount))), h("p", { class: "skills-note", dataset: { activeNote: true } }, config.activeNote || "Inherited skills are included automatically. Only additional skills can be removed here."), h("div", { dataset: { pickerActive: true } }, model.groups.map(g => group(g, null)), group({ label: config.selectedLabel || "Additional skills", skills: model.own }, "remove"))), h("section", { class: "skill-assignment-panel" }, h("h3", null, "Add skills and plugins ", h("span", { dataset: { availableCount: true } }, `${available.length} / ${model.available.length}`)), h("p", { class: "skills-note" }, "Search the catalog and add skills or whole plugins to your selection."), h("div", { dataset: { pickerAvailable: true } }, h("div", { class: "skill-assignment-list skill-assignment-catalog" }, available.length
        ? available.map(s => row(s, "add"))
        : h("p", { class: "skill-assignment-empty" }, model.available.length ? "No skills match these filters." : "All available skills are already included."))))), h("p", { class: "skill-assignment-status", attrs: { role: "status" }, aria: { live: "polite" } }, state.status));
}
