// A compact multi-select over a local user directory: the release's port of the shell's
// public/admin-user-picker.js (chips for the chosen people, a search box that is a combobox, a
// bounded result list). Search is view state only; adding or removing someone calls onChange.
//
// The container needs an id: the result list is named after it for aria-controls and
// aria-activedescendant. Built once with the kit's h() and kept; nothing is re-rendered from HTML.
import { h } from "../kit/dom.ts";

export interface PickerUser { name?: string }

export interface UserPickerLabels {
  selected: string;
  placeholder: string;
  search: string;
  available: string;
  empty: string;
}

export interface UserPickerOptions {
  users?: Readonly<Record<string, PickerUser>>;
  selected?: readonly string[];
  onChange?: () => void;
  // Which directory entries are offered (the chosen ones always are).
  includeUser?: (id: string, user: PickerUser) => boolean;
  labels?: Partial<UserPickerLabels>;
}

export interface MountedUserPicker {
  getValues(): string[];
}

const DEFAULT_LABELS: UserPickerLabels = {
  selected: "Selected users", placeholder: "Search users by name or ID…",
  search: "Search users", available: "Available users", empty: "No users selected.",
};

// The most results shown at once; typing narrows the rest.
export const PICKER_LIMIT = 30;

export function mountUserPicker(container: HTMLElement, options: UserPickerOptions = {}): MountedUserPicker {
  const users = options.users ?? {};
  const selected = options.selected ?? [];
  const onChange = options.onChange ?? (() => {});
  const includeUser = options.includeUser ?? (() => true);
  const copy: UserPickerLabels = { ...DEFAULT_LABELS, ...options.labels };
  const chosen = new Set(selected);
  const offered = [...new Set([...Object.keys(users).filter(id => includeUser(id, users[id])), ...selected])]
    .map(id => ({ id, name: users[id]?.name || id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  let matches: { id: string; name: string }[] = [];
  let active = -1;

  const listId = `${container.id}-results`;
  const chips = h("div", { class: "user-picker-chips", aria: { label: copy.selected } });
  const input = h("input", {
    class: "user-picker-search checks-filter",
    attrs: { type: "search", placeholder: copy.placeholder, autocomplete: "off", role: "combobox" },
    aria: { label: copy.search, autocomplete: "list", expanded: false, controls: listId },
  });
  const list = h("div", { class: "user-picker-results", attrs: { id: listId, role: "listbox", hidden: true }, aria: { label: copy.available } });
  const status = h("p", { class: "user-picker-status", attrs: { role: "status" } });
  container.replaceChildren(chips, input, list, status);

  function close(): void {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    active = -1;
    status.textContent = chosen.size ? `${chosen.size} selected` : copy.empty;
  }
  function highlight(): void {
    const rows = [...list.children] as HTMLElement[];
    rows.forEach((row, index) => {
      row.classList.toggle("active", index === active);
      row.setAttribute("aria-selected", String(index === active));
    });
    if (active >= 0 && rows[active]) {
      input.setAttribute("aria-activedescendant", rows[active].id);
      rows[active].scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  }
  function renderChips(): void {
    chips.replaceChildren(...[...chosen].map(id => {
      const name = offered.find(user => user.id === id)?.name || id;
      const remove = h("button", { attrs: { type: "button" }, aria: { label: `Remove ${name}` } }, "×");
      remove.addEventListener("click", () => {
        chosen.delete(id);
        renderChips();
        input.focus();
        renderResults();
        onChange();
      });
      return h("span", { class: "user-picker-chip", attrs: { title: id } }, h("span", null, name), remove);
    }));
    chips.hidden = !chosen.size;
  }
  function add(user: { id: string } | undefined): void {
    if (!user || chosen.has(user.id)) return;
    chosen.add(user.id);
    input.value = "";
    renderChips();
    input.focus();
    renderResults();
    onChange();
  }
  function renderResults(): void {
    const query = input.value.trim().toLocaleLowerCase();
    const filtered = offered.filter(user => !chosen.has(user.id) && `${user.name} ${user.id}`.toLocaleLowerCase().includes(query));
    matches = filtered.slice(0, PICKER_LIMIT);
    active = -1;
    list.replaceChildren(...matches.map((user, index) => {
      const row = h("div", { class: "user-picker-option", attrs: { id: `${listId}-${index}`, role: "option" } },
        h("strong", null, user.name), h("small", null, user.id));
      // Keep keyboard focus on the combobox while a pointer chooses an option.
      row.addEventListener("pointerdown", event => event.preventDefault());
      row.addEventListener("click", () => add(user));
      return row;
    }));
    list.hidden = !matches.length;
    input.setAttribute("aria-expanded", String(!list.hidden));
    status.textContent = !filtered.length
      ? (query ? "No matching users." : "No more users to add.")
      : `${chosen.size} selected · ${filtered.length > matches.length ? `Showing ${matches.length} of ${filtered.length} — type to narrow results` : `${filtered.length} available`}`;
    highlight();
  }

  input.addEventListener("focus", renderResults);
  input.addEventListener("input", renderResults);
  input.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (list.hidden) renderResults();
      if (matches.length) {
        active = event.key === "ArrowDown" ? (active + 1) % matches.length : (active <= 0 ? matches.length - 1 : active - 1);
        highlight();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!list.hidden) add(matches[active >= 0 ? active : 0]);
    }
  });
  container.addEventListener("focusout", event => {
    if (!container.contains(event.relatedTarget as Node | null)) close();
  });
  renderChips();
  close();
  return { getValues: () => [...chosen] };
}
