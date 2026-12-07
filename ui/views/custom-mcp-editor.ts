// One custom MCP connection editor (a remote MCP server by URL with its authentication): the
// release's port of the shell's public/admin-custom-mcps.js, shared by every scope that keeps
// such servers (a person's own here; a conversation's is the same editor on another endpoint).
//
// Authentication presets and named header and query values are write-only. Editing loads only the
// field names; a blank value keeps the saved one and a removed row removes it. Every credential
// box is a password field, cleared after each save attempt and when another server is chosen.
//
// `endpoint(name)` builds the per-server path; PUT (save) and DELETE hang off it and answer with
// the scope's full masked list, which the editor paints from.
import type { Api } from "../kit/api.ts";
import { type Child, h } from "../kit/dom.ts";
import { confirmDialog } from "./confirm-dialog.ts";

type Group = "headers" | "queryParams";
const GROUPS: readonly Group[] = ["headers", "queryParams"];

// One stored server as a listing names it: never a credential's value.
export interface CustomMcpServer {
  name: string;
  serverName: string;
  url: string;
  authType: string;
  tokenLast4: string;
  headers: { name: string; valueLast4: string }[];
  queryParams: { name: string; valueLast4: string }[];
  setBy: string;
  setAt?: string | number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const pairs = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord)
  .filter(entry => typeof entry.name === "string").map(entry => ({ name: entry.name as string, valueLast4: text(entry.valueLast4) }));

// A list of servers (a listing's `customMcps`, or a mutation answer's `servers`).
export function readCustomMcps(value: unknown): CustomMcpServer[] {
  return (Array.isArray(value) ? value : []).filter(isRecord).filter(entry => typeof entry.name === "string" && entry.name).map(entry => ({
    name: entry.name as string,
    serverName: text(entry.serverName) || (entry.name as string),
    url: text(entry.url),
    authType: text(entry.authType) || "bearer",
    tokenLast4: text(entry.tokenLast4),
    headers: pairs(entry.headers),
    queryParams: pairs(entry.queryParams),
    setBy: text(entry.setBy),
    ...(typeof entry.setAt === "string" || typeof entry.setAt === "number" ? { setAt: entry.setAt } : {}),
  }));
}

export interface CustomMcpEditorOptions {
  api: Api;
  endpoint: (name: string) => string;
  servers?: readonly CustomMcpServer[];
  emptyText?: string;
  removeBody?: string;
  savedText?: (serverName: string) => string;
  // A person's name for an id ("" when unknown).
  userName?: (id: string) => string;
  // Told the count line after every change ("2 set", "none").
  onCount?: (text: string) => void;
}

export interface MountedCustomMcpEditor {
  setServers(next: readonly CustomMcpServer[]): void;
}

const authLabel = (authType: string) => authType === "custom" ? "Custom headers and query parameters" : authType === "composio" ? "Composio consumer key" : "Bearer token";

// Who set a server, for its tooltip: a known person by name, else the stored label.
function setter(setBy: string, userName: (id: string) => string): string {
  const who = String(setBy || "");
  const id = /^<@([A-Z0-9]+)>$/.exec(who)?.[1] || (/^[UW][A-Z0-9]+$/.test(who) ? who : "");
  return who ? `Set by ${id ? (userName(id) || id) : who}` : "";
}

export function mountCustomMcpEditor(root: Element, options: CustomMcpEditorOptions): MountedCustomMcpEditor {
  const { api, endpoint } = options;
  const emptyText = options.emptyText ?? "No custom MCP servers.";
  const removeBody = options.removeBody ?? "Runs stop receiving this server. The token can't be recovered — you would have to issue a new one.";
  const savedText = options.savedText ?? ((serverName: string) => `Saved. Its tools reach the next run as mcp__${serverName}__…`);
  const userName = options.userName ?? (() => "");
  let current: CustomMcpServer[] = [...(options.servers ?? [])];

  const list = h("div", { class: "cmcp-list" });
  const nameInput = h("input", { class: "cmcp-name", attrs: { type: "text", autocomplete: "off", spellcheck: "false", placeholder: "name — e.g. linear", maxlength: 32 }, aria: { label: "Server name" } });
  const urlInput = h("input", { class: "cmcp-url", attrs: { type: "url", autocomplete: "off", spellcheck: "false", placeholder: "https://mcp.example.com/mcp" }, aria: { label: "Server URL" } });
  const authInput = h("select", { class: "cmcp-auth", aria: { label: "Authentication type" } },
    h("option", { attrs: { value: "bearer" } }, "Bearer token"),
    h("option", { attrs: { value: "composio" } }, "Composio consumer key"),
    h("option", { attrs: { value: "custom" } }, "Custom headers and query parameters"));
  const tokenInput = h("input", { class: "cmcp-token", attrs: { type: "password", placeholder: "Bearer token — stored, never shown again", autocomplete: "new-password" }, aria: { label: "Token or consumer key" } });
  const saveButton = h("button", { class: "ghost cmcp-save", attrs: { type: "button" } }, "Save server");
  const containers: Record<Group, HTMLElement> = { headers: h("div", { class: "cmcp-headers" }), queryParams: h("div", { class: "cmcp-queryParams" }) };
  const addButtons: Record<Group, HTMLElement> = {
    headers: h("button", { class: "ghost cmcp-add-headers", attrs: { type: "button" } }, "Add header"),
    queryParams: h("button", { class: "ghost cmcp-add-queryParams", attrs: { type: "button" } }, "Add query parameter"),
  };
  const hint = h("em", { class: "state cmcp-hint" });
  const form = h("div", { class: "secret-add cmcp-add" }, nameInput, urlInput, authInput, tokenInput, saveButton);
  root.replaceChildren(
    list,
    form,
    h("div", { class: "cmcp-extra" },
      h("p", { class: "state" }, "Values are stored write-only. On edit, blank values keep the saved value; Remove deletes that entry. Put query parameters here, not in the server URL."),
      containers.headers, addButtons.headers, containers.queryParams, addButtons.queryParams),
    hint);

  const rows: Record<Group, { name: HTMLInputElement; value: HTMLInputElement }[]> = { headers: [], queryParams: [] };
  let selectedName = "";
  const clearValues = () => { tokenInput.value = ""; for (const group of GROUPS) for (const row of rows[group]) row.value.value = ""; };
  const drawRows = (group: Group) => {
    containers[group].replaceChildren(...rows[group].map(row => {
      const remove = h("button", { attrs: { type: "button" } }, "Remove");
      remove.addEventListener("click", () => { row.value.value = ""; rows[group] = rows[group].filter(item => item !== row); drawRows(group); });
      return h("div", { class: "cmcp-pair" }, row.name, row.value, remove);
    }));
  };
  const addRow = (group: Group, name = "") => {
    const placeholder = group === "headers" ? "Header name" : "Query parameter name";
    const key = h("input", { attrs: { type: "text", autocomplete: "off", placeholder }, aria: { label: placeholder } });
    key.value = name;
    const value = h("input", { attrs: { type: "password", autocomplete: "new-password", placeholder: name ? "Blank keeps saved value" : "Value — stored write-only" }, aria: { label: `${placeholder} value` } });
    rows[group].push({ name: key, value });
    drawRows(group);
  };
  const loadRows = (entry?: CustomMcpServer) => {
    clearValues();
    selectedName = entry?.name || "";
    for (const group of GROUPS) { rows[group] = []; for (const item of entry?.[group] || []) addRow(group, item.name); drawRows(group); }
  };
  for (const group of GROUPS) addButtons[group].addEventListener("click", () => addRow(group));
  const tokenPlaceholder = () => {
    tokenInput.hidden = authInput.value === "custom";
    tokenInput.placeholder = current.some(entry => entry.name === nameInput.value.trim().toLowerCase())
      ? "leave blank to keep the current token"
      : `${authLabel(authInput.value)} — stored, never shown again`;
  };

  function edit(entry: CustomMcpServer): void {
    nameInput.value = entry.name;
    urlInput.value = entry.url;
    authInput.value = entry.authType || "bearer";
    loadRows(entry);
    tokenInput.hidden = authInput.value === "custom";
    tokenInput.placeholder = "leave blank to keep the current token";
    hint.textContent = `Editing ${entry.serverName}.`;
    urlInput.focus();
  }

  async function remove(entry: CustomMcpServer, button: HTMLButtonElement): Promise<void> {
    const ok = await confirmDialog({ title: `Remove ${entry.serverName}?`, body: removeBody, confirmLabel: "Remove", danger: true });
    if (!ok) return;
    button.disabled = true;
    try {
      const result = await api.del<{ servers?: unknown }>(endpoint(entry.name));
      current = readCustomMcps(result?.servers);
      hint.textContent = `Removed ${entry.serverName}.`;
      render();
    } catch (error) {
      button.disabled = false;
      hint.textContent = (error as Error)?.message || "Couldn't remove that server.";
    }
  }

  function row(entry: CustomMcpServer): HTMLElement {
    const credentials = [
      ...(entry.authType === "custom" ? [] : [`••••${entry.tokenLast4 || ""}`]),
      ...GROUPS.flatMap(group => entry[group].map(item => `${group === "headers" ? "Header" : "Query"} ${item.name}: ••••${item.valueLast4 || ""}`)),
    ].join(" · ");
    const editButton = h("button", { class: "ghost cmcp-edit", attrs: { type: "button", title: "Change the URL, authentication, headers or query parameters" } }, "Edit");
    editButton.addEventListener("click", () => edit(entry));
    const removeButton = h("button", { class: "ghost cmcp-remove", attrs: { type: "button" } }, "Remove");
    removeButton.addEventListener("click", () => void remove(entry, removeButton));
    const cell = (content: Child, props: { class?: string; title?: string } = {}) => h("td", { class: props.class ?? "", attrs: { title: props.title || null } }, content);
    // Who set it rides in the Updated cell's tooltip: the card is narrow, and the URL needs the room.
    return h("tr", null,
      cell(h("code", null, entry.serverName), { title: `Stored as "${entry.name}"` }),
      cell(entry.url, { class: "cmcp-url-cell", title: entry.url }),
      cell(authLabel(entry.authType), { class: "state" }),
      cell(credentials, { class: "state", title: `${authLabel(entry.authType)} (write-only)` }),
      cell(entry.setAt ? new Date(entry.setAt).toISOString().slice(0, 10) : "—", { class: "state", title: setter(entry.setBy, userName) }),
      h("td", { class: "vars-actions" }, editButton, removeButton));
  }

  function render(): void {
    options.onCount?.(current.length ? `${current.length} set` : "none");
    list.replaceChildren(current.length === 0
      ? h("em", { class: "state" }, emptyText)
      : h("div", { class: "utable vars-table-wrap" }, h("table", { class: "vars-table" },
        h("thead", null, h("tr", null, ["Server", "URL", "Authentication", "Credentials", "Updated", ""].map(label => h("th", null, label)))),
        h("tbody", null, current.map(row)))));
  }
  render();

  // Server names are lowercase-with-dashes everywhere they are shown; fold as typed.
  nameInput.addEventListener("input", () => {
    const folded = nameInput.value.toLowerCase();
    if (folded !== nameInput.value) nameInput.value = folded;
    const existing = current.find(entry => entry.name === folded.trim());
    if (folded.trim() !== selectedName) loadRows(existing);
    if (existing) authInput.value = existing.authType || "bearer";
    tokenPlaceholder();
  });
  authInput.addEventListener("change", tokenPlaceholder);

  saveButton.addEventListener("click", async () => {
    const name = nameInput.value.trim().toLowerCase();
    const url = urlInput.value.trim();
    const token = tokenInput.value.trim();
    const existing = current.some(entry => entry.name === name);
    if (!name || !url || (!existing && !token && authInput.value !== "custom")) {
      hint.textContent = !name || !url ? "A name and a URL are required." : "A token is required for this authentication type.";
      clearValues();
      return;
    }
    saveButton.disabled = true;
    hint.textContent = "checking and saving…";
    try {
      const body = {
        url, authType: authInput.value, ...(token ? { token } : {}),
        ...Object.fromEntries(GROUPS.map(group => [group, rows[group].map(item => ({ name: item.name.value.trim(), ...(item.value.value ? { value: item.value.value } : {}) }))])),
      };
      const result = await api.put<{ servers?: unknown }>(endpoint(name), body);
      current = readCustomMcps(result?.servers);
      const saved = current.find(entry => entry.name === name);
      loadRows();
      nameInput.value = "";
      urlInput.value = "";
      tokenInput.value = "";
      authInput.value = "bearer";
      tokenPlaceholder();
      hint.textContent = savedText(saved?.serverName || name);
      render();
    } catch (error) {
      tokenInput.value = "";
      hint.textContent = (error as Error)?.message || "Couldn't save that server.";
    } finally {
      clearValues();
      saveButton.disabled = false;
    }
  });

  return { setServers(next) { current = [...next]; render(); } };
}
