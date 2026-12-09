// Activity → Channels: the setup of the conversations a person works in, one conversation at a
// time. The page lists them (their own direct messages first); opening one shows what belongs to
// that conversation, part by part, in the layout, navigation, cards and rows of Activity →
// Settings (the same components, never a copy):
//
//   Skills          the skills every run there loads                  (../skill-picker.ts)
//   Connections     its own Composio account (composio-agent): the
//                   applications as Settings' cards with their logos   (../channels/connections.ts)
//   Email accounts  its mailboxes                                      (../channels/connections.ts)
//   MCP servers     its own MCP servers, the catalog's servers and the
//                   Make toolbox                                       (../channels/connections.ts)
//   Variables       environment variables every run there receives    (../settings/variables.ts)
//   Models          the default harness, license, model and effort, and
//                   the conversation's mode and options                (../channels/models.ts)
//   Access          who may use the agent there and who manages it     (../channels/access.ts)
//   API tokens      tokens that start runs there over the HTTP run API (../settings/api-tokens.ts)
//
// What is the person's own (their connections, variables, skills, SSH keys) is on Settings, which
// the navigation links to.
//
// - The conversation and the part travel in the URL's hash (`channels#<conversation>/<part>`), so
//   a link opens one part of one conversation; `channels#<conversation>` opens its skills, which
//   is what a link to the older Skills page named.
// - The page decides nothing about who may change what. It shows what the server sent (a setting
//   that cannot be changed comes with the server's reason), and every change is asked of the
//   server, which checks the session, the conversation and the person's role again.
// - A secret is write-only: the page shows the last four characters at most, never fills a secret
//   field in and empties it as soon as its form is sent.
// - When the session ends the page stops and shows nothing of any conversation.
import type { ChannelChangeAnswer, ChannelSetup, ChannelSummary } from "../../contracts/channels.ts";
import type { SettingsChange, UserSettings } from "../../contracts/settings.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { activitySurface, definePage, mountPage, type PageContext, type Surface } from "../../kit/page.ts";
import { platformCopy } from "../../kit/platform-copy.ts";
import { type AccessHost, type AccessState, accessActions, accessDirty, accessView, emptyAccess, loadAccess } from "../channels/access.ts";
import { type AppsState, type ChannelConnectionsPage, connectionsActions, connectionsView, emptyApps, enterConnections, hasMailboxes, mailboxesView, serversView } from "../channels/connections.ts";
import { emptyModels, loadModels, type ModelsHost, type ModelsState, modelsActions, modelsDirty, modelsView } from "../channels/models.ts";
import { mountChrome, SESSION_ENDED } from "../chrome.ts";
import { apiTokensSection } from "../settings/api-tokens.ts";
import { initialConnections } from "../settings/connections.ts";
import { sectionNav } from "../settings/nav.ts";
import { card, clearSecrets, empty, formOf, isRecord, type Section, type SectionAction, type SettingsState, text } from "../settings/parts.ts";
import { variablesSection } from "../settings/variables.ts";
import { DISCARD_SKILLS, emptySkillPicker, loadSkills, PERSONAL_SKILLS, resetSkills, type SkillPickerHost, skillPickerActions, skillPickerView, skillsDirty } from "../skill-picker.ts";

const surface = activitySurface();
const boot = surface.boot!;
const app = document.getElementById("cg-app");
if (!app) throw new Error("The page has no #cg-app");
const chrome = mountChrome(app, surface, { connection: false });

const LIST_PATH = "/api/channels";
const NO_ACCESS = "You no longer have access to that conversation.";
const NOT_SAVED = "That change couldn’t be saved. Please try again.";
const DISCARD = "Discard your unsaved changes?";

// The session's API, watched: any 401, or the list of conversations itself refused, ends the
// page. A refusal about one conversation is about that conversation, not the session.
const request: Api["request"] = async (method, path, body, options) => {
  try {
    return await surface.api.request(method, path, body, options);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || (error.status === 403 && path === LIST_PATH))) chrome.end();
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
const platforms = platformCopy(boot.platforms);

// ---------------------------------------------------------------------------------------------
// The parts of one conversation.

// In the groups of the navigation, as Settings groups its sections: what the agent has there,
// then how it runs and who may use it, then a link to what is the person's own.
const TABS = [
  { id: "skills", label: "Skills", group: "" },
  { id: "connections", label: "Connections", group: "" },
  { id: "email", label: "Email accounts", group: "" },
  { id: "mcps", label: "MCP servers", group: "" },
  { id: "variables", label: "Variables", group: "" },
  { id: "models", label: "Models", group: "runs" },
  { id: "access", label: "Access", group: "runs" },
  { id: "tokens", label: "API tokens", group: "runs" },
] as const;
const GROUPS = [{ id: "", label: "" }, { id: "runs", label: "Runs and access" }, { id: "yours", label: "Your settings" }] as const;
type TabId = typeof TABS[number]["id"];
const isTab = (value: string): value is TabId => TABS.some(tab => tab.id === value);
// A direct message has no access settings (its own person is the one who uses it) and no
// mailboxes of its own; a gateway without email accounts has no mailboxes at all.
const tabsOf = (channel: Pick<ChannelSummary, "personal"> | null) => TABS.filter(tab => (tab.id !== "access" || !channel?.personal)
  && (tab.id !== "email" || hasMailboxes(channel, boot.features.emailAccounts === true)));

interface ChannelsState extends SettingsState {
  // The conversations the person may set up; null until they are read.
  list: ChannelSummary[] | null;
  listFailed: string;
  query: string;
  // The conversation shown ("" for the list), the part of it, and what it is set up with.
  channelId: string;
  tab: TabId;
  // Skill requests waiting for a decision, by conversation (from the skills routes).
  waiting: Readonly<Record<string, number>>;
  setup: ChannelSetup | null;
  setupFailed: string;
  models: ModelsState;
  access: AccessState;
  apps: AppsState;
}
type Ctx = PageContext<ChannelsState, Record<string, never>>;

const variables: Section = variablesSection({
  title: "This conversation’s variables",
  copy: "Environment variables every run in this conversation receives, whoever starts it. Values are write-only: nobody can read them back here. Your own variables are in Settings.",
});
const tokens: Section = apiTokensSection({ picker: false });

// Where the URL points: `#<conversation>` or `#<conversation>/<part>`, the conversation encoded.
function readHash(hash: string): { channelId: string; tab: TabId } {
  const raw = String(hash || "").replace(/^#/, "");
  const decode = (value: string) => { try { return decodeURIComponent(value); } catch { return ""; } };
  const cut = raw.lastIndexOf("/");
  const last = cut >= 0 ? raw.slice(cut + 1) : "";
  if (cut > 0 && isTab(last)) return { channelId: decode(raw.slice(0, cut)), tab: last };
  return { channelId: decode(raw), tab: "skills" };
}
const hashOf = (channelId: string, tab: TabId) => (channelId ? `#${encodeURIComponent(channelId)}${tab === "skills" ? "" : `/${tab}`}` : "");
const hrefOf = (channelId: string, tab: TabId = "skills") => `${boot.base}/channels${hashOf(channelId, tab)}`;

function readSummary(value: unknown): ChannelSummary | null {
  if (!isRecord(value) || typeof value.channelId !== "string" || !value.channelId) return null;
  const can = isRecord(value.can) ? value.can : {};
  return {
    channelId: value.channelId, name: text(value.name) || value.channelId, personal: value.personal === true, linked: value.linked === true,
    skills: typeof value.skills === "number" && Number.isFinite(value.skills) ? value.skills : 0,
    can: { manage: can.manage === true, connections: can.connections === true, admin: can.admin === true },
  };
}

// The setup as this page reads it: every part defaulted when missing.
function readSetup(value: unknown): ChannelSetup {
  const summary = readSummary(value);
  if (!summary || !isRecord(value)) throw new TypeError("The conversation's setup has no id");
  const links = isRecord(value.connections) ? value.connections : {};
  const mcps = isRecord(value.mcps) ? value.mcps : {};
  const list = <T>(items: unknown): T[] => (Array.isArray(items) ? items.filter(isRecord) as T[] : []);
  return {
    ...summary,
    sharedWith: typeof value.sharedWith === "string" && value.sharedWith ? value.sharedWith : null,
    followsDefault: value.followsDefault === true,
    variables: list(value.variables),
    variableLimit: typeof value.variableLimit === "number" ? value.variableLimit : 0,
    mcps: { limit: typeof mcps.limit === "number" ? mcps.limit : 0, servers: list(mcps.servers) },
    connections: {
      composioMode: links.composioMode === "sdk" ? "sdk" : "personal",
      composio: isRecord(links.composio) ? links.composio : {},
      make: isRecord(links.make) ? links.make : {},
      email: list(links.email),
      emailLimit: typeof links.emailLimit === "number" ? links.emailLimit : 0,
      catalog: list<Record<string, unknown>>(links.catalog).filter(item => typeof item.key === "string" && item.key).map(item => ({
        key: item.key as string, name: text(item.name) || (item.key as string), description: text(item.description), on: item.on === true,
        organization: item.organization === true, selectable: item.selectable === true, reason: text(item.reason), note: text(item.note),
      })),
    },
  };
}

// The conversation's lists in the shape the person's own sections read.
const dataOf = (setup: ChannelSetup): UserSettings => ({
  variables: setup.variables, mcps: setup.mcps,
  connections: { composioMode: setup.connections.composioMode, composio: setup.connections.composio, email: setup.connections.email },
} as unknown as UserSettings);

// Why a change was refused, in the server's words when it gave a reason for this form.
function refusalOf(error: unknown): string {
  if (error instanceof ApiError && isRecord(error.body) && typeof error.body.error === "string" && error.body.error && Object.hasOwn(error.body, "field")) return error.body.error;
  if (error instanceof ApiError && error.status === 403) return NO_ACCESS;
  return NOT_SAVED;
}

// ---------------------------------------------------------------------------------------------
// The hosts the parts act through.

const skillsHost = (ctx: Ctx): SkillPickerHost => ({
  api,
  get: () => ctx.state.skills,
  set: fields => ctx.set(state => ({ skills: { ...state.skills, ...fields } })),
  ended: () => ctx.state.ended,
  // The list's count follows a save.
  saved: (id, count) => ctx.set(state => ({ list: state.list?.map(item => (item.channelId === id ? { ...item, skills: count } : item)) ?? null })),
});
const modelsHost = (ctx: Ctx): ModelsHost => ({ api, get: () => ctx.state.models, set: models => ctx.set({ models }), ended: () => ctx.state.ended });
const accessHost = (ctx: Ctx): AccessHost => ({ api, get: () => ctx.state.access, set: access => ctx.set({ access }), ended: () => ctx.state.ended });

function channelPage(ctx: Ctx): ChannelConnectionsPage {
  return {
    api, boot,
    state: () => ctx.state,
    set: fields => ctx.set(fields),
    confirm: question => !globalThis.confirm || globalThis.confirm(question),
    channel: () => ctx.state.setup,
    apps: () => ctx.state.apps,
    setApps: apps => ctx.set({ apps }),
    // One change to the conversation; the answer's setup replaces the page's. A refusal is shown
    // beside the submitted form `from` (or as the page's notice). True when it was saved.
    async send(change: SettingsChange, from?: ActionEvent) {
      const channelId = ctx.state.channelId;
      if (ctx.state.busy || ctx.state.ended || !channelId) return false;
      const form = from ? formOf(from) : null;
      const id = form?.dataset.form ?? "";
      // What was typed, kept for a refusal; never a write-only field.
      const secret = new Set(Array.from(form?.querySelectorAll<HTMLInputElement>("[data-secret]") ?? []).map(control => control.name));
      const typed = Object.fromEntries(Object.entries(from?.values ?? {}).filter(([name, typedValue]) => !secret.has(name) && typeof typedValue === "string")) as Record<string, string>;
      ctx.set({ busy: true, notice: "", noticeKind: "", formError: null, draft: id ? { form: id, values: typed } : null });
      // The value is in the request now: the page keeps no copy of it.
      clearSecrets(form);
      try {
        const answer = await api.post<ChannelChangeAnswer>(`${LIST_PATH}/${encodeURIComponent(channelId)}`, change);
        const setup = readSetup(isRecord(answer) ? answer.channel : null);
        form?.reset();
        if (ctx.state.channelId !== channelId) return true;
        ctx.set({ setup, busy: false, editing: null, draft: null, notice: text(answer.notice) || "Saved.", noticeKind: "ok" });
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

// ---------------------------------------------------------------------------------------------
// Opening the list, a conversation and a part of it.

const dirty = (state: ChannelsState): boolean => !state.ended && Boolean(state.channelId)
  && ((state.tab === "skills" && skillsDirty(state.skills)) || (state.tab === "models" && modelsDirty(state.models)) || (state.tab === "access" && accessDirty(state.access)));
const leaveOk = (state: ChannelsState): boolean => !dirty(state) || !globalThis.confirm || globalThis.confirm(state.tab === "skills" ? DISCARD_SKILLS : DISCARD);

// What a part reads when it is opened.
function enterTab(ctx: Ctx): void {
  const { channelId, tab } = ctx.state;
  if (!channelId || ctx.state.ended) return;
  const run = (work: unknown) => { if (work instanceof Promise) work.catch(error => console.error(error)); };
  if (tab === "skills") run(loadSkills(skillsHost(ctx), channelId));
  else if (tab === "models") run(loadModels(modelsHost(ctx), channelId));
  else if (tab === "access") run(loadAccess(accessHost(ctx), channelId));
  else if (tab === "connections") run(enterConnections(channelPage(ctx)));
  else if (tab === "tokens") run(tokens.enter?.(channelPage(ctx)));
}

const cleared = (): Pick<ChannelsState, "setup" | "setupFailed" | "models" | "access" | "apps" | "editing" | "formError" | "draft" | "notice" | "noticeKind" | "busy" | "tokens"> => ({
  setup: null, setupFailed: "", models: emptyModels(), access: emptyAccess(), apps: emptyApps(), editing: null, formError: null, draft: null, notice: "", noticeKind: "", busy: false,
  tokens: { channels: null, channelId: "", list: null, loading: false, message: "" },
});

let opening = 0;

async function loadSetup(ctx: Ctx, channelId: string): Promise<void> {
  const turn = ++opening;
  try {
    const answer = await api.get(`${LIST_PATH}/${encodeURIComponent(channelId)}`, { signal: ctx.signal });
    if (turn !== opening || ctx.state.channelId !== channelId) return;
    const setup = readSetup(isRecord(answer) ? answer.channel : null);
    // A direct message has no Access part: a link that names it opens the first part.
    const tab = tabsOf(setup).some(item => item.id === ctx.state.tab) ? ctx.state.tab : "skills";
    const moved = tab !== ctx.state.tab;
    ctx.set({ setup, setupFailed: "", tab });
    if (moved) globalThis.history?.replaceState?.(null, "", hrefOf(channelId, tab));
    // Connections reads the shared accounts of the conversation it now knows.
    if (moved || tab === "connections") enterTab(ctx);
  } catch (error) {
    if ((error as Error)?.name === "AbortError" || chrome.ended || turn !== opening || ctx.state.channelId !== channelId) return;
    ctx.set({ setupFailed: error instanceof ApiError && (error.status === 403 || error.status === 404) ? NO_ACCESS : "This conversation’s setup couldn’t load. Refresh the page to try again." });
  }
}

// Show one conversation's part, or the list (`channelId` ""). False when the person kept their
// unsaved changes instead.
function show(ctx: Ctx, channelId: string, tab: TabId, { push = true }: { push?: boolean } = {}): boolean {
  if (ctx.state.ended) return false;
  const same = channelId === ctx.state.channelId;
  if (same && tab === ctx.state.tab) return true;
  if (!leaveOk(ctx.state)) { ctx.set({}); return false; }
  resetSkills(skillsHost(ctx));
  if (same) ctx.set({ tab, models: emptyModels(), access: emptyAccess(), editing: null, formError: null, draft: null, notice: "", noticeKind: "" });
  else ctx.set({ channelId, tab, ...cleared(), tokens: { channels: null, channelId, list: null, loading: false, message: "" } });
  if (push) globalThis.history?.[same ? "replaceState" : "pushState"]?.(null, "", hrefOf(channelId, tab));
  if (!channelId) return true;
  if (!same) void loadSetup(ctx, channelId);
  enterTab(ctx);
  return true;
}

async function loadList(ctx: Ctx): Promise<void> {
  try {
    const answer = await api.get(LIST_PATH, { signal: ctx.signal });
    const list = (isRecord(answer) && Array.isArray(answer.channels) ? answer.channels : []).map(readSummary).filter((item): item is ChannelSummary => item !== null);
    ctx.set({ list, listFailed: "" });
    void loadWaiting(ctx);
  } catch (error) {
    if ((error as Error)?.name === "AbortError" || chrome.ended) return;
    ctx.set({ list: ctx.state.list ?? [], listFailed: "Your conversations couldn’t load. Refresh the page to try again." });
  }
}

// The skill requests waiting in each conversation: a courtesy on the list, never needed to use it.
async function loadWaiting(ctx: Ctx): Promise<void> {
  try {
    const answer = await api.get("/api/skills", { signal: ctx.signal });
    const waiting: Record<string, number> = {};
    for (const item of isRecord(answer) && Array.isArray(answer.channels) ? answer.channels : []) {
      if (isRecord(item) && typeof item.channelId === "string" && typeof item.pending === "number" && item.pending > 0) waiting[item.channelId] = item.pending;
    }
    if (!ctx.state.ended) ctx.set({ waiting });
  } catch { /* the list works without it */ }
}

// ---------------------------------------------------------------------------------------------
// Views.

function status(state: ChannelsState): Child {
  const message = state.ended ? SESSION_ENDED : state.notice;
  const kind = state.ended ? "error" : state.noticeKind;
  return h("div", { class: ["settings-status", kind], attrs: { id: "channels-status", role: "status", hidden: !message }, aria: { live: "polite" } },
    message,
    state.ended ? [" ", h("a", { class: "settings-signin", attrs: { href: "/activity/login" } }, "Sign in")] : null);
}

const badges = (channel: ChannelSummary, waiting: number): string[] => [
  channel.linked ? "Shares another conversation’s setup" : "",
  channel.personal ? "" : channel.can.admin ? "You’re an admin" : channel.can.manage ? "You manage it" : "",
  `${channel.skills} ${channel.skills === 1 ? "skill" : "skills"}`,
  waiting ? `${waiting} skill ${waiting === 1 ? "request" : "requests"} waiting for approval` : "",
].filter(Boolean);

function listView(state: ChannelsState): Child {
  const all = state.list;
  const terms = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (all ?? []).filter(channel => terms.every(term => channel.name.toLowerCase().includes(term)));
  // A conversation is a row of a settings card, as Settings lists what is set up.
  const rowOf = (channel: ChannelSummary) => h("a", { class: "settings-row channel-row", attrs: { href: hrefOf(channel.channelId) }, dataset: { action: "channel-open", channel: channel.channelId, key: channel.channelId } },
    h("span", { class: "settings-row-text channel-row-text" },
      h("span", { class: "settings-row-title channel-row-name" }, channel.name),
      h("span", { class: "settings-row-meta channel-row-meta" }, badges(channel, state.waiting[channel.channelId] ?? 0).join(" · "))),
    h("span", { class: "settings-button channel-row-open", aria: { hidden: true } }, "Set up"));
  const mine = shown.filter(channel => channel.personal), shared = shown.filter(channel => !channel.personal);
  return h("section", { class: "settings-page channels-page", aria: { label: "Channels" } },
    h("div", { class: "settings-head" },
      h("h1", null, "Channels"),
      h("p", { class: "settings-copy" }, "Set up a conversation: the skills the agent loads there, what it can connect to, the model it runs on, who may use it and its variables. Pick one to start. What is yours alone (your own connections, variables, skills and SSH keys) is in ",
        h("a", { attrs: { href: `${boot.base}/settings` } }, "Settings"), ".")),
    status(state),
    state.ended ? null : [
      all && all.length > 6 ? h("input", { class: "settings-input channels-search", attrs: { id: "channels-search", type: "search", placeholder: "Search your conversations…", maxlength: 80, value: state.query },
        aria: { label: "Search your conversations" }, dataset: { action: "channels-search" } }) : null,
      state.listFailed ? h("p", { class: "settings-error", attrs: { role: "alert" } }, state.listFailed) : null,
      !all ? empty("Loading your conversations…") : null,
      all && !all.length && !state.listFailed ? empty("There is no conversation to set up yet. Message the agent in a channel or directly, and it appears here.") : null,
      all && all.length && !shown.length ? empty("No conversation matches your search.") : null,
      mine.length ? card("Your direct messages", "What you set up here applies to your direct messages with the agent only.",
        h("div", { class: "channel-list", attrs: { id: "channels-own" }, aria: { label: "Your direct messages" } }, mine.map(rowOf))) : null,
      shared.length ? card("Channels and group conversations", "What you set up here applies to everyone’s runs in that conversation.",
        h("div", { class: "channel-list", attrs: { id: "channels-shared" }, aria: { label: "Channels and group conversations" } }, shared.map(rowOf))) : null,
    ]);
}

function sharedNote(setup: ChannelSetup): Child {
  return setup.sharedWith ? card("Shared setup", `This conversation shares the setup of ${setup.sharedWith}. Change its connections, mailboxes, MCP servers and variables there; what it runs on (Models) is its own.`) : null;
}

function panel(state: ChannelsState): Child[] {
  const setup = state.setup;
  const locked = state.busy || state.ended;
  // The same card and picker as Settings → Skills.
  if (state.tab === "skills") return [card("This conversation’s skills", "The skills the agent loads here. Your own skills, which follow you into every conversation, are picked in Settings."),
    ...skillPickerView(state.skills, { personal: setup?.personal === true })];
  if (state.tab === "models") return modelsView(state.models, { personal: setup?.personal === true });
  if (state.tab === "access") return accessView(state.access);
  if (state.setupFailed) return [h("p", { class: "settings-error", attrs: { role: "alert" } }, state.setupFailed)];
  if (!setup) return [empty("Loading this conversation…")];
  const view = { state, data: dataOf(setup), boot, platforms, locked: locked || setup.linked };
  const parts = { ...view, channel: setup, apps: state.apps };
  if (state.tab === "connections") return [sharedNote(setup), ...connectionsView(parts)];
  if (state.tab === "mcps") return [sharedNote(setup), ...serversView(parts)];
  if (state.tab === "email") return [sharedNote(setup), ...mailboxesView(parts)];
  if (state.tab === "variables") return [sharedNote(setup), ...variables.view(view)];
  return tokens.view({ ...view, locked });
}

function detailView(state: ChannelsState): Child {
  const known = state.setup ?? state.list?.find(channel => channel.channelId === state.channelId) ?? null;
  const name = known?.name ?? "Conversation";
  const tabs = tabsOf(known);
  const picker = state.list && state.list.length > 1 ? h("label", { class: "channel-picker" }, "Conversation ",
    h("select", { class: "settings-input", attrs: { id: "channels-conversation" }, dataset: { action: "channel-pick" } },
      state.list.some(channel => channel.channelId === state.channelId) ? null : h("option", { attrs: { value: state.channelId, selected: true } }, name),
      state.list.map(channel => h("option", { attrs: { value: channel.channelId, selected: channel.channelId === state.channelId } }, channel.name)))) : null;
  const nav = sectionNav("channels-nav", "Parts of this conversation", GROUPS.map(group => ({
    id: group.id, label: group.label,
    links: group.id === "yours" ? [{ label: "Settings", href: `${boot.base}/settings`, current: false, data: { key: "settings" } }]
      : tabs.filter(tab => tab.group === group.id).map(tab => ({
        label: tab.label, href: hrefOf(state.channelId, tab.id), current: tab.id === state.tab, data: { action: "channel-tab", tab: tab.id, key: tab.id },
      })),
  })));
  return h("section", { class: "settings-page channels-page", aria: { label: "Channels" } },
    h("div", { class: "settings-head channels-head" },
      h("a", { class: "channels-back", attrs: { href: `${boot.base}/channels` }, dataset: { action: "channel-open", channel: "" } }, "‹ All conversations"),
      h("div", { class: "channels-title" }, h("h1", null, name), picker),
      h("p", { class: "settings-copy" }, known?.personal ? "Your direct messages with the agent. What you set here applies to them only."
        : "What you set here applies to everyone’s runs in this conversation.")),
    status(state),
    state.ended ? null : h("div", { class: "settings-layout" },
      nav,
      h("div", { class: "settings-panel", attrs: { id: "channels-panel" }, aria: { busy: state.busy }, dataset: { section: state.tab } }, panel(state))));
}

const view = (state: ChannelsState): Child => (state.channelId ? detailView(state) : listView(state));

// ---------------------------------------------------------------------------------------------
// Actions.

// A settings section's action, run against the conversation. A form whose change was refused
// still holds what the person typed: its submit ends in a quiet rejection (an AbortError, which
// the kit does not report) so the kit keeps the form dirty.
function run(ctx: Ctx, handler: (page: ChannelConnectionsPage, action: ActionEvent) => unknown, action: ActionEvent): unknown {
  if (ctx.state.ended) return undefined;
  const result = handler(channelPage(ctx), action);
  if (action.type !== "submit" || !(result instanceof Promise)) return result;
  return result.then(saved => {
    if (saved === false && !ctx.state.ended && !chrome.ended) throw new DOMException("The change was refused; the form keeps what was typed", "AbortError");
    return saved;
  });
}

const sectionActions: Record<string, (page: ChannelConnectionsPage, action: ActionEvent) => unknown> = {
  ...(variables.actions as Record<string, SectionAction>),
  ...(tokens.actions as Record<string, SectionAction>),
  ...connectionsActions,
};
const hosted = <H,>(actions: Readonly<Record<string, (host: H, action: ActionEvent) => unknown>>, host: (ctx: Ctx) => H) =>
  Object.fromEntries(Object.entries(actions).map(([name, handler]) => [name, (ctx: Ctx, action: ActionEvent) => (ctx.state.ended ? undefined : handler(host(ctx), action))]));

let hashListener: (() => void) | null = null;
let unloadGuard: ((event: BeforeUnloadEvent) => void) | null = null;

const start = readHash(location.hash);
const page = definePage<ChannelsState, Record<string, never>>({
  id: "channels",
  data: {},
  initial: {
    section: "channels", settings: null, loadFailed: false, busy: false, ended: false, notice: "", noticeKind: "", editing: null, formError: null, draft: null, theme: "system",
    tokens: { channels: null, channelId: start.channelId, list: null, loading: false, message: "" },
    connections: initialConnections(false), skills: emptySkillPicker(),
    list: null, listFailed: "", query: "", channelId: start.channelId, tab: start.tab, waiting: {}, setup: null, setupFailed: "",
    models: emptyModels(), access: emptyAccess(), apps: emptyApps(),
  },
  view: ctx => view(ctx.state),
  actions: {
    ...Object.fromEntries(Object.entries(sectionActions).map(([name, handler]) => [name, (ctx: Ctx, action: ActionEvent) => run(ctx, handler, action)])),
    ...hosted(skillPickerActions, skillsHost),
    ...hosted(modelsActions, modelsHost),
    ...hosted(accessActions, accessHost),
    "cancel-edit": ctx => ctx.set({ editing: null, formError: null, draft: null }),
    "channels-search": (ctx, action) => ctx.set({ query: action.value }),
    "channel-open": (ctx, action) => { action.event.preventDefault(); show(ctx, action.data.channel ?? "", "skills"); },
    "channel-pick": (ctx, action) => { if (!show(ctx, action.value, ctx.state.tab === "access" ? "skills" : ctx.state.tab)) (action.element as HTMLSelectElement).value = ctx.state.channelId; },
    "channel-tab": (ctx, action) => { action.event.preventDefault(); const tab = action.data.tab ?? ""; if (isTab(tab)) show(ctx, ctx.state.channelId, tab); },
  },
  enter(ctx) {
    // The person's own skills moved to Settings: an older link to them opens them there.
    if (start.channelId === PERSONAL_SKILLS) { location.replace(`${boot.base}/settings#skills`); return undefined; }
    unloadGuard = event => { if (dirty(ctx.state)) { event.preventDefault(); event.returnValue = ""; } };
    globalThis.addEventListener("beforeunload", unloadGuard);
    // Back/forward and edited links change only the hash: follow them without a reload.
    hashListener = () => {
      const next = readHash(location.hash);
      if (next.channelId === ctx.state.channelId && next.tab === ctx.state.tab) return;
      // The person kept their unsaved changes: the URL goes back to what is shown.
      if (!show(ctx, next.channelId, next.tab, { push: false })) globalThis.history?.replaceState?.(null, "", hrefOf(ctx.state.channelId, ctx.state.tab));
    };
    globalThis.addEventListener("hashchange", hashListener);
    if (ctx.state.channelId) { void loadSetup(ctx, ctx.state.channelId); enterTab(ctx); }
    return loadList(ctx);
  },
  leave() {
    if (hashListener) globalThis.removeEventListener("hashchange", hashListener);
    if (unloadGuard) globalThis.removeEventListener("beforeunload", unloadGuard);
  },
});

const mounted = mountPage(chrome.main, page, watched);
// Nothing of any conversation stays on screen once the session has ended.
chrome.onEnd(() => {
  opening++;
  resetSkills(skillsHost(mounted.ctx));
  mounted.ctx.set({ ended: true, list: null, listFailed: "", query: "", waiting: {}, ...cleared() });
  // The page's own dialogs only: the kit's release messages stay.
  for (const dialog of Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]:not([data-cg-kit])"))) dialog.close();
});
