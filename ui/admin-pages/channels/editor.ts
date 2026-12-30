// Admin → Conversations, the parts every conversation editor shares: what the admin shell hands the
// editors (ConversationEditorsHost), the save bar, the checklists, the Cloud MCP box, the skill
// template select and the budget line. Ported from public/app.js (checkboxList, wireChecksTools,
// the MCP box helpers, buildSavebar/wireSavebar, fillSkillTemplateSelect, showBudgetStatus).
//
// What stays the shell's own, and why: the engine license controls (the harness → license picker,
// the approved-harness lock and the per-conversation licenses manager, public/admin-licenses.js,
// shared with Settings → Engine licenses), the model and effort lists they drive (the engine
// manifest of the settings load, kept on the settings layer's answers by the shell's
// admin-ui-conversation-runtime), the folder picker dialog, the re-checked reveal of a stored
// token, the Settings navigation and the people directory. A release module never imports the
// shell, so the shell hands them in; without a host each degrades to its plain control. What a
// conversation's controls offer is the settings layer's answer (layerViews, layerOptions): the
// editor greys and withdraws by it, and keeps its own rules against a gateway that sends none.
import type { Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { markClean, markDirty } from "../../kit/release.ts";
import { confirmDialog, type DialogOptions } from "../../views/confirm-dialog.ts";
import {
  budgetText, type Budget, captureGrantMcpSelection, type CheckItem, type McpEntry, type McpList, mcpKeyFor, mcpEntryId, type PersonalSkill,
  type SkillTemplate,
} from "./detail-model.ts";
import type { ChannelRow, DmTemplates } from "./model.ts";

// ── What the shell hands the editors ───────────────────────────────────────────────────────────
// The harness → license picker on a `<select>` (public/admin-licenses.js mountLicensePicker): its
// value is the engine id ("" the gateway default), its pool the licenses tried after it. `limit`
// withdraws what the settings layer did not list: `harness:<id>` per harness it offers, then the
// licenses of its license steps (null lifts it); a picker without it offers what it finds itself.
export interface LicensePicker { readonly value: string; readonly pool?: string; repaint(): void; limit?(values: string[] | null): void }
export interface LicensePickerOptions {
  harnessSelect: HTMLSelectElement;
  engine: string;
  pool: string;
  allowPool: boolean;
  // The conversation the picker is for (a license limited to one conversation is offered only there).
  channelIds: string[];
  // The legacy channel Codex account switch ("gateway" or "channel").
  codexAuthSource?: string;
  // The approved-harness lock as the card shows it, saved or not (null: everything).
  policy?: () => string[] | null;
  defaultAllowed?: () => boolean;
  onChange: () => void;
}
// The model and effort controls of one editor, on the license the picker shows.
export interface RuntimeControls {
  // The license changed: repaint the lists and ask the settings layer again.
  engineChanged(): void;
  // The model changed: repaint the efforts and ask again.
  modelChanged(): void;
}
export interface RuntimeControlsOptions {
  // The conversation whose choices the settings layer answers for ("" for a template).
  channelId: string;
  engine: LicensePicker;
  modelSelect: HTMLSelectElement;
  effortSelect: HTMLSelectElement;
  effortLabel: HTMLElement;
  model: string;
  effort: string;
}

export interface EditorCopy {
  // The Network switch's note.
  networkNote: string;
  // What each "Who can manage this channel" option allows.
  manageHelp: Readonly<Record<string, string>>;
  // The Environment tokens card's description (after "…separate from every other channel's.").
  environmentNote: string;
  // The Instructions tab: the hint after "This channel's own standing instructions — …", and the
  // editor's placeholder.
  instructionsHint: string;
  instructionsPlaceholder: string;
}

export const DEFAULT_EDITOR_COPY: EditorCopy = {
  networkNote: "tells the engine whether this channel is meant to use the network; the container itself stays on the bridge network until the egress proxy ships — editable by admins and channel managers in the conversation's Access settings",
  manageHelp: {
    admins: "Only gateway admins can edit the conversation's Access page. Other authorized users can edit the ordinary Settings tabs. (Default.)",
    custom: "Only named channel managers and organization admins can edit the conversation's Access settings. Edit the named manager list in the conversation's Access settings.",
    members: "Any approved channel member can edit the conversation's Access settings: Read-only/Worker/Admin mode, Auto, Clean, network, access policy and named users/managers. Permission bypass still requires an admin author. Work-dir stays admin-only.",
  },
  environmentNote: "Write-only: a stored value is never shown again, here or in the chat. To replace one, set it again.",
  instructionsHint: "persistent, never overwritten by the gateway; you can also ask the agent in the chat to add a rule.",
  instructionsPlaceholder: "This channel's own standing instructions. They persist across sessions and are never overwritten by the gateway — the managed block above is added on top automatically. You can also ask the agent in the chat to add a rule here.",
};

export interface ConversationEditorsHost {
  copy?: Partial<EditorCopy>;
  confirm?: (options: DialogOptions) => Promise<boolean>;
  // A person's display name ("" when unknown).
  userName?: (id: string) => string;
  // The gateway's Composio mode ("personal" or "sdk").
  composioMode?: () => string;
  // The skill catalog's names and the personal skills with their authors.
  skillCatalog?: () => { skills: readonly string[]; personal: readonly PersonalSkill[] };
  // The skill templates the shell read (Skills → Templates).
  skillTemplates?: () => readonly SkillTemplate[];
  // A stored channel token, after the shell's re-check ("" when declined).
  revealChannelSecret?: (field: string, slug: string) => Promise<string>;
  // The server-side folder picker for a path field; it fires `input` on the field when one is chosen.
  pickFolder?: (input: HTMLInputElement) => void;
  licensePicker?: (options: LicensePickerOptions) => LicensePicker;
  // The approved-harness lock's checkboxes in `root`, for this conversation's licenses.
  licenseLock?: (root: Element, options: { channelIds: string[]; policy: unknown }) => { values(): string[] };
  // Whether the lock admits an engine ("" the gateway default).
  policyAdmits?: (policy: string[] | null, engine: string) => boolean;
  // The licenses limited to this conversation; `changed` once one was added, edited or removed.
  licensesManager?: (root: Element, options: { channelId: string; label: string; changed: () => void }) => { load(): Promise<void> };
  runtimeControls?: (options: RuntimeControlsOptions) => RuntimeControls;
  // Settings → a section ("engine-licenses", or the global instructions "agents-instructions").
  openSettings?: (section: string) => void;
  openOrganizationGrants?: () => void;
  // A template save moved the settings version (an open Settings draft stays saveable).
  settingsVersionMoved?: (from: unknown, to: unknown) => void;
  // A template save answered the DM templates.
  templatesChanged?: (dmTemplates: DmTemplates) => void;
}

// Everything an editor works with, built once by the page.
export interface EditorContext {
  api: Api;
  host: ConversationEditorsHost;
  copy: EditorCopy;
  confirm: (options: DialogOptions) => Promise<boolean>;
  // Open a list key through the shell's selection (it guards unsaved edits and keeps the address).
  open: (key: string) => void;
  // Whether a conversation id is a direct message (else a channel).
  isDm: (channelId: string) => boolean;
  // The list's current row of a channel (a reread replaces the rows an editor was painted from).
  channelRow: (channelId: string) => ChannelRow | undefined;
  // The conversation's display name.
  channelName: (row: { name?: string; slug?: string; [key: string]: unknown }) => string;
  // The skill templates as last read (a template read, the Skills page or the editor refreshes them).
  skillTemplates: () => readonly SkillTemplate[];
  setSkillTemplates: (templates: readonly SkillTemplate[]) => void;
  // The list's rows changed in place: paint it again (and read it again when `reread`).
  rowsChanged: (options?: { reread?: boolean; dmTemplates?: DmTemplates }) => Promise<void>;
  // The editor's unsaved state (the shell's selection asks before leaving).
  dirty: { mark(): void; clean(): void; readonly value: boolean };
}

// Controls that save through their OWN request are never part of a card's "Unsaved changes".
export const SELF_SAVING_CONTROLS = ".channel-env-card, .ch-vpn-controls, .ch-codex-login, .admin-access-card, .lic-form, .lic-panel, .ch-licenses-card";

export const errorText = (error: unknown) => (error as Error)?.message || String(error);

// ── Save bar ───────────────────────────────────────────────────────────────────────────────────
export interface Savebar {
  readonly element: HTMLElement;
  readonly message: HTMLElement;
  readonly save: HTMLButtonElement;
  readonly discard: HTMLButtonElement;
  // Unsaved: show the bar.
  dirty(): void;
  // Say `text` (a saved state when `clean`), then hide the bar after `hideAfter` ms unless edited again.
  saved(text: string, hideAfter: number): void;
  failed(error: unknown): void;
}

export function savebar(context: EditorContext, saveClass: string): Savebar {
  const message = h("span", { class: "msg" }, "Unsaved changes");
  const discard = h("button", { class: "ghost discard", attrs: { type: "button" } }, "Discard");
  const save = h("button", { class: saveClass, attrs: { type: "button" } }, "Save changes");
  const element = h("div", { class: "savebar detail-savebar", attrs: { hidden: true } }, message, h("span", { class: "spacer" }), discard, save);
  return {
    element, message, save, discard,
    dirty() {
      if (context.dirty.value) return;
      context.dirty.mark();
      element.hidden = false;
      message.textContent = "Unsaved changes";
      message.classList.remove("clean");
    },
    saved(text, hideAfter) {
      context.dirty.clean();
      message.textContent = text;
      message.classList.add("clean");
      setTimeout(() => { if (!context.dirty.value) element.hidden = true; }, hideAfter);
    },
    failed(error) {
      message.textContent = "Couldn't save: " + errorText(error);
      message.classList.remove("clean");
    },
  };
}

// Any change in `card` outside `exempt` marks the editor dirty.
export function trackEdits(card: Element, exempt: string, mark: () => void): void {
  const onEdit = (event: Event) => { if (!(event.target as Element | null)?.closest?.(exempt)) mark(); };
  card.addEventListener("input", onEdit);
  card.addEventListener("change", onEdit);
}

// The editor's unsaved state, kept where the kit's reload contract sees it.
export function dirtyState(pane: Element): EditorContext["dirty"] {
  let value = false;
  return {
    mark() { value = true; markDirty(pane); },
    clean() { value = false; markClean(pane); },
    get value() { return value; },
  };
}

// ── Checklists ─────────────────────────────────────────────────────────────────────────────────
// A label per item: its checkbox (ticked when selected or inherited, disabled when locked) and its
// text, with an optional badge and reason. An empty list says "none available".
export function checkboxList(container: Element, items: readonly CheckItem[], selected: readonly string[]): void {
  if (!items.length) {
    container.classList.add("empty");
    container.replaceChildren("none available");
    return;
  }
  container.classList.remove("empty");
  container.replaceChildren(...items.map(item => {
    const input = h("input", { attrs: { type: "checkbox", value: item.value, disabled: Boolean(item.locked) }, dataset: { inherited: item.inherited ? "1" : null } });
    input.checked = selected.includes(item.value) || Boolean(item.inherited);
    const text: Child[] = item.badge
      ? [item.label, " ", h("span", { class: "off-badge" }, item.badge), item.reason ? [" ", h("span", null, item.reason)] : null]
      : [item.label];
    return h("label", null, input, " ", h("span", null, text, item.note ? [" ", h("span", { class: "mcp-note" }, item.note)] : null));
  }));
}

export const checkedValues = (container: Element) => [...container.querySelectorAll<HTMLInputElement>("input:checked")].map(input => input.value);
export const explicitCheckedValues = (container: Element) => [...container.querySelectorAll<HTMLInputElement>('input:checked:not([data-inherited="1"])')].map(input => input.value);

// "N of M enabled" under a checklist.
export function updateChecksCount(box: Element, count: Element | null): void {
  if (!count) return;
  const total = box.querySelectorAll('input[type="checkbox"]').length;
  const on = box.querySelectorAll("input:checked").length;
  count.textContent = total ? `${on} of ${total} enabled` : "";
}

// A filter box that hides the labels it does not match, and a live count.
export function wireChecksTools(box: Element, filter: HTMLInputElement | null, count: Element | null): void {
  filter?.addEventListener("input", () => {
    const query = filter.value.trim().toLowerCase();
    for (const label of box.querySelectorAll<HTMLElement>("label")) label.hidden = Boolean(query) && !(label.textContent ?? "").toLowerCase().includes(query);
  });
  box.addEventListener("change", () => updateChecksCount(box, count));
  updateChecksCount(box, count);
}

// ── The Cloud MCP box ──────────────────────────────────────────────────────────────────────────
// The ONE list of selected connections every harness reads, and, in a conversation whose channel
// account keeps its own, that account's list. A saved entry the catalog no longer offers is kept
// (marked unavailable) so an unrelated save round-trips it; the server revalidates every save.
const catalogs = new Map<string, McpEntry[]>();
const catalogLoads = new Map<string, Promise<McpEntry[]>>();

function catalogKey(list: McpList, channelId: string): string {
  return list === "codex-channel" ? `codex-channel:${channelId}` : list;
}

function loadCatalog(api: Api, list: McpList, channelId: string): Promise<McpEntry[]> {
  const key = catalogKey(list, channelId);
  const known = catalogs.get(key);
  if (known) return Promise.resolve(known);
  let load = catalogLoads.get(key);
  if (!load) {
    const url = `/api/mcp/available?engine=${encodeURIComponent(list)}${channelId && list === "codex-channel" ? `&channelId=${encodeURIComponent(channelId)}` : ""}`;
    load = api.get<{ servers?: unknown }>(url).then(result => {
      // A row of the one list carries its key as `id`; keep it as `key`.
      const rows = Array.isArray(result?.servers) ? (result.servers as McpEntry[]).map(row => (list === "connections" ? { ...row, key: row.id } : row)) : [];
      catalogs.set(key, rows);
      return rows;
    }).finally(() => { catalogLoads.delete(key); });
    catalogLoads.set(key, load);
  }
  return load;
}

// A new gateway Codex sign-in can change what Codex opens: the one list's catalog is read again
// the next time a box shows it (the shell says so with a "mcp-catalog-changed" document event).
export function forgetMcpCatalog(): void {
  catalogs.delete("connections");
}

export interface McpBox {
  // Paint the box for the conversation's lists (the channel account's own list when `channelId`).
  show(channelId?: string): Promise<void>;
  // Start again from a saved record (after a save), repainting when the lists are loaded.
  reset(saved: Partial<Record<McpList, readonly McpEntry[]>>): void;
  // The entries to store for `list`.
  selected(list: McpList): McpEntry[];
}

export function mcpBox(api: Api, box: HTMLElement, count: Element | null, saved: Partial<Record<McpList, readonly McpEntry[]>>): McpBox {
  let channelId = "";
  let painted = false;
  let loading = false;
  let originals: Record<McpList, McpEntry[]> = { connections: [], "codex-channel": [] };
  let state: Record<McpList, string[]> = { connections: [], "codex-channel": [] };
  const lists = (): McpList[] => ["connections", ...(channelId ? ["codex-channel" as const] : [])];

  function initialize(next: Partial<Record<McpList, readonly McpEntry[]>>): void {
    originals = { connections: [...(next.connections ?? [])], "codex-channel": [...(next["codex-channel"] ?? [])] };
    state = {
      connections: originals.connections.map(entry => mcpKeyFor("connections", entry)).filter(Boolean),
      "codex-channel": originals["codex-channel"].map(mcpEntryId).filter(Boolean),
    };
  }

  // Before the first paint the box holds no checkboxes: reading them would erase the saved selection.
  function capture(): void {
    if (!painted) return;
    for (const list of lists()) {
      const visible = [...box.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][data-mcp-engine="${list}"]:checked`)].map(input => input.value);
      state = captureGrantMcpSelection(state, list, visible, loading);
    }
  }

  function withSaved(list: McpList): McpEntry[] {
    const merged = [...(catalogs.get(catalogKey(list, channelId)) ?? [])];
    const wanted = new Set(state[list]);
    const known = new Set(merged.map(entry => mcpKeyFor(list, entry)));
    for (const original of originals[list]) {
      const id = mcpKeyFor(list, original);
      if (!id || !wanted.has(id) || known.has(id)) continue;
      merged.push({ ...original, key: id, connected: false, selectable: false, admissionReason: "is no longer available in the host catalog" });
      known.add(id);
    }
    return merged;
  }

  function item(list: McpList, entry: McpEntry, selected: readonly string[]): CheckItem {
    const value = mcpKeyFor(list, entry);
    const name = String(entry.name ?? "");
    // Which harness cannot open it, beside the entry (src/gateway/connection-availability.ts).
    const note = entry.note ? String(entry.note) : undefined;
    if (entry.selectable === false) return { value, label: name, locked: !selected.includes(value), badge: "unavailable", reason: String(entry.admissionReason || "no admissible transport"), note };
    if (!entry.connected) return { value, label: name, badge: "offline", note };
    return { value, label: name, note };
  }

  function paint(): void {
    box.classList.remove("empty");
    box.replaceChildren(...lists().map(list => {
      const checks = h("div");
      const selected = state[list];
      checkboxList(checks, withSaved(list).map(entry => item(list, entry, selected)), selected);
      for (const input of checks.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) input.dataset.mcpEngine = list;
      return h("section", { class: "mcp-engine-group" }, h("h5", null, list === "codex-channel" ? "Codex (channel account)" : "Connections (every harness)"), checks);
    }));
    painted = true;
  }

  box.addEventListener("change", capture);
  initialize(saved);
  return {
    async show(nextChannel = "") {
      capture();
      channelId = nextChannel;
      const missing = lists().filter(list => !catalogs.has(catalogKey(list, channelId)));
      if (missing.length) {
        loading = true;
        box.classList.add("empty");
        box.replaceChildren("loading MCP lists…");
        painted = false;
        updateChecksCount(box, count);
        await Promise.all(missing.map(async list => {
          try { await loadCatalog(api, list, list === "codex-channel" ? channelId : ""); } catch { catalogs.set(catalogKey(list, channelId), []); }
        }));
        if (!box.isConnected || channelId !== nextChannel) return;
      }
      loading = false;
      paint();
      updateChecksCount(box, count);
    },
    reset(next) {
      initialize(next);
      if (!loading) paint();
      updateChecksCount(box, count);
    },
    selected(list) {
      capture();
      const available = withSaved(list);
      return state[list].map(id => {
        const entry = available.find(candidate => mcpKeyFor(list, candidate) === id);
        const original = originals[list].find(candidate => mcpKeyFor(list, candidate) === id);
        if (entry?.selectable === false && original) return original;
        if (list === "connections") return (entry?.selection as McpEntry | undefined) || original || null;
        return entry ?? null;
      }).filter((entry): entry is McpEntry => Boolean(entry));
    },
  };
}

// ── Skill template select ──────────────────────────────────────────────────────────────────────
// "none" and each template with its skill count; a stored template the catalog no longer has stays
// selected as "(unavailable)". `state` says how many skills the chosen one includes.
const templateStates = new WeakMap<HTMLSelectElement, () => void>();

export function fillSkillTemplateSelect(select: HTMLSelectElement, templates: readonly SkillTemplate[], value: string, state: Element | null): void {
  const options = [h("option", { attrs: { value: "" } }, "none"), ...templates.map(t => h("option", { attrs: { value: t.slug } }, `${t.name} (${(t.resolved || []).length})`))];
  if (value && !templates.some(t => t.slug === value)) options.push(h("option", { attrs: { value } }, `${value} (unavailable)`));
  select.replaceChildren(...options);
  select.value = value;
  const paint = () => {
    const template = templates.find(t => t.slug === select.value);
    if (state) state.textContent = template ? `${(template.resolved || []).length} skills included` : "";
  };
  if (!templateStates.has(select)) select.addEventListener("change", () => templateStates.get(select)?.());
  templateStates.set(select, paint);
  paint();
}

// ── Budget ─────────────────────────────────────────────────────────────────────────────────────
// Budgets are conversation-local and administered here, outside shared workspace/template policy.
export function showBudgetStatus(api: Api, element: Element, channelId: string): void {
  api.get<Budget>(`/api/channels/${encodeURIComponent(channelId)}/budget`).then(budget => {
    element.textContent = budgetText(budget);
  }).catch(() => { element.textContent = "Budget usage unavailable. Reopen this conversation to retry."; });
}

export function readBudgetInput(input: HTMLInputElement): number | null {
  if (!input.checkValidity()) throw new Error("Enter a positive monthly USD budget, or leave it blank for unlimited.");
  return input.value === "" ? null : Number(input.value);
}

// ── The settings layer's answers ───────────────────────────────────────────────────────────────
// What the gateway's settings layer says of one conversation through the admin door
// (src/web/admin-runtime-door.ts adminConversationSettings): which values the console may choose
// now and, when none other, why. The editor draws its controls from these; it decides no rule.
export interface LayerOption { value: string; label?: string; locked?: boolean; card?: boolean }
export interface LayerView { key: string; value: unknown; options: LayerOption[] | null; accepts: unknown[] | null; editable: boolean; reason: string }

const settingsPath = (channelId: string) => `/api/channels/${encodeURIComponent(channelId)}/settings`;

// The views of one group, by key. Only a view that says which values it accepts is kept: an older
// gateway's answer, or a failed read, leaves the map empty and the editor's own rules stand.
export async function layerViews(api: Api, channelId: string, group: string): Promise<Map<string, LayerView>> {
  try {
    const body = await api.get<{ settings?: unknown }>(`${settingsPath(channelId)}?scope=channel&group=${encodeURIComponent(group)}`);
    const views = (Array.isArray(body?.settings) ? body.settings : []) as Partial<LayerView>[];
    return new Map(views.filter(view => typeof view?.key === "string" && "accepts" in view).map(view => [view.key as string, {
      key: view.key as string,
      value: view.value,
      options: Array.isArray(view.options) ? view.options : null,
      accepts: Array.isArray(view.accepts) ? view.accepts : null,
      editable: view.editable === true,
      reason: typeof view.reason === "string" ? view.reason : "",
    }]));
  } catch {
    return new Map();
  }
}

// The values the layer lists for one setting under a draft of the form (the stored value it keeps
// listed included); null when it could not be read.
export async function layerOptions(api: Api, channelId: string, key: string, draft: Record<string, unknown>): Promise<string[] | null> {
  try {
    const body = await api.get<{ options?: unknown }>(`${settingsPath(channelId)}/options?scope=channel&key=${encodeURIComponent(key)}&draft=${encodeURIComponent(JSON.stringify(draft))}`);
    if (!Array.isArray(body?.options)) return null;
    return (body.options as Partial<LayerOption>[]).filter(option => typeof option?.value === "string").map(option => option.value as string);
  } catch {
    return null;
  }
}

// ── Mode cards ─────────────────────────────────────────────────────────────────────────────────
export function capCard(cap: string, title: string, text: string, danger = false): HTMLButtonElement {
  return h("button", { class: ["cap-card", danger && "danger"], attrs: { type: "button" }, dataset: { cap } }, h("h5", null, title), h("p", null, text));
}

// A switch row: its checkbox, the switch and its text.
export function toggleRow(input: HTMLInputElement, title: string, note: Child, className = ""): HTMLLabelElement {
  return h("label", { class: ["togglerow", className] }, input, h("span", { class: "switch" }), h("span", { class: "t" }, h("strong", null, title), h("small", null, note)));
}

export const confirmWith = (host: ConversationEditorsHost) => (options: DialogOptions) => (host.confirm ? host.confirm(options) : confirmDialog(options));
