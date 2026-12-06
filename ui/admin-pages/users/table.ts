// Users → the table: one row per person of the search results, by name, with their role, how many
// of their skill grants load, their reminders and which personal tokens are set. A row opens the
// person's editor. A port of renderUsersTable in the legacy public/app.js.
import { type Child, h } from "../../kit/dom.ts";
import { type Directory, skillCounts, sortedIds, type UserRecord } from "./model.ts";

export interface TableState {
  results: Directory;
  query: string;
  selected: string | null;
  personal: readonly { slug: string; createdBy?: string }[];
}

const SKILLS_TITLE = "Skills enabled for this user (personal grants)";

function role(user: UserRecord): Child {
  if (user.isAdmin) return h("span", { class: "rolechip admin" }, "Admin");
  return user.approved ? h("span", { class: "rolechip appr" }, "Approved") : h("span", { class: "rolechip none" }, "No access");
}

function row(id: string, user: UserRecord, state: TableState): Child {
  // Count only grants that load: another person's personal skill is skipped at run time.
  const { loaded, foreign } = skillCounts(user.skills, state.personal, id);
  return h("tr", { class: [state.selected === id && "sel"], dataset: { key: id, id, action: "open" } },
    h("td", null, user.name || id),
    h("td", { class: "mono" }, id),
    h("td", null, role(user)),
    h("td", { class: "user-skills-count", attrs: { title: `${SKILLS_TITLE}${foreign ? ` — ${foreign} not loaded: another person's personal skill` : ""}` } },
      String(loaded),
      foreign ? [" ", h("span", { class: "pill", attrs: { title: "Another person's personal skill is granted here and is skipped at run time. Open the user to remove it." } }, "⚠")] : null),
    h("td", null, user.nudges ? "On" : "Off"),
    h("td", null, h("span", { class: "tokdots" }, h("em", { class: [user.hasComposioToken && "set"], attrs: { title: "Composio" } }, "C"))));
}

export function renderTable(state: TableState): Child {
  const ids = sortedIds(state.results);
  if (!ids.length) {
    const empty = state.query
      ? `No users match “${state.query}”.`
      : "No users yet — they're recorded when they first message the bot, or add one.";
    return h("table", null, h("tbody", null, h("tr", null, h("td", { class: "audit-empty" }, empty))));
  }
  return h("table", null,
    h("thead", null, h("tr", null,
      h("th", null, "Name"), h("th", null, "User ID"), h("th", null, "Role"),
      h("th", { attrs: { title: SKILLS_TITLE } }, "Skills"), h("th", null, "Reminders"), h("th", null, "Tokens"))),
    h("tbody", null, ids.map(id => row(id, state.results[id], state))));
}
