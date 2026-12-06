// The admin Skills page's state and the small helpers its panels share. The page is a port of
// public/admin-skills.js: one state object, re-rendered by the kit's patch after every change.
import type { AccessToken, CatalogAnswer, CatalogSkill, Overview, Profile, SkillDetail, SkillFile, SkillTemplate, UsageReport } from "../../contracts/admin-skills.ts";
import type { Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import type { PickerState } from "../../views/skill-assignment-picker.ts";
import type { OrganizationHost } from "./organization.ts";

export type Tab = "usage" | "organization" | "templates" | "catalog" | "review" | "sources" | "sync" | "mcp";
export const TABS: readonly (readonly [Tab, string])[] = [
  ["usage", "Usage"], ["organization", "Organization"], ["templates", "Templates"], ["catalog", "Catalog"],
  ["review", "Review"], ["sources", "Sources"], ["sync", "Sync settings"], ["mcp", "MCP"],
];
export const isTab = (value: string): value is Tab => TABS.some(([tab]) => tab === value);

// A file open under the detail (a skill's file), or the files of a staged revision or a proposal.
export type FileView =
  | { kind: "file"; path: string; content: string }
  | { kind: "revision"; revisionNo: number; files: SkillFile[] }
  | { kind: "proposal"; id: number; files: { path: string; content?: string; encoding?: string }[] };

export interface TemplateDraft {
  isNew: boolean;
  slug: string;
  name: string;
  description: string;
  builtin?: boolean;
  categories: string[];
}

export interface State {
  tab: Tab;
  // The first load has answered (or failed with `loadError`).
  loaded: boolean;
  loadError: string;
  overview: Overview | null;
  // The catalog under the toolbar's filters, and the whole catalog (the template picker's).
  catalog: CatalogAnswer | null;
  catalogAll: CatalogAnswer | null;
  profiles: Profile[] | null;
  selected: string;
  detail: SkillDetail | null;
  fileView: FileView | null;
  // The catalog toolbar: the committed search and the filters ("all" or "", "1", "0").
  query: string;
  queryDraft: string;
  owner: string;
  source: string;
  category: string;
  enabled: string;
  missingSkillMd: string;
  discoverable: string;
  mandatory: string;
  assigned: string;
  // Sources: the source whose skills are open.
  sourceSelected: string;
  sourceSkills: CatalogSkill[];
  sourceQuery: string;
  sourceQueryDraft: string;
  newSkill: boolean;
  sourceModal: boolean;
  // Templates: the template being edited and its skill picker.
  editTemplate: TemplateDraft | null;
  picker: PickerState;
  usageChannel: string;
  usageDays: number;
  usage: UsageReport | null;
  usageQuery: string;
  usageQueryDraft: string;
  usageView: "skill" | "channel";
  // An MCP access token just created: its value is shown here once, then dropped.
  newToken: { token: string; record: AccessToken } | null;
  // What the person typed or chose in a form field, by the field's id (never a secret: a password
  // field is read from the field itself when it is used).
  drafts: Record<string, string>;
  message: string;
  error: string;
}

export function initialState(): State {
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

// What the admin dashboard gives the page (public/app.js RELEASE_PAGE_HOSTS.skills): its own
// confirmation dialog, its Settings draft's version, the template list for its other editors, and
// the organization grants editor.
export interface AdminSkillsHost {
  confirm?: (options: { title: string; body: string; confirmLabel: string; danger?: boolean }) => Promise<unknown>;
  versionMoved?: (from: string, to: string) => void;
  templatesLoaded?: (templates: readonly SkillTemplate[]) => void;
  organization?: OrganizationHost;
}

// What an action reaches.
export interface Page {
  state(): State;
  set(fields: Partial<State> | ((state: State) => Partial<State>)): void;
  readonly api: Api;
  readonly host: AdminSkillsHost;
  readonly root: Element;
  // Read everything the page shows again (the legacy refreshAll).
  reload(): Promise<void>;
  // Open the page again: the tab the address names, then everything read afresh (Refresh, and
  // each visit of the view, which also drops a new MCP token).
  enter(options?: { visit?: boolean }): Promise<void>;
  // Run a request; on success show `ok` (and move the Settings draft's version when the answer
  // says the settings moved), on failure show the error. Null when it failed.
  withStatus<T>(run: () => Promise<T>, ok?: string): Promise<T | null>;
  confirm(options: { title: string; body: string; confirmLabel: string; danger?: boolean }): Promise<boolean>;
  // Open a tab of the page.
  showTab(tab: Tab): void;
}

// ---------------------------------------------------------------------------------------------
// Search boxes commit on demand: typing updates only the draft, and the panel follows the search
// when the person presses Enter, clicks Search, or clears the box. A `reload` box asks the server,
// the others filter what is already loaded.

export type SearchId = "skills-q" | "source-skills-q" | "usage-q";
type DraftKey = "queryDraft" | "sourceQueryDraft" | "usageQueryDraft";
type CommittedKey = "query" | "sourceQuery" | "usageQuery";
export const SEARCH_BOXES: Readonly<Record<SearchId, { draft: DraftKey; committed: CommittedKey; reload?: boolean }>> = Object.freeze({
  "skills-q": { draft: "queryDraft", committed: "query", reload: true },
  "source-skills-q": { draft: "sourceQueryDraft", committed: "sourceQuery" },
  "usage-q": { draft: "usageQueryDraft", committed: "usageQuery" },
});
export const isSearchId = (id: string): id is SearchId => Object.hasOwn(SEARCH_BOXES, id);

export function searchBox(state: State, id: SearchId, { label, placeholder }: { label: string; placeholder: string }): Child {
  const box = SEARCH_BOXES[id];
  const pending = String(state[box.draft] || "") !== String(state[box.committed] || "");
  return [
    h("input", { attrs: { type: "search", id, placeholder, autocomplete: "off", value: state[box.draft] || "" }, aria: { label }, dataset: { action: "search-draft" } }),
    h("button", { class: ["ghost", "skills-search-go", pending && "pending"], attrs: { type: "button", title: "Press Enter or click to search" }, dataset: { action: "search", search: id } }, "Search"),
  ];
}

// ---------------------------------------------------------------------------------------------
// Form fields: a field's value is the person's draft, or the stored value until they change it.

export const draftOf = (state: State, id: string, fallback: string) => (Object.hasOwn(state.drafts, id) ? state.drafts[id] : fallback);

export function textField(state: State, id: string, fallback: string, attrs: Record<string, string | number | boolean | undefined> = {}): HTMLInputElement {
  return h("input", { attrs: { id, ...attrs, value: draftOf(state, id, fallback) }, dataset: { action: "draft" } });
}

// A password field is never controlled: what is typed stays in the field (never in an attribute
// or in the page's state) and is read from it when used.
export function secretField(id: string, placeholder: string, extra: Record<string, string> = {}): HTMLInputElement {
  return h("input", { attrs: { id, type: "password", autocomplete: "off", placeholder }, dataset: extra });
}

export function selectField(state: State, id: string, fallback: string, options: readonly (readonly [string, string])[], extra: { aria?: Record<string, string>; title?: string } = {}): HTMLSelectElement {
  const value = draftOf(state, id, fallback);
  return h("select", { attrs: { id, title: extra.title }, aria: extra.aria, dataset: { action: "draft" } },
    options.map(([option, label]) => h("option", { attrs: { value: option, selected: option === value } }, label)));
}

export const withoutDrafts = (state: State, ...prefixes: string[]) => Object.fromEntries(Object.entries(state.drafts).filter(([id]) => !prefixes.some(prefix => id === prefix || id.startsWith(prefix))));

// ---------------------------------------------------------------------------------------------
// Wording shared by the panels.

export const fmtWhen = (ts: unknown) => (ts ? String(ts).replace("T", " ").slice(0, 16) : "—");
export const ownerKindLabel = (kind: string | undefined) => (kind === "local" ? "Gateway-owned" : String(kind ?? ""));
export const ownerLabel = (skill: { ownerKind?: string; sourceId?: number | string | null }) => (skill.ownerKind === "git" ? `git source #${skill.sourceId}` : ownerKindLabel(skill.ownerKind));

// "#channel" for a channel id (the section key), falling back to the id itself.
export function channelLabel(state: State, channelId: string): string {
  const channel = (state.profiles || []).find(c => c.channelId === channelId);
  return channel ? `#${channel.name || channel.slug}` : channelId;
}

export const pill = (text: string, title?: string): Child => [" ", h("span", { class: "pill", attrs: { title } }, text)];
