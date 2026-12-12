// The skill picker: the skills one conversation's runs load (or the person's own, which follow
// them into every conversation) as a grid of cards like Settings → Connections' applications, under
// the views "Active (N)" (the skills that load there) and "All (N)", with a search; each card's
// switch turns its skill on or off, and one save keeps them. Drawn by Activity → Settings in channel
// scope for a conversation and in your scope for the person ("me").
//
// - The skills come from GET /api/skills/<id>; a save is one POST of the whole selection (with the
//   session's CSRF token, through the page's API client) and the list is read again after it. The
//   server decides access on every request; the id only narrows it.
// - Skills that come from elsewhere (the organization, the conversation's template or repository)
//   are on and locked. Skill requests waiting for a decision are listed with who decides them.
// - Unsaved switches: the page asks before it shows something else (`skillsDirty`), and the form
//   keeps the tab from reloading under them when the release is revoked.
//
// The picker holds its state in the page's own state (`SkillPickerState`); the page hands it a
// host that reads and writes that part.
import type { PendingSkillApproval, SkillRow, SkillsSaved, SkillsView } from "../contracts/skills.ts";
import type { ActionEvent } from "../kit/actions.ts";
import { ApiError, type Api } from "../kit/api.ts";
import { type Child, h } from "../kit/dom.ts";
import { markClean } from "../kit/release.ts";
import { cardIcon, cardText, viewTabs } from "./settings/connections.ts";

const SOURCE: Readonly<Record<string, string>> = { channel: "Added here", organization: "Organization", template: "Template", repository: "Repository", personal: "Only me", department: "Department", "department-available": "Department" };
// A department skill is badged with its department(s), never as the person's own.
const badgeOf = (skill: SkillRow): string => (skill.department && skill.source.startsWith("department")
  ? `${skill.source === "department" ? "Always active" : "Available"} · ${skill.department}` : SOURCE[skill.source] ?? "");
// The views: the skills that load here (on, always-on included) and every skill available.
type Tab = "active" | "all";
/** The id of the person's own skills. */
export const PERSONAL_SKILLS = "me";
export const DISCARD_SKILLS = "Discard your unsaved skill changes?";

export interface SkillPickerState {
  // Whose skills are shown: a conversation's id, "me", or "" for none yet.
  id: string;
  data: SkillsView | null;
  // The line above the list: loading, a refusal, a save's notice.
  notice: string;
  search: string;
  tab: Tab;
  // Lower-case keys of the skills ticked now, and as saved.
  picked: readonly string[];
  original: readonly string[];
  saving: boolean;
  // Why a save failed, shown in the save bar.
  saveError: string;
}

export const emptySkillPicker = (): SkillPickerState => ({ id: "", data: null, notice: "", search: "", tab: "active", picked: [], original: [], saving: false, saveError: "" });

/** What the picker needs of the page that draws it. */
export interface SkillPickerHost {
  readonly api: Api;
  get(): SkillPickerState;
  set(fields: Partial<SkillPickerState>): void;
  // The session ended: nothing more is loaded or shown.
  ended(): boolean;
  // Told after a save, with how many skills are picked there now.
  saved?(id: string, count: number): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "");
const records = <T>(value: unknown): T[] => (Array.isArray(value) ? value.filter(isRecord) as T[] : []);
const lower = (key: string) => key.toLowerCase();

function readView(value: unknown): SkillsView {
  if (!isRecord(value)) throw new TypeError("The skills are not an object");
  return {
    kind: text(value.kind), editable: value.editable === true,
    linked: isRecord(value.linked) ? { name: text(value.linked.name) } : null,
    template: text(value.template), dmTemplate: value.dmTemplate === true,
    notLoaded: Array.isArray(value.notLoaded) ? value.notLoaded.map(text).filter(Boolean) : [],
    lapsed: Array.isArray(value.lapsed) ? value.lapsed.map(text).filter(Boolean) : [],
    pending: records<PendingSkillApproval>(value.pending),
    skills: records<SkillRow>(value.skills).filter(skill => typeof skill.key === "string" && skill.key)
      .map(skill => ({ key: skill.key, name: text(skill.name) || skill.key, description: text(skill.description), selected: skill.selected === true, locked: skill.locked === true, source: text(skill.source),
        ...(text(skill.department) ? { department: text(skill.department) } : {}) })),
  };
}

/** Ticks that are not saved yet. */
export const skillsDirty = (state: SkillPickerState) => state.picked.length !== state.original.length || state.picked.some(key => !state.original.includes(key));
const savedSelection = (data: SkillsView) => data.skills.filter(skill => skill.selected && !skill.locked).map(skill => lower(skill.key));

function when(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

// Why a request failed, in words for the person.
function refusal(error: unknown): string {
  if (error instanceof ApiError) {
    if ([400, 404, 409].includes(error.status)) return isRecord(error.body) && typeof error.body.error === "string" && error.body.error ? error.body.error : "That change couldn’t be saved.";
    if (error.status === 401 || error.status === 403) return "Your session or access to this conversation has ended.";
  }
  return "Couldn’t load skills. Please try again.";
}

// The form that holds the ticks: the kit keeps the tab from reloading under unsaved ones.
const clean = () => { const form = document.getElementById("skills-form"); if (form) markClean(form); };

let generation = 0;

/** Show the skills of `id` ("me" for the person's own), from the server. */
export async function loadSkills(host: SkillPickerHost, id: string): Promise<void> {
  if (!id || host.ended()) return;
  const mine = ++generation;
  // Another conversation (or the first load) opens on its active skills, or on all of them when
  // none is on yet; reading the same one again (after a save) keeps the view shown.
  const other = host.get().id !== id;
  clean();
  host.set({ id, notice: "Loading skills…", data: null, picked: [], original: [], saveError: "", saving: false });
  try {
    const data = readView(await host.api.get(`/api/skills/${encodeURIComponent(id)}`));
    if (mine !== generation || host.ended()) return;
    const saved = savedSelection(data);
    host.set({ data, notice: "", picked: saved, original: saved,
      ...(other ? { tab: data.skills.some(skill => skill.locked || saved.includes(lower(skill.key))) ? "active" : "all" } : {}) });
  } catch (error) {
    if (mine !== generation || host.ended() || (error as Error)?.name === "AbortError") return;
    host.set({ data: null, notice: refusal(error) });
  }
}

/** Forget what is shown (the session ended, or the page shows something else). */
export function resetSkills(host: SkillPickerHost): void {
  generation++;
  host.set(emptySkillPicker());
  clean();
}

// ---------------------------------------------------------------------------------------------
// Views.

function pendingView(state: SkillPickerState): Child {
  const list = state.data?.pending ?? [];
  if (!list.length) return h("div", { class: "skills-pending", attrs: { id: "skills-pending", hidden: true }, aria: { label: "Waiting for approval" } });
  return h("div", { class: "skills-pending", attrs: { id: "skills-pending" }, aria: { label: "Waiting for approval" } },
    h("h2", null, `Waiting for approval · ${list.length}`),
    h("p", { class: "skills-pending-copy" }, `${state.data?.kind === "personal" ? "Your skill requests" : "Skill requests made in this conversation or for its own skills"} that still need an approval or a rejection. Nothing changes until someone decides.`),
    h("ul", null, list.map(item => h("li", { dataset: { key: `request:${text(item.id)}` } },
      h("span", { class: "skills-row-head" }, h("strong", null, text(item.skill)), h("span", { class: "skills-badge" }, `${text(item.action)}${item.target ? ` “${text(item.target)}”` : ""}`)),
      h("span", { class: "skills-row-note" }, [`Request #${text(item.id)}`, item.by ? `by ${text(item.by)}` : "", when(text(item.createdAt))].filter(Boolean).join(" · ")),
      h("span", { class: "skills-row-note" }, item.decider === "here" ? `Members of this conversation decide it: ask the agent here to approve or reject request #${text(item.id)}.`
        : item.decider === "channel" ? `Decided by members of ${text(item.deciderChannel) || "the conversation that owns the skill"} (or an admin).`
          : "Decided by an organization admin."),
      item.note ? h("span", { class: "skills-row-desc" }, text(item.note)) : null))));
}

function infoView(data: SkillsView | null, personal: boolean): Child {
  const lines: string[] = [];
  if (data) {
    if (data.kind === "personal") {
      lines.push("Skills you pick here load into every run you start, in any conversation. Nobody else’s runs use them.");
      if (data.skills.some(skill => skill.source === "department")) lines.push("Skills marked Always active come from your department: they are on in every run you start and only its managers can change that.");
      if (data.skills.some(skill => skill.source === "department-available")) lines.push("Skills marked Available come from your department: switch them on here to use them.");
      if (data.lapsed?.length) lines.push(`Not loaded: ${data.lapsed.join(", ")} — you added ${data.lapsed.length === 1 ? "it" : "them"} while one of your departments made ${data.lapsed.length === 1 ? "it" : "them"} available, and none does now. ${data.lapsed.length === 1 ? "It loads" : "They load"} again if a department makes ${data.lapsed.length === 1 ? "it" : "them"} available to you.`);
    }
    else if (data.linked) lines.push(`This conversation shares the setup of ${data.linked.name}. Change its skills there.`);
    else {
      lines.push(personal ? "Skills picked here load for your runs in your direct messages with the agent, and nowhere else."
        : "Skills picked here load for everyone’s runs in this conversation.");
      if (data.template) lines.push(`Follows the “${data.template}” skill template; its skills are listed as Template.`);
      if (data.dmTemplate) lines.push("Your direct messages follow the organization’s default setup. Saving a change here gives them their own copy of it.");
    }
    if (data.notLoaded?.length) lines.push(`Not loaded: ${data.notLoaded.join(", ")} — another person’s personal skill. Saving here removes it.`);
  }
  return h("div", { class: "skills-info", attrs: { id: "skills-info" } }, lines.map(line => h("p", null, line)));
}

// Why a locked skill is on, in words.
const lockedWhy = (skill: SkillRow) => (skill.source === "organization" ? "Always on for the whole organization."
  : skill.source === "department" ? `Always active for the people of ${skill.department || "your department"}.`
    : `Comes from this conversation’s ${skill.source === "template" ? "skill template" : "repository"}.`);

// One skill as a card of the grid (Connections' card): its initials, its name, where it comes from
// and whether it is on, its description, and the switch that turns it on or off. A locked skill's
// switch is on and cannot be moved.
function skillCard(state: SkillPickerState, skill: SkillRow, editable: boolean, visible: boolean): HTMLElement {
  const key = lower(skill.key);
  const on = skill.locked || state.picked.includes(key);
  // A skill a department makes available is badged even while off: that is where it comes from.
  const badge = skill.locked || on || skill.source === "department-available" ? badgeOf(skill) : undefined;
  return h("label", { class: { "connection-app-card": true, "skill-card": true, locked: skill.locked, on }, attrs: { hidden: !visible, title: skill.locked ? lockedWhy(skill) : null }, dataset: { key: `skill:${key}` } },
    cardIcon(skill.name),
    cardText([skill.name, lower(skill.name) !== key ? h("code", null, skill.key) : null],
      [badge ? h("span", { class: ["skills-badge", `source-${skill.source}`] }, badge) : null, skill.locked ? "Always on" : on ? "On" : "Off"],
      skill.description ? h("span", { class: "skill-card-desc", attrs: { title: skill.description } }, skill.description) : null),
    h("input", { class: "skill-switch", attrs: { type: "checkbox", role: "switch", checked: on, disabled: skill.locked || !editable || state.saving },
      aria: { label: skill.locked ? `${skill.name}: ${lockedWhy(skill)}` : skill.name }, dataset: { action: "skills-toggle", skill: key } }));
}

/** The picker: what the skills are for, requests waiting, the views and search, the grid and its save bar. */
export function skillPickerView(state: SkillPickerState, { ended = false, signIn = null, personal = false }: { ended?: boolean; signIn?: Child; personal?: boolean } = {}): Child[] {
  const data = ended ? null : state.data;
  const rows = data?.editable ? data.skills : [];
  const terms = state.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const isOn = (skill: SkillRow) => skill.locked || state.picked.includes(lower(skill.key));
  // Active: what loads here, and a skill switched off but not saved yet, so it stays to be switched back.
  const active = (skill: SkillRow) => isOn(skill) || state.original.includes(lower(skill.key));
  const visible = (skill: SkillRow) => {
    const haystack = `${skill.name} ${skill.key} ${skill.description}`.toLowerCase();
    return terms.every(term => haystack.includes(term)) && (state.tab === "all" || active(skill));
  };
  const shown = rows.filter(visible).length;
  const on = rows.filter(isOn).length;
  const dirty = skillsDirty(state);
  const added = state.picked.filter(key => !state.original.includes(key)).length;
  const removed = state.original.filter(key => !state.picked.includes(key)).length;
  // Connections' toolbar: the views on the left, the search on the right.
  const tools = h("div", { class: ["connections-toolbar", "skills-tools"], attrs: { id: "skills-tools", hidden: !data?.editable } },
    viewTabs("Skill views", [["active", `Active (${on})`], ["all", `All (${rows.length})`]], state.tab, "skills-tab", false),
    h("input", { class: "settings-input connections-search", attrs: { id: "skills-search", type: "search", placeholder: "Search skills", maxlength: 120, value: state.search, autocomplete: "off" },
      aria: { label: "Search skills" }, dataset: { action: "skills-search" } }));
  const emptyText = !data?.editable || shown ? "" : !rows.length ? "No skills are available here yet."
    : terms.length ? "No skills match your search." : "No skill is on here yet. Open All to turn one on.";
  // Only once the skills are shown is there a grid to speak of.
  const list = h("div", { class: "connections-grid skills-grid", attrs: { id: "skills-list" } },
    rows.map(skill => skillCard(state, skill, Boolean(data?.editable), visible(skill))),
    emptyText ? h("p", { class: "settings-empty skills-empty", dataset: { key: "empty" } }, emptyText) : null);
  const bar = h("div", { class: "skills-savebar", attrs: { id: "skills-savebar", hidden: !dirty } },
    h("span", { attrs: { id: "skills-savebar-text" } }, state.saving ? "Saving…" : state.saveError || [added ? `${added} to add` : "", removed ? `${removed} to remove` : ""].filter(Boolean).join(" · ")),
    h("button", { class: "order-button", attrs: { id: "skills-discard", type: "button", disabled: state.saving }, dataset: { action: "skills-discard" } }, "Discard"),
    h("button", { class: "order-button primary", attrs: { id: "skills-save", type: "submit", disabled: state.saving } }, "Save skills"));
  return [
    ended ? null : infoView(data, personal),
    ended ? null : pendingView(state),
    tools,
    h("p", { attrs: { id: "skills-status", role: "status" }, aria: { live: "polite" } }, ended ? signIn : state.notice),
    h("form", { attrs: { id: "skills-form", novalidate: true }, dataset: { action: "skills-save" } }, list, bar),
  ];
}

// ---------------------------------------------------------------------------------------------
// Actions, by the names the views use.

export type SkillPickerAction = (host: SkillPickerHost, action: ActionEvent) => unknown;

export const skillPickerActions: Readonly<Record<string, SkillPickerAction>> = {
  "skills-search": (host, action) => host.set({ search: action.value }),
  "skills-tab": (host, action) => { host.set({ tab: action.data.tab === "all" ? "all" : "active" }); },
  "skills-toggle": (host, action) => {
    const key = action.data.skill ?? "";
    const picked = host.get().picked;
    host.set({ picked: action.checked ? [...picked.filter(k => k !== key), key] : picked.filter(k => k !== key), saveError: "" });
    if (!skillsDirty(host.get())) clean();
  },
  "skills-discard": host => { host.set({ picked: host.get().original, saveError: "" }); clean(); },
  "skills-save": async host => {
    const state = host.get(), data = state.data;
    if (!data || !skillsDirty(state) || state.saving || host.ended()) return;
    const id = state.id;
    const selected = data.skills.filter(skill => !skill.locked && state.picked.includes(lower(skill.key))).map(skill => skill.key);
    host.set({ saving: true, saveError: "" });
    let notice: string;
    try {
      const saved = await host.api.post<SkillsSaved>(`/api/skills/${encodeURIComponent(id)}`, { selected });
      notice = text(isRecord(saved) ? saved.notice : "") || "Skills saved.";
    } catch (error) {
      if (host.ended()) return;
      host.set({ saving: false, saveError: refusal(error) });
      // The ticks are still unsaved: the kit keeps the form dirty.
      throw new DOMException("The skills were not saved; the form keeps the ticks", "AbortError");
    }
    host.set({ saving: false });
    if (host.get().id !== id || host.ended()) return;
    await loadSkills(host, id);
    const fresh = host.get().data;
    host.set({ notice });
    if (fresh) host.saved?.(id, fresh.skills.filter(skill => skill.selected && skill.source !== "organization" && skill.source !== "department").length);
  },
};
