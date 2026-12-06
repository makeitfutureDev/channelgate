// One thread's Settings dialog: what the thread runs on (harness, license, model, effort) and,
// behind the "Change" choice at its top, what the conversation the thread is in runs on by
// default. A DOM port of the legacy page's panel (src/web/activity-settings-panel.ts, which the
// legacy Activity page keeps using until it retires); the routes are the settings layer's, as the
// Activity router mounts them for a thread the person takes part in (ui/contracts/thread-settings.ts).
//
//   openThreadSettings(api, { channelId, threadTs, title? }) → { dialog, ready, close() }
//   settingRowElement({ id, view, value, choices?, … }) → one setting's row, as any form draws it
//
// The caller's API client decides the surface (the session and its CSRF token); this view never
// names one. There is one dialog per document: opening another thread fills it again.
//
// The dialog decides nothing. Every row is a view the server sent (its value, where an inherited
// value comes from, its choices, and why it cannot be changed when it cannot); a save sends only
// the settings the person moved, with the stored rows the form was filled from, so a form that
// went stale is refused by the server and filled again instead of overwriting somebody's change.
// A choice the server marks `locked` (stored, not choosable again by this person) is shown and
// disabled, one marked `card` says it needs an approval, and a setting that cannot be changed
// shows its value and the server's reason in place of a select.
// Only the four runtime settings are drawn: no secret's value or `configured` flag is shown here.
import type {
  ThreadSettingOption, ThreadSettingOutcome, ThreadSettingsChange, ThreadSettingsScope, ThreadSettingView,
} from "../contracts/thread-settings.ts";
import { delegate } from "../kit/actions.ts";
import { type Api, ApiError } from "../kit/api.ts";
import { type Child, h } from "../kit/dom.ts";
import { patch } from "../kit/patch.ts";

export interface ThreadSettingsTarget {
  channelId: string;
  threadTs: string;
  // The thread's title, shown under the heading.
  title?: string;
}

export interface ThreadSettingsHandle {
  readonly dialog: HTMLDialogElement;
  // Settled once the form is filled, or its refusal shown.
  readonly ready: Promise<void>;
  close(): void;
}

export const HARNESS = "runtime.harness", LICENSE = "runtime.license", MODEL = "runtime.model", EFFORT = "runtime.effort";
const ORDER = [HARNESS, LICENSE, MODEL, EFFORT];
// What each setting's choices depend on: choosing one of these loads the choices again.
const AFTER: Readonly<Record<string, readonly string[]>> = { [HARNESS]: [LICENSE, MODEL, EFFORT], [LICENSE]: [MODEL, EFFORT], [MODEL]: [EFFORT] };
const FOLLOWS: Readonly<Record<string, string>> = { channel: "the conversation", template: "the conversation's template", gateway: "the gateway default" };
export const GONE = "You no longer have access to this thread. Reload the page, or open a new dashboard link from your chat with the agent.";
const LOAD_FAILED = "The choices could not be loaded. Try again.";
const SAVE_FAILED = "The settings could not be saved. Try again.";

// What the dialog says of each of the two things it changes. Who may change either is the server's rule.
export const WORDS: Readonly<Record<ThreadSettingsScope, { copy: string; follow: string; ownHint: string; lockedHint: string; applies: string; stale: string; failed: string }>> = {
  thread: {
    copy: "What this thread runs on. A change applies from the next message in the thread: a request that is running finishes on what it started with. One line is posted in the thread, so everyone there sees the change.",
    follow: "Default (follow the conversation)", ownHint: "This thread's own choice.",
    lockedHint: "Follows the conversation once saved. Choose one for this thread after saving.",
    applies: "It applies from the next message in this thread.",
    stale: "This thread's settings were changed somewhere else while you were choosing. The form now shows the current ones: choose again.",
    failed: "This thread's settings could not be loaded. Try again.",
  },
  channel: {
    copy: "What every thread of this conversation runs on unless it has a choice of its own. A change applies from the next message: a request that is running finishes on what it started with. This thread's own choices are reset so it follows the new default, and one line is posted in the thread.",
    follow: "Default (follow the gateway)", ownHint: "This conversation's own default.",
    lockedHint: "Follows the gateway default once saved. Choose one for this conversation after saving.",
    applies: "It applies from the next message. Another thread with a choice of its own keeps it.",
    stale: "This conversation's default was changed somewhere else while you were choosing. The form now shows the current one: choose again.",
    failed: "This conversation's default could not be loaded. Try again.",
  },
};

interface Open {
  api: Api;
  channelId: string;
  threadTs: string;
  title: string;
  scope: ThreadSettingsScope;
  expected: Record<string, unknown> | undefined;
  views: Record<string, ThreadSettingView>;
  initial: Record<string, string>;
  chosen: Record<string, string>;
  options: Record<string, ThreadSettingOption[]>;
  busy: boolean;
  // The last outcome: a status line, or a problem (role=alert).
  status: string;
  problem: string;
}

type Answer = { status: number; data: Record<string, any> };

const isRecord = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
// An option's `locked` and `card` are kept only as the server's own `true`: an older server sends neither.
const optionsOf = (value: unknown): ThreadSettingOption[] => (Array.isArray(value) ? value : [])
  .filter((option): option is ThreadSettingOption => isRecord(option) && typeof option.value === "string")
  .map(option => ({
    value: option.value, label: text(option.label) || option.value,
    ...(option.locked === true ? { locked: true as const } : {}),
    ...(option.card === true ? { card: true as const, ...(text(option.note) ? { note: text(option.note) } : {}) } : {}),
  }));
// The answer's views as this dialog reads them: only the four runtime settings, never guessed.
function viewsOf(value: unknown): ThreadSettingView[] | null {
  if (!isRecord(value) || !Array.isArray(value.settings)) return null;
  return value.settings.filter((view): view is ThreadSettingView => isRecord(view) && ORDER.includes(view.key));
}

// A license selection is a list (the license, then the ones to move to); the form holds it as text.
const held = (key: string, value: unknown): string => (key === LICENSE ? (Array.isArray(value) ? value.filter(item => typeof item === "string").join(",") : "") : typeof value === "string" ? value : "");
const sent = (key: string, value: string): unknown => (key === LICENSE ? (value ? value.split(",") : []) : value);
const labelOf = (state: Open, key: string, value: unknown): string => {
  const shown = held(key, value);
  if (!shown) return "";
  return shown.split(",").map(part => (state.options[key] || []).find(option => option.value === part)?.label || part).join(", ");
};
// The values chosen so far, as the options route reads them.
const draft = (state: Open): string => JSON.stringify(Object.fromEntries(ORDER.filter(key => state.chosen[key]).map(key => [key, sent(key, state.chosen[key])])));
// A license left unchosen is not a change of its own: the harness that was picked decides it,
// and a thread taken off its harness has no license at all.
const moved = (state: Open): string[] => ORDER.filter(key => state.views[key] && state.chosen[key] !== state.initial[key] && (key !== LICENSE || Boolean(state.chosen[key])));
// A thread taken off its own harness follows the conversation's (a conversation taken off its
// own, the gateway's): which that is, and so its models, is known only once the change is saved.
const unpinning = (state: Open): boolean => Boolean(state.initial[HARNESS]) && !state.chosen[HARNESS];
const refusalText = (answer: Answer, otherwise: string): string => text(answer.data.refusal?.text)
  || (answer.status === 401 || answer.status === 403 ? GONE : otherwise);

function address(state: Open, path: string, query: Record<string, string> = {}): string {
  const pairs = Object.entries({ thread: state.threadTs, ...query }).map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&");
  return `/api/conversations/${encodeURIComponent(state.channelId)}/settings${path}?${pairs}`;
}

// One request; a refusal is read by its status and body like an answer.
async function ask(state: Open, path: string, query: Record<string, string> = {}, body?: ThreadSettingsChange): Promise<Answer> {
  try {
    const data = body === undefined ? await state.api.get(address(state, path, query)) : await state.api.post(address(state, path, query), body);
    return { status: 200, data: isRecord(data) ? data : {} };
  } catch (error) {
    if (error instanceof ApiError) return { status: error.status, data: isRecord(error.body) ? error.body : {} };
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Rendering.

/** One choice of a setting row as a form lists it (a server's option, or a form's own "Default"). */
export interface SettingRowChoice { value: string; label: string; note?: string; locked?: true; card?: true }

/** What a setting row reads of the server's view (a SettingView): only these, and none of them decides. */
export interface SettingRowView {
  key: string;
  label: string;
  editable: boolean;
  /** Why it cannot be changed, in words; "" when it can. */
  reason: string;
  /** Status words beyond the value; absent from an older server and from most settings. */
  detail?: string;
  /** A text whose value is one entry per line. */
  multiline?: true;
}

export interface SettingRowInput {
  /** The control's id, which the row's label names. */
  id: string;
  view: SettingRowView;
  /** What the form holds now. */
  value: string;
  /** A choice's choices, in order; absent for a text. */
  choices?: readonly SettingRowChoice[] | null;
  /** The form's own reason to hold the control (it is busy, another choice decides this one). */
  disabled?: boolean;
  /** The form's words under a control that can be changed. */
  hint?: string;
  /** The control's data-action; "choose" unless the form names another. */
  action?: string;
}

const CARD_WORDS = "needs an approval";
// How a choice reads in its list: the stored value this person cannot choose again says it is the
// current one, a value accepted only through an approval card says so (with its own note).
const choiceText = (choice: SettingRowChoice): string => (choice.locked ? `${choice.label} (current)`
  : choice.card ? `${choice.label} (${CARD_WORDS}${choice.note ? `; ${choice.note}` : ""})` : choice.label);

/**
 * One setting as the server shows it, drawn the same wherever a form lists settings. A view that
 * cannot be changed shows its value and the server's reason instead of a control; otherwise a
 * choice is a select (a `locked` option shown, never choosable again; a `card` option with its
 * note), a text an input (a textarea when `multiline`). `detail`, when the server sends it, is
 * shown under the value. Fields an older server does not send are simply not drawn.
 */
export function settingRowElement(input: SettingRowInput): HTMLElement {
  const { id, view, value, choices } = input;
  const action = input.action ?? "choose";
  const detail = text(view.detail);
  let control: HTMLElement;
  let hint = input.hint || "";
  if (!view.editable) {
    const current = choices?.find(choice => choice.value === value);
    control = h("output", { attrs: { id }, dataset: { setting: view.key } }, current ? current.label : value);
    hint = text(view.reason);
  } else if (choices) {
    control = h("select", { attrs: { id, disabled: Boolean(input.disabled) }, dataset: { action, setting: view.key } },
      choices.map(choice => h("option", { attrs: { value: choice.value, selected: choice.value === value, disabled: choice.locked === true } }, choiceText(choice))));
  } else if (view.multiline) {
    control = h("textarea", { attrs: { id, disabled: Boolean(input.disabled) }, dataset: { action, setting: view.key } }, value);
  } else {
    control = h("input", { attrs: { id, type: "text", value, disabled: Boolean(input.disabled) }, dataset: { action, setting: view.key } });
  }
  return h("div", { class: "thread-settings-row", dataset: { key: view.key } },
    h("label", { attrs: { for: id } }, text(view.label) || view.key),
    control,
    detail ? h("p", { class: "thread-settings-hint thread-settings-detail" }, detail) : null,
    hint ? h("p", { class: "thread-settings-hint" }, hint) : null);
}

function settingRow(state: Open, key: string): HTMLElement | null {
  const view = state.views[key];
  if (!view) return null;
  const choices = state.options[key] || [];
  // A harness with one license here has no license to choose.
  if (key === LICENSE && !choices.length) return null;
  const id = `thread-setting-${key.replace(".", "-")}`;
  const items: SettingRowChoice[] = [];
  const add = (value: string, label: string) => items.push({ value, label });
  const inherited = view.inheritedFrom && labelOf(state, key, view.effective)
    ? `Default: ${labelOf(state, key, view.effective)} (from ${FOLLOWS[view.inheritedFrom] || "the conversation"})` : "";
  // An inherited value is the stored harness's: under another harness chosen in the form it is not what would run.
  const elsewhere = key !== HARNESS && state.chosen[HARNESS] !== state.initial[HARNESS] && Boolean(state.chosen[HARNESS]);
  // A thread on its own license has no "no license": it names another one, or leaves its harness.
  if (key !== LICENSE) add("", elsewhere ? `Default for ${labelOf(state, HARNESS, state.chosen[HARNESS])}` : inherited || WORDS[state.scope].follow);
  else if (!state.initial[key] || state.chosen[HARNESS] !== state.initial[HARNESS]) add("", state.chosen[HARNESS] === state.initial[HARNESS] && inherited ? inherited : "The harness's usual license");
  for (const option of choices) items.push({ ...option, label: option.label || option.value });
  // What is stored but no longer offered (a model that was removed, a license with a list to move to) stays selectable.
  const chosen = state.chosen[key] || "";
  if (chosen && !choices.some(option => option.value === chosen)) add(chosen, `${labelOf(state, key, sent(key, chosen))} (current)`);
  const locked = key !== HARNESS && unpinning(state);
  const hint = locked ? WORDS[state.scope].lockedHint : state.initial[key] ? WORDS[state.scope].ownHint : "";
  return settingRowElement({ id, view, value: chosen, choices: items, disabled: state.busy || locked, hint });
}

function view(state: Open | null): Child {
  const scope = state?.scope ?? "thread";
  return [
    h("h2", { attrs: { id: "thread-settings-title" } }, "Thread settings"),
    h("p", { class: "thread-settings-thread", attrs: { id: "thread-settings-thread" } }, state?.title ?? ""),
    h("div", { class: "thread-settings-row thread-settings-scope" },
      h("label", { attrs: { for: "thread-settings-scope" } }, "Change"),
      h("select", { attrs: { id: "thread-settings-scope" }, dataset: { action: "scope" } },
        h("option", { attrs: { value: "thread", selected: scope === "thread" } }, "This thread"),
        h("option", { attrs: { value: "channel", selected: scope === "channel" } }, "The conversation's default"))),
    h("p", { attrs: { id: "thread-settings-copy" } }, WORDS[scope].copy),
    h("div", { class: "thread-settings-form", attrs: { id: "thread-settings-form" }, aria: { busy: state?.busy ?? false } },
      state ? ORDER.map(key => settingRow(state, key)) : null),
    h("p", { class: "thread-settings-status", attrs: { id: "thread-settings-status", role: "status" }, aria: { live: "polite" } }, state?.status ?? ""),
    h("p", { class: "order-error", attrs: { id: "thread-settings-error", role: "alert" } }, state?.problem ?? ""),
    h("div", { class: "order-footer" },
      h("button", { attrs: { id: "thread-settings-cancel", type: "button" }, dataset: { action: "close" } }, "Close"),
      h("button", { class: "order-save", attrs: { id: "thread-settings-save", type: "button", disabled: !state || state.busy || !moved(state).length }, dataset: { action: "save" } }, "Save")),
  ];
}

// ---------------------------------------------------------------------------------------------
// The dialog.

interface Mounted {
  dialog: HTMLDialogElement;
  // The thread the dialog is open on; null once it is closed.
  open: Open | null;
  // Bumped by every load and by closing: an answer to an older one is dropped.
  generation: number;
  show(state: Open, scope: ThreadSettingsScope): Promise<void>;
}

let mounted: Mounted | null = null;

function dialogOf(): Mounted {
  if (mounted?.dialog.isConnected) return mounted;
  const dialog = h("dialog", { class: "order-dialog thread-settings", attrs: { id: "thread-settings-dialog" }, aria: { labelledby: "thread-settings-title", describedby: "thread-settings-copy" } });
  const own: Mounted = { dialog, open: null, generation: 0, show: async () => undefined };
  mounted = own;
  const render = () => { if (mounted === own) patch(dialog, view(own.open)); };
  const say = (state: Open, message: string, failed = false) => { state.status = failed ? "" : message; state.problem = failed ? message : ""; };

  async function choose(state: Open, key: string, value: string): Promise<void> {
    if (own.open !== state || state.busy || !state.views[key]) return;
    state.chosen[key] = value;
    // Back on the thread's own harness, its own license is the choice again: on that harness the
    // form offers no "no license", so the select would otherwise show nothing.
    const ownLicense = (name: string): boolean => name === LICENSE && Boolean(state.initial[LICENSE]) && state.chosen[HARNESS] === state.initial[HARNESS] && state.chosen[LICENSE] === state.initial[LICENSE];
    if (key === HARNESS && value === state.initial[HARNESS] && state.initial[LICENSE]) state.chosen[LICENSE] = state.initial[LICENSE];
    say(state, "");
    const depend = (AFTER[key] || []).filter(name => state.views[name]);
    if (unpinning(state)) {
      for (const name of ORDER) if (name !== HARNESS) state.chosen[name] = "";
      return render();
    }
    if (!depend.length) return render();
    const turn = ++own.generation;
    state.busy = true; render();
    try {
      const query = { scope: state.scope, draft: draft(state) };
      const loaded = await Promise.all(depend.map(name => ask(state, "/options", { ...query, key: name })));
      if (own.open !== state || turn !== own.generation) return;
      const refused = loaded.find(answer => answer.status !== 200);
      if (refused) return say(state, refusalText(refused, LOAD_FAILED), true);
      depend.forEach((name, index) => {
        state.options[name] = optionsOf(loaded[index].data.options);
        // A choice the new list does not offer goes back to the default.
        if (state.chosen[name] && !ownLicense(name) && !state.options[name].some(option => option.value === state.chosen[name])) state.chosen[name] = "";
      });
    } catch {
      if (own.open === state && turn === own.generation) say(state, LOAD_FAILED, true);
    } finally {
      if (own.open === state && turn === own.generation) { state.busy = false; render(); }
    }
  }

  async function load(state: Open): Promise<boolean> {
    const turn = ++own.generation;
    state.busy = true; render();
    try {
      // The stored rows first: a change that lands between the two reads makes the save stale, never silent.
      const shown = await ask(state, "/shown", { scope: state.scope });
      const listed = shown.status === 200 ? await ask(state, "", { scope: state.scope }) : shown;
      if (own.open !== state || turn !== own.generation) return false;
      const views = listed.status === 200 ? viewsOf(listed.data) : null;
      if (!views) {
        state.views = {};
        say(state, refusalText(listed, WORDS[state.scope].failed), true);
        return false;
      }
      state.expected = isRecord(shown.data.expected) ? shown.data.expected : undefined;
      state.views = {}; state.initial = {}; state.chosen = {}; state.options = {};
      for (const item of views) {
        state.views[item.key] = item;
        state.options[item.key] = optionsOf(item.options);
        state.initial[item.key] = state.chosen[item.key] = held(item.key, item.value);
      }
      return true;
    } catch {
      if (own.open === state && turn === own.generation) { state.views = {}; say(state, WORDS[state.scope].failed, true); }
      return false;
    } finally {
      if (own.open === state && turn === own.generation) { state.busy = false; render(); }
    }
  }

  async function submit(): Promise<void> {
    const state = own.open;
    if (!state || state.busy) return;
    const changes = moved(state).map(key => ({ key, value: sent(key, state.chosen[key]) }));
    if (!changes.length) return;
    state.busy = true; say(state, ""); render();
    let answer: Answer | null = null;
    try { answer = await ask(state, "", {}, { scope: state.scope, changes, expected: state.expected }); } catch { /* reported below */ }
    if (own.open !== state) return;
    state.busy = false;
    if (!answer) { say(state, SAVE_FAILED, true); return render(); }
    const refusal = isRecord(answer.data.refusal) ? answer.data.refusal : null;
    if (answer.status === 200 && answer.data.ok === true) {
      const changed = (Array.isArray(answer.data.changed) ? answer.data.changed : []).filter(isRecord) as ThreadSettingOutcome[];
      const notes = (Array.isArray(answer.data.notes) ? answer.data.notes : []).filter((note): note is string => typeof note === "string");
      // When the thread was working the server says so itself, in `notes`.
      const done = changed.length
        ? [`Saved. ${changed.map(outcome => text(outcome.said)).join("; ")}.`, ...notes, ...(answer.data.working ? [] : [WORDS[state.scope].applies])].join(" ")
        : "Nothing changed.";
      if (await load(state)) { say(state, done); render(); }
      return;
    }
    if (refusal?.code === "stale") {
      if (await load(state)) { say(state, WORDS[state.scope].stale, true); render(); }
      return;
    }
    say(state, refusalText(answer, SAVE_FAILED), true);
    render();
  }

  // The other of the two: the form is filled again from what is stored there, and nothing chosen is carried over.
  async function show(state: Open, scope: ThreadSettingsScope): Promise<void> {
    if (own.open !== state) return;
    state.scope = scope;
    state.views = {}; state.initial = {}; state.chosen = {}; state.options = {}; state.expected = undefined;
    say(state, "");
    await load(state);
  }

  // Each handler runs on its own; the dialog's `busy` disables what may not be used meanwhile.
  delegate(dialog, (name, action) => {
    const state = own.open;
    if (name === "close") { dialog.close(); return undefined; }
    if (!state) return undefined;
    if (name === "scope") void show(state, action.value === "channel" ? "channel" : "thread");
    else if (name === "choose") void choose(state, action.data.setting ?? "", action.value);
    else if (name === "save") void submit();
    return undefined;
  });
  dialog.addEventListener("close", () => { own.open = null; own.generation++; });
  own.show = show;
  document.body.append(dialog);
  render();
  return own;
}

export function openThreadSettings(api: Api, target: ThreadSettingsTarget): ThreadSettingsHandle {
  const own = dialogOf();
  const state: Open = {
    api, channelId: String(target.channelId), threadTs: String(target.threadTs), title: text(target.title), scope: "thread",
    expected: undefined, views: {}, initial: {}, chosen: {}, options: {}, busy: false, status: "", problem: "",
  };
  own.open = state;
  if (!own.dialog.open) own.dialog.showModal();
  const ready = own.show(state, "thread");
  return { dialog: own.dialog, ready, close: () => { if (own.open === state) own.dialog.close(); } };
}
