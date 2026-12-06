// Activity → Skills: pick a conversation (or "Only me", which follows the person into every
// conversation), filter its skills, tick the ones its runs should load, and save. A section of
// Settings in its navigation (../settings/nav.ts), with a page of its own at skills; the
// conversation picked is kept in the URL's hash.
//
// - The conversations and their skills come from GET /api/skills and /api/skills/<id>; a save is
//   one POST of the whole selection (with the session's CSRF token, through the kit's API client)
//   and the conversation is read again after it. The server decides access on every request; a
//   conversation id from the page only narrows it.
// - Skills that come from elsewhere (the organization, the conversation's template or repository)
//   are on and locked. Skill requests waiting for a decision are listed with who decides them.
// - Unsaved ticks are asked about before another conversation is opened, the list is refreshed or
//   the tab is left, and keep the tab from reloading under them when the release is revoked.
// - When the session ends (an API call answers 401, or the list of conversations is refused) the
//   page stops, shows nothing of the person's skills and says how to sign in again.
//
// No page declaration claims `skills` yet: the server-rendered page answers it until the
// dashboard's top navigation keeps a Settings section's own page (Skills) out of its menu for a
// release page too, as it does for the server-rendered one (src/web/activity-boot.ts NAV_HIDDEN).
import type { PendingSkillApproval, SkillConversation, SkillConversations, SkillRow, SkillsSaved, SkillsView } from "../../contracts/skills.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { activitySurface, definePage, mountPage, type PageContext, type Surface } from "../../kit/page.ts";
import { markClean } from "../../kit/release.ts";
import { mountChrome, SESSION_ENDED } from "../chrome.ts";
import { settingsSections } from "../settings/nav.ts";

const surface = activitySurface();
const boot = surface.boot!;
const app = document.getElementById("cg-app");
if (!app) throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });

const LIST = "/api/skills";
// The session's API, watched: any 401, or the list of conversations refused, ends the page. (One
// conversation refused is about that conversation, not the session.)
const ended = (method: string, path: string, error: unknown) => error instanceof ApiError
  && (error.status === 401 || (method === "GET" && path === LIST && error.status === 403));
const request: Api["request"] = async (method, path, body, options) => {
  try {
    return await surface.api.request(method, path, body, options);
  } catch (error) {
    if (ended(method, path, error)) chrome.end();
    throw error;
  }
};
const api: Api = {
  ...surface.api,
  request,
  get: (path, options) => request("GET", path, undefined, options),
  post: (path, body, options) => request("POST", path, body ?? {}, options),
  put: (path, body, options) => request("PUT", path, body ?? {}, options),
  patch: (path, body, options) => request("PATCH", path, body ?? {}, options),
  del: (path, body, options) => request("DELETE", path, body, options),
};
const watched: Surface = { kind: surface.kind, release: surface.release, boot: surface.boot, api, listen: surface.listen };

const SOURCE: Readonly<Record<string, string>> = { channel: "Added here", organization: "Organization", template: "Template", repository: "Repository", personal: "Only me" };
const FILTERS = [["all", "All"], ["on", "On"], ["off", "Off"]] as const;
type Filter = typeof FILTERS[number][0];
const LEAVE = "Discard your unsaved skill changes?";

interface SkillsState {
  // The conversations (null until loaded) and the one shown.
  channels: SkillConversation[] | null;
  current: string;
  data: SkillsView | null;
  // The line under the picker: loading, a refusal, a save's notice.
  notice: string;
  refreshing: boolean;
  search: string;
  filter: Filter;
  // Lower-case keys of the skills ticked now, and as saved.
  picked: readonly string[];
  original: readonly string[];
  saving: boolean;
  // Why a save failed, shown in the save bar.
  saveError: string;
  ended: boolean;
}

type Ctx = PageContext<SkillsState, Record<string, never>>;

// ---------------------------------------------------------------------------------------------
// Values.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "");
const records = <T>(value: unknown): T[] => (Array.isArray(value) ? value.filter(isRecord) as T[] : []);

function readConversations(value: unknown): SkillConversation[] {
  return records<Record<string, unknown>>(isRecord(value) ? value.channels : null).filter(c => typeof c.channelId === "string" && c.channelId)
    .map(c => ({ channelId: c.channelId as string, name: text(c.name) || (c.channelId as string), personal: c.personal === true, count: Number(c.count) || 0, linked: c.linked === true, pending: Number(c.pending) || 0 }));
}

function readView(value: unknown): SkillsView {
  if (!isRecord(value)) throw new TypeError("The skills are not an object");
  return {
    kind: text(value.kind), editable: value.editable === true,
    linked: isRecord(value.linked) ? { name: text(value.linked.name) } : null,
    template: text(value.template), dmTemplate: value.dmTemplate === true,
    notLoaded: Array.isArray(value.notLoaded) ? value.notLoaded.map(text).filter(Boolean) : [],
    pending: records<PendingSkillApproval>(value.pending),
    skills: records<SkillRow>(value.skills).filter(skill => typeof skill.key === "string" && skill.key)
      .map(skill => ({ key: skill.key, name: text(skill.name) || skill.key, description: text(skill.description), selected: skill.selected === true, locked: skill.locked === true, source: text(skill.source) })),
  };
}

const lower = (key: string) => key.toLowerCase();
const isDirty = (state: SkillsState) => state.picked.length !== state.original.length || state.picked.some(key => !state.original.includes(key));
const savedSelection = (data: SkillsView) => data.skills.filter(skill => skill.selected && !skill.locked).map(skill => lower(skill.key));

function optionLabel(c: SkillConversation): string {
  return `${c.name}${c.linked ? " · shared setup" : ` · ${c.count} skill${c.count === 1 ? "" : "s"}`}${c.pending ? ` · ${c.pending} waiting for approval` : ""}`;
}

function when(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

// Why a request failed, in words for the person.
function refusal(error: unknown): string {
  if (error instanceof ApiError) {
    if ([400, 404, 409].includes(error.status)) return isRecord(error.body) && typeof error.body.error === "string" && error.body.error ? error.body.error : "That change couldn’t be saved.";
    if (error.status === 401 || error.status === 403) return "Your session or access to this conversation has ended.";
  }
  return "Couldn’t load skills. Please try again.";
}

// The form that holds the ticks: the kit keeps the tab from reloading under unsaved ones.
const listForm = () => document.getElementById("skills-form");
const clean = () => { const form = listForm(); if (form) markClean(form); };

// ---------------------------------------------------------------------------------------------
// Requests.

let generation = 0;

// Show the conversation picked, from the server.
async function loadChannel(ctx: Ctx): Promise<void> {
  const id = ctx.state.current;
  if (!id || ctx.state.ended) return;
  const mine = ++generation;
  clean();
  ctx.set({ notice: "Loading skills…", data: null, picked: [], original: [], saveError: "" });
  try {
    const data = readView(await api.get(`/api/skills/${encodeURIComponent(id)}`, { signal: ctx.signal }));
    if (mine !== generation || ctx.state.ended) return;
    const saved = savedSelection(data);
    ctx.set({ data, notice: "", picked: saved, original: saved });
  } catch (error) {
    if (mine !== generation || ctx.state.ended || (error as Error)?.name === "AbortError") return;
    ctx.set({ data: null, notice: refusal(error) });
  }
}

async function loadChannels(ctx: Ctx): Promise<void> {
  if (ctx.state.ended) return;
  const previous = ctx.state.current || String(globalThis.location?.hash ?? "").replace(/^#/, "");
  ctx.set({ refreshing: true, notice: "Loading conversations…" });
  try {
    const channels = readConversations(await api.get<SkillConversations>(LIST, { signal: ctx.signal }));
    if (ctx.state.ended) return;
    const current = channels.some(c => c.channelId === previous) ? previous : channels[0]?.channelId ?? "";
    ctx.set({ channels, current, refreshing: false });
    if (current) await loadChannel(ctx);
    else ctx.set({ notice: "", data: null });
  } catch (error) {
    if (ctx.state.ended || (error as Error)?.name === "AbortError") return;
    ctx.set({ refreshing: false, notice: refusal(error) });
  }
}

// Unsaved ticks are thrown away only when the person agrees.
const leaveOk = (ctx: Ctx) => !isDirty(ctx.state) || !globalThis.confirm || globalThis.confirm(LEAVE);

// ---------------------------------------------------------------------------------------------
// Views.

function pendingView(state: SkillsState): Child {
  const list = state.data?.pending ?? [];
  if (!list.length) return h("div", { class: "skills-pending", attrs: { id: "skills-pending", hidden: true }, aria: { label: "Waiting for approval" } });
  return h("div", { class: "skills-pending", attrs: { id: "skills-pending" }, aria: { label: "Waiting for approval" } },
    h("h2", null, `Waiting for approval · ${list.length}`),
    h("p", { class: "skills-pending-copy" }, `${state.data?.kind === "personal" ? "Your skill requests" : "Skill requests made in this conversation or for its own skills"} that still need an approval or a rejection. Nothing changes until someone decides.`),
    h("ul", null, list.map(item => h("li", { dataset: { key: `request:${text(item.id)}` } },
      h("span", { class: "skills-row-head" }, h("strong", null, text(item.skill)), h("span", { class: "skills-badge" }, `${text(item.action)}${item.target ? ` “${text(item.target)}”` : ""}`)),
      h("span", { class: "skills-row-note" }, [`Request #${text(item.id)}`, item.by ? `by ${text(item.by)}` : "", when(text(item.createdAt))].filter(Boolean).join(" · ")),
      h("span", { class: "skills-row-note" }, item.decider === "here" ? `Members of this conversation decide it: ask the agent here to approve or reject request #${text(item.id)}.`
        : item.decider === "channel" ? `Decided by members of ${text(item.deciderChannel) || "the conversation that owns the skill"} (or an admin).`
          : "Decided by an organization admin."),
      item.note ? h("span", { class: "skills-row-desc" }, text(item.note)) : null))));
}

function infoView(data: SkillsView | null): Child {
  const lines: string[] = [];
  if (data) {
    if (data.kind === "personal") lines.push("Skills you pick here load into every run you start, in any conversation. Nobody else’s runs use them.");
    else if (data.linked) lines.push(`This conversation shares the setup of ${data.linked.name}. Change its skills there.`);
    else {
      lines.push("Skills picked here load for everyone’s runs in this conversation.");
      if (data.template) lines.push(`Follows the “${data.template}” skill template; its skills are listed as Template.`);
      if (data.dmTemplate) lines.push("Your direct messages follow the organization’s default setup. Saving a change here gives them their own copy of it.");
    }
    if (data.notLoaded?.length) lines.push(`Not loaded: ${data.notLoaded.join(", ")} — another person’s personal skill. Saving here removes it.`);
  }
  return h("div", { class: "skills-info", attrs: { id: "skills-info" } }, lines.map(line => h("p", null, line)));
}

function skillRow(state: SkillsState, skill: SkillRow, editable: boolean, visible: boolean): HTMLElement {
  const key = lower(skill.key);
  const on = skill.locked || state.picked.includes(key);
  const badge = skill.locked || on ? SOURCE[skill.source] : undefined;
  return h("label", { class: { "skills-row": true, locked: skill.locked, on }, attrs: { hidden: !visible }, dataset: { key: `skill:${key}` } },
    h("input", { attrs: { type: "checkbox", checked: on, disabled: skill.locked || !editable || state.saving }, aria: { label: skill.name }, dataset: { action: "skills-toggle", skill: key } }),
    h("span", { class: "skills-row-text" },
      h("span", { class: "skills-row-head" },
        h("strong", null, skill.name),
        lower(skill.name) !== key ? h("code", null, skill.key) : null,
        badge ? h("span", { class: ["skills-badge", `source-${skill.source}`] }, badge) : null),
      skill.description ? h("span", { class: "skills-row-desc" }, skill.description) : null,
      skill.locked ? h("span", { class: "skills-row-note" }, skill.source === "organization" ? "Always on for the whole organization."
        : `Comes from this conversation’s ${skill.source === "template" ? "skill template" : "repository"}.`) : null));
}

function listView(state: SkillsState): Child[] {
  const data = state.data;
  const rows = data?.editable ? data.skills : [];
  const terms = state.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const visible = (skill: SkillRow) => {
    const on = skill.locked || state.picked.includes(lower(skill.key));
    const haystack = `${skill.name} ${skill.key} ${skill.description}`.toLowerCase();
    return terms.every(term => haystack.includes(term)) && (state.filter === "all" || (state.filter === "on" ? on : !on));
  };
  const shown = rows.filter(visible).length;
  const on = rows.filter(skill => skill.locked || state.picked.includes(lower(skill.key))).length;
  const dirty = isDirty(state);
  const added = state.picked.filter(key => !state.original.includes(key)).length;
  const removed = state.original.filter(key => !state.picked.includes(key)).length;
  const tools = h("div", { class: "skills-tools", attrs: { id: "skills-tools", hidden: !data?.editable } },
    h("input", { attrs: { id: "skills-search", type: "search", placeholder: "Search skills by name or description…", maxlength: 120, value: state.search },
      aria: { label: "Search skills" }, dataset: { action: "skills-search" } }),
    h("div", { class: "skills-filters", attrs: { id: "skills-filters", role: "group" }, aria: { label: "Show" } },
      FILTERS.map(([id, label]) => h("button", { attrs: { type: "button" }, aria: { pressed: state.filter === id }, dataset: { action: "skills-filter", filter: id } }, label))),
    h("span", { class: "skills-count", attrs: { id: "skills-count" } }, data ? `${on} on · ${rows.length} available` : ""));
  // Only once a conversation is shown is there a list to speak of.
  const list = h("div", { class: "skills-list", attrs: { id: "skills-list" } },
    rows.map(skill => skillRow(state, skill, Boolean(data?.editable), visible(skill))),
    data && !shown ? h("p", { class: "skills-empty", dataset: { key: "empty" } }, rows.length ? "No skills match your search." : "No skills are available here yet.") : null);
  const bar = h("div", { class: "skills-savebar", attrs: { id: "skills-savebar", hidden: !dirty } },
    h("span", { attrs: { id: "skills-savebar-text" } }, state.saving ? "Saving…" : state.saveError || [added ? `${added} to add` : "", removed ? `${removed} to remove` : ""].filter(Boolean).join(" · ")),
    h("button", { class: "order-button", attrs: { id: "skills-discard", type: "button", disabled: state.saving }, dataset: { action: "skills-discard" } }, "Discard"),
    h("button", { class: "order-button primary", attrs: { id: "skills-save", type: "submit", disabled: state.saving } }, "Save skills"));
  return [tools,
    h("p", { attrs: { id: "skills-status", role: "status" }, aria: { live: "polite" } }, state.ended ? [SESSION_ENDED, " ", h("a", { class: "settings-signin", attrs: { href: "/activity/login" } }, "Sign in")] : state.notice),
    h("form", { attrs: { id: "skills-form", novalidate: true }, dataset: { action: "skills-save" } }, list, bar)];
}

function view(state: SkillsState): Child {
  const nav = h("nav", { class: "settings-nav", aria: { label: "Settings sections" } },
    settingsSections(boot.features).map(section => h("a", {
      class: "settings-tab", attrs: { href: boot.base + section.path },
      aria: section.id === "skills" ? { current: "page" } : undefined, dataset: { section: section.id, key: section.id },
    }, section.label)));
  const channels = state.ended ? [] : state.channels ?? [];
  const skills = h("section", { class: "calls-page skills-page", aria: { label: "Skills" } },
    h("div", { class: "calls-head" },
      h("h1", null, "Skills"),
      h("button", { class: "order-button", attrs: { id: "skills-refresh", type: "button", disabled: state.refreshing || state.ended }, dataset: { action: "skills-refresh" } }, "Refresh")),
    h("p", { class: "calls-copy" }, "Choose a conversation, then pick the skills its runs load. Only conversations you can access are listed; “Only me” follows you into every conversation."),
    h("label", { class: "automation-picker" }, "Conversation ",
      h("select", { attrs: { id: "skills-channel", disabled: state.ended }, dataset: { action: "skills-channel" } },
        channels.map(c => h("option", { attrs: { value: c.channelId, selected: c.channelId === state.current } }, optionLabel(c))))),
    state.ended ? null : infoView(state.data),
    state.ended ? null : pendingView(state),
    listView(state.ended ? { ...state, data: null } : state));
  return h("section", { class: "settings-page", aria: { label: "Settings" } },
    h("div", { class: "settings-head" },
      h("h1", null, "Settings"),
      h("p", { class: "settings-copy" }, "Your own preferences and connections. They follow you into every conversation; nobody else's runs use them.")),
    h("div", { class: "settings-layout" }, nav, h("div", { class: "settings-panel settings-skills" }, skills)));
}

// ---------------------------------------------------------------------------------------------
// The page.

let unloadGuard: ((event: BeforeUnloadEvent) => void) | null = null;
const page = definePage<SkillsState, Record<string, never>>({
  id: "skills",
  data: {},
  initial: { channels: null, current: "", data: null, notice: "Loading…", refreshing: false, search: "", filter: "all", picked: [], original: [], saving: false, saveError: "", ended: false },
  view: ctx => view(ctx.state),
  actions: {
    "skills-refresh": ctx => { if (leaveOk(ctx)) return loadChannels(ctx); return undefined; },
    "skills-channel": (ctx, action) => {
      // Keep the conversation shown when the person keeps their unsaved ticks: the select follows it.
      if (!leaveOk(ctx)) { ctx.set({}); return undefined; }
      try { globalThis.history?.replaceState?.(null, "", `#${action.value}`); } catch { /* the hash is a convenience */ }
      ctx.set({ current: action.value });
      return loadChannel(ctx);
    },
    "skills-search": (ctx, action) => ctx.set({ search: action.value }),
    "skills-filter": (ctx, action) => { const filter = FILTERS.find(([id]) => id === action.data.filter)?.[0]; if (filter) ctx.set({ filter }); },
    "skills-toggle": (ctx, action) => {
      const key = action.data.skill ?? "";
      ctx.set(state => ({ picked: action.checked ? [...state.picked.filter(k => k !== key), key] : state.picked.filter(k => k !== key), saveError: "" }));
      if (!isDirty(ctx.state)) clean();
    },
    "skills-discard": ctx => { ctx.set(state => ({ picked: state.original, saveError: "" })); clean(); },
    "skills-save": async ctx => {
      const state = ctx.state, data = state.data;
      if (!data || !isDirty(state) || state.saving || state.ended) return;
      const id = state.current;
      const selected = data.skills.filter(skill => !skill.locked && state.picked.includes(lower(skill.key))).map(skill => skill.key);
      ctx.set({ saving: true, saveError: "" });
      let notice: string;
      try {
        const saved = await api.post<SkillsSaved>(`/api/skills/${encodeURIComponent(id)}`, { selected });
        notice = text(isRecord(saved) ? saved.notice : "") || "Skills saved.";
      } catch (error) {
        if (ctx.state.ended) return;
        ctx.set({ saving: false, saveError: refusal(error) });
        // The ticks are still unsaved: the kit keeps the form dirty.
        throw new DOMException("The skills were not saved; the form keeps the ticks", "AbortError");
      }
      ctx.set({ saving: false });
      if (ctx.state.current !== id || ctx.state.ended) return;
      await loadChannel(ctx);
      const fresh = ctx.state.data;
      ctx.set(current => ({
        notice,
        channels: fresh ? (current.channels ?? []).map(c => (c.channelId === id ? { ...c, count: fresh.skills.filter(skill => skill.selected && skill.source !== "organization").length } : c)) : current.channels,
      }));
    },
  },
  enter(ctx) {
    unloadGuard = event => { if (isDirty(ctx.state) && !ctx.state.ended) { event.preventDefault(); event.returnValue = ""; } };
    globalThis.addEventListener("beforeunload", unloadGuard);
    return loadChannels(ctx);
  },
  leave() {
    if (unloadGuard) globalThis.removeEventListener("beforeunload", unloadGuard);
  },
});

const mounted = mountPage(chrome.main, page, watched);
// Nothing of the person's skills stays on screen once the session has ended.
chrome.onEnd(() => {
  generation++;
  mounted.ctx.set({ ended: true, channels: null, data: null, picked: [], original: [], saving: false, saveError: "", refreshing: false });
  clean();
});
