// Activity → Settings: the person's own preferences and connections, which follow them into every
// conversation (nobody else's runs use them). Served at settings, settings/email and
// settings/connections(/new); the sections are listed once, in their groups, in
// ../settings/nav.ts and each is its own module. What belongs to one conversation (its skills,
// connections, models, access, variables and API tokens) is on the Channels page, which the
// navigation links to.
//
// - Everything comes from GET /api/settings and goes back as ONE change per POST (with the
//   session's CSRF token, through the kit's API client); the answer's settings replace the page's.
//   A refusal shows beside the form that caused it, keeping what was typed except write-only
//   fields, which are emptied as soon as a form is sent.
// - Copy that depends on the person's chat systems comes from their declared facts
//   (`boot.platforms`), never from a chat system's name.
// - When the session ends (an API call answers 401, the settings are refused on read, or a change
//   is refused for the session rather than for a field) the page stops, shows nothing of the
//   person's settings and says how to sign in again.
// - The page follows no live stream (it shows no feed, and a stream would hold one of the
//   person's few stream slots): it learns of a new release, and of the end of the session, from
//   the answers to its own calls.
import type { SettingsChange, SettingsChangeAnswer, UserSettings } from "../../contracts/settings.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { activitySurface, definePage, mountPage, type PageContext, type Surface } from "../../kit/page.ts";
import { platformCopy } from "../../kit/platform-copy.ts";
import { mountChrome, SESSION_ENDED } from "../chrome.ts";
import { DISCARD_SKILLS, emptySkillPicker, skillsDirty } from "../skill-picker.ts";
import { connections, initialConnections, stopConnections } from "../settings/connections.ts";
import { email } from "../settings/email.ts";
import { currentTheme, general } from "../settings/general.ts";
import { mcps } from "../settings/mcps.ts";
import { initialSection, MOVED_SECTIONS, pageSections, SECTION_GROUPS, sectionById, settingsSections, type SectionId } from "../settings/nav.ts";
import { clearSecrets, empty, formOf, isRecord, type Section, type SectionAction, type SettingsPage, type SettingsState, text } from "../settings/parts.ts";
import { skills } from "../settings/skills.ts";
import { ssh } from "../settings/ssh.ts";
import { variables } from "../settings/variables.ts";
import { voice } from "../settings/voice.ts";

const surface = activitySurface();
const boot = surface.boot!;
const app = document.getElementById("cg-app");
if (!app) throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });

// The session's API, watched: any 401, the settings themselves refused, or a change refused with
// no field it is about (an origin or CSRF mismatch, access ended: a refusal of the change itself
// always names its field, "" included), ends the page. (A conversation's API tokens refused is
// about that conversation, not the session.)
const ended = (method: string, path: string, error: unknown) => error instanceof ApiError
  && (error.status === 401 || (path === "/api/settings" && error.status === 403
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

const SECTIONS: Readonly<Record<Exclude<SectionId, "channels">, Section>> = { general, voice, connections, email, mcps, variables, skills, ssh };
const sectionOf = (id: SectionId): Section => SECTIONS[id as Exclude<SectionId, "channels">] ?? general;
// Unsaved skill ticks are thrown away only when the person agrees.
const leaveOk = (state: SettingsState): boolean => state.section !== "skills" || !skillsDirty(state.skills) || !globalThis.confirm || globalThis.confirm(DISCARD_SKILLS);
const platforms = platformCopy(boot.platforms);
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

type Ctx = PageContext<SettingsState, Record<string, never>>;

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

function open(ctx: Ctx, id: SectionId): void {
  const section = sectionById(boot.features, id);
  if (!section) return;
  // Keep the section shown when the person keeps their unsaved ticks.
  if (section.id !== ctx.state.section && !leaveOk(ctx.state)) return void ctx.set({});
  ctx.set({ section: section.id, editing: null, notice: "", noticeKind: "", formError: null, draft: null });
  globalThis.history?.replaceState?.(null, "", boot.base + section.path);
  const entered = sectionOf(section.id).enter?.(settingsPage(ctx));
  if (entered instanceof Promise) entered.catch(error => console.error(error));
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

function status(state: SettingsState): Child {
  const message = state.ended ? SESSION_ENDED : state.notice;
  const kind = state.ended ? "error" : state.noticeKind;
  return h("div", { class: ["settings-status", kind], attrs: { id: "settings-status", role: "status", hidden: !message }, aria: { live: "polite" } },
    message,
    state.ended ? [" ", h("a", { class: "settings-signin", attrs: { href: "/activity/login" } }, "Sign in")] : null);
}

function view(state: SettingsState): Child {
  const current = state.section;
  const listed = settingsSections(boot.features);
  const nav = h("nav", { class: "settings-nav", attrs: { id: "settings-nav" }, aria: { label: "Settings sections" } },
    SECTION_GROUPS.map(group => {
      const sections = listed.filter(section => section.group === group.id);
      if (!sections.length) return null;
      return h("div", { class: "settings-nav-group", attrs: { role: "group" }, aria: group.label ? { label: group.label } : undefined, dataset: { key: `group:${group.id}`, group: group.id } },
        group.label ? h("p", { class: "settings-nav-heading" }, group.label) : null,
        sections.map(section => h("a", {
          class: "settings-tab", attrs: { href: boot.base + section.path },
          aria: section.id === current ? { current: "page" } : undefined,
          dataset: { section: section.id, key: section.id, ...(section.page ? {} : { action: "section" }) },
        }, section.label)));
    }));
  const locked = state.busy || state.ended;
  let body: Child[] = [];
  if (state.ended) body = [];
  else if (!state.settings) body = [empty(state.loadFailed ? "" : "Loading your settings…")];
  else body = sectionOf(current).view({ state, data: state.settings, boot, platforms, locked });
  return h("section", { class: "settings-page", aria: { label: "Settings" } },
    h("div", { class: "settings-head" },
      h("h1", null, "Settings"),
      h("p", { class: "settings-copy" }, "Your own preferences and connections. They follow you into every conversation; nobody else's runs use them. A conversation's own setup is on the Channels page.")),
    status(state),
    h("div", { class: "settings-layout" },
      nav,
      h("div", { class: "settings-panel", attrs: { id: "settings-panel" }, aria: { busy: state.busy }, dataset: { section: current } }, body)));
}

// Every section's actions, by name, plus the page's own.
const sectionActions: Record<string, SectionAction> = {};
for (const section of Object.values(SECTIONS)) Object.assign(sectionActions, section.actions ?? {});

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
let unloadGuard: ((event: BeforeUnloadEvent) => void) | null = null;
let themeWatch: MutationObserver | null = null;
const page = definePage<SettingsState, Record<string, never>>({
  id: "settings",
  data: {},
  initial: {
    section: initialSection(boot.features, location.hash, boot.sub),
    settings: null, loadFailed: false, busy: false, ended: false, notice: "", noticeKind: "", editing: null, formError: null, draft: null,
    theme: currentTheme(),
    tokens: { channels: null, channelId: "", list: null, loading: false, message: "" },
    connections: initialConnections(boot.sub.connectionsNew),
    skills: emptySkillPicker(),
  },
  view: ctx => view(ctx.state),
  actions: {
    ...Object.fromEntries(Object.entries(sectionActions).map(([name, handler]) => [name, (ctx: Ctx, action: ActionEvent) => run(ctx, handler, action)])),
    section: (ctx, action) => { if (!ctx.state.ended) open(ctx, (action.data.section ?? "general") as SectionId); },
    "cancel-edit": ctx => ctx.set({ editing: null, formError: null, draft: null }),
  },
  enter(ctx) {
    // A section that moved to another page: an older link opens it there.
    const named = String(location.hash || "").replace(/^#/, "");
    if (Object.hasOwn(MOVED_SECTIONS, named)) { location.replace(boot.base + MOVED_SECTIONS[named]); return undefined; }
    unloadGuard = event => { if (!ctx.state.ended && ctx.state.section === "skills" && skillsDirty(ctx.state.skills)) { event.preventDefault(); event.returnValue = ""; } };
    globalThis.addEventListener("beforeunload", unloadGuard);
    // Back/forward and edited links change only the hash: follow them without a reload.
    hashListener = () => {
      const next = String(location.hash || "").replace(/^#/, "");
      if (Object.hasOwn(MOVED_SECTIONS, next)) return void location.replace(boot.base + MOVED_SECTIONS[next]);
      if (next !== ctx.state.section && pageSections(boot.features).some(section => section.id === next)) open(ctx, next as SectionId);
    };
    globalThis.addEventListener("hashchange", hashListener);
    // The header's theme switch and General's select show one choice.
    themeWatch = new MutationObserver(() => { if (ctx.state.theme !== currentTheme()) ctx.set({ theme: currentTheme() }); });
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const entered = sectionOf(ctx.state.section).enter?.(settingsPage(ctx));
    if (entered instanceof Promise) entered.catch(error => console.error(error));
    return load(ctx);
  },
  leave() {
    if (hashListener) globalThis.removeEventListener("hashchange", hashListener);
    if (unloadGuard) globalThis.removeEventListener("beforeunload", unloadGuard);
    themeWatch?.disconnect();
  },
});

const mounted = mountPage(chrome.main, page, watched);
// Nothing of the person's settings stays on screen once the session has ended.
chrome.onEnd(() => {
  stopConnections();
  mounted.ctx.set({ ended: true, busy: false, settings: null, editing: null, draft: null, formError: null,
    tokens: { channels: null, channelId: "", list: null, loading: false, message: "" }, connections: initialConnections(false), skills: emptySkillPicker() });
  // The page's own dialogs only: the kit's release messages stay.
  for (const dialog of Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]:not([data-cg-kit])"))) dialog.close();
});
