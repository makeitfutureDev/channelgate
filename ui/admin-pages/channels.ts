// Admin → Conversations on the kit: the list of every channel and direct message on every chat
// system (GET /api/channels and /api/dms), searchable, filtered by kind (All / Channels / DMs /
// Templates) and by chat system, each row with its capability, its linked working folder and its
// 30-day cost (GET /api/dashboard?range=last30, read once), and beside it the open conversation's
// editor (#channel-detail, channels/detail.ts): a channel's, a direct message's or a conversation
// template's. A port of the legacy list and editors in public/app.js: the same requests, bodies,
// words and addresses.
//
// The shell mounts this page with mountAdmin(root, surface, host):
//   - `host.loaded(lists)` receives every list this page reads (and, on a full read, the settings
//     answer), for the shell's other users of them (the folder picker, the people pages);
//   - `host.open(key)` opens a row, a template or nothing through the shell's selection, which
//     asks before leaving unsaved edits (dirty()) and keeps the address; the shell then tells the
//     page which conversation is open (selected()), and the page paints its editor;
//   - `host.sources`, `host.sourceOf(row)` and `host.channelName(row)` are the chat systems the
//     Source filter offers, a row's chat system and a channel's display name: a release module never
//     names a chat system;
//   - `host.templates` are the conversation templates (the Templates segment lists them; the
//     built-in list only when the host names none);
//   - the rest (ConversationEditorsHost, channels/editor.ts) is what the editors need from the
//     shell: its engine license controls, its folder picker, its re-checked reveal, its Settings
//     navigation and the chat-system wording of a few notes.
// The page reads its lists when it mounts (`loaded`); after that only when the shell asks
// (refresh(), refreshRows()) or an editor saved. No answer it reads carries a secret value: a
// stored token is has*/last4 only, and a channel's environment values are write-only.
import { delegate } from "../kit/actions.ts";
import { type Child, h } from "../kit/dom.ts";
import type { Surface } from "../kit/page.ts";
import { patch } from "../kit/patch.ts";
import { createStore } from "../kit/store.ts";
import {
  capKey, capLabel, type ChannelRow, channelSubLabel, channelsShown, closedInChatSystem, costFor, type Costs, costText, dmCapMeta, type DmRow, dmsShown, type DmTemplates,
  dmTemplateName, type Filter, FILTERS, isFilter, pathForKey, readChannels, readCosts, readDms, readDmTemplates, sharedChannelNames, TEMPLATES,
  type WorkDirConflict, workDirConflictSummary,
} from "./channels/model.ts";
import { conversationDetail } from "./channels/detail.ts";
import type { SkillTemplate } from "./channels/detail-model.ts";
import { type ConversationEditorsHost, forgetMcpCatalog } from "./channels/editor.ts";

export type { ChannelRow, DmRow, DmTemplates } from "./channels/model.ts";

export interface ConversationSource { value: string; label: string }

export interface AdminConversationsHost extends ConversationEditorsHost {
  loaded?: (lists: { channels: ChannelRow[]; dms: DmRow[]; settings?: unknown }) => void;
  // False when the person kept the conversation they were editing.
  open?: (key: string | null) => Promise<boolean> | boolean;
  selected?: () => string | null;
  sources?: readonly ConversationSource[];
  sourceOf?: (row: ChannelRow | DmRow) => string;
  channelName?: (row: ChannelRow) => string;
  templates?: readonly { id: string; title: string }[];
}

export interface MountedAdminConversations {
  // The first read, started when the page mounts.
  readonly loaded: Promise<void>;
  // Read the lists and the settings again; rejects when a read fails (the list keeps its rows).
  refresh(): Promise<void>;
  // Read only the two lists again; false when either read failed.
  refreshRows(): Promise<boolean>;
  // Paint again from the shared rows (an editor changed one in place), with the DM templates' flags.
  render(dmTemplates?: DmTemplates): void;
  // The shell opened this conversation key, or none: the list marks it and the editor paints it.
  selected(key: string | null): void;
  // Whether the open editor holds unsaved edits.
  dirty(): boolean;
  unmount(): void;
}

interface State {
  channels: ChannelRow[];
  dms: DmRow[];
  dmTemplates: DmTemplates;
  costs: Costs | null;
  loaded: boolean;
  error: string;
  filter: Filter;
  source: string;
  query: string;
  selected: string | null;
}

export const LISTS = { channels: "/api/channels", dms: "/api/dms", settings: "/api/settings", costs: "/api/dashboard?range=last30" } as const;

const hashName = (name: unknown) => (String(name || "").startsWith("#") ? String(name) : `#${name}`);

export function mountAdmin(root: Element, surface: Surface, host: AdminConversationsHost = {}): MountedAdminConversations {
  const api = surface.api;
  const left = new AbortController();
  const store = createStore<State>({
    channels: [], dms: [], dmTemplates: {}, costs: null, loaded: false, error: "",
    filter: "all", source: "all", query: "", selected: null,
  });
  const sourceOf = host.sourceOf ?? ((row: ChannelRow | DmRow) => String(row.platform || ""));
  const channelName = host.channelName ?? ((row: ChannelRow) => hashName(row.name || row.slug || ""));
  const templateRows = host.templates?.length ? host.templates : TEMPLATES;
  const matches = (row: ChannelRow | DmRow) => store.get().source === "all" || sourceOf(row) === store.get().source;
  let generation = 0;
  let costsAsked = false;

  // The selection decides the Templates segment: a template shows it, anything else leaves it.
  const selection = (state: State, key: string | null): Partial<State> =>
    ({ selected: key, filter: key?.startsWith("tpl:") ? "templates" : state.filter === "templates" ? "all" : state.filter });
  store.update(state => selection(state, host.selected?.() ?? null));

  async function read(withSettings: boolean): Promise<void> {
    const turn = ++generation;
    const signal = left.signal;
    const [channelsAnswer, dmsAnswer, settings] = await Promise.all([
      api.get(LISTS.channels, { signal }), api.get(LISTS.dms, { signal }), withSettings ? api.get(LISTS.settings, { signal }) : undefined,
    ]);
    const channels = readChannels(channelsAnswer), dms = readDms(dmsAnswer);
    if (turn !== generation || signal.aborted) return;
    host.loaded?.({ channels, dms, ...(withSettings ? { settings } : {}) });
    store.update({ channels, dms, loaded: true, error: "", ...(withSettings ? { dmTemplates: readDmTemplates(settings) } : {}) });
  }

  // The costs are best-effort and read once: a failure leaves the list without them.
  function readCostsOnce(): void {
    if (costsAsked) return;
    costsAsked = true;
    api.get(LISTS.costs, { signal: left.signal }).then(answer => { if (!left.signal.aborted) store.update({ costs: readCosts(answer) }); }, () => {});
  }

  async function refresh(): Promise<void> {
    try {
      await read(true);
    } catch (error) {
      if (!left.signal.aborted && !store.get().loaded) store.update({ error: (error as Error)?.message || String(error) });
      throw error;
    }
    readCostsOnce();
  }

  async function open(key: string | null): Promise<boolean> {
    if (host.open) return Boolean(await host.open(key));
    store.update(state => selection(state, key));
    detail.show(key);
    return true;
  }

  const ACTIONS: Record<string, (action: { data: Readonly<Record<string, string>>; value: string }) => unknown> = {
    async filter({ data }) {
      const filter = data.seg ?? "";
      const current = store.get().filter;
      if (!isFilter(filter) || filter === current) return;
      if (filter === "templates") { await open("tpl:channel"); return; }
      if (current === "templates" && !(await open(null))) return;
      store.update({ filter });
    },
    search({ value }) { store.update({ query: value }); },
    source({ value }) { store.update({ source: value }); },
  };

  function row(key: string, cap: string, name: string, sub: string, cost: number | null, conflict: WorkDirConflict | null | undefined = null): Child {
    const state = store.get();
    const conflictText = workDirConflictSummary(conflict);
    const costLabel = costText(cost);
    return h("a", {
      class: ["list-item conv-item", conflictText && "workdir-conflict", state.selected === key && "active"],
      attrs: { href: pathForKey(key, state.channels), title: conflictText || null },
      dataset: { key: `row:${key}`, conv: key },
    },
    h("span", { class: `capdot cap-${cap}` }),
    h("span", { class: "conv-nm" }, h("strong", null, name), sub ? h("small", null, sub) : null, conflictText ? h("small", { class: "conv-conflict-text" }, "Linked folder setup") : null),
    conflictText ? h("span", { class: "conv-conflict-mark", aria: { label: "Linked working folder" } }, "↔") : null,
    costLabel ? h("span", { class: "conv-cost" }, costLabel) : null);
  }

  const group = (id: string, label: string) => h("div", { class: "list-group", dataset: { key: `group:${id}` } }, label);
  const empty = (id: string, text: string) => h("div", { class: "empty", dataset: { key: `empty:${id}` } }, text);

  function listBody(state: State): Child {
    if (!state.loaded) return state.error ? h("div", { class: "empty", attrs: { role: "alert" } }, `Could not load conversations: ${state.error}`) : "Loading…";
    if (state.filter === "templates") return templateRows.map(({ id, title }) => row(`tpl:${id}`, "accent", title, "", null));
    const query = state.query.trim().toLowerCase();
    const out: Child[] = [];
    if (state.filter === "all" || state.filter === "channels") {
      const channels = channelsShown(state.channels, query, matches, channelName);
      const shared = sharedChannelNames(state.channels, channelName);
      out.push(group("channels", "Channels"));
      if (!channels.length) out.push(empty("channels", state.channels.length ? "No channels match." : "No channels yet — invite the bot and send a message."));
      for (const c of channels) {
        const stateText = c.meta?.archived ? (closedInChatSystem(c.meta) ? "Archived in chat" : "Archived") : capLabel(c.meta || {});
        out.push(row(`ch:${c.channelId}`, capKey(c.meta || {}), channelName(c), channelSubLabel(c, stateText, shared.has(channelName(c).toLowerCase())), costFor(state.costs, c.channelId, c.slug), c.workDirConflict));
      }
    }
    if (state.filter === "all" || state.filter === "dms") {
      const dms = dmsShown(state.dms, query, matches);
      out.push(group("dms", "Direct messages"));
      if (!dms.length) out.push(empty("dms", state.dms.length ? "No DMs match." : "No DMs yet — DM the bot and it'll appear here."));
      for (const d of dms) out.push(row(`dm:${d.channelId}`, capKey(dmCapMeta(d, state.dmTemplates)), d.userName || d.slug || "", dmTemplateName(d.template), costFor(state.costs, d.channelId, d.slug), d.workDirConflict));
    }
    return out;
  }

  function view(state: State): Child {
    const templates = state.filter === "templates";
    return [
      h("div", { class: "list-search", attrs: { hidden: templates } },
        h("input", { attrs: { id: "channel-search", type: "search", placeholder: "Search conversations…", autocomplete: "off" }, dataset: { action: "search" } })),
      h("div", { class: "seg", attrs: { id: "conv-seg", role: "group" }, aria: { label: "Conversation filter" } },
        FILTERS.map(([id, label]) => h("button", { class: { on: state.filter === id }, attrs: { type: "button" }, aria: { pressed: state.filter === id }, dataset: { seg: id, action: "filter" } }, label))),
      h("div", { class: "conv-source-filter", attrs: { hidden: templates } },
        h("label", { attrs: { for: "conv-source" } }, "Source"),
        h("select", { attrs: { id: "conv-source" }, dataset: { action: "source" } },
          [{ value: "all", label: "All sources" }, ...(host.sources ?? [])].map(({ value, label }) => h("option", { attrs: { value, selected: state.source === value } }, label)))),
      h("div", { class: "list", attrs: { id: "channel-list" } }, listBody(state)),
    ];
  }

  // The list pane leads the section; the open conversation's editor follows it.
  const pane = h("div", { class: "list-pane" });
  const render = () => { if (!left.signal.aborted) patch(pane, view(store.get())); };
  // An editor saved: paint the list again (read the two lists first when `reread`, painting from the
  // rows it changed in place when that read fails).
  async function rowsChanged({ reread = false, dmTemplates }: { reread?: boolean; dmTemplates?: DmTemplates } = {}): Promise<void> {
    if (dmTemplates) store.update({ dmTemplates });
    if (reread && (await refreshRows())) return;
    render();
  }
  const detail = conversationDetail({
    api, host,
    channels: () => store.get().channels,
    dms: () => store.get().dms,
    dmTemplates: () => store.get().dmTemplates,
    open: key => { open(key).catch(error => console.error(error)); },
    channelName,
    rowsChanged,
  });
  root.prepend(pane, detail.element);
  const cleanups: (() => void)[] = [store.subscribe(render)];
  cleanups.push(delegate(pane, (name, action) => {
    const handler = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : null;
    if (!handler) { console.warn(`The conversations page has no action ${JSON.stringify(name)}`); return undefined; }
    return handler(action);
  }));
  // A row is a real link: a modified click opens it natively (a new tab); a plain one opens it here.
  pane.addEventListener("click", event => {
    const link = (event.target as Element | null)?.closest?.<HTMLElement>("a.conv-item[data-conv]");
    const mouse = event as MouseEvent;
    if (!link || !pane.contains(link) || mouse.button !== 0 || mouse.metaKey || mouse.ctrlKey || mouse.shiftKey || mouse.altKey) return;
    event.preventDefault();
    open(link.dataset.conv ?? null).catch(error => console.error(error));
  }, { signal: left.signal });
  // Skills → Templates answered a new list: the open editor's template pickers follow it.
  document.addEventListener("skill-templates-loaded", event => {
    const templates = (event as CustomEvent<unknown>).detail;
    if (Array.isArray(templates)) detail.templatesLoaded(templates as SkillTemplate[]);
  }, { signal: left.signal });

  // The gateway's Codex sign-in changed: the Cloud MCP catalog is read again when next shown.
  document.addEventListener("mcp-catalog-changed", () => forgetMcpCatalog(), { signal: left.signal });

  async function refreshRows(): Promise<boolean> {
    try { await read(false); return true; } catch { return false; }
  }

  render();
  const loaded = refresh();
  // A page mounted after the shell already chose a conversation (an earlier mount failed) opens it.
  let shown = false;
  loaded.then(() => {
    const key = host.selected?.() ?? null;
    if (key && !shown && !left.signal.aborted) detail.show(key);
  }, () => {});

  return {
    loaded,
    refresh,
    refreshRows,
    render(dmTemplates) { store.update(dmTemplates ? { dmTemplates } : {}); },
    selected(key) {
      shown = true;
      store.update(state => selection(state, key));
      detail.show(key);
    },
    dirty: () => detail.dirty(),
    unmount() {
      if (left.signal.aborted) return;
      left.abort();
      for (const cleanup of cleanups.splice(0)) cleanup();
      pane.remove();
      detail.element.remove();
    },
  };
}
