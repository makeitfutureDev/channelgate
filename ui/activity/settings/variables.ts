// Variables: environment variables only the person's runs receive, in every conversation
// (Settings → Variables), or the ones every run in one conversation receives (Channels →
// Variables; the same section with that conversation's list and words). Values are write-only:
// the list shows the last four characters at most, the value field is never filled in and is
// emptied as soon as its form is sent, whatever the answer.
import type { UserVariable } from "../../contracts/settings.ts";
import { h } from "../../kit/dom.ts";
import { button, card, checked, drafted, empty, field, form, input, row, type Section, value, when } from "./parts.ts";

function kindOf(variable: UserVariable): string {
  if (variable.exposure !== "hidden") return "Readable";
  const hosts = Array.isArray(variable.hosts) ? variable.hosts : [];
  return `Hidden · ${hosts.length ? hosts.join(", ") : "servers approved by an admin"}`;
}

// Who set a conversation's variable: the person's name, else the stored id or label. A person's own
// variables carry no setter (they are theirs), so nothing is shown there.
function setter(variable: UserVariable): string {
  return String(variable.setByName || "").trim() || String(variable.setBy || "").trim();
}

export interface VariableWords { title: string; copy: string }
const YOURS: VariableWords = {
  title: "Your variables",
  copy: "Environment variables only your runs receive, in every conversation. Values are write-only: nobody can read them back here.",
};

export const variablesSection = (words: VariableWords): Section => ({
  view({ data, state, locked }) {
    const items = Array.isArray(data.variables) ? data.variables : [];
    const list = card(words.title, words.copy,
      items.map(variable => {
        const set = when(variable.setAt), by = setter(variable);
        return row(variable.name, `${kindOf(variable)}${variable.last4 ? ` · ••${variable.last4}` : ""}${by ? ` · set by ${by}` : ""}${set ? ` · ${set}` : ""}`,
          [button("Replace", "variable-edit", { data: { name: variable.name }, disabled: locked }),
            button("Remove", "variable-remove", { kind: "danger", data: { name: variable.name }, disabled: locked })], `variable:${variable.name}`);
      }),
      items.length ? null : empty("No variables yet."));
    const current = state.editing?.kind === "variable" ? items.find(variable => variable.name === state.editing!.name) ?? null : null;
    const id = current ? "variable-replace" : "variable-add";
    const add = card(current ? `Replace ${current.name}` : "Add a variable",
      current ? "The new value keeps the same type and allowed servers; the old one stops working now." : "Hidden values reach the container only as a placeholder the gateway swaps in on approved servers. Mark it readable only for a password or connection string used outside HTTPS.",
      form(id, current?.name ?? "", [
        current ? null : field("Name", input("name", { value: drafted(state, id, "name", ""), max: 64, placeholder: "MY_API_KEY", disabled: locked }), "Uppercase letters, digits and underscores."),
        field("Value", input("value", { multiline: true, max: 16384, secret: true, disabled: locked })),
        current ? null : h("label", { class: "settings-check" },
          h("input", { attrs: { type: "checkbox", name: "readable", disabled: locked } }),
          h("span", null, "Readable (the raw value is placed in the environment)")),
      ], current ? "Replace value" : "Add variable", "variable-save", { locked, state, cancel: current ? "cancel-edit" : undefined }));
    return [list, add];
  },
  actions: {
    "variable-edit": (page, action) => page.set({ editing: { kind: "variable", name: action.data.name ?? "" }, formError: null, draft: null }),
    "variable-remove": (page, action) => {
      const name = action.data.name ?? "";
      if (!page.confirm(`Remove ${name}?`)) return undefined;
      return page.send({ action: "variable.remove", name });
    },
    "variable-save": (page, action) => {
      const editing = page.state().editing;
      const replacing = editing?.kind === "variable" ? editing.name : "";
      return page.send({ action: "variable.save", name: replacing || value(action, "name"), value: value(action, "value"),
        ...(replacing ? {} : { readable: checked(action, "readable") }) }, action);
    },
  },
});

export const variables: Section = variablesSection(YOURS);
