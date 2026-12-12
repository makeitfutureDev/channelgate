// Settings → Skills, for a person who manages a department: above their own skills, one view per
// department they manage ("Yours" and each department's name). A department's view is the skill
// grid of ../skill-picker.ts (the same cards, views and search), each card with a choice of Off,
// Available (its people switch it on for themselves) or Always active (on in every run they start,
// in any conversation). One save sends both lists; the server checks the person still manages the
// department right before it writes (src/web/activity-departments.ts). A person who manages
// nothing sees nothing of this.
import type { DepartmentSkillRow, DepartmentSkillsSaved, DepartmentSkillsView, DepartmentsManaged } from "../../contracts/departments.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { markClean } from "../../kit/release.ts";
import {
  changeSummary, DEPARTMENT_SKILL_LEVELS, type DepartmentLevels, type DepartmentSkillLevel, isLevel, LEVEL_HELP, LEVEL_LABEL, levelOf, levelsDirty, listsFrom, skillMatches,
} from "../../views/department-skills.ts";
import { cardIcon, cardText, viewTabs } from "./connections.ts";

/** "" is the person's own skills; otherwise a department id. */
export const YOUR_SKILLS = "";
export const DISCARD_DEPARTMENT_SKILLS = "Discard your unsaved department skill changes?";

export interface DepartmentSkillsState {
  // The departments the person manages (null until read; [] for nobody's manager).
  managed: { id: string; name: string }[] | null;
  // Whose skills are shown: YOUR_SKILLS or a department id.
  shown: string;
  view: DepartmentSkillsView | null;
  notice: string;
  search: string;
  tab: "active" | "all";
  levels: DepartmentLevels;
  original: DepartmentLevels;
  saving: boolean;
  saveError: string;
}

export const emptyDepartmentSkills = (): DepartmentSkillsState => ({
  managed: null, shown: YOUR_SKILLS, view: null, notice: "", search: "", tab: "active", levels: {}, original: {}, saving: false, saveError: "",
});

/** What the editor needs of the page that draws it. */
export interface DepartmentSkillsHost {
  readonly api: Api;
  get(): DepartmentSkillsState;
  set(fields: Partial<DepartmentSkillsState>): void;
  ended(): boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const lower = (key: string) => key.toLowerCase();

/** Unsaved level changes in the department shown. */
export const departmentSkillsDirty = (state: DepartmentSkillsState): boolean => state.shown !== YOUR_SKILLS && levelsDirty(state.levels, state.original);

function readManaged(value: unknown): { id: string; name: string }[] {
  const list = isRecord(value) && Array.isArray(value.departments) ? value.departments : [];
  return list.filter(isRecord).map(entry => ({ id: text(entry.id), name: text(entry.name) || text(entry.id) })).filter(entry => entry.id);
}

function readView(value: unknown): DepartmentSkillsView {
  if (!isRecord(value) || !isRecord(value.department)) throw new TypeError("The department's skills are not an object");
  const rows = Array.isArray(value.skills) ? value.skills.filter(isRecord) : [];
  return {
    department: { id: text(value.department.id), name: text(value.department.name) },
    skills: rows.filter(row => typeof row.key === "string" && row.key).map(row => ({
      key: text(row.key), name: text(row.name) || text(row.key), description: text(row.description),
      level: isLevel(row.level) ? row.level : "off", unavailable: row.unavailable === true,
    })),
  };
}

const levelsOfView = (view: DepartmentSkillsView): Record<string, DepartmentSkillLevel> =>
  Object.fromEntries(view.skills.filter(row => row.level !== "off").map(row => [lower(row.key), row.level]));

function refusal(error: unknown): string {
  if (error instanceof ApiError) {
    if ([400, 403, 404].includes(error.status) && isRecord(error.body) && typeof error.body.error === "string" && error.body.error) return error.body.error;
    if (error.status === 401 || error.status === 403) return "Your session or your part in this department has ended.";
  }
  return "Couldn’t load the department’s skills. Please try again.";
}

const clean = () => { const form = document.getElementById("dept-skills-form"); if (form) markClean(form); };

let generation = 0;

/** Read which departments the person manages (nothing is shown for none). */
export async function loadManagedDepartments(host: DepartmentSkillsHost): Promise<void> {
  if (host.ended()) return;
  try {
    const managed = readManaged(await host.api.get("/api/departments"));
    if (host.ended()) return;
    const shown = host.get().shown;
    host.set({ managed, ...(shown !== YOUR_SKILLS && !managed.some(entry => entry.id === shown) ? { shown: YOUR_SKILLS, view: null } : {}) });
  } catch {
    // Not knowing it only hides the departments: the person's own skills stay.
    if (!host.ended()) host.set({ managed: [] });
  }
}

/** Show one department's skills (YOUR_SKILLS goes back to the person's own). */
export async function showDepartment(host: DepartmentSkillsHost, id: string): Promise<void> {
  const mine = ++generation;
  clean();
  if (id === YOUR_SKILLS) { host.set({ shown: YOUR_SKILLS, view: null, notice: "", levels: {}, original: {}, saveError: "", saving: false }); return; }
  const other = host.get().shown !== id;
  host.set({ shown: id, view: null, notice: "Loading the department’s skills…", levels: {}, original: {}, saveError: "", saving: false, ...(other ? { search: "" } : {}) });
  try {
    const view = readView(await host.api.get(`/api/departments/${encodeURIComponent(id)}/skills`));
    if (mine !== generation || host.ended()) return;
    const levels = levelsOfView(view);
    host.set({ view, notice: "", levels, original: levels, ...(other ? { tab: Object.keys(levels).length ? "active" : "all" } : {}) });
  } catch (error) {
    if (mine !== generation || host.ended() || (error as Error)?.name === "AbortError") return;
    host.set({ view: null, notice: refusal(error) });
  }
}

// ---------------------------------------------------------------------------------------------
// Views.

/** "Yours" and one tab per managed department; nothing when the person manages none. */
export function departmentSwitch(state: DepartmentSkillsState, busy: boolean): Child {
  if (!state.managed?.length) return null;
  return h("div", { class: "dept-skills-switch", attrs: { id: "dept-skills-switch" } },
    h("p", { class: "settings-copy" }, "You manage a department: choose its skills here, for every person in it."),
    viewTabs("Whose skills", [[YOUR_SKILLS || "you", "Your skills"], ...state.managed.map(entry => [entry.id, entry.name] as const)],
      state.shown || "you", "dept-skills-show", busy));
}

function levelCard(state: DepartmentSkillsState, skill: DepartmentSkillRow, visible: boolean): HTMLElement {
  const level = levelOf(state.levels, skill.key);
  const on = level !== "off";
  const name = skill.name;
  return h("div", { class: { "connection-app-card": true, "skill-card": true, "dept-skill-card": true, on }, attrs: { hidden: !visible }, dataset: { key: `dept-skill:${lower(skill.key)}` } },
    cardIcon(name),
    cardText([name, lower(name) !== lower(skill.key) ? h("code", null, skill.key) : null],
      [h("span", { class: ["skills-badge", `level-${level}`] }, LEVEL_LABEL[level]), skill.unavailable ? " · no longer in the catalog" : ""],
      skill.description ? h("span", { class: "skill-card-desc", attrs: { title: skill.description } }, skill.description) : null),
    h("select", { class: "dept-skill-level", attrs: { disabled: state.saving, title: LEVEL_HELP[level] }, aria: { label: `${name}: for the department` },
      dataset: { action: "dept-skill-level", skill: lower(skill.key) } },
      DEPARTMENT_SKILL_LEVELS.filter(option => !skill.unavailable || option === "off" || option === level)
        .map(option => h("option", { attrs: { value: option, selected: option === level } }, LEVEL_LABEL[option]))));
}

/** One department's skills: what the levels mean, the views and search, the grid and its save bar. */
export function departmentSkillsView(state: DepartmentSkillsState): Child[] {
  const view = state.view;
  const rows = view?.skills ?? [];
  const active = (skill: DepartmentSkillRow) => levelOf(state.levels, skill.key) !== "off" || levelOf(state.original, skill.key) !== "off";
  const visible = (skill: DepartmentSkillRow) => skillMatches(skill, state.search) && (state.tab === "all" || active(skill));
  const shown = rows.filter(visible).length;
  const given = rows.filter(skill => levelOf(state.levels, skill.key) !== "off").length;
  const dirty = departmentSkillsDirty(state);
  const name = view?.department.name ?? "";
  const info = view ? h("div", { class: "skills-info", attrs: { id: "dept-skills-info" } },
    h("p", null, `Skills for everyone in ${name}, managers included, in any conversation they use the agent in.`),
    h("p", null, `Always active: on in every run they start; they cannot switch it off. Available: each of them can switch it on in their own Settings → Skills. Nobody else in a conversation gets a department’s skills.`)) : null;
  const tools = h("div", { class: ["connections-toolbar", "skills-tools"], attrs: { id: "dept-skills-tools", hidden: !view } },
    viewTabs("Department skill views", [["active", `Given (${given})`], ["all", `All (${rows.length})`]], state.tab, "dept-skills-tab", false),
    h("input", { class: "settings-input connections-search", attrs: { id: "dept-skills-search", type: "search", placeholder: "Search skills", maxlength: 120, value: state.search, autocomplete: "off" },
      aria: { label: "Search skills" }, dataset: { action: "dept-skills-search" } }));
  const emptyText = !view || shown ? "" : !rows.length ? "No catalog skills can be chosen yet."
    : state.search.trim() ? "No skills match your search." : "The department gives no skill yet. Open All to choose some.";
  const grid = h("div", { class: "connections-grid skills-grid", attrs: { id: "dept-skills-list" } },
    rows.map(skill => levelCard(state, skill, visible(skill))),
    emptyText ? h("p", { class: "settings-empty skills-empty", dataset: { key: "empty" } }, emptyText) : null);
  const bar = h("div", { class: "skills-savebar", attrs: { id: "dept-skills-savebar", hidden: !dirty } },
    h("span", { attrs: { id: "dept-skills-savebar-text" } }, state.saving ? "Saving…" : state.saveError || changeSummary(state.levels, state.original)),
    h("button", { class: "order-button", attrs: { id: "dept-skills-discard", type: "button", disabled: state.saving }, dataset: { action: "dept-skills-discard" } }, "Discard"),
    h("button", { class: "order-button primary", attrs: { id: "dept-skills-save", type: "submit", disabled: state.saving } }, `Save ${name || "department"} skills`));
  return [
    info,
    tools,
    h("p", { attrs: { id: "dept-skills-status", role: "status" }, aria: { live: "polite" } }, state.notice),
    h("form", { attrs: { id: "dept-skills-form", novalidate: true }, dataset: { action: "dept-skills-save" } }, grid, bar),
  ];
}

// ---------------------------------------------------------------------------------------------
// Actions, by the names the views use.

export type DepartmentSkillsAction = (host: DepartmentSkillsHost, action: ActionEvent) => unknown;

export const departmentSkillsActions: Readonly<Record<string, DepartmentSkillsAction>> = {
  "dept-skills-show": (host, action) => {
    const id = action.data.tab === "you" ? YOUR_SKILLS : action.data.tab ?? YOUR_SKILLS;
    const state = host.get();
    if (id === state.shown) return undefined;
    if (departmentSkillsDirty(state) && globalThis.confirm && !globalThis.confirm(DISCARD_DEPARTMENT_SKILLS)) return undefined;
    return showDepartment(host, id);
  },
  "dept-skills-search": (host, action) => host.set({ search: action.value }),
  "dept-skills-tab": (host, action) => { host.set({ tab: action.data.tab === "all" ? "all" : "active" }); },
  "dept-skill-level": (host, action) => {
    const key = action.data.skill ?? "";
    if (!key || !isLevel(action.value)) return;
    const levels: Record<string, DepartmentSkillLevel> = { ...host.get().levels };
    if (action.value === "off") delete levels[key]; else levels[key] = action.value;
    host.set({ levels, saveError: "" });
    if (!departmentSkillsDirty(host.get())) clean();
  },
  "dept-skills-discard": host => { host.set({ levels: host.get().original, saveError: "" }); clean(); },
  "dept-skills-save": async host => {
    const state = host.get(), view = state.view;
    if (!view || !departmentSkillsDirty(state) || state.saving || host.ended()) return;
    const id = state.shown;
    const lists = listsFrom(state.levels, view.skills.map(skill => skill.key));
    host.set({ saving: true, saveError: "" });
    let notice: string;
    try {
      const saved = await host.api.post<DepartmentSkillsSaved>(`/api/departments/${encodeURIComponent(id)}/skills`, lists);
      notice = text(isRecord(saved) ? saved.notice : "") || "The department’s skills are saved.";
    } catch (error) {
      if (host.ended()) return;
      host.set({ saving: false, saveError: refusal(error) });
      throw new DOMException("The department's skills were not saved; the form keeps the choices", "AbortError");
    }
    host.set({ saving: false });
    if (host.get().shown !== id || host.ended()) return;
    await showDepartment(host, id);
    host.set({ notice });
  },
};

/** The managed departments as the server lists them (exported for the model tests). */
export const readManagedDepartments = (value: unknown): DepartmentsManaged["departments"] => readManaged(value);
/** A department's skills as the server answers them (exported for the model tests). */
export const readDepartmentSkills = (value: unknown): DepartmentSkillsView => readView(value);
