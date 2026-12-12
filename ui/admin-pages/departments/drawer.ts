// Departments → one department's editor (the drawer beside the table): its name, its managers and
// members chosen from the user directory, the people who have no standing right now, its skills
// (each catalog skill Off, Available or Always active) and the delete. Built afresh each time it
// opens, from the list the page last read, like the Users drawer.
//
// Four separate saves, each the server's own write: Rename sends the name, Save people both
// lists, Save skills both skill lists, Delete asks first. A save answers the department as stored
// now, and the page reopens the drawer on it.
import type { Api } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import { markClean, markDirty } from "../../kit/release.ts";
import type { DialogOptions } from "../../views/confirm-dialog.ts";
import { mountUserPicker } from "../../views/user-picker.ts";
import {
  changeSummary, DEPARTMENT_SKILL_LEVELS, type DepartmentSkillLevel, isLevel, LEVEL_HELP, LEVEL_LABEL, levelOf, levelsDirty, levelsFrom, listsFrom, skillMatches,
} from "../../views/department-skills.ts";
import {
  type Department, deleteDialog, type DepartmentSkillOption, eligibleId, type PeopleDirectory, peopleChange, pickerUsers, plural, readChange, samePeople,
  skillEditorRows, withoutStanding,
} from "./model.ts";

export interface DrawerContext {
  api: Api;
  confirm: (options: DialogOptions) => Promise<boolean>;
  accountLabel?: (platform: string) => string;
  // The user directory, or the reason it could not be read.
  directory: () => PeopleDirectory | null;
  directoryError: () => string;
  // The catalog skills a department can be given (the listing's `skillOptions`).
  skillOptions: () => readonly DepartmentSkillOption[];
  // Close the drawer.
  close: () => void;
  // The department as a save answered it: the page stores it and reopens the drawer; resolves to the new drawer.
  saved: (department: Department) => Promise<HTMLElement | null>;
  // The department was deleted.
  deleted: (department: Department) => void;
}

export const departmentPath = (id: string) => `/api/departments/${encodeURIComponent(id)}`;
const failure = (error: unknown) => `✗ ${(error as Error)?.message || String(error)}`;

// A plain list of people, for when the directory could not be read and no picker can be offered.
function readOnlyPeople(list: Department["managers"]) {
  return list.length
    ? h("div", { class: "user-picker-chips" }, list.map((person) => h("span", { class: "user-picker-chip", attrs: { title: person.id } }, h("span", null, person.name))))
    : h("p", { class: "hint" }, "Nobody.");
}

function skillsLine(label: string, skills: readonly string[]) {
  return h("p", { class: "dept-skills-line" }, h("strong", null, `${label}: `), skills.length ? skills.join(", ") : "none");
}

// The skills editor: a search over the catalog and, per skill, its level for this department. The
// chosen skills are listed first; the rest show while searching (or with "Show all skills").
function skillsEditor(department: Department, options: readonly DepartmentSkillOption[], onChange: () => void) {
  const rows = skillEditorRows(department, options);
  const original = levelsFrom(department.activeSkills, department.availableSkills);
  const levels: Record<string, DepartmentSkillLevel> = { ...original };
  const search = h("input", { class: "dept-skills-search", attrs: { type: "search", placeholder: "Search skills to add…", autocomplete: "off", maxlength: 120 }, aria: { label: "Search skills" } });
  const showAll = h("input", { class: "dept-skills-all", attrs: { type: "checkbox" } });
  const list = h("div", { class: "dept-skill-list", attrs: { id: "dept-skill-list", role: "list" } });
  const empty = h("p", { class: "hint dept-skills-empty" });
  const render = () => {
    const query = search.value;
    const shown = rows.filter((row) => skillMatches(row, query)
      && (levelOf(levels, row.key) !== "off" || levelOf(original, row.key) !== "off" || showAll.checked || query.trim() !== ""));
    list.replaceChildren(...shown.map((row) => {
      const level = levelOf(levels, row.key);
      const select = h("select", { class: "dept-skill-level", attrs: { title: LEVEL_HELP[level] }, aria: { label: `${row.name}: for the department` }, dataset: { skill: row.key.toLowerCase() } },
        DEPARTMENT_SKILL_LEVELS.filter((option) => !row.unavailable || option === "off" || option === level)
          .map((option) => h("option", { attrs: { value: option, selected: option === level } }, LEVEL_LABEL[option])));
      select.addEventListener("change", () => {
        const key = row.key.toLowerCase();
        if (!isLevel(select.value)) return;
        if (select.value === "off") delete levels[key]; else levels[key] = select.value;
        onChange();
        render();
      });
      return h("div", { class: ["dept-skill-row", `level-${level}`], attrs: { role: "listitem" }, dataset: { key: row.key.toLowerCase() } },
        h("div", { class: "dept-skill-text" },
          h("span", { class: "dept-skill-name" }, row.name, row.name.toLowerCase() !== row.key.toLowerCase() ? h("code", null, row.key) : null),
          row.unavailable ? h("span", { class: "hint" }, "No longer a skill a department can load: it can only be switched off.")
            : row.description ? h("span", { class: "hint dept-skill-desc", attrs: { title: row.description } }, row.description) : null),
        select);
    }));
    empty.textContent = shown.length ? "" : query.trim() ? "No skills match your search." : rows.length ? "The department gives no skill yet. Search above, or show all skills, to choose some." : "There are no catalog skills to choose yet.";
  };
  search.addEventListener("input", render);
  showAll.addEventListener("change", render);
  render();
  const element = h("div", { class: "dept-skills-editor" },
    h("div", { class: "dept-skills-tools" }, search, h("label", { class: "hint dept-skills-all-label" }, showAll, " Show all skills")),
    list, empty);
  return {
    element,
    dirty: () => levelsDirty(levels, original),
    summary: () => changeSummary(levels, original),
    lists: () => listsFrom(levels, rows.map((row) => row.key)),
  };
}

export function buildDrawer(department: Department, context: DrawerContext): HTMLElement {
  const { api } = context;
  const directory = context.directory();

  const name = h("input", { class: "ud-name dept-name", attrs: { type: "text", maxlength: 80, autocomplete: "off" }, aria: { label: "Department name" } });
  name.value = department.name;
  const rename = h("button", { class: "ghost dept-rename", attrs: { type: "button" } }, "Rename");
  const renameState = h("em", { class: "state dept-rename-state", attrs: { role: "status" } });

  const managersState = h("em", { class: "state" }, plural(department.managers.length, "manager"));
  const membersState = h("em", { class: "state" }, plural(department.members.length, "member"));
  const managersHost = h("div", { class: "user-picker dept-managers", attrs: { id: "dept-managers" } });
  const membersHost = h("div", { class: "user-picker dept-members", attrs: { id: "dept-members" } });
  const peopleState = h("span", { class: "saved dept-people-state", attrs: { role: "status" } });
  const savePeople = h("button", { class: "dept-save-people", attrs: { type: "button", disabled: !directory } }, "Save people");

  const lacking = withoutStanding(department);
  const standingNote = lacking.length
    ? h("p", { class: "dept-standing-note", attrs: { role: "note" } },
      `Not approved right now, so the department gives them nothing: ${lacking.map((person) => person.name).join(", ")}. `,
      "Approve them on the Users page, or remove them here.")
    : null;

  const skillsState = h("span", { class: "saved dept-skills-state", attrs: { role: "status" } });
  const saveSkills = h("button", { class: "dept-save-skills", attrs: { type: "button", disabled: true } }, "Save skills");
  const skills = skillsEditor(department, context.skillOptions(), () => {
    const dirty = skills.dirty();
    if (dirty) markDirty(saveSkills); else markClean(saveSkills);
    saveSkills.disabled = !dirty;
    skillsState.textContent = dirty ? `Unsaved: ${skills.summary()}` : "";
  });

  const remove = h("button", { class: "ghost dept-delete", attrs: { type: "button" } }, "Delete department");
  const deleteState = h("span", { class: "saved dept-delete-state", attrs: { role: "status" } });
  const close = h("button", { class: "ud-close ghost", attrs: { type: "button" }, aria: { label: "Close" } }, "×");

  const directoryNote = directory ? null
    : h("p", { class: "bad dept-directory-error", attrs: { role: "alert" } }, `The user directory could not be read, so people cannot be chosen now: ${context.directoryError() || "unknown error"}. Reload the page to try again.`);

  const body = h("div", { class: "drawer-body dept-drawer" },
    h("div", { class: "drawer-head" }, h("h3", { class: "dept-title" }, department.name), close),
    h("span", { class: "mono ud-id" }, department.id),
    h("div", { class: "ud-row" },
      h("label", { class: "fldlab", attrs: { for: "dept-name-input" } }, "Name"),
      h("div", { class: "dept-name-row" }, name, rename),
      renameState),
    directoryNote,
    h("div", { class: "ud-row" },
      h("label", { class: "fldlab" }, "Managers", managersState),
      directory ? managersHost : readOnlyPeople(department.managers),
      h("p", { class: "hint" }, "Managers are people of the department too. Someone chosen in both lists is saved as a manager.")),
    h("div", { class: "ud-row" },
      h("label", { class: "fldlab" }, "Members", membersState),
      directory ? membersHost : readOnlyPeople(department.members),
      h("p", { class: "hint" }, "Only approved users and admins can be added. A person may be in several departments.")),
    standingNote,
    h("div", { class: "drawer-foot dept-people-foot" }, savePeople, " ", peopleState),
    h("div", { class: "ud-row dept-skills" },
      h("label", { class: "fldlab" }, "Skills"),
      skillsLine("Always active", department.activeSkills),
      skillsLine("Available", department.availableSkills),
      h("p", { class: "hint" }, "Always active: on in every run its people start, in any conversation, and they cannot switch it off. Available: each of them can switch it on for themselves. Nobody else in a conversation gets them. The department's managers can choose these too, on their Activity page."),
      skills.element),
    h("div", { class: "drawer-foot dept-skills-foot" }, saveSkills, " ", skillsState),
    h("div", { class: "drawer-foot dept-danger" }, remove, " ", deleteState));
  name.id = "dept-name-input";

  // Each picker offers approved users and admins; someone already in the department is always shown
  // (and may stay) even after losing approval.
  let managers = { getValues: () => department.managers.map((person) => person.id) };
  let members = { getValues: () => department.members.map((person) => person.id) };
  if (directory) {
    const users = pickerUsers(directory, department, context.accountLabel);
    const includeUser = eligibleId(directory);
    const changedPeople = () => {
      const next = peopleChange(managers.getValues(), members.getValues());
      managersState.textContent = plural(next.managers.length, "manager");
      membersState.textContent = plural(next.members.length, "member");
      const same = samePeople(next.managers, department.managers.map((person) => person.id))
        && samePeople(next.members, department.members.map((person) => person.id));
      if (same) markClean(managersHost); else markDirty(managersHost);
      peopleState.textContent = same ? "" : "Unsaved changes";
    };
    managers = mountUserPicker(managersHost, {
      users, selected: department.managers.map((person) => person.id), includeUser, onChange: changedPeople,
      labels: { selected: "Managers", placeholder: "Add a manager: search by name or ID…", search: "Search people to add as managers", available: "People who can be added", empty: "No managers." },
    });
    members = mountUserPicker(membersHost, {
      users, selected: department.members.map((person) => person.id), includeUser, onChange: changedPeople,
      labels: { selected: "Members", placeholder: "Add a member: search by name or ID…", search: "Search people to add as members", available: "People who can be added", empty: "No members." },
    });
  }

  name.addEventListener("input", () => {
    if (name.value.trim() === department.name) markClean(name); else markDirty(name);
  });
  name.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); rename.click(); }
  });

  close.addEventListener("click", () => {
    markClean(name);
    markClean(managersHost);
    markClean(saveSkills);
    context.close();
  });

  saveSkills.addEventListener("click", async () => {
    skillsState.textContent = "saving…";
    saveSkills.disabled = true;
    try {
      const updated = readChange(await api.put(`${departmentPath(department.id)}/skills`, skills.lists()));
      markClean(saveSkills);
      const reopened = await context.saved(updated);
      const note = reopened?.querySelector<HTMLElement>(".dept-skills-state");
      if (note) note.textContent = "✓ saved";
    } catch (error) {
      skillsState.textContent = failure(error);
      saveSkills.disabled = false;
    }
  });

  rename.addEventListener("click", async () => {
    if (name.value.trim() === department.name) { renameState.textContent = "That is already its name."; return; }
    renameState.textContent = "saving…";
    rename.disabled = true;
    try {
      const updated = readChange(await api.patch(departmentPath(department.id), { name: name.value }));
      markClean(name);
      const reopened = await context.saved(updated);
      const note = reopened?.querySelector<HTMLElement>(".dept-rename-state");
      if (note) note.textContent = "✓ renamed";
    } catch (error) {
      renameState.textContent = failure(error);
      rename.disabled = false;
    }
  });

  savePeople.addEventListener("click", async () => {
    peopleState.textContent = "saving…";
    savePeople.disabled = true;
    try {
      const updated = readChange(await api.put(`${departmentPath(department.id)}/people`, peopleChange(managers.getValues(), members.getValues())));
      markClean(managersHost);
      const reopened = await context.saved(updated);
      const note = reopened?.querySelector<HTMLElement>(".dept-people-state");
      if (note) note.textContent = "✓ saved";
    } catch (error) {
      peopleState.textContent = failure(error);
      savePeople.disabled = false;
    }
  });

  remove.addEventListener("click", async () => {
    if (!await context.confirm(deleteDialog(department))) return;
    remove.disabled = true;
    try {
      await api.del(departmentPath(department.id));
      markClean(name);
      markClean(managersHost);
      markClean(saveSkills);
      context.deleted(department);
    } catch (error) {
      remove.disabled = false;
      deleteState.textContent = failure(error);
    }
  });

  return body;
}
