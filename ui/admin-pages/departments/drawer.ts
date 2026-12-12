// Departments → one department's editor (the drawer beside the table): its name, its managers and
// members chosen from the user directory, the people who have no standing right now, its skills
// (read-only for now) and the delete. Built afresh each time it opens, from the list the page last
// read, like the Users drawer.
//
// Three separate saves, each the server's own write: Rename sends the name, Save people both
// lists, Delete asks first. A save answers the department as stored now, and the page reopens the
// drawer on it.
import type { Api } from "../../kit/api.ts";
import { h } from "../../kit/dom.ts";
import { markClean, markDirty } from "../../kit/release.ts";
import type { DialogOptions } from "../../views/confirm-dialog.ts";
import { mountUserPicker } from "../../views/user-picker.ts";
import {
  type Department, deleteDialog, eligibleId, type PeopleDirectory, peopleChange, pickerUsers, plural, readChange, samePeople, withoutStanding,
} from "./model.ts";

export interface DrawerContext {
  api: Api;
  confirm: (options: DialogOptions) => Promise<boolean>;
  accountLabel?: (platform: string) => string;
  // The user directory, or the reason it could not be read.
  directory: () => PeopleDirectory | null;
  directoryError: () => string;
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
      h("p", { class: "hint" }, "Shown here for reference: department skills cannot be chosen yet.")),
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
    context.close();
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
      context.deleted(department);
    } catch (error) {
      remove.disabled = false;
      deleteState.textContent = failure(error);
    }
  });

  return body;
}
