// Settings → Skills: the person's own skills, which load into every run they start, in any
// conversation; nobody else's runs use them. The picker is the shared one (../skill-picker.ts):
// a conversation's skills are picked with the same list on the Channels page.
import { loadSkills, PERSONAL_SKILLS, type SkillPickerHost, skillPickerActions, skillPickerView } from "../skill-picker.ts";
import { card, type Section, type SectionAction, type SettingsPage } from "./parts.ts";

const hostOf = (page: SettingsPage): SkillPickerHost => ({
  api: page.api,
  get: () => page.state().skills,
  set: fields => page.set(state => ({ skills: { ...state.skills, ...fields } })),
  ended: () => page.state().ended,
});

export const skills: Section = {
  enter: page => loadSkills(hostOf(page), PERSONAL_SKILLS),
  view({ state }) {
    // The picker says what a pick here does; the card only says where a conversation's are.
    return [card("Your skills", "The skills that are yours alone. A conversation’s own skills are picked on the Channels page."), ...skillPickerView(state.skills)];
  },
  actions: Object.fromEntries(Object.entries(skillPickerActions).map(([name, handler]): [string, SectionAction] => [name, (page, action) => handler(hostOf(page), action)])),
};
