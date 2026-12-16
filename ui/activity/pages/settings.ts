// Activity → Settings: one page, one menu, two scopes switched at the top of the menu.
// - "Your settings": the person's own preferences and connections, which follow them into every
//   conversation (nobody else's runs use them). Served at settings, settings/email and
//   settings/connections(/new).
// - "Channel settings": what belongs to one conversation (its skills, connections, mailboxes, MCP
//   servers, variables, models, access and API tokens), the conversation picked under the switch
//   (../settings/channel-scope.ts). Served at settings/channels; the older Channels page's
//   address, channels, opens it too and keeps its `#<conversation>/<section>`.
// The sections are listed once, in their groups and scopes, in ../settings/nav.ts; the ones both
// scopes have keep their label and place, and switching scope keeps the section shown when the
// other scope has it.
//
// - The person's own settings come from GET /api/settings and go back as ONE change per POST (with
//   the session's CSRF token, through the kit's API client); the answer's settings replace the page's.
//   A refusal shows beside the form that caused it, keeping what was typed except write-only
//   fields, which are emptied as soon as a form is sent.
// - Copy that depends on the person's chat systems comes from their declared facts
//   (`boot.platforms`), never from a chat system's name.
// - When the session ends (an API call answers 401, the settings or the list of conversations are
//   refused on read, or a change is refused for the session rather than for a field) the page
//   stops, shows nothing of the person's settings or of any conversation and says how to sign in
//   again.
// - The page follows no live stream (it shows no feed, and a stream would hold one of the
//   person's few stream slots): it learns of a new release, and of the end of the session, from
//   the answers to its own calls.
import type { SettingsChange, SettingsChangeAnswer, UserSettings } from "../../contracts/settings.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { activitySurface, definePage, mountPage, type Surface } from "../../kit/page.ts";
import { platformCopy } from "../../kit/platform-copy.ts";
import { mountChrome, SESSION_ENDED } from "../chrome.ts";
import { DISCARD_SKILLS, emptySkillPicker, PERSONAL_SKILLS, skillsDirty } from "../skill-picker.ts";
import { PICKER_ID } from "../settings/conversation-picker.ts";
import { channelDirty, channelHref, channelQuestion, channelScope, type Ctx, emptyChannelScope, LIST_PATH, type PageState, readChannelHash } from "../settings/channel-scope.ts";
import { connections, initialConnections, stopConnections, viewTabs } from "../settings/connections.ts";
import { stopDirectConnections } from "../settings/direct-connections.ts";
import { email } from "../settings/email.ts";
import { currentTheme, general } from "../settings/general.ts";
import { mcps } from "../settings/mcps.ts";
import { initialSection, MOVED_SECTIONS, OWN_GROUP, type Scope, scopeSections, sectionById, sectionNav, type SectionId, type SettingsSection } from "../settings/nav.ts";
import { clearSecrets, empty, formOf, isRecord, type Section, type SectionAction, type SettingsPage, text } from "../settings/parts.ts";
import { skills } from "../settings/skills.ts";
import { DISCARD_DEPARTMENT_SKILLS, departmentSkillsDirty, emptyDepartmentSkills } from "../settings/department-skills.ts";
import { ssh } from "../settings/ssh.ts";
import { variables } from "../settings/variables.ts";
import { voice } from "../settings/voice.ts";
import { conversationAttention, latestSettingsAttention, NO_ATTENTION, readSettingsAttention, scopeAttention, SETTINGS_ATTENTION_EVENT } from "../../views/settings-attention.ts";

const surface = activitySurface();
const boot = surface.boot!;
const app = document.getElementById("cg-app");
if (!app) throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });

// The session's API, watched: any 401, the settings themselves or the list of conversations
// refused, or a change to the person's settings refused with no field it is about (an origin or
// CSRF mismatch, access ended: a refusal of the change itself always names its field, ""
// included), ends the page. (A refusal about one conversation is about that conversation, not the
// session.)
const ended = (method: string, path: string, error: unknown) => error instanceof ApiError
  && (error.status === 401 || (error.status === 403 && path === LIST_PATH) || (path === "/api/settings" && error.status === 403
    && (method === "GET" || !(isRecord(error.body) && Object.hasOwn(error.body, "field")))));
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

// The person's own sections.
type OwnId = "general" | "voice" | "connections" | "email" | "mcps" | "variables" | "skills" | "ssh";
const SECTIONS: Readonly<Record<OwnId, Section>> = { general, voice, connections, email, mcps, variables, skills, ssh };
const sectionOf = (id: SectionId): Section => (Object.hasOwn(SECTIONS, id) ? SECTIONS[id as OwnId] : general);
const platforms = platformCopy(boot.platforms);
const scope = channelScope({ api, boot, platforms, ended: () => chrome.ended });
// What leaving the section shown throws away, and whether the person agreed to it.
const dirty = (state: PageState): boolean => !state.ended && (state.scope === "channel" ? channelDirty(state)
  : state.section === "skills" && (skillsDirty(state.skills) || departmentSkillsDirty(state.departments)));
const leaveOk = (state: PageState): boolean => !dirty(state) || !globalThis.confirm
  || globalThis.confirm(state.scope === "channel" ? channelQuestion(state) : departmentSkillsDirty(state.departments) ? DISCARD_DEPARTMENT_SKILLS : DISCARD_SKILLS);
// Where the page was opened: the channel scope's own path, or the older Channels page's.
const CHANNEL_PATH = /\/(?:settings\/)?channels\/?$/;
const openedInChannels = CHANNEL_PATH.test(location.pathname);
// The conversation channel scope showed last in this tab: the scope switch opens it again.
let lastChannel = "";
const LOAD_FAILED = "Settings couldn’t load. Refresh the page to try again.";
const NOT_SAVED = "That change couldn’t be saved. Please try again.";

// The answer as this page reads it: the parts it shows, each defaulted when missing.
function readSettings(value: unknown): UserSettings {
  if (!isRecord(value) || !isRecord(value.account)) throw new TypeError("The settings have no account");
  const part = <T>(key: string, fallback: T): T => (isRecord(value[key]) ? value[key] as T : fallback);
  const links = part<Partial<UserSettings["connections"]>>("connections", {});
  return {
    ...(value as unknown as UserSettings),
    account: { id: text(value.account.id), name: text(value.account.name), role: text(value.account.role) as UserSettings["account"]["role"] },
    general: part("general", {} as UserSettings["general"]),
    connections: { composioMode: links.composioMode === "sdk" ? "sdk" : "personal", composio: isRecord(links.composio) ? links.composio : {}, email: Array.isArray(links.email) ? links.email : [] },
    mcps: part("mcps", { limit: 0, servers: [] }),
    variables: Array.isArray(value.variables) ? value.variables as UserSettings["variables"] : [],
    ssh: part("ssh", { max: 0, keys: [] }),
  };
}

// Why a change was refused, in the server's words when it gave a reason for this form.
function refusalOf(error: unknown): string {
  if (error instanceof ApiError && isRecord(error.body) && typeof error.body.error === "string" && error.body.error
    && (error.status === 400 || (error.status === 403 && Object.hasOwn(error.body, "field")))) return error.body.error;
  return NOT_SAVED;
}

function settingsPage(ctx: Ctx): SettingsPage {
  return {
    api, boot,
    state: () => ctx.state,
    set: fields => ctx.set(fields),
    confirm: question => !globalThis.confirm || globalThis.confirm(question),
    async send(change: SettingsChange, from?: ActionEvent) {
      if (ctx.state.busy || ctx.state.ended) return false;
      const form = from ? formOf(from) : null;
      const id = form?.dataset.form ?? "";
      // What was typed, kept for a refusal; never a write-only field.
      const secret = new Set(Array.from(form?.querySelectorAll<HTMLInputElement>("[data-secret]") ?? []).map(control => control.name));
      const typed = Object.fromEntries(Object.entries(from?.values ?? {}).filter(([name, typedValue]) => !secret.has(name) && typeof typedValue === "string")) as Record<string, string>;
      ctx.set({ busy: true, notice: "", noticeKind: "", formError: null, draft: id ? { form: id, values: typed } : null });
      // The value is in the request now: the page keeps no copy of it.
      clearSecrets(form);
      try {
        const answer = await api.post<SettingsChangeAnswer>("/api/settings", change);
        const settings = readSettings(isRecord(answer) ? answer.settings : null);
        form?.reset();
        ctx.set({ settings, busy: false, editing: null, draft: null, notice: text(answer.notice) || "Saved.", noticeKind: "ok" });
        return true;
      } catch (error) {
        if (chrome.ended || ctx.state.ended) return false;
        const message = refusalOf(error);
        ctx.set(id ? { busy: false, formError: { form: id, message } } : { busy: false, notice: message, noticeKind: "error" });
        return false;
      }
    },
  };
}

// Open one of the person's own sections (switching to your scope when another is shown). False
// when the person kept their unsaved changes instead.
function open(ctx: Ctx, id: SectionId, { push = false }: { push?: boolean } = {}): boolean {
  const section = sectionById(boot.features, id, "you");
  if (!section?.path) return false;
  const moving = ctx.state.scope !== "you";
  // Keep the section shown when the person keeps their unsaved changes.
  if ((moving || section.id !== ctx.state.section) && !leaveOk(ctx.state)) { ctx.set({}); return false; }
  // The skill picker shows one id at a time: the person's own are read again here, and the
  // conversation left is the one the switch brings back.
  if (ctx.state.scope === "you" && ctx.state.section === "connections" && section.id !== "connections") stopDirectConnections();
  if (moving) { lastChannel = ctx.state.channelId; scope.clear(ctx); }
  ctx.set({ scope: "you", section: section.id, editing: null, notice: "", noticeKind: "", formError: null, draft: null, busy: false });
  globalThis.history?.[push && moving ? "pushState" : "replaceState"]?.(null, "", boot.base + section.path);
  const entered = sectionOf(section.id).enter?.(settingsPage(ctx));
  if (entered instanceof Promise) entered.catch(error => console.error(error));
  return true;
}

// Show one conversation's section (`channelId` "": the first of the list). False when the person
// kept their unsaved changes instead.
function openChannel(ctx: Ctx, channelId: string, id: SectionId, options: { push?: boolean; replace?: boolean } = {}): boolean {
  if (ctx.state.ended) return false;
  // No conversation named: the first of the list when it is known (else it opens once the list is read).
  const fallback = channelId ? "" : scope.defaultChannel(ctx.state);
  if (fallback) {
    const channel = ctx.state.list?.find(item => item.channelId === fallback) ?? null;
    return openChannel(ctx, fallback, scope.sectionFor(channel, id), { ...options, replace: true });
  }
  if (ctx.state.scope === "channel" && channelId === ctx.state.channelId && id === ctx.state.section) return true;
  if (!leaveOk(ctx.state)) { ctx.set({}); return false; }
  if (ctx.state.scope === "you" && ctx.state.section === "connections") stopDirectConnections();
  scope.show(ctx, channelId, id, options);
  if (!ctx.state.list) void scope.loadList(ctx);
  return true;
}

// The scope switch: the section shown stays when the other scope has it.
function switchScope(ctx: Ctx, next: Scope): void {
  if (ctx.state.ended || next === ctx.state.scope) return;
  const keep = (list: readonly SettingsSection[]) => list.some(section => section.id === ctx.state.section);
  if (next === "you") { open(ctx, keep(scopeSections(boot.features, "you")) ? ctx.state.section : "general", { push: true }); return; }
  // The conversation shown last in this tab, if any, else the first of the list.
  openChannel(ctx, lastChannel, keep(scopeSections(boot.features, "channel")) ? ctx.state.section : "skills");
}

async function load(ctx: Ctx): Promise<void> {
  try {
    const settings = readSettings(await api.get("/api/settings", { signal: ctx.signal }));
    ctx.set({ settings, loadFailed: false });
  } catch (error) {
    if ((error as Error)?.name === "AbortError" || chrome.ended) return;
    ctx.set({ loadFailed: true, notice: LOAD_FAILED, noticeKind: "error" });
  }
}

function status(state: PageState): Child {
  const message = state.ended ? SESSION_ENDED : state.notice;
  const kind = state.ended ? "error" : state.noticeKind;
  return h("div", { class: ["settings-status", kind], attrs: { id: "settings-status", role: "status", hidden: !message }, aria: { live: "polite" } },
    message,
    state.ended ? [" ", h("a", { class: "settings-signin", attrs: { href: "/activity/login" } }, "Sign in")] : null);
}

// The menu: the scope switch, the conversation picker in channel scope, and the scope's sections.
function menu(state: PageState): Child {
  const locked = state.busy || state.ended;
  const channel = state.scope === "channel";
  const listed = channel ? scope.sections(state) : scopeSections(boot.features, "you");
  // The red counts: lapsed connections on Connections, skill requests to decide on Skills.
  const counts = channel ? conversationAttention(state.attention, state.channelId) : state.attention.you;
  const link = (section: SettingsSection) => ({
    label: section.label, current: section.id === state.section,
    href: channel ? channelHref(boot.base, state.channelId, section.id) : boot.base + (section.path ?? "/settings"),
    data: { action: "section", section: section.id, key: section.id },
    attention: section.id === "connections" ? counts.connections : section.id === "skills" ? counts.skills : 0,
  });
  const nav = sectionNav("settings-nav", channel ? "This conversation’s sections" : "Your sections", [
    { id: "", label: "", links: listed.filter(section => section.group === "").map(link) },
    { id: "own", label: OWN_GROUP[state.scope], links: listed.filter(section => section.group === "own").map(link) },
  ]);
  return h("div", { class: "settings-menu", attrs: { id: "settings-menu" }, dataset: { scope: state.scope } },
    viewTabs("Whose settings", [["you", "Your settings", scopeAttention(state.attention, "you")], ["channel", "Channel settings", scopeAttention(state.attention, "channel")]],
      state.scope, "settings-scope", state.ended),
    channel && !state.ended ? scope.picker(state, locked) : null,
    nav);
}

function view(state: PageState): Child {
  const current = state.section;
  const locked = state.busy || state.ended;
  const channel = state.scope === "channel";
  let body: Child[] = [];
  if (state.ended) body = [];
  else if (channel) body = scope.panel(state);
  else if (!state.settings) body = [empty(state.loadFailed ? "" : "Loading your settings…")];
  else body = sectionOf(current).view({ state, data: state.settings, boot, platforms, locked });
  return h("section", { class: "settings-page", aria: { label: "Settings" }, dataset: { scope: state.scope } },
    h("div", { class: "settings-head" },
      h("h1", null, "Settings"),
      h("p", { class: "settings-copy" }, channel ? scope.heading(state)
        : "Your own preferences and connections. They follow you into every conversation; nobody else's runs use them.")),
    status(state),
    h("div", { class: "settings-layout scoped" },
      menu(state),
      h("div", { class: "settings-panel", attrs: { id: "settings-panel" }, aria: { busy: state.busy }, dataset: { section: channel && !state.channelId ? "list" : current, scope: state.scope } }, body)));
}

// Every section's actions, by name, plus the page's own. A name both scopes use runs the one of
// the scope shown.
const sectionActions: Record<string, SectionAction> = {};
for (const section of Object.values(SECTIONS)) Object.assign(sectionActions, section.actions ?? {});
const scoped = (name: string) => (ctx: Ctx, action: ActionEvent): unknown => {
  if (ctx.state.scope === "channel") return scope.actions[name]?.(ctx, action);
  const own = sectionActions[name];
  return own ? run(ctx, own, action) : undefined;
};

// A section's action. A form whose change was refused still holds what the person typed: its
// submit ends in a quiet rejection (an AbortError, which the kit does not report) so the kit keeps
// the form dirty, and a revoked release blocks instead of reloading the tab under it.
function run(ctx: Ctx, handler: SectionAction, action: ActionEvent): unknown {
  if (ctx.state.ended) return undefined;
  const result = handler(settingsPage(ctx), action);
  if (action.type !== "submit" || !(result instanceof Promise)) return result;
  return result.then(saved => {
    if (saved === false && !ctx.state.ended && !chrome.ended) throw new DOMException("The change was refused; the form keeps what was typed", "AbortError");
    return saved;
  });
}

let hashListener: (() => void) | null = null;
let popListener: (() => void) | null = null;
let unloadGuard: ((event: BeforeUnloadEvent) => void) | null = null;
let attentionListener: ((event: Event) => void) | null = null;
let themeWatch: MutationObserver | null = null;
let escapeListener: ((event: KeyboardEvent) => void) | null = null;
const start = openedInChannels ? readChannelHash(location.hash) : null;
// The URL as the page reads it now: your scope's section or a conversation's.
const readUrl = (): { scope: Scope; channelId: string; section: SectionId } | null => {
  if (CHANNEL_PATH.test(location.pathname)) { const at = readChannelHash(location.hash); return { scope: "channel", ...at }; }
  const named = String(location.hash || "").replace(/^#/, "");
  const section = sectionById(boot.features, named, "you");
  return section ? { scope: "you", channelId: "", section: section.id } : null;
};
const page = definePage<PageState, Record<string, never>>({
  id: "settings",
  data: {},
  initial: {
    scope: start ? "channel" : "you",
    section: start ? start.section : initialSection(boot.features, location.hash, boot.sub),
    settings: null, loadFailed: false, busy: false, ended: false, notice: "", noticeKind: "", editing: null, formError: null, draft: null,
    theme: currentTheme(),
    tokens: { channels: null, channelId: start?.channelId ?? "", list: null, loading: false, message: "" },
    connections: initialConnections(boot.sub.connectionsNew),
    skills: emptySkillPicker(),
    departments: emptyDepartmentSkills(),
    ...emptyChannelScope(start?.channelId ?? ""),
    attention: latestSettingsAttention(),
  },
  view: ctx => view(ctx.state),
  actions: {
    ...Object.fromEntries([...new Set([...Object.keys(sectionActions), ...Object.keys(scope.actions)])].map(name => [name, scoped(name)])),
    section: (ctx, action) => {
      action.event.preventDefault();
      if (ctx.state.ended) return;
      const id = (action.data.section ?? "") as SectionId;
      if (ctx.state.scope === "channel") { if (scope.sections(ctx.state).some(section => section.id === id)) openChannel(ctx, ctx.state.channelId, id); return; }
      open(ctx, id || "general");
    },
    "settings-scope": (ctx, action) => switchScope(ctx, action.data.tab === "channel" ? "channel" : "you"),
    // A conversation picked from the selector opens on the section shown, when it has it (a direct
    // message has no Access section: picking one from Access opens its Skills).
    "channel-choose": (ctx, action) => {
      action.event.preventDefault();
      const channelId = action.data.channel ?? "";
      const channel = ctx.state.list?.find(item => item.channelId === channelId) ?? null;
      if (channelId === ctx.state.channelId) { ctx.set({ pickerOpen: false, query: "" }); return; }
      if (!openChannel(ctx, channelId, scope.sectionFor(channel, ctx.state.section))) ctx.set({ pickerOpen: false });
    },
    "cancel-edit": ctx => ctx.set({ editing: null, formError: null, draft: null }),
  },
  enter(ctx) {
    // A section that moved: an older link opens it where it is now.
    const named = String(location.hash || "").replace(/^#/, "");
    if (!start && Object.hasOwn(MOVED_SECTIONS, named)) { location.replace(boot.base + MOVED_SECTIONS[named]); return undefined; }
    // The person's own skills: an older link to the Skills page's "Only me" opens them in your scope.
    if (start?.channelId === PERSONAL_SKILLS) { location.replace(`${boot.base}/settings#skills`); return undefined; }
    // The older Channels page's address: the same conversation and section, at this page's own.
    if (start) globalThis.history?.replaceState?.(null, "", channelHref(boot.base, start.channelId, start.section));
    unloadGuard = event => { if (dirty(ctx.state)) { event.preventDefault(); event.returnValue = ""; } };
    globalThis.addEventListener("beforeunload", unloadGuard);
    // Back/forward and edited links: follow them without a reload. The person who keeps unsaved
    // changes keeps them, and the URL goes back to what is shown.
    const follow = () => {
      const next = readUrl();
      const state = ctx.state;
      if (!next || state.ended) return;
      if (next.scope === "channel" && next.channelId === PERSONAL_SKILLS) { open(ctx, "skills"); return; }
      if (next.scope === state.scope && next.section === state.section && next.channelId === state.channelId) return;
      const moved = next.scope === "channel" ? openChannel(ctx, next.channelId, next.section, { push: false }) : open(ctx, next.section);
      if (!moved) globalThis.history?.replaceState?.(null, "", state.scope === "channel" ? channelHref(boot.base, state.channelId, state.section)
        : boot.base + (sectionById(boot.features, state.section, "you")?.path ?? "/settings"));
    };
    hashListener = () => {
      const next = String(location.hash || "").replace(/^#/, "");
      if (!CHANNEL_PATH.test(location.pathname) && Object.hasOwn(MOVED_SECTIONS, next)) return void location.replace(boot.base + MOVED_SECTIONS[next]);
      follow();
    };
    popListener = follow;
    globalThis.addEventListener("hashchange", hashListener);
    globalThis.addEventListener("popstate", popListener);
    // The chrome's count of what needs attention, drawn again on the menu.
    attentionListener = event => { if (!ctx.state.ended) ctx.set({ attention: readSettingsAttention((event as CustomEvent).detail) }); };
    globalThis.addEventListener(SETTINGS_ATTENTION_EVENT, attentionListener);
    // Escape closes the conversation selector's list and gives the focus back to its button.
    escapeListener = event => {
      if (event.key !== "Escape" || !ctx.state.pickerOpen) return;
      event.preventDefault();
      ctx.set({ pickerOpen: false, query: "" });
      (document.getElementById(PICKER_ID) as HTMLButtonElement | null)?.focus();
    };
    document.addEventListener("keydown", escapeListener);
    // The header's theme switch and General's select show one choice.
    themeWatch = new MutationObserver(() => { if (ctx.state.theme !== currentTheme()) ctx.set({ theme: currentTheme() }); });
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    if (start) {
      scope.show(ctx, start.channelId, start.section, { push: false, fresh: true });
      void scope.loadList(ctx);
    } else {
      const entered = sectionOf(ctx.state.section).enter?.(settingsPage(ctx));
      if (entered instanceof Promise) entered.catch(error => console.error(error));
      // The conversations, read ahead, so Channel settings opens its first one without a wait.
      void scope.loadList(ctx);
    }
    return load(ctx);
  },
  leave() {
    stopDirectConnections();
    if (hashListener) globalThis.removeEventListener("hashchange", hashListener);
    if (popListener) globalThis.removeEventListener("popstate", popListener);
    if (unloadGuard) globalThis.removeEventListener("beforeunload", unloadGuard);
    if (attentionListener) globalThis.removeEventListener(SETTINGS_ATTENTION_EVENT, attentionListener);
    themeWatch?.disconnect();
    if (escapeListener) document.removeEventListener("keydown", escapeListener);
  },
});

const mounted = mountPage(chrome.main, page, watched);
// Nothing of the person's settings stays on screen once the session has ended.
chrome.onEnd(() => {
  stopConnections();
  scope.clear(mounted.ctx);
  mounted.ctx.set({ ended: true, busy: false, settings: null, editing: null, draft: null, formError: null,
    tokens: { channels: null, channelId: "", list: null, loading: false, message: "" }, connections: initialConnections(false), skills: emptySkillPicker(), departments: emptyDepartmentSkills(), ...emptyChannelScope(), attention: NO_ATTENTION });
  // The page's own dialogs only: the kit's release messages stay.
  for (const dialog of Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]:not([data-cg-kit])"))) dialog.close();
});
