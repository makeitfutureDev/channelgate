// Admin → Users on the kit: who may use the bot, who is an admin, and each person's own settings,
// grants and write-only credentials. A port of the legacy Users view (loadUsers, loadUserResults,
// the table and the user drawer in public/app.js, with mountUserDashboardAccess from
// public/admin-access.js) onto the kit: ./users/table.ts, ./users/drawer.ts and
// ./users/auto-approval.ts, with the drawer's editors as shared views (secret-editor,
// custom-mcp-editor, email-account-editor, composio-inventory, dashboard-access, user-picker,
// token-field). Talks to src/web/routes/users.js, user-auto-approval.js and, for dashboard access,
// the /api/auth/* routes as they are.
//
// The table lists the server's search results (a debounced ?q= search; a slower, older answer is
// dropped); the drawer edits a person from the full directory. Every read and write goes through
// the kit's admin API client (X-CG-Request and the tab's release).
//
// The admin shell mounts it with mountAdmin(root, surface, host): what only the admin dashboard
// has comes from the shell's own modules (./users/model.ts AdminUsersHost) — its dialogs, the
// organization grants editor and tier navigation, its re-checked reveal and sign-in, the Composio
// mode, the personal skill owners, and the chat systems' names. The page hands the shell the
// directory it read, which the shell's own pickers use. Each visit calls shown(), which reads the
// directory and the table afresh but keeps an open editor as it is, unsaved input included (the
// legacy view read its data once per tab, so a half-edited person was still there on return).
//
// Secrets: the listing carries has*/last4 only; a stored Composio token is shown as a mask and is
// revealed only through the shell's re-check; every value box is a password field.
import { fragment, h, svg } from "../kit/dom.ts";
import type { Surface } from "../kit/page.ts";
import { patch } from "../kit/patch.ts";
import { markClean, markDirty } from "../kit/release.ts";
import { confirmDialog, type DialogOptions, infoDialog } from "../views/confirm-dialog.ts";
import { mountAutoApproval } from "./users/auto-approval.ts";
import { buildDrawer } from "./users/drawer.ts";
import { type AdminUsersHost, DEFAULT_COPY, type Directory, readDirectory } from "./users/model.ts";
import { renderTable } from "./users/table.ts";

export type { AdminUsersHost } from "./users/model.ts";

export interface MountedAdminUsers {
  refresh(): Promise<void>;
  // The page is shown again: the directory and the table read afresh; an open editor is kept.
  shown(): Promise<void>;
  unmount(): void;
}

// How long typing waits before the search asks the server.
const SEARCH_DELAY_MS = 220;

export function mountAdmin(root: Element, surface: Surface, host: AdminUsersHost = {}): MountedAdminUsers {
  const { api } = surface;
  const copy = { ...DEFAULT_COPY, ...host.copy };
  const confirm = (options: DialogOptions) => (host.confirm ? host.confirm(options) : confirmDialog(options));
  const info = (options: DialogOptions) => (host.info ? host.info(options) : infoDialog(options));
  const left = new AbortController();

  let users: Directory = {};
  let results: Directory = {};
  let query = "";
  let searchTurn = 0;
  let selected: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // ── The page's frame, built once ────────────────────────────────────────────────────────────
  const search = h("input", { attrs: { id: "users-search", type: "search", placeholder: "Search users…", autocomplete: "off" }, aria: { label: "Search users" } });
  const clear = h("button", { class: "setsearch-clear", attrs: { id: "users-search-clear", type: "button", title: "Clear search", hidden: true }, aria: { label: "Clear user search" } }, "×");
  const addToggle = h("button", { attrs: { id: "add-user-toggle", type: "button" } }, "+ Add user");
  const addId = h("input", { attrs: { id: "add-user-id", placeholder: copy.addUserPlaceholder } });
  const addCancel = h("button", { class: "ghost", attrs: { id: "add-user-cancel", type: "button" } }, "Cancel");
  const addForm = h("form", { class: "add-user", attrs: { id: "add-user", hidden: true } }, addId, " ", h("button", { attrs: { type: "submit" } }, "Add"), " ", addCancel);
  const table = h("div", { class: "utable", attrs: { id: "users" } }, "Loading…");
  const drawer = h("div", { class: "drawer", attrs: { id: "user-drawer", hidden: true } });
  const autoApproval = mountAutoApproval({ api, copy, onApplied: () => load() });
  root.replaceChildren(fragment(
    h("div", { class: "view-head dash-head" },
      h("div", null,
        h("h2", null, "Users"),
        h("p", { class: "hint" }, "Approve who may use the bot, mark ", h("strong", null, "admins"), ", and set each user's personal ",
          h("strong", null, "Composio"), " tokens (injected only into their own messages) and personal skill grants. Click a row to edit.")),
      h("div", { class: "dash-tools" },
        h("div", { class: "setsearch user-search" }, searchIcon(), search, clear),
        addToggle)),
    autoApproval.element,
    addForm,
    h("div", { class: "userlayout" }, table, drawer)));

  // ── The table and the drawer ────────────────────────────────────────────────────────────────
  function renderRows(): void {
    if (left.signal.aborted) return;
    patch(table, renderTable({ results, query, selected, personal: host.personalSkills?.() ?? [] }));
  }

  function closeDrawer(): void {
    selected = null;
    drawer.hidden = true;
    drawer.replaceChildren();
    for (const row of table.querySelectorAll("tbody tr")) row.classList.remove("sel");
  }

  function openDrawer(id: string): HTMLElement | null {
    const body = buildDrawer(id, {
      api, host, copy, confirm,
      users: () => users,
      close: closeDrawer,
      reload: async () => {
        await load();
        return selected === id && !drawer.hidden ? drawer.firstElementChild as HTMLElement | null : null;
      },
    });
    if (!body) return null;
    selected = id;
    drawer.replaceChildren(body);
    drawer.hidden = false;
    // Reflect the selected row without a full re-render.
    for (const row of table.querySelectorAll<HTMLElement>("tbody tr")) row.classList.toggle("sel", row.dataset.id === id);
    return body;
  }

  // The table's results for the current search; false when a newer search has taken over.
  async function loadResults(): Promise<boolean> {
    const asked = query;
    const turn = ++searchTurn;
    const found = asked ? readDirectory(await api.get(`/api/users?q=${encodeURIComponent(asked)}`, { signal: left.signal })) : users;
    if (turn !== searchTurn || asked !== query || left.signal.aborted) return false;
    results = found;
    renderRows();
    // A filtered-out selection is no longer represented by a row, so the drawer should not float
    // beside unrelated results. A visible selection keeps its unsaved drawer state.
    if (selected && !results[selected]) closeDrawer();
    return true;
  }

  // Read the policy (once) and the directory, then the results; reopen the drawer that was open
  // (a save just changed it) or, on a return visit (`keepEditor`), leave it as the person left it.
  async function load({ keepEditor = false } = {}): Promise<void> {
    await autoApproval.load();
    const listing = await api.get("/api/users", { signal: left.signal });
    if (left.signal.aborted) return;
    users = readDirectory(listing);
    host.usersChanged?.((listing as { users: Record<string, unknown> }).users);
    if (!await loadResults()) return;
    // If a drawer was open (a save just refreshed the data), reopen it on the same person.
    if (selected && results[selected]) { if (!keepEditor || drawer.hidden) openDrawer(selected); }
    else if (selected) closeDrawer();
  }

  // ── Events ──────────────────────────────────────────────────────────────────────────────────
  table.addEventListener("click", event => {
    const row = (event.target as Element | null)?.closest<HTMLElement>("tbody tr[data-id]");
    if (row && table.contains(row) && row.dataset.id) openDrawer(row.dataset.id);
  }, { signal: left.signal });

  // The search is the server's: typing waits a moment, and an older answer never replaces a newer.
  const searchNow = () => {
    clearTimeout(timer);
    query = search.value.trim();
    clear.hidden = !query;
    timer = setTimeout(() => { loadResults().catch(() => {}); }, SEARCH_DELAY_MS);
  };
  search.addEventListener("input", searchNow, { signal: left.signal });
  search.addEventListener("keydown", event => {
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

  // "+ Add user" reveals a small inline row (input + Add + Cancel).
  addToggle.addEventListener("click", () => {
    addForm.hidden = !addForm.hidden;
    if (!addForm.hidden) addId.focus();
  }, { signal: left.signal });
  addCancel.addEventListener("click", () => { addId.value = ""; addForm.hidden = true; markClean(addForm); }, { signal: left.signal });
  addForm.addEventListener("input", () => markDirty(addForm), { signal: left.signal });
  addForm.addEventListener("submit", async event => {
    event.preventDefault();
    const id = addId.value.trim();
    if (!id) return;
    try {
      await api.put(`/api/users/${encodeURIComponent(id)}`, { name: id });
    } catch (error) {
      await info({ title: "Couldn't add user", body: (error as Error)?.message || "The user could not be added. Try again." });
      return;
    }
    addId.value = "";
    addForm.hidden = true;
    markClean(addForm);
    search.value = "";
    query = "";
    clear.hidden = true;
    selected = id; // open the new person's drawer after the refresh
    await load();
  }, { signal: left.signal });

  const visit = (options?: { keepEditor?: boolean }) => load(options).catch(error => {
    if (left.signal.aborted || (error as Error)?.name === "AbortError") return;
    // A first read that failed says so instead of leaving "Loading…".
    if (!Object.keys(users).length) table.textContent = `Could not load users: ${(error as Error)?.message || error}`;
  });
  void visit();
  return {
    refresh: () => load(),
    shown: () => visit({ keepEditor: true }),
    unmount() {
      if (left.signal.aborted) return;
      left.abort();
      clearTimeout(timer);
      root.replaceChildren();
    },
  };
}

// The magnifier of the search box.
function searchIcon(): SVGSVGElement {
  return svg("svg", { class: "setsearch-icon", attrs: { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", stroke: "currentColor", "stroke-width": 1.5 }, aria: { hidden: true } },
    svg("circle", { attrs: { cx: 7, cy: 7, r: 4.5 } }), svg("path", { attrs: { d: "m10.5 10.5 3 3" } }));
}
