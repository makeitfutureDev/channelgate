// Generated from ui/activity/settings/nav.ts by npm run build:ui.
export const SETTINGS_SECTIONS = [
    { id: "general", label: "General", path: "/settings#general" },
    { id: "voice", label: "Voice calls", path: "/settings#voice" },
    { id: "connections", label: "Connections", path: "/settings/connections" },
    { id: "email", label: "Email accounts", path: "/settings/email", requires: "emailAccounts" },
    { id: "mcps", label: "MCP servers", path: "/settings#mcps" },
    { id: "variables", label: "Variables", path: "/settings#variables" },
    { id: "skills", label: "Skills", path: "/skills", page: true },
    { id: "ssh", label: "SSH keys", path: "/settings#ssh" },
    { id: "api", label: "API tokens", path: "/settings#api" },
];
// The sections this session lists.
export function settingsSections(features) {
    return SETTINGS_SECTIONS.filter(section => !section.requires || features[section.requires] === true);
}
// The sections switched in place on this page (Skills is its own page).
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
