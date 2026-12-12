// Settings → Skills: the person's own skills, which load into every run they start, in any
// conversation; nobody else's runs use them. The picker is the shared one (../skill-picker.ts):
// a conversation's skills are picked with the same list in Channel settings. Skills the person's
// departments give them are in the same list, badged with the department (always active ones
// locked on). A person who manages a department also gets one view per department they manage,
// where they choose its skills (./department-skills.ts).
import { loadSkills, PERSONAL_SKILLS, type SkillPickerHost, skillPickerActions, skillPickerView } from "../skill-picker.ts";
import {
  type DepartmentSkillsHost, departmentSkillsActions, departmentSkillsView, departmentSwitch, loadManagedDepartments, YOUR_SKILLS,
} from "./department-skills.ts";
import { card, type Section, type SectionAction, type SettingsPage } from "./parts.ts";

const hostOf = (page: SettingsPage): SkillPickerHost => ({
  api: page.api,
  get: () => page.state().skills,
  set: fields => page.set(state => ({ skills: { ...state.skills, ...fields } })),
  ended: () => page.state().ended,
});

const departmentHostOf = (page: SettingsPage): DepartmentSkillsHost => ({
  api: page.api,
  get: () => page.state().departments,
  set: fields => page.set(state => ({ departments: { ...state.departments, ...fields } })),
  ended: () => page.state().ended,
});

export const skills: Section = {
  enter: page => Promise.all([
    page.state().departments.shown === YOUR_SKILLS ? loadSkills(hostOf(page), PERSONAL_SKILLS) : undefined,
    loadManagedDepartments(departmentHostOf(page)),
  ]),
  view({ state, locked }) {
    const departments = state.departments;
    const choosing = departments.shown !== YOUR_SKILLS && Boolean(departments.managed?.some(entry => entry.id === departments.shown));
    // The picker says what a pick here does; the card only says where a conversation's are.
    return [
      card("Your skills", "The skills that are yours alone, and the ones your departments give you. A conversation’s own skills are picked in Channel settings."),
      departmentSwitch(departments, locked || departments.saving),
      ...(choosing ? departmentSkillsView(departments) : skillPickerView(state.skills)),
    ];
  },
  actions: {
    ...Object.fromEntries(Object.entries(skillPickerActions).map(([name, handler]): [string, SectionAction] => [name, (page, action) => handler(hostOf(page), action)])),
    ...Object.fromEntries(Object.entries(departmentSkillsActions).map(([name, handler]): [string, SectionAction] => [name, async (page, action) => {
      await handler(departmentHostOf(page), action);
      // Back on the person's own skills: read them again (a department change may have given some).
      if (name === "dept-skills-show" && page.state().departments.shown === YOUR_SKILLS) await loadSkills(hostOf(page), PERSONAL_SKILLS);
    }])),
  },
};
