// Channels → Access: who may use the agent in one conversation and who may manage it. The five
// settings are the settings layer's (`access.*`), read and saved through its routes as the
// Activity router mounts them for a conversation; the people to choose from are the conversation's
// own members, as its chat system reports them (`GET …/members`).
//
// The form decides nothing: a setting the person may not change shows its value and the server's
// reason, and one save sends only what they moved, so the server checks the whole change once
// (the people named must be members now, and only ChannelGate users can be named).
import type { ChannelMember } from "../../contracts/channels.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import { type Api, ApiError } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { card, empty } from "../settings/parts.ts";
import { ask, isRecord, type LayerView, optionsOf, refusalText, settingRow, text, viewsOf } from "./layer.ts";

const WHO = "access.who", MANAGE = "access.managePolicy", MANAGERS = "access.managers", NAMED = "access.namedUsers", EXCLUDED = "access.excluded";
const CHOICES = [WHO, MANAGE];
const LISTS = [NAMED, EXCLUDED, MANAGERS];
const SAVE_FAILED = "The access settings could not be saved. Try again.";
const LOAD_FAILED = "This conversation's access settings could not be loaded. Try again.";
// How many people a list shows before it offers a search.
const SEARCH_FROM = 9;

export interface AccessState {
  channelId: string;
  loading: boolean;
  failed: string;
  views: Record<string, LayerView>;
  // The two policies, as stored and as chosen.
  initial: Record<string, string>;
  chosen: Record<string, string>;
  // The three lists of people, by id.
  people: Record<string, readonly string[]>;
  picked: Record<string, readonly string[]>;
  // The conversation's members; null until they are read.
  members: ChannelMember[] | null;
  membersNote: string;
  search: string;
  busy: boolean;
  status: string;
  problem: string;
  refused: Record<string, string>;
}

export const emptyAccess = (): AccessState => ({ channelId: "", loading: false, failed: "", views: {}, initial: {}, chosen: {}, people: {}, picked: {}, members: null, membersNote: "", search: "", busy: false, status: "", problem: "", refused: {} });

export interface AccessHost {
  readonly api: Api;
  get(): AccessState;
  set(next: AccessState): void;
  ended(): boolean;
}

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && Boolean(item)) : []);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(id => b.includes(id));
const moved = (state: AccessState): string[] => [
  ...CHOICES.filter(key => state.views[key]?.editable && state.chosen[key] !== state.initial[key]),
  ...LISTS.filter(key => state.views[key]?.editable && !same(state.picked[key] ?? [], state.people[key] ?? [])),
];

/** Something chosen that is not saved yet. */
export const accessDirty = (state: AccessState): boolean => moved(state).length > 0;

function readMembers(value: unknown): { members: ChannelMember[]; note: string } {
  const list = isRecord(value) && Array.isArray(value.members) ? value.members : [];
  const members = list.filter(isRecord).filter(member => typeof member.id === "string" && member.id).map(member => ({
    id: member.id as string, name: text(member.name) || (member.id as string), selectable: member.selectable !== false, note: text(member.note),
    approved: member.approved === true, admin: member.admin === true,
  }));
  const notes = isRecord(value) && Array.isArray(value.notes) ? value.notes.map(text).filter(Boolean) : [];
  if (isRecord(value) && value.complete === false && !notes.length) notes.push("Not every member could be listed.");
  return { members, note: notes.join(" ") };
}

let generation = 0;

/** Fill the form for `channelId`, from the server. */
export async function loadAccess(host: AccessHost, channelId: string, said = ""): Promise<void> {
  if (!channelId || host.ended()) return;
  const turn = ++generation;
  host.set({ ...emptyAccess(), channelId, loading: true });
  try {
    const answer = await ask(host.api, channelId, "", { group: "access" });
    if (turn !== generation || host.ended()) return;
    if (answer.status !== 200) return host.set({ ...emptyAccess(), channelId, failed: refusalText(answer, LOAD_FAILED) });
    const next = emptyAccess();
    next.channelId = channelId;
    next.status = said;
    for (const view of viewsOf(answer.data)) {
      if (CHOICES.includes(view.key)) { next.views[view.key] = view; next.initial[view.key] = next.chosen[view.key] = text(view.value); }
      else if (LISTS.includes(view.key)) { next.views[view.key] = view; next.people[view.key] = next.picked[view.key] = ids(view.value); }
    }
    host.set(next);
    // The people to choose from: only someone who may change a list needs them, but everyone
    // reads names instead of ids.
    let members: ChannelMember[] = [], note = "";
    try { ({ members, note } = readMembers(await host.api.get(`/api/channels/${encodeURIComponent(channelId)}/members`))); }
    catch (error) { note = error instanceof ApiError && isRecord(error.body) && typeof error.body.error === "string" ? error.body.error : "The members of this conversation could not be listed."; }
    if (turn !== generation || host.ended()) return;
    host.set({ ...host.get(), members, membersNote: note });
  } catch {
    if (turn === generation && !host.ended()) host.set({ ...emptyAccess(), channelId, failed: LOAD_FAILED });
  }
}

async function save(host: AccessHost): Promise<void> {
  const state = host.get();
  if (state.busy || host.ended()) return;
  const keys = moved(state);
  if (!keys.length) return;
  const changes = keys.map(key => ({ key, value: CHOICES.includes(key) ? state.chosen[key] : [...(state.picked[key] ?? [])] }));
  const channelId = state.channelId;
  host.set({ ...state, busy: true, status: "", problem: "", refused: {} });
  let answer = null;
  try { answer = await ask(host.api, channelId, "", {}, { scope: "channel", changes }); } catch { /* said below */ }
  if (host.get().channelId !== channelId || host.ended()) return;
  if (answer?.status === 200 && answer.data.ok === true) {
    const outcomes = Array.isArray(answer.data.changed) ? answer.data.changed : [];
    const notes = Array.isArray(answer.data.notes) ? answer.data.notes.map(text).filter(Boolean) : [];
    const said = [outcomes.length ? `Saved: ${outcomes.map((outcome: { said?: unknown }) => text(outcome.said)).filter(Boolean).join("; ")}.` : "Nothing changed.", ...notes].join(" ");
    return loadAccess(host, channelId, said);
  }
  const named = text(answer?.data.refusal?.key);
  const words = answer ? refusalText(answer, SAVE_FAILED) : SAVE_FAILED;
  const after = host.get();
  host.set({ ...after, busy: false, ...(named && after.views[named] ? { refused: { [named]: words } } : { problem: words }) });
}

// ---------------------------------------------------------------------------------------------
// Views.

// A list of people: the members to tick, then anyone listed who is no longer a member.
function peopleList(state: AccessState, key: string, { onlyUsers }: { onlyUsers: boolean }): Child {
  const view = state.views[key];
  if (!view) return null;
  const picked = state.picked[key] ?? [];
  const members = state.members ?? [];
  const nameOf = (id: string) => members.find(member => member.id === id)?.name ?? id;
  const heading = h("div", { class: "channel-people-head" },
    h("span", { class: "settings-label" }, text(view.label) || key),
    h("span", { class: "settings-hint" }, text(view.description)));
  if (!view.editable) {
    return h("div", { class: "channel-people", dataset: { key, setting: key } }, heading,
      picked.length ? h("ul", { class: "channel-people-names" }, picked.map(id => h("li", { dataset: { key: id } }, nameOf(id)))) : h("p", { class: "settings-empty" }, "Nobody."));
  }
  const terms = state.search.trim().toLowerCase();
  const gone = picked.filter(id => !members.some(member => member.id === id));
  const rows = members.filter(member => picked.includes(member.id) || !terms || member.name.toLowerCase().includes(terms));
  return h("div", { class: "channel-people", dataset: { key, setting: key } }, heading,
    state.members === null ? h("p", { class: "settings-empty" }, "Loading the members…") : null,
    h("div", { class: "channel-people-list", attrs: { role: "group" }, aria: { label: text(view.label) || key } },
      rows.map(member => {
        const on = picked.includes(member.id);
        // Only a ChannelGate user can be named; a member who is not one yet stays listed, so the
        // person sees why they cannot tick them.
        const blocked = !member.selectable || (onlyUsers && !member.approved && !member.admin);
        const why = !member.selectable ? member.note : blocked ? "Not a ChannelGate user yet" : member.admin ? "Organization admin" : "";
        return h("label", { class: { "channel-person": true, on, blocked: blocked && !on }, dataset: { key: member.id } },
          h("input", { attrs: { type: "checkbox", checked: on, disabled: state.busy || (blocked && !on) }, dataset: { action: "access-person", setting: key, person: member.id } }),
          h("span", { class: "channel-person-name" }, member.name),
          why ? h("span", { class: "channel-person-note" }, why) : null);
      }),
      gone.map(id => h("label", { class: "channel-person on gone", dataset: { key: id } },
        h("input", { attrs: { type: "checkbox", checked: true, disabled: state.busy }, dataset: { action: "access-person", setting: key, person: id } }),
        h("span", { class: "channel-person-name" }, id),
        h("span", { class: "channel-person-note" }, "No longer a member")))),
    state.members !== null && !rows.length && !gone.length ? h("p", { class: "settings-empty" }, members.length ? "Nobody matches your search." : "No members to choose from.") : null,
    state.refused[key] ? h("span", { class: "settings-error", attrs: { role: "alert" } }, state.refused[key]) : null);
}

const choiceRow = (state: AccessState, key: string): Child => {
  const view = state.views[key];
  if (!view) return null;
  const choices = optionsOf(view.options);
  const stored = state.initial[key] ?? "";
  if (stored && !choices.some(choice => choice.value === stored)) choices.push({ value: stored, label: stored });
  return settingRow({ view, value: state.chosen[key] ?? "", choices, action: "access-choose", disabled: state.busy, hint: text(view.description), refused: state.refused[key] });
};

export function accessView(state: AccessState): Child[] {
  if (state.failed) return [card("Access", "", h("p", { class: "settings-error", attrs: { role: "alert" } }, state.failed))];
  if (state.loading || !state.channelId) return [card("Access", "", empty("Loading…"))];
  if (!Object.keys(state.views).length) return [card("Access", "This conversation has no access settings.")];
  const editable = [...CHOICES, ...LISTS].some(key => state.views[key]?.editable);
  const count = moved(state).length;
  const many = (state.members?.length ?? 0) >= SEARCH_FROM;
  const search = editable && many ? h("input", { class: "settings-input channel-people-search", attrs: { type: "search", placeholder: "Search members…", maxlength: 80, value: state.search },
    aria: { label: "Search members" }, dataset: { action: "access-search" } }) : null;
  const use = card("Who can use the agent here",
    editable ? "Only people an organization admin approved as ChannelGate users can ever use it. Here you choose which of them may, in this conversation."
      : "Set by the people who manage this conversation.",
    choiceRow(state, WHO),
    search,
    peopleList(state, NAMED, { onlyUsers: true }),
    peopleList(state, EXCLUDED, { onlyUsers: false }),
    state.membersNote ? h("p", { class: "settings-hint" }, state.membersNote) : null);
  const manage = card("Who can manage this conversation",
    "Managers change this page, the conversation’s own MCP servers and its mailboxes.",
    choiceRow(state, MANAGE),
    state.chosen[MANAGE] === "custom" || (state.picked[MANAGERS] ?? []).length ? peopleList(state, MANAGERS, { onlyUsers: true }) : null,
    h("p", { class: "settings-saved", attrs: { id: "channel-access-status", role: "status" }, aria: { live: "polite" } }, state.status),
    h("p", { class: "settings-error", attrs: { id: "channel-access-error", role: "alert" } }, state.problem),
    editable ? h("div", { class: "settings-form-actions" },
      h("button", { class: "settings-button ghost", attrs: { type: "button", disabled: state.busy || !count }, dataset: { action: "access-discard" } }, "Discard"),
      h("button", { class: "settings-button primary", attrs: { id: "channel-access-save", type: "button", disabled: state.busy || !count }, dataset: { action: "access-save" } }, state.busy ? "Saving…" : "Save access")) : null);
  return [use, manage];
}

// ---------------------------------------------------------------------------------------------
// Actions, by the names the views use.

export type AccessAction = (host: AccessHost, action: ActionEvent) => unknown;

export const accessActions: Readonly<Record<string, AccessAction>> = {
  "access-choose": (host, action) => {
    const state = host.get(), key = action.data.setting ?? "";
    if (!state.views[key]?.editable || state.busy) return;
    host.set({ ...state, chosen: { ...state.chosen, [key]: action.value }, status: "", problem: "", refused: {} });
  },
  "access-person": (host, action) => {
    const state = host.get(), key = action.data.setting ?? "", person = action.data.person ?? "";
    if (!state.views[key]?.editable || state.busy || !person) return;
    const now = (state.picked[key] ?? []).filter(id => id !== person);
    host.set({ ...state, picked: { ...state.picked, [key]: action.checked ? [...now, person] : now }, status: "", problem: "", refused: {} });
  },
  "access-search": (host, action) => host.set({ ...host.get(), search: action.value }),
  "access-discard": host => { const state = host.get(); host.set({ ...state, chosen: { ...state.initial }, picked: { ...state.people }, status: "", problem: "", refused: {} }); },
  "access-save": host => save(host),
};
