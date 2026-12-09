// Generated from ui/activity/settings/nav.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
/** The grouped section navigation of Activity → Settings and → Channels. An empty group is left out. */
export function sectionNav(id, label, groups) {
    return h("nav", { class: "settings-nav", attrs: { id }, aria: { label } }, groups.map(group => (group.links.length
        ? h("div", { class: "settings-nav-group", attrs: { role: "group" }, aria: group.label ? { label: group.label } : undefined, dataset: { key: `group:${group.id}`, group: group.id } }, group.label ? h("p", { class: "settings-nav-heading" }, group.label) : null, group.links.map(link => h("a", { class: "settings-tab", attrs: { href: link.href }, aria: link.current ? { current: "page" } : undefined, dataset: link.data }, link.label)))
        : null)));
}
export const SECTION_GROUPS = [
    { id: "", label: "" },
    { id: "yours", label: "Your settings" },
    { id: "channels", label: "Channel settings" },
];
export const SETTINGS_SECTIONS = [
    { id: "general", label: "General", group: "", path: "/settings#general" },
    { id: "voice", label: "Voice calls", group: "", path: "/settings#voice" },
    { id: "connections", label: "Connections", group: "yours", path: "/settings/connections" },
    { id: "email", label: "Email accounts", group: "yours", path: "/settings/email", requires: "emailAccounts" },
    { id: "mcps", label: "MCP servers", group: "yours", path: "/settings#mcps" },
    { id: "variables", label: "Variables", group: "yours", path: "/settings#variables" },
    { id: "skills", label: "Skills", group: "yours", path: "/settings#skills" },
    { id: "ssh", label: "SSH keys", group: "yours", path: "/settings#ssh" },
    { id: "channels", label: "Channels", group: "channels", path: "/channels", page: true },
];
// Where a section that left this page lives now, by the hash an older link names.
export const MOVED_SECTIONS = { api: "/channels" };
// The sections this session lists.
export function settingsSections(features) {
    return SETTINGS_SECTIONS.filter(section => !section.requires || features[section.requires] === true);
}
// The sections switched in place on this page (Channels is its own page).
export function pageSections(features) {
    return settingsSections(features).filter(section => !section.page);
}
export function sectionById(features, id) {
    return pageSections(features).find(section => section.id === id);
}
// The section a URL opens: the hash when it names a section of this page, else the path's own
// section (Email accounts, Connections), else General.
export function initialSection(features, hash, sub) {
    const wanted = String(hash ?? "").replace(/^#/, "");
    const named = sectionById(features, wanted);
    if (named)
        return named.id;
    if (sub.emailPage && sectionById(features, "email"))
        return "email";
    if (sub.connections)
        return "connections";
    return "general";
}
