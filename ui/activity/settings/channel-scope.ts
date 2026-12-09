// Activity → Settings in channel scope: the setup of the conversations a person works in, one
// conversation at a time (what the separate Channels page held before). The conversation is
// picked under the menu's scope switch; until one is, the panel lists them (their own direct
// messages first). Opening one shows what belongs to it, section by section, with the same
// components as the person's own sections (never a copy):
//
//   Skills          the skills every run there loads                  (../skill-picker.ts)
//   Connections     its own Composio account (composio-agent): the
//                   applications as Settings' cards with their logos   (../channels/connections.ts)
//   Email accounts  its mailboxes                                      (../channels/connections.ts)
//   MCP servers     its own MCP servers, the catalog's servers and the
//                   Make toolbox                                       (../channels/connections.ts)
//   Variables       environment variables every run there receives    (./variables.ts)
//   Models          the default harness, license, model and effort, and
//                   the conversation's mode and options                (../channels/models.ts)
//   Access          who may use the agent there and who manages it     (../channels/access.ts)
//   API tokens      tokens that start runs there over the HTTP run API (./api-tokens.ts)
//
// - The conversation and the section travel in the URL (`settings/channels#<conversation>/<section>`,
//   Skills as `#<conversation>` alone), so a link opens one section of one conversation; the older
//   Channels page's `channels#…` links are read the same way.
// - The page decides nothing about who may change what. It shows what the server sent (a setting
//   that cannot be changed comes with the server's reason), and every change is asked of the
//   server, which checks the session, the conversation and the person's role again.
// - A secret is write-only: the page shows the last four characters at most, never fills a secret
//   field in and empties it as soon as its form is sent.
import type { ChannelChangeAnswer, ChannelSetup, ChannelSummary } from "../../contracts/channels.ts";
import type { SettingsChange, UserSettings } from "../../contracts/settings.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import { ApiError, type Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import type { PageContext } from "../../kit/page.ts";
import type { platformCopy } from "../../kit/platform-copy.ts";
import type { ActivityShellBoot } from "../../contracts/boot.ts";
import { type AccessHost, type AccessState, accessActions, accessDirty, accessView, emptyAccess, loadAccess } from "../channels/access.ts";
import { type AppsState, type ChannelConnectionsPage, connectionsActions, connectionsView, emptyApps, enterConnections, hasMailboxes, mailboxesView, serversView } from "../channels/connections.ts";
import { emptyModels, loadModels, type ModelsHost, type ModelsState, modelsActions, modelsDirty, modelsView } from "../channels/models.ts";
import { DISCARD_SKILLS, loadSkills, resetSkills, type SkillPickerHost, skillPickerActions, skillPickerView, skillsDirty } from "../skill-picker.ts";
import { apiTokensSection } from "./api-tokens.ts";
import { type Scope, scopeSections, type SectionId, type SettingsSection } from "./nav.ts";
import { card, clearSecrets, empty, formOf, isRecord, type Section, type SectionAction, type SettingsState, text } from "./parts.ts";
import { variablesSection } from "./variables.ts";
import { attentionBadge, attentionLabel, conversationAttention, type SettingsAttention } from "../../views/settings-attention.ts";

export const LIST_PATH = "/api/channels";
const NO_ACCESS = "You no longer have access to that conversation.";
const NOT_SAVED = "That change couldn’t be saved. Please try again.";
export const DISCARD = "Discard your unsaved changes?";

export interface ChannelScopeState {
  // The conversations the person may set up; null until they are read.
  list: ChannelSummary[] | null;
  listFailed: string;
  query: string;
  // The conversation shown in channel scope ("" for the list).
  channelId: string;
  // Skill requests waiting for a decision, by conversation (from the skills routes).
  waiting: Readonly<Record<string, number>>;
  setup: ChannelSetup | null;
  setupFailed: string;
  models: ModelsState;
  access: AccessState;
  apps: AppsState;
}

/** The Settings page's state: the person's own sections' and a conversation's, and the scope shown. */
export interface PageState extends SettingsState, ChannelScopeState {
  scope: Scope;
  // What needs attention (ui/views/settings-attention.ts): the menu's red counts.
  attention: SettingsAttention;
}
export type Ctx = PageContext<PageState, Record<string, never>>;

export const emptyChannelScope = (channelId = ""): ChannelScopeState => ({
  list: null, listFailed: "", query: "", channelId, waiting: {}, setup: null, setupFailed: "", models: emptyModels(), access: emptyAccess(), apps: emptyApps(),
});

/** What the channel scope needs of the page that draws it. */
export interface ChannelScopeEnv {
  readonly api: Api;
  readonly boot: ActivityShellBoot;
  readonly platforms: ReturnType<typeof platformCopy>;
  // The session ended (the chrome's own word, before the page's state says so).
  ended(): boolean;
}

const variables: Section = variablesSection({
  title: "This conversation’s variables",
  copy: "Environment variables every run in this conversation receives, whoever starts it. Values are write-only: nobody can read them back here. Your own variables are in Your settings.",
});
const tokens: Section = apiTokensSection({ picker: false });

// ---------------------------------------------------------------------------------------------
// Values.

/** The sections of one conversation: a direct message has no access settings (its own person is
 *  the one who uses it) and no mailboxes of its own; a gateway without email accounts has none. */
export function channelSections(boot: ActivityShellBoot, channel: Pick<ChannelSummary, "personal"> | null): SettingsSection[] {
  return scopeSections(boot.features, "channel").filter(section => (section.id !== "access" || !channel?.personal)
    && (section.id !== "email" || hasMailboxes(channel, boot.features.emailAccounts === true)));
}
const CHANNEL_IDS = new Set<string>(["skills", "connections", "email", "mcps", "variables", "models", "access", "tokens"]);

/** Where a channel-scope URL points: `#<conversation>` or `#<conversation>/<section>`, the conversation encoded. */
export function readChannelHash(hash: string): { channelId: string; section: SectionId } {
  const raw = String(hash || "").replace(/^#/, "");
  const decode = (value: string) => { try { return decodeURIComponent(value); } catch { return ""; } };
  const cut = raw.lastIndexOf("/");
  const last = cut >= 0 ? raw.slice(cut + 1) : "";
  if (cut > 0 && CHANNEL_IDS.has(last)) return { channelId: decode(raw.slice(0, cut)), section: last as SectionId };
  return { channelId: decode(raw), section: "skills" };
}
const hashOf = (channelId: string, section: SectionId) => (channelId ? `#${encodeURIComponent(channelId)}${section === "skills" ? "" : `/${section}`}` : "");
/** The URL of one section of one conversation (or of the list). */
export const channelHref = (base: string, channelId: string, section: SectionId = "skills") => `${base}/settings/channels${hashOf(channelId, section)}`;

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

const emptyTokens = (channelId = "") => ({ channels: null, channelId, list: null, loading: false, message: "" });

/** What leaving a conversation's section throws away, and the question asked first. */
export const channelDirty = (state: PageState): boolean => !state.ended && state.scope === "channel" && Boolean(state.channelId)
  && ((state.section === "skills" && skillsDirty(state.skills)) || (state.section === "models" && modelsDirty(state.models)) || (state.section === "access" && accessDirty(state.access)));
export const channelQuestion = (state: PageState): string => (state.section === "skills" ? DISCARD_SKILLS : DISCARD);

// ---------------------------------------------------------------------------------------------
// The scope: its hosts, loading and opening a conversation's section, its views and actions.

export interface ChannelScope {
  skillsHost(ctx: Ctx): SkillPickerHost;
  page(ctx: Ctx): ChannelConnectionsPage;
  // Show one conversation's section, or the list (`channelId` ""), in channel scope. Unsaved
  // changes are the caller's to ask about.
  // `fresh`: read the conversation even when the state already names it (the page's first show).
  show(ctx: Ctx, channelId: string, section: SectionId, options?: { push?: boolean; fresh?: boolean }): void;
  // What a section reads when it is opened.
  enterSection(ctx: Ctx): void;
  loadList(ctx: Ctx): Promise<void>;
  // Forget the conversation shown (the scope is left, or the session ended).
  clear(ctx: Ctx): void;
  // The conversation picker that sits under the scope switch.
  picker(state: PageState, locked: boolean): Child;
  // The sections the menu lists for what is shown.
  sections(state: PageState): SettingsSection[];
  heading(state: PageState): string;
  panel(state: PageState): Child[];
  actions: Readonly<Record<string, (ctx: Ctx, action: ActionEvent) => unknown>>;
}

export function channelScope(env: ChannelScopeEnv): ChannelScope {
  const { api, boot, platforms } = env;
  const href = (channelId: string, section: SectionId = "skills") => channelHref(boot.base, channelId, section);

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

  function page(ctx: Ctx): ChannelConnectionsPage {
    return {
      api, boot,
      state: () => ctx.state,
      set: fields => ctx.set(fields as Partial<PageState> | ((state: PageState) => Partial<PageState>)),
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
          if (env.ended() || ctx.state.ended) return false;
          const message = refusalOf(error);
          ctx.set(id ? { busy: false, formError: { form: id, message } } : { busy: false, notice: message, noticeKind: "error" });
          return false;
        }
      },
    };
  }

  function enterSection(ctx: Ctx): void {
    const { channelId, section } = ctx.state;
    if (ctx.state.scope !== "channel" || !channelId || ctx.state.ended) return;
    const run = (work: unknown) => { if (work instanceof Promise) work.catch(error => console.error(error)); };
    if (section === "skills") run(loadSkills(skillsHost(ctx), channelId));
    else if (section === "models") run(loadModels(modelsHost(ctx), channelId));
    else if (section === "access") run(loadAccess(accessHost(ctx), channelId));
    else if (section === "connections") run(enterConnections(page(ctx)));
    else if (section === "tokens") run(tokens.enter?.(page(ctx)));
  }

  const cleared = (): Partial<PageState> => ({
    setup: null, setupFailed: "", models: emptyModels(), access: emptyAccess(), apps: emptyApps(), editing: null, formError: null, draft: null, notice: "", noticeKind: "", busy: false,
    tokens: emptyTokens(),
  });

  let opening = 0;
  async function loadSetup(ctx: Ctx, channelId: string): Promise<void> {
    const turn = ++opening;
    try {
      const answer = await api.get(`${LIST_PATH}/${encodeURIComponent(channelId)}`, { signal: ctx.signal });
      if (turn !== opening || ctx.state.channelId !== channelId || ctx.state.scope !== "channel") return;
      const setup = readSetup(isRecord(answer) ? answer.channel : null);
      // A direct message has no Access section: a link that names it opens the first one.
      const section = channelSections(boot, setup).some(item => item.id === ctx.state.section) ? ctx.state.section : "skills";
      const moved = section !== ctx.state.section;
      ctx.set({ setup, setupFailed: "", section });
      if (moved) globalThis.history?.replaceState?.(null, "", href(channelId, section));
      // Connections reads the shared accounts of the conversation it now knows.
      if (moved || section === "connections") enterSection(ctx);
    } catch (error) {
      if ((error as Error)?.name === "AbortError" || env.ended() || turn !== opening || ctx.state.channelId !== channelId) return;
      ctx.set({ setupFailed: error instanceof ApiError && (error.status === 403 || error.status === 404) ? NO_ACCESS : "This conversation’s setup couldn’t load. Refresh the page to try again." });
    }
  }

  function show(ctx: Ctx, channelId: string, section: SectionId, { push = true, fresh = false }: { push?: boolean; fresh?: boolean } = {}): void {
    if (ctx.state.ended) return;
    const same = !fresh && ctx.state.scope === "channel" && channelId === ctx.state.channelId;
    resetSkills(skillsHost(ctx));
    if (same) ctx.set({ section, models: emptyModels(), access: emptyAccess(), editing: null, formError: null, draft: null, notice: "", noticeKind: "" });
    else { opening++; ctx.set({ scope: "channel", channelId, section, ...cleared(), tokens: emptyTokens(channelId) }); }
    if (push) globalThis.history?.[same ? "replaceState" : "pushState"]?.(null, "", href(channelId, section));
    if (!channelId) return;
    if (!same) void loadSetup(ctx, channelId);
    enterSection(ctx);
  }

  async function loadList(ctx: Ctx): Promise<void> {
    try {
      const answer = await api.get(LIST_PATH, { signal: ctx.signal });
      const list = (isRecord(answer) && Array.isArray(answer.channels) ? answer.channels : []).map(readSummary).filter((item): item is ChannelSummary => item !== null);
      ctx.set({ list, listFailed: "" });
      void loadWaiting(ctx);
    } catch (error) {
      if ((error as Error)?.name === "AbortError" || env.ended()) return;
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

  function clear(ctx: Ctx): void {
    opening++;
    resetSkills(skillsHost(ctx));
    ctx.set({ channelId: "", ...cleared() });
  }

  // ---------------------------------------------------------------------------------------------
  // Views.

  const badges = (channel: ChannelSummary, waiting: number): string[] => [
    channel.linked ? "Shares another conversation’s setup" : "",
    channel.personal ? "" : channel.can.admin ? "You’re an admin" : channel.can.manage ? "You manage it" : "",
    `${channel.skills} ${channel.skills === 1 ? "skill" : "skills"}`,
    waiting ? `${waiting} skill ${waiting === 1 ? "request" : "requests"} waiting for approval` : "",
  ].filter(Boolean);

  // The conversations, as Settings lists what is set up: shown until one is picked.
  function listView(state: PageState): Child[] {
    const all = state.list;
    const terms = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = (all ?? []).filter(channel => terms.every(term => channel.name.toLowerCase().includes(term)));
    const rowOf = (channel: ChannelSummary) => h("a", { class: "settings-row channel-row", attrs: { href: href(channel.channelId) }, dataset: { action: "channel-open", channel: channel.channelId, key: channel.channelId } },
      h("span", { class: "settings-row-text channel-row-text" },
        h("span", { class: "settings-row-title channel-row-name" }, channel.name, attentionBadge(needs(state, channel.channelId))),
        h("span", { class: "settings-row-meta channel-row-meta" }, badges(channel, state.waiting[channel.channelId] ?? 0).join(" · "))),
      h("span", { class: "settings-button channel-row-open", aria: { hidden: true } }, "Set up"));
    const mine = shown.filter(channel => channel.personal), shared = shown.filter(channel => !channel.personal);
    return [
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
    ];
  }

  const needs = (state: PageState, channelId: string) => {
    const counts = conversationAttention(state.attention, channelId);
    return counts.connections + counts.skills;
  };
  const known = (state: PageState) => state.setup ?? state.list?.find(channel => channel.channelId === state.channelId) ?? null;

  function picker(state: PageState, locked: boolean): Child {
    const list = state.list ?? [];
    const name = known(state)?.name ?? "Conversation";
    // An option is text only: what needs attention there is said in words.
    const option = (channel: ChannelSummary) => {
      const count = needs(state, channel.channelId);
      return h("option", { attrs: { value: channel.channelId, selected: channel.channelId === state.channelId } }, count ? `${channel.name} · ${attentionLabel(count)}` : channel.name);
    };
    const mine = list.filter(channel => channel.personal), shared = list.filter(channel => !channel.personal);
    return h("label", { class: "channel-picker" }, h("span", { class: "settings-label" }, "Conversation"),
      h("select", { class: "settings-input", attrs: { id: "channels-conversation", disabled: locked || !state.list }, dataset: { action: "channel-pick" } },
        h("option", { attrs: { value: "", selected: !state.channelId } }, state.list ? "All conversations" : "Loading…"),
        state.channelId && !list.some(channel => channel.channelId === state.channelId) ? h("option", { attrs: { value: state.channelId, selected: true } }, name) : null,
        mine.length ? h("optgroup", { attrs: { label: "Your direct messages" } }, mine.map(option)) : null,
        shared.length ? h("optgroup", { attrs: { label: "Channels and group conversations" } }, shared.map(option)) : null));
  }

  function sharedNote(setup: ChannelSetup): Child {
    return setup.sharedWith ? card("Shared setup", `This conversation shares the setup of ${setup.sharedWith}. Change its connections, mailboxes, MCP servers and variables there; what it runs on (Models) is its own.`) : null;
  }

  function panel(state: PageState): Child[] {
    if (!state.channelId) return listView(state);
    const setup = state.setup;
    const locked = state.busy || state.ended;
    const head = h("div", { class: "channels-title" }, h("h2", null, known(state)?.name ?? "Conversation"),
      h("a", { class: "channels-back", attrs: { href: href("") }, dataset: { action: "channel-open", channel: "" } }, "All conversations"));
    const body = (): Child[] => {
      // The same card and picker as the person's own Skills.
      if (state.section === "skills") return [card("This conversation’s skills", "The skills the agent loads here. Your own skills, which follow you into every conversation, are picked in Your settings."),
        ...skillPickerView(state.skills, { personal: setup?.personal === true })];
      if (state.section === "models") return modelsView(state.models, { personal: setup?.personal === true });
      if (state.section === "access") return accessView(state.access);
      if (state.setupFailed) return [h("p", { class: "settings-error", attrs: { role: "alert" } }, state.setupFailed)];
      if (!setup) return [empty("Loading this conversation…")];
      const view = { state, data: dataOf(setup), boot, platforms, locked: locked || setup.linked };
      const parts = { ...view, channel: setup, apps: state.apps };
      if (state.section === "connections") return [sharedNote(setup), ...connectionsView(parts)];
      if (state.section === "mcps") return [sharedNote(setup), ...serversView(parts)];
      if (state.section === "email") return [sharedNote(setup), ...mailboxesView(parts)];
      if (state.section === "variables") return [sharedNote(setup), ...variables.view(view)];
      return tokens.view({ ...view, locked });
    };
    return [head, ...body()];
  }

  const heading = (state: PageState): string => {
    const channel = known(state);
    if (!state.channelId) return "A conversation’s own setup: the skills the agent loads there, what it can connect to, the model it runs on, who may use it and its variables. Pick one to start.";
    return channel?.personal ? "Your direct messages with the agent. What you set here applies to them only."
      : "What you set here applies to everyone’s runs in this conversation.";
  };

  // ---------------------------------------------------------------------------------------------
  // Actions.

  // A settings section's action, run against the conversation. A form whose change was refused
  // still holds what the person typed: its submit ends in a quiet rejection (an AbortError, which
  // the kit does not report) so the kit keeps the form dirty.
  function run(ctx: Ctx, handler: (page: ChannelConnectionsPage, action: ActionEvent) => unknown, action: ActionEvent): unknown {
    if (ctx.state.ended) return undefined;
    const result = handler(page(ctx), action);
    if (action.type !== "submit" || !(result instanceof Promise)) return result;
    return result.then(saved => {
      if (saved === false && !ctx.state.ended && !env.ended()) throw new DOMException("The change was refused; the form keeps what was typed", "AbortError");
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

  const actions: Record<string, (ctx: Ctx, action: ActionEvent) => unknown> = {
    ...Object.fromEntries(Object.entries(sectionActions).map(([name, handler]) => [name, (ctx: Ctx, action: ActionEvent) => run(ctx, handler, action)])),
    ...hosted(skillPickerActions, skillsHost),
    ...hosted(modelsActions, modelsHost),
    ...hosted(accessActions, accessHost),
    "channels-search": (ctx, action) => ctx.set({ query: action.value }),
  };

  return {
    skillsHost, page, show, enterSection, loadList, clear, picker, panel, heading, actions,
    sections: state => (state.channelId ? channelSections(boot, known(state)) : []),
  };
}
