// Generated from ui/activity/settings/channel-scope.ts by npm run build:ui.
import { ApiError } from "../../kit/api.js";
import { h } from "../../kit/dom.js";
import { accessActions, accessDirty, accessView, emptyAccess, loadAccess } from "../channels/access.js";
import { connectionsActions, connectionsView, emptyApps, enterConnections, hasMailboxes, mailboxesView, serversView } from "../channels/connections.js";
import { emptyModels, loadModels, modelsActions, modelsDirty, modelsView } from "../channels/models.js";
import { DISCARD_SKILLS, loadSkills, resetSkills, skillPickerActions, skillPickerView, skillsDirty } from "../skill-picker.js";
import { apiTokensSection } from "./api-tokens.js";
import { scopeSections } from "./nav.js";
import { card, clearSecrets, empty, formOf, isRecord, text } from "./parts.js";
import { variablesSection } from "./variables.js";
import { attentionBadge, attentionLabel, conversationAttention } from "../../views/settings-attention.js";
export const LIST_PATH = "/api/channels";
const NO_ACCESS = "You no longer have access to that conversation.";
const NOT_SAVED = "That change couldn’t be saved. Please try again.";
export const DISCARD = "Discard your unsaved changes?";
export const emptyChannelScope = (channelId = "") => ({
    list: null, listFailed: "", query: "", channelId, waiting: {}, setup: null, setupFailed: "", models: emptyModels(), access: emptyAccess(), apps: emptyApps(),
});
const variables = variablesSection({
    title: "This conversation’s variables",
    copy: "Environment variables every run in this conversation receives, whoever starts it. Values are write-only: nobody can read them back here. Your own variables are in Your settings.",
});
const tokens = apiTokensSection({ picker: false });
// ---------------------------------------------------------------------------------------------
// Values.
/** The sections of one conversation: a direct message has no access settings (its own person is
 *  the one who uses it) and no mailboxes of its own; a gateway without email accounts has none. */
export function channelSections(boot, channel) {
    return scopeSections(boot.features, "channel").filter(section => (section.id !== "access" || !channel?.personal)
        && (section.id !== "email" || hasMailboxes(channel, boot.features.emailAccounts === true)));
}
const CHANNEL_IDS = new Set(["skills", "connections", "email", "mcps", "variables", "models", "access", "tokens"]);
/** Where a channel-scope URL points: `#<conversation>` or `#<conversation>/<section>`, the conversation encoded. */
export function readChannelHash(hash) {
    const raw = String(hash || "").replace(/^#/, "");
    const decode = (value) => { try {
        return decodeURIComponent(value);
    }
    catch {
        return "";
    } };
    const cut = raw.lastIndexOf("/");
    const last = cut >= 0 ? raw.slice(cut + 1) : "";
    if (cut > 0 && CHANNEL_IDS.has(last))
        return { channelId: decode(raw.slice(0, cut)), section: last };
    return { channelId: decode(raw), section: "skills" };
}
const hashOf = (channelId, section) => (channelId ? `#${encodeURIComponent(channelId)}${section === "skills" ? "" : `/${section}`}` : "");
/** The URL of one section of one conversation (or of the list). */
export const channelHref = (base, channelId, section = "skills") => `${base}/settings/channels${hashOf(channelId, section)}`;
function readSummary(value) {
    if (!isRecord(value) || typeof value.channelId !== "string" || !value.channelId)
        return null;
    const can = isRecord(value.can) ? value.can : {};
    return {
        channelId: value.channelId, name: text(value.name) || value.channelId, personal: value.personal === true, linked: value.linked === true,
        skills: typeof value.skills === "number" && Number.isFinite(value.skills) ? value.skills : 0,
        can: { manage: can.manage === true, connections: can.connections === true, admin: can.admin === true },
    };
}
// The setup as this page reads it: every part defaulted when missing.
function readSetup(value) {
    const summary = readSummary(value);
    if (!summary || !isRecord(value))
        throw new TypeError("The conversation's setup has no id");
    const links = isRecord(value.connections) ? value.connections : {};
    const mcps = isRecord(value.mcps) ? value.mcps : {};
    const list = (items) => (Array.isArray(items) ? items.filter(isRecord) : []);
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
            catalog: list(links.catalog).filter(item => typeof item.key === "string" && item.key).map(item => ({
                key: item.key, name: text(item.name) || item.key, description: text(item.description), on: item.on === true,
                organization: item.organization === true, selectable: item.selectable === true, reason: text(item.reason), note: text(item.note),
            })),
        },
    };
}
// The conversation's lists in the shape the person's own sections read.
const dataOf = (setup) => ({
    variables: setup.variables, mcps: setup.mcps,
    connections: { composioMode: setup.connections.composioMode, composio: setup.connections.composio, email: setup.connections.email },
});
// Why a change was refused, in the server's words when it gave a reason for this form.
function refusalOf(error) {
    if (error instanceof ApiError && isRecord(error.body) && typeof error.body.error === "string" && error.body.error && Object.hasOwn(error.body, "field"))
        return error.body.error;
    if (error instanceof ApiError && error.status === 403)
        return NO_ACCESS;
    return NOT_SAVED;
}
const emptyTokens = (channelId = "") => ({ channels: null, channelId, list: null, loading: false, message: "" });
/** What leaving a conversation's section throws away, and the question asked first. */
export const channelDirty = (state) => !state.ended && state.scope === "channel" && Boolean(state.channelId)
    && ((state.section === "skills" && skillsDirty(state.skills)) || (state.section === "models" && modelsDirty(state.models)) || (state.section === "access" && accessDirty(state.access)));
export const channelQuestion = (state) => (state.section === "skills" ? DISCARD_SKILLS : DISCARD);
export function channelScope(env) {
    const { api, boot, platforms } = env;
    const href = (channelId, section = "skills") => channelHref(boot.base, channelId, section);
    const skillsHost = (ctx) => ({
        api,
        get: () => ctx.state.skills,
        set: fields => ctx.set(state => ({ skills: { ...state.skills, ...fields } })),
        ended: () => ctx.state.ended,
        // The list's count follows a save.
        saved: (id, count) => ctx.set(state => ({ list: state.list?.map(item => (item.channelId === id ? { ...item, skills: count } : item)) ?? null })),
    });
    const modelsHost = (ctx) => ({ api, get: () => ctx.state.models, set: models => ctx.set({ models }), ended: () => ctx.state.ended });
    const accessHost = (ctx) => ({ api, get: () => ctx.state.access, set: access => ctx.set({ access }), ended: () => ctx.state.ended });
    function page(ctx) {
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
            async send(change, from) {
                const channelId = ctx.state.channelId;
                if (ctx.state.busy || ctx.state.ended || !channelId)
                    return false;
                const form = from ? formOf(from) : null;
                const id = form?.dataset.form ?? "";
                // What was typed, kept for a refusal; never a write-only field.
                const secret = new Set(Array.from(form?.querySelectorAll("[data-secret]") ?? []).map(control => control.name));
                const typed = Object.fromEntries(Object.entries(from?.values ?? {}).filter(([name, typedValue]) => !secret.has(name) && typeof typedValue === "string"));
                ctx.set({ busy: true, notice: "", noticeKind: "", formError: null, draft: id ? { form: id, values: typed } : null });
                // The value is in the request now: the page keeps no copy of it.
                clearSecrets(form);
                try {
                    const answer = await api.post(`${LIST_PATH}/${encodeURIComponent(channelId)}`, change);
                    const setup = readSetup(isRecord(answer) ? answer.channel : null);
                    form?.reset();
                    if (ctx.state.channelId !== channelId)
                        return true;
                    ctx.set({ setup, busy: false, editing: null, draft: null, notice: text(answer.notice) || "Saved.", noticeKind: "ok" });
                    return true;
                }
                catch (error) {
                    if (env.ended() || ctx.state.ended)
                        return false;
                    const message = refusalOf(error);
                    ctx.set(id ? { busy: false, formError: { form: id, message } } : { busy: false, notice: message, noticeKind: "error" });
                    return false;
                }
            },
        };
    }
    function enterSection(ctx) {
        const { channelId, section } = ctx.state;
        if (ctx.state.scope !== "channel" || !channelId || ctx.state.ended)
            return;
        const run = (work) => { if (work instanceof Promise)
            work.catch(error => console.error(error)); };
        if (section === "skills")
            run(loadSkills(skillsHost(ctx), channelId));
        else if (section === "models")
            run(loadModels(modelsHost(ctx), channelId));
        else if (section === "access")
            run(loadAccess(accessHost(ctx), channelId));
        else if (section === "connections")
            run(enterConnections(page(ctx)));
        else if (section === "tokens")
            run(tokens.enter?.(page(ctx)));
    }
    const cleared = () => ({
        setup: null, setupFailed: "", models: emptyModels(), access: emptyAccess(), apps: emptyApps(), editing: null, formError: null, draft: null, notice: "", noticeKind: "", busy: false,
        tokens: emptyTokens(),
    });
    let opening = 0;
    async function loadSetup(ctx, channelId) {
        const turn = ++opening;
        try {
            const answer = await api.get(`${LIST_PATH}/${encodeURIComponent(channelId)}`, { signal: ctx.signal });
            if (turn !== opening || ctx.state.channelId !== channelId || ctx.state.scope !== "channel")
                return;
            const setup = readSetup(isRecord(answer) ? answer.channel : null);
            // A direct message has no Access section: a link that names it opens the first one.
            const section = channelSections(boot, setup).some(item => item.id === ctx.state.section) ? ctx.state.section : "skills";
            const moved = section !== ctx.state.section;
            ctx.set({ setup, setupFailed: "", section });
            if (moved)
                globalThis.history?.replaceState?.(null, "", href(channelId, section));
            // Connections reads the shared accounts of the conversation it now knows.
            if (moved || section === "connections")
                enterSection(ctx);
        }
        catch (error) {
            if (error?.name === "AbortError" || env.ended() || turn !== opening || ctx.state.channelId !== channelId)
                return;
            ctx.set({ setupFailed: error instanceof ApiError && (error.status === 403 || error.status === 404) ? NO_ACCESS : "This conversation’s setup couldn’t load. Refresh the page to try again." });
        }
    }
    function show(ctx, channelId, section, { push = true, fresh = false } = {}) {
        if (ctx.state.ended)
            return;
        const same = !fresh && ctx.state.scope === "channel" && channelId === ctx.state.channelId;
        resetSkills(skillsHost(ctx));
        if (same)
            ctx.set({ section, models: emptyModels(), access: emptyAccess(), editing: null, formError: null, draft: null, notice: "", noticeKind: "" });
        else {
            opening++;
            ctx.set({ scope: "channel", channelId, section, ...cleared(), tokens: emptyTokens(channelId) });
        }
        if (push)
            globalThis.history?.[same ? "replaceState" : "pushState"]?.(null, "", href(channelId, section));
        if (!channelId)
            return;
        if (!same)
            void loadSetup(ctx, channelId);
        enterSection(ctx);
    }
    async function loadList(ctx) {
        try {
            const answer = await api.get(LIST_PATH, { signal: ctx.signal });
            const list = (isRecord(answer) && Array.isArray(answer.channels) ? answer.channels : []).map(readSummary).filter((item) => item !== null);
            ctx.set({ list, listFailed: "" });
            void loadWaiting(ctx);
        }
        catch (error) {
            if (error?.name === "AbortError" || env.ended())
                return;
            ctx.set({ list: ctx.state.list ?? [], listFailed: "Your conversations couldn’t load. Refresh the page to try again." });
        }
    }
    // The skill requests waiting in each conversation: a courtesy on the list, never needed to use it.
    async function loadWaiting(ctx) {
        try {
            const answer = await api.get("/api/skills", { signal: ctx.signal });
            const waiting = {};
            for (const item of isRecord(answer) && Array.isArray(answer.channels) ? answer.channels : []) {
                if (isRecord(item) && typeof item.channelId === "string" && typeof item.pending === "number" && item.pending > 0)
                    waiting[item.channelId] = item.pending;
            }
            if (!ctx.state.ended)
                ctx.set({ waiting });
        }
        catch { /* the list works without it */ }
    }
    function clear(ctx) {
        opening++;
        resetSkills(skillsHost(ctx));
        ctx.set({ channelId: "", ...cleared() });
    }
    // ---------------------------------------------------------------------------------------------
    // Views.
    const badges = (channel, waiting) => [
        channel.linked ? "Shares another conversation’s setup" : "",
        channel.personal ? "" : channel.can.admin ? "You’re an admin" : channel.can.manage ? "You manage it" : "",
        `${channel.skills} ${channel.skills === 1 ? "skill" : "skills"}`,
        waiting ? `${waiting} skill ${waiting === 1 ? "request" : "requests"} waiting for approval` : "",
    ].filter(Boolean);
    // The conversations, as Settings lists what is set up: shown until one is picked.
    function listView(state) {
        const all = state.list;
        const terms = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const shown = (all ?? []).filter(channel => terms.every(term => channel.name.toLowerCase().includes(term)));
        const rowOf = (channel) => h("a", { class: "settings-row channel-row", attrs: { href: href(channel.channelId) }, dataset: { action: "channel-open", channel: channel.channelId, key: channel.channelId } }, h("span", { class: "settings-row-text channel-row-text" }, h("span", { class: "settings-row-title channel-row-name" }, channel.name, attentionBadge(needs(state, channel.channelId))), h("span", { class: "settings-row-meta channel-row-meta" }, badges(channel, state.waiting[channel.channelId] ?? 0).join(" · "))), h("span", { class: "settings-button channel-row-open", aria: { hidden: true } }, "Set up"));
        const mine = shown.filter(channel => channel.personal), shared = shown.filter(channel => !channel.personal);
        return [
            all && all.length > 6 ? h("input", { class: "settings-input channels-search", attrs: { id: "channels-search", type: "search", placeholder: "Search your conversations…", maxlength: 80, value: state.query },
                aria: { label: "Search your conversations" }, dataset: { action: "channels-search" } }) : null,
            state.listFailed ? h("p", { class: "settings-error", attrs: { role: "alert" } }, state.listFailed) : null,
            !all ? empty("Loading your conversations…") : null,
            all && !all.length && !state.listFailed ? empty("There is no conversation to set up yet. Message the agent in a channel or directly, and it appears here.") : null,
            all && all.length && !shown.length ? empty("No conversation matches your search.") : null,
            mine.length ? card("Your direct messages", "What you set up here applies to your direct messages with the agent only.", h("div", { class: "channel-list", attrs: { id: "channels-own" }, aria: { label: "Your direct messages" } }, mine.map(rowOf))) : null,
            shared.length ? card("Channels and group conversations", "What you set up here applies to everyone’s runs in that conversation.", h("div", { class: "channel-list", attrs: { id: "channels-shared" }, aria: { label: "Channels and group conversations" } }, shared.map(rowOf))) : null,
        ];
    }
    const needs = (state, channelId) => {
        const counts = conversationAttention(state.attention, channelId);
        return counts.connections + counts.skills;
    };
    const known = (state) => state.setup ?? state.list?.find(channel => channel.channelId === state.channelId) ?? null;
    function picker(state, locked) {
        const list = state.list ?? [];
        const name = known(state)?.name ?? "Conversation";
        // An option is text only: what needs attention there is said in words.
        const option = (channel) => {
            const count = needs(state, channel.channelId);
            return h("option", { attrs: { value: channel.channelId, selected: channel.channelId === state.channelId } }, count ? `${channel.name} · ${attentionLabel(count)}` : channel.name);
        };
        const mine = list.filter(channel => channel.personal), shared = list.filter(channel => !channel.personal);
        return h("label", { class: "channel-picker" }, h("span", { class: "settings-label" }, "Conversation"), h("select", { class: "settings-input", attrs: { id: "channels-conversation", disabled: locked || !state.list }, dataset: { action: "channel-pick" } }, h("option", { attrs: { value: "", selected: !state.channelId } }, state.list ? "All conversations" : "Loading…"), state.channelId && !list.some(channel => channel.channelId === state.channelId) ? h("option", { attrs: { value: state.channelId, selected: true } }, name) : null, mine.length ? h("optgroup", { attrs: { label: "Your direct messages" } }, mine.map(option)) : null, shared.length ? h("optgroup", { attrs: { label: "Channels and group conversations" } }, shared.map(option)) : null));
    }
    function sharedNote(setup) {
        return setup.sharedWith ? card("Shared setup", `This conversation shares the setup of ${setup.sharedWith}. Change its connections, mailboxes, MCP servers and variables there; what it runs on (Models) is its own.`) : null;
    }
    function panel(state) {
        if (!state.channelId)
            return listView(state);
        const setup = state.setup;
        const locked = state.busy || state.ended;
        const head = h("div", { class: "channels-title" }, h("h2", null, known(state)?.name ?? "Conversation"), h("a", { class: "channels-back", attrs: { href: href("") }, dataset: { action: "channel-open", channel: "" } }, "All conversations"));
        const body = () => {
            // The same card and picker as the person's own Skills.
            if (state.section === "skills")
                return [card("This conversation’s skills", "The skills the agent loads here. Your own skills, which follow you into every conversation, are picked in Your settings."),
                    ...skillPickerView(state.skills, { personal: setup?.personal === true })];
            if (state.section === "models")
                return modelsView(state.models, { personal: setup?.personal === true });
            if (state.section === "access")
                return accessView(state.access);
            if (state.setupFailed)
                return [h("p", { class: "settings-error", attrs: { role: "alert" } }, state.setupFailed)];
            if (!setup)
                return [empty("Loading this conversation…")];
            const view = { state, data: dataOf(setup), boot, platforms, locked: locked || setup.linked };
            const parts = { ...view, channel: setup, apps: state.apps };
            if (state.section === "connections")
                return [sharedNote(setup), ...connectionsView(parts)];
            if (state.section === "mcps")
                return [sharedNote(setup), ...serversView(parts)];
            if (state.section === "email")
                return [sharedNote(setup), ...mailboxesView(parts)];
            if (state.section === "variables")
                return [sharedNote(setup), ...variables.view(view)];
            return tokens.view({ ...view, locked });
        };
        return [head, ...body()];
    }
    const heading = (state) => {
        const channel = known(state);
        if (!state.channelId)
            return "A conversation’s own setup: the skills the agent loads there, what it can connect to, the model it runs on, who may use it and its variables. Pick one to start.";
        return channel?.personal ? "Your direct messages with the agent. What you set here applies to them only."
            : "What you set here applies to everyone’s runs in this conversation.";
    };
    // ---------------------------------------------------------------------------------------------
    // Actions.
    // A settings section's action, run against the conversation. A form whose change was refused
    // still holds what the person typed: its submit ends in a quiet rejection (an AbortError, which
    // the kit does not report) so the kit keeps the form dirty.
    function run(ctx, handler, action) {
        if (ctx.state.ended)
            return undefined;
        const result = handler(page(ctx), action);
        if (action.type !== "submit" || !(result instanceof Promise))
            return result;
        return result.then(saved => {
            if (saved === false && !ctx.state.ended && !env.ended())
                throw new DOMException("The change was refused; the form keeps what was typed", "AbortError");
            return saved;
        });
    }
    const sectionActions = {
        ...variables.actions,
        ...tokens.actions,
        ...connectionsActions,
    };
    const hosted = (actions, host) => Object.fromEntries(Object.entries(actions).map(([name, handler]) => [name, (ctx, action) => (ctx.state.ended ? undefined : handler(host(ctx), action))]));
    const actions = {
        ...Object.fromEntries(Object.entries(sectionActions).map(([name, handler]) => [name, (ctx, action) => run(ctx, handler, action)])),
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
