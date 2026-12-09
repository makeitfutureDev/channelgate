// Generated from ui/activity/settings/nav.ts by npm run build:ui.
import { h } from "../../kit/dom.js";
import { attentionBadge } from "../../views/settings-attention.js";
/** The grouped section navigation of Activity → Settings. An empty group is left out. */
export function sectionNav(id, label, groups) {
    return h("nav", { class: "settings-nav", attrs: { id }, aria: { label } }, groups.map(group => (group.links.length
        ? h("div", { class: "settings-nav-group", attrs: { role: "group" }, aria: group.label ? { label: group.label } : undefined, dataset: { key: `group:${group.id}`, group: group.id } }, group.label ? h("p", { class: "settings-nav-heading" }, group.label) : null, group.links.map(link => h("a", { class: "settings-tab", attrs: { href: link.href }, aria: link.current ? { current: "page" } : undefined, dataset: link.data }, link.label, attentionBadge(link.attention ?? 0))))
        : null)));
}
const BOTH = ["you", "channel"];
export const SETTINGS_SECTIONS = [
    { id: "skills", label: "Skills", group: "", scopes: BOTH, path: "/settings#skills" },
    { id: "connections", label: "Connections", group: "", scopes: BOTH, path: "/settings/connections" },
    { id: "email", label: "Email accounts", group: "", scopes: BOTH, path: "/settings/email", requires: "emailAccounts" },
    { id: "mcps", label: "MCP servers", group: "", scopes: BOTH, path: "/settings#mcps" },
    { id: "variables", label: "Variables", group: "", scopes: BOTH, path: "/settings#variables" },
    { id: "general", label: "General", group: "own", scopes: ["you"], path: "/settings#general" },
    { id: "voice", label: "Voice calls", group: "own", scopes: ["you"], path: "/settings#voice" },
    { id: "ssh", label: "SSH keys", group: "own", scopes: ["you"], path: "/settings#ssh" },
    { id: "models", label: "Models", group: "own", scopes: ["channel"] },
    { id: "access", label: "Access", group: "own", scopes: ["channel"] },
    { id: "tokens", label: "API tokens", group: "own", scopes: ["channel"] },
];
// The heading of each scope's own group.
export const OWN_GROUP = { you: "Your account", channel: "Runs and access" };
// Where a section that left your scope lives now, by the hash an older link names: API tokens
// belong to a conversation.
export const MOVED_SECTIONS = { api: "/settings/channels" };
// The sections of a scope this session lists.
export function scopeSections(features, scope) {
    return SETTINGS_SECTIONS.filter(section => section.scopes.includes(scope) && (!section.requires || features[section.requires] === true));
}
export function sectionById(features, id, scope = "you") {
    return scopeSections(features, scope).find(section => section.id === id);
}
// The section a URL of your scope opens: the hash when it names one of its sections, else the
// path's own section (Email accounts, Connections), else General.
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
