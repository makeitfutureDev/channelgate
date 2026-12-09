// The sections of Activity → Settings, in order and in their groups: the one list the page's
// section navigation, its URLs and the section a URL opens are read from. (The server-rendered
// page keeps its own copy, SECTIONS and SETTINGS_SECTION_LINKS in src/web/activity-page.js, until
// it retires.)
//
// Three groups. The first has no heading: how the dashboard and the agent treat the person
// (General, Voice calls). "Your settings" is what is the person's own and follows them into every
// conversation: their connections, mailboxes, MCP servers, variables, skills and SSH keys.
// "Channel settings" is one link: what belongs to a conversation (its skills, connections,
// models, access, variables and API tokens) is set up on the Channels page.
//
// A section lives at `settings#<id>`, except Email accounts (`settings/email`) and Connections
// (`settings/connections`, with `settings/connections/new`), which have paths of their own. Email
// accounts is listed only when the gateway has them on (`boot.features.emailAccounts`).
//
// `sectionNav` draws the grouped navigation; the Channels page draws its parts of one
// conversation with the same one, so both pages look alike.
import type { ActivityFeatures } from "../../contracts/boot.ts";
import { h } from "../../kit/dom.ts";

/** One link of a grouped section navigation. */
export interface NavLink {
  label: string;
  href: string;
  current: boolean;
  // Travels as data-* attributes: `key` keeps the link, `action` switches in place (a link
  // without one is a plain link to another page).
  data: Readonly<Record<string, string>>;
}
export interface NavGroup { id: string; label: string; links: readonly NavLink[] }

/** The grouped section navigation of Activity → Settings and → Channels. An empty group is left out. */
export function sectionNav(id: string, label: string, groups: readonly NavGroup[]): HTMLElement {
  return h("nav", { class: "settings-nav", attrs: { id }, aria: { label } },
    groups.map(group => (group.links.length
      ? h("div", { class: "settings-nav-group", attrs: { role: "group" }, aria: group.label ? { label: group.label } : undefined, dataset: { key: `group:${group.id}`, group: group.id } },
        group.label ? h("p", { class: "settings-nav-heading" }, group.label) : null,
        group.links.map(link => h("a", { class: "settings-tab", attrs: { href: link.href }, aria: link.current ? { current: "page" } : undefined, dataset: link.data }, link.label)))
      : null)));
}

export type SectionId = "general" | "voice" | "connections" | "email" | "mcps" | "variables" | "skills" | "ssh" | "channels";
export type SectionGroup = "" | "yours" | "channels";

export interface SettingsSection {
  id: SectionId;
  label: string;
  group: SectionGroup;
  // Where the section lives below the session's base path.
  path: string;
  // A section on another page: a plain link, never switched in place.
  page?: true;
  requires?: keyof ActivityFeatures;
}

export const SECTION_GROUPS: readonly { id: SectionGroup; label: string }[] = [
  { id: "", label: "" },
  { id: "yours", label: "Your settings" },
  { id: "channels", label: "Channel settings" },
];

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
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
export const MOVED_SECTIONS: Readonly<Record<string, string>> = { api: "/channels" };

// The sections this session lists.
export function settingsSections(features: Partial<ActivityFeatures>): SettingsSection[] {
  return SETTINGS_SECTIONS.filter(section => !section.requires || features[section.requires] === true);
}

// The sections switched in place on this page (Channels is its own page).
export function pageSections(features: Partial<ActivityFeatures>): SettingsSection[] {
  return settingsSections(features).filter(section => !section.page);
}

export function sectionById(features: Partial<ActivityFeatures>, id: string): SettingsSection | undefined {
  return pageSections(features).find(section => section.id === id);
}

// The section a URL opens: the hash when it names a section of this page, else the path's own
// section (Email accounts, Connections), else General.
export function initialSection(features: Partial<ActivityFeatures>, hash: string, sub: { connections: boolean; emailPage: boolean }): SectionId {
  const wanted = String(hash ?? "").replace(/^#/, "");
  const named = sectionById(features, wanted);
  if (named) return named.id;
  if (sub.emailPage && sectionById(features, "email")) return "email";
  if (sub.connections) return "connections";
  return "general";
}
