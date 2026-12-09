// The sections of Activity → Settings, in order and in their groups: the one list the page's
// menu, its URLs and the section a URL opens are read from. (The server-rendered page keeps its
// own copy, SECTIONS and SETTINGS_SECTION_LINKS in src/web/activity-page.js, until it retires.)
//
// Settings has two scopes, switched at the top of its one menu: "Your settings" (what is the
// person's own and follows them into every conversation) and "Channel settings" (what belongs to
// one conversation, picked under the switch). The sections both scopes have (Skills,
// Connections, Email accounts, MCP servers, Variables) come first, with the same label and in
// the same place in both; then each scope's own: General, Voice calls and SSH keys for the
// person, Models, Access and API tokens for a conversation.
//
// In your scope a section lives at `settings#<id>`, except Email accounts (`settings/email`) and
// Connections (`settings/connections`, with `settings/connections/new`), which have paths of their
// own. In channel scope everything lives at `settings/channels#<conversation>/<section>` (Skills
// is `#<conversation>` alone); the older Channels page's `channels#…` opens the same. Email
// accounts is listed only when the gateway has them on (`boot.features.emailAccounts`).
import type { ActivityFeatures } from "../../contracts/boot.ts";
import { h } from "../../kit/dom.ts";
import { attentionBadge } from "../../views/settings-attention.ts";

/** One link of a grouped section navigation. */
export interface NavLink {
  label: string;
  href: string;
  current: boolean;
  // Travels as data-* attributes: `key` keeps the link, `action` switches in place (a link
  // without one is a plain link to another page).
  data: Readonly<Record<string, string>>;
  // A red count of what needs attention in the section (ui/views/settings-attention.ts).
  attention?: number;
}
export interface NavGroup { id: string; label: string; links: readonly NavLink[] }

/** The grouped section navigation of Activity → Settings. An empty group is left out. */
export function sectionNav(id: string, label: string, groups: readonly NavGroup[]): HTMLElement {
  return h("nav", { class: "settings-nav", attrs: { id }, aria: { label } },
    groups.map(group => (group.links.length
      ? h("div", { class: "settings-nav-group", attrs: { role: "group" }, aria: group.label ? { label: group.label } : undefined, dataset: { key: `group:${group.id}`, group: group.id } },
        group.label ? h("p", { class: "settings-nav-heading" }, group.label) : null,
        group.links.map(link => h("a", { class: "settings-tab", attrs: { href: link.href }, aria: link.current ? { current: "page" } : undefined, dataset: link.data },
          link.label, attentionBadge(link.attention ?? 0))))
      : null)));
}

export type Scope = "you" | "channel";
export type SectionId = "skills" | "connections" | "email" | "mcps" | "variables" | "general" | "voice" | "ssh" | "models" | "access" | "tokens";

export interface SettingsSection {
  id: SectionId;
  label: string;
  // "" for the sections both scopes have, "own" for a scope's own.
  group: "" | "own";
  scopes: readonly Scope[];
  // Where the section lives below the session's base path, in your scope.
  path?: string;
  requires?: keyof ActivityFeatures;
}

const BOTH: readonly Scope[] = ["you", "channel"];
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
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
export const OWN_GROUP: Readonly<Record<Scope, string>> = { you: "Your account", channel: "Runs and access" };

// Where a section that left your scope lives now, by the hash an older link names: API tokens
// belong to a conversation.
export const MOVED_SECTIONS: Readonly<Record<string, string>> = { api: "/settings/channels" };

// The sections of a scope this session lists.
export function scopeSections(features: Partial<ActivityFeatures>, scope: Scope): SettingsSection[] {
  return SETTINGS_SECTIONS.filter(section => section.scopes.includes(scope) && (!section.requires || features[section.requires] === true));
}

export function sectionById(features: Partial<ActivityFeatures>, id: string, scope: Scope = "you"): SettingsSection | undefined {
  return scopeSections(features, scope).find(section => section.id === id);
}

// The section a URL of your scope opens: the hash when it names one of its sections, else the
// path's own section (Email accounts, Connections), else General.
export function initialSection(features: Partial<ActivityFeatures>, hash: string, sub: { connections: boolean; emailPage: boolean }): SectionId {
  const wanted = String(hash ?? "").replace(/^#/, "");
  const named = sectionById(features, wanted);
  if (named) return named.id;
  if (sub.emailPage && sectionById(features, "email")) return "email";
  if (sub.connections) return "connections";
  return "general";
}
