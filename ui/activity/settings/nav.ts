// The sections of Activity → Settings, in order: the one list the page's section navigation, its
// URLs and the section a URL opens are read from, on the Settings page and on the Skills page
// (../pages/skills.ts) alike. (The server-rendered page keeps its own copy, SECTIONS and
// SETTINGS_SECTION_LINKS in src/web/activity-page.js, until it retires.)
//
// A section lives at `settings#<id>`, except Email accounts (`settings/email`) and Connections
// (`settings/connections`, with `settings/connections/new`), which have paths of their own, and
// Skills, which keeps its own page (`skills`) and is only linked from here. Email accounts is
// listed only when the gateway has them on (`boot.features.emailAccounts`).
import type { ActivityFeatures } from "../../contracts/boot.ts";

export type SectionId = "general" | "voice" | "connections" | "email" | "mcps" | "variables" | "skills" | "ssh" | "api";

export interface SettingsSection {
  id: SectionId;
  label: string;
  // Where the section lives below the session's base path.
  path: string;
  // A section on another page: a plain link, never switched in place.
  page?: true;
  requires?: keyof ActivityFeatures;
}

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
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
export function settingsSections(features: Partial<ActivityFeatures>): SettingsSection[] {
  return SETTINGS_SECTIONS.filter(section => !section.requires || features[section.requires] === true);
}

// The sections switched in place on this page (Skills is its own page).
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
