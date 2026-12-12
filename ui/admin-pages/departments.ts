// Admin → Departments on the kit: named groups of people, each person a manager or a member of
// the group. A table of every department (its managers by name, how many members, its skills)
// and, beside it, the selected department's editor (./departments/drawer.ts): rename, choose
// managers and members from the user directory with the shared people picker
// (ui/views/user-picker.ts), and delete after a confirmation that names what goes. Talks to
// src/web/routes/departments.ts and, for the directory, GET /api/users; every request goes through
// the kit's admin API client (X-CG-Request and the tab's release).
//
// The admin shell mounts it with mountAdmin(root, surface, host): its dialogs and its names for
// the chat systems (a release module names none) come from the shell (./departments/model.ts
// AdminDepartmentsHost); without a host the release's own dialog is used and accounts carry no
// chat-system label. Each visit calls shown(), which reads the list and the directory afresh but
// keeps an open editor as it is, unsaved input included, like the Users page.
import { fragment, h, svg } from "../kit/dom.ts";
import type { Surface } from "../kit/page.ts";
import { patch } from "../kit/patch.ts";
import { markClean, markDirty } from "../kit/release.ts";
import { confirmDialog, type DialogOptions } from "../views/confirm-dialog.ts";
import { buildDrawer } from "./departments/drawer.ts";
import {
  type AdminDepartmentsHost, type Department, type DepartmentSkillOption, filterDepartments, namesPreview, type PeopleDirectory, plural, readChange, readDepartments,
  readPeopleDirectory, readSkillOptions, withoutStanding,
} from "./departments/model.ts";

export type { AdminDepartmentsHost } from "./departments/model.ts";

export interface MountedAdminDepartments {
  refresh(): Promise<void>;
  // The page is shown again: the list and the directory read afresh; an open editor is kept.
  shown(): Promise<void>;
  unmount(): void;
}

export const LIST = "/api/departments";

function renderTable(departments: readonly Department[], all: number, query: string, selected: string | null) {
  if (!departments.length) {
    const empty = all
      ? `No departments match “${query}”.`
      : "No departments yet. Add one, then choose its managers and members.";
    return h("table", null, h("tbody", null, h("tr", { class: "dept-empty" }, h("td", { class: "audit-empty" }, empty))));
  }
  return h("table", null,
    h("thead", null, h("tr", null,
      h("th", null, "Department"), h("th", null, "Managers"), h("th", null, "Members"), h("th", null, "Skills"))),
    h("tbody", null, departments.map((department) => {
      const lacking = withoutStanding(department).length;
      const skills = department.activeSkills.length + department.availableSkills.length;
      return h("tr", { class: [selected === department.id && "sel"], dataset: { key: department.id, id: department.id } },
        h("td", null, h("strong", null, department.name),
          lacking ? [" ", h("span", { class: "pill dept-lacking", attrs: { title: "People of this department who are not approved right now: the department gives them nothing." } }, `${lacking} not approved`)] : null),
        h("td", { class: "dept-managers-cell" }, namesPreview(department.managers)),
        h("td", { class: "dept-count" }, String(department.members.length)),
        h("td", { class: "dept-count", attrs: { title: `${plural(department.activeSkills.length, "skill")} always active, ${department.availableSkills.length} available` } },
          skills ? String(skills) : "—"));
    })));
}

export function mountAdmin(root: Element, surface: Surface, host: AdminDepartmentsHost = {}): MountedAdminDepartments {
  const { api } = surface;
  const confirm = (options: DialogOptions) => (host.confirm ? host.confirm(options) : confirmDialog(options));
  const left = new AbortController();

  let departments: Department[] = [];
  let directory: PeopleDirectory | null = null;
  let skillOptions: DepartmentSkillOption[] = [];
  let directoryError = "";
  let loaded = false;
  let query = "";
  let selected: string | null = null;

  // ── The page's frame, built once ────────────────────────────────────────────────────────────
  const search = h("input", { attrs: { id: "departments-search", type: "search", placeholder: "Search departments or people…", autocomplete: "off" }, aria: { label: "Search departments" } });
  const clear = h("button", { class: "setsearch-clear", attrs: { id: "departments-search-clear", type: "button", title: "Clear search", hidden: true }, aria: { label: "Clear department search" } }, "×");
  const addToggle = h("button", { attrs: { id: "add-department-toggle", type: "button" } }, "+ Add department");
  const addName = h("input", { attrs: { id: "add-department-name", type: "text", placeholder: "Department name, e.g. Sales", maxlength: 80, autocomplete: "off" }, aria: { label: "New department name" } });
  const addCancel = h("button", { class: "ghost", attrs: { id: "add-department-cancel", type: "button" } }, "Cancel");
  const addError = h("span", { class: "bad dept-add-error", attrs: { id: "add-department-error", role: "alert" } });
  const addForm = h("form", { class: "add-user dept-add", attrs: { id: "add-department", hidden: true } },
    addName, " ", h("button", { attrs: { type: "submit" } }, "Add"), " ", addCancel, " ", addError);
  const status = h("p", { class: "state dept-status", attrs: { id: "departments-status", role: "status" } });
  const table = h("div", { class: "utable", attrs: { id: "departments" } }, "Loading…");
  const drawer = h("div", { class: "drawer", attrs: { id: "department-drawer", hidden: true } });
  root.replaceChildren(fragment(
    h("div", { class: "view-head dash-head" },
      h("div", null,
        h("h2", null, "Departments"),
        h("p", { class: "hint" }, "Group people into departments, each with ", h("strong", null, "managers"), " and ", h("strong", null, "members"),
          ". A person may be in several departments; only approved users and admins can be added. Click a row to edit.")),
      h("div", { class: "dash-tools" },
        h("div", { class: "setsearch user-search" }, searchIcon(), search, clear),
        addToggle)),
    addForm,
    status,
    h("div", { class: "userlayout" }, table, drawer)));

  // ── The table and the drawer ────────────────────────────────────────────────────────────────
  function renderRows(): void {
    if (left.signal.aborted || !loaded) return;
    patch(table, renderTable(filterDepartments(departments, query), departments.length, query, selected));
  }

  function closeDrawer(): void {
    selected = null;
    drawer.hidden = true;
    drawer.replaceChildren();
    for (const row of table.querySelectorAll("tbody tr")) row.classList.remove("sel");
  }

  function openDrawer(id: string): HTMLElement | null {
    const department = departments.find((entry) => entry.id === id);
    if (!department) return null;
    const body = buildDrawer(department, {
      api, confirm,
      ...(host.accountLabel ? { accountLabel: host.accountLabel } : {}),
      directory: () => directory,
      directoryError: () => directoryError,
      skillOptions: () => skillOptions,
      close: closeDrawer,
      saved: async (updated) => {
        departments = departments.map((entry) => (entry.id === updated.id ? updated : entry))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
        renderRows();
        return selected === updated.id ? openDrawer(updated.id) : null;
      },
      deleted: (gone) => {
        departments = departments.filter((entry) => entry.id !== gone.id);
        closeDrawer();
        renderRows();
        status.textContent = `Deleted “${gone.name}”.`;
      },
    });
    selected = id;
    drawer.replaceChildren(body);
    drawer.hidden = false;
    status.textContent = "";
    for (const row of table.querySelectorAll<HTMLElement>("tbody tr")) row.classList.toggle("sel", row.dataset.id === id);
    return body;
  }

  // Read the list and the directory; reopen the drawer that was open or, on a return visit
  // (`keepEditor`), leave it as the person left it. The directory is only needed to choose people:
  // a directory that cannot be read leaves the list usable and says so in the editor.
  async function load({ keepEditor = false } = {}): Promise<void> {
    const [list, users] = await Promise.all([
      api.get(LIST, { signal: left.signal }),
      api.get("/api/users", { signal: left.signal }).then(readPeopleDirectory).then(
        (value) => ({ value, error: "" }),
        (error: unknown) => ({ value: null, error: (error as Error)?.name === "AbortError" ? "" : ((error as Error)?.message || String(error)) })),
    ]);
    if (left.signal.aborted) return;
    departments = readDepartments(list);
    skillOptions = readSkillOptions(list);
    directory = users.value;
    directoryError = users.error;
    loaded = true;
    renderRows();
    if (selected && departments.some((entry) => entry.id === selected)) { if (!keepEditor || drawer.hidden) openDrawer(selected); }
    else if (selected) closeDrawer();
  }

  // ── Events ──────────────────────────────────────────────────────────────────────────────────
  table.addEventListener("click", (event) => {
    const row = (event.target as Element | null)?.closest<HTMLElement>("tbody tr[data-id]");
    if (row && table.contains(row) && row.dataset.id) openDrawer(row.dataset.id);
  }, { signal: left.signal });

  // The search is local: the list is small and already read.
  const searchNow = () => {
    query = search.value.trim();
    clear.hidden = !query;
    renderRows();
  };
  search.addEventListener("input", searchNow, { signal: left.signal });
  search.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    search.value = "";
    searchNow();
    search.blur();
  }, { signal: left.signal });
  clear.addEventListener("click", () => {
    search.value = "";
    searchNow();
    search.focus();
  }, { signal: left.signal });

  // "+ Add department" reveals a small inline row (name + Add + Cancel).
  const closeAdd = () => { addName.value = ""; addError.textContent = ""; addForm.hidden = true; markClean(addForm); };
  addToggle.addEventListener("click", () => {
    if (!addForm.hidden) return closeAdd();
    addForm.hidden = false;
    addName.focus();
  }, { signal: left.signal });
  addCancel.addEventListener("click", closeAdd, { signal: left.signal });
  addForm.addEventListener("input", () => { addError.textContent = ""; markDirty(addForm); }, { signal: left.signal });
  addForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!addName.value.trim()) { addError.textContent = "Give the department a name."; addName.focus(); return; }
    addError.textContent = "";
    let created: Department;
    try {
      created = readChange(await api.post(LIST, { name: addName.value }, { signal: left.signal }));
    } catch (error) {
      if (left.signal.aborted) return;
      addError.textContent = (error as Error)?.message || "The department could not be added. Try again.";
      return;
    }
    closeAdd();
    search.value = "";
    query = "";
    clear.hidden = true;
    departments = [...departments.filter((entry) => entry.id !== created.id), created]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    renderRows();
    // Straight into the new department's editor: its people come next.
    openDrawer(created.id);
    status.textContent = `Added “${created.name}”. Choose its managers and members.`;
  }, { signal: left.signal });

  const visit = (options?: { keepEditor?: boolean }) => load(options).catch((error) => {
    if (left.signal.aborted || (error as Error)?.name === "AbortError") return;
    // A first read that failed says so instead of leaving "Loading…".
    if (!loaded) table.textContent = `Could not load departments: ${(error as Error)?.message || error}`;
    else status.textContent = `Could not refresh departments: ${(error as Error)?.message || error}`;
  });
  void visit();
  return {
    refresh: () => load(),
    shown: () => visit({ keepEditor: true }),
    unmount() {
      if (left.signal.aborted) return;
      left.abort();
      root.replaceChildren();
    },
  };
}

// The magnifier of the search box.
function searchIcon(): SVGSVGElement {
  return svg("svg", { class: "setsearch-icon", attrs: { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", stroke: "currentColor", "stroke-width": 1.5 }, aria: { hidden: true } },
    svg("circle", { attrs: { cx: 7, cy: 7, r: 4.5 } }), svg("path", { attrs: { d: "m10.5 10.5 3 3" } }));
}
