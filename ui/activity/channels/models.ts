// Channels → Models: what every thread of one conversation runs on unless it has a choice of its
// own (harness, license, model, effort), and the conversation's mode and options. Both are the
// settings layer's, read and changed through its routes as the Activity router mounts them for a
// conversation (src/web/activity-channels.ts).
//
// The form decides nothing. Each row is a view the server sent; choosing a harness, a license or a
// model loads the choices that depend on it again; a save sends only the settings the person
// moved, with the stored fields the form was filled from, so a form that went stale is refused by
// the server and filled again instead of overwriting somebody's change.
import type { ThreadSettingOption } from "../../contracts/thread-settings.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import type { Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { card, empty } from "../settings/parts.ts";
import { ask, isRecord, type LayerView, optionsOf, refusalText, type RowChoice, settingRow, text, viewsOf } from "./layer.ts";

const HARNESS = "runtime.harness", LICENSE = "runtime.license", MODEL = "runtime.model", EFFORT = "runtime.effort";
const ORDER = [HARNESS, LICENSE, MODEL, EFFORT];
// What each setting's choices depend on: choosing one of these loads the choices again.
const AFTER: Readonly<Record<string, readonly string[]>> = { [HARNESS]: [LICENSE, MODEL, EFFORT], [LICENSE]: [MODEL, EFFORT], [MODEL]: [EFFORT] };
const FOLLOWS: Readonly<Record<string, string>> = { channel: "the conversation", template: "the conversation's template", gateway: "the gateway default" };
const FOLLOW = "Default (follow the gateway)";
const LOCKED_HINT = "Follows the gateway default once saved. Choose one for this conversation after saving.";
const OWN_HINT = "This conversation's own default.";
const LOAD_FAILED = "The choices could not be loaded. Try again.";
const SAVE_FAILED = "The settings could not be saved. Try again.";
const STALE = "These settings were changed somewhere else while you were choosing. The form now shows the current ones: choose again.";
const TOGGLE: readonly RowChoice[] = [{ value: "true", label: "On" }, { value: "false", label: "Off" }];

interface FormPart {
  views: Record<string, LayerView>;
  order: string[];
  initial: Record<string, string>;
  chosen: Record<string, string>;
  // The layer's refusal, under the setting it names.
  refused: Record<string, string>;
  busy: boolean;
  status: string;
  problem: string;
}

export interface ModelsState {
  // The conversation the form is filled for; "" until it is.
  channelId: string;
  loading: boolean;
  failed: string;
  runtime: FormPart & { options: Record<string, ThreadSettingOption[]>; expected: Record<string, unknown> | undefined };
  posture: FormPart;
}

const part = (): FormPart => ({ views: {}, order: [], initial: {}, chosen: {}, refused: {}, busy: false, status: "", problem: "" });
export const emptyModels = (): ModelsState => ({ channelId: "", loading: false, failed: "", runtime: { ...part(), options: {}, expected: undefined }, posture: part() });

export interface ModelsHost {
  readonly api: Api;
  get(): ModelsState;
  set(next: ModelsState): void;
  ended(): boolean;
}

// A license selection is a list (the license, then the ones to move to); the form holds it as text.
const held = (key: string, value: unknown): string => (key === LICENSE ? (Array.isArray(value) ? value.filter(item => typeof item === "string").join(",") : "")
  : typeof value === "boolean" ? String(value) : typeof value === "string" ? value : "");
const sent = (view: LayerView | undefined, key: string, value: string): unknown => (key === LICENSE ? (value ? value.split(",") : []) : view?.kind === "toggle" ? value === "true" : value);
const labelOf = (state: ModelsState, key: string, value: unknown): string => {
  const shown = held(key, value);
  if (!shown) return "";
  return shown.split(",").map(item => (state.runtime.options[key] || []).find(option => option.value === item)?.label || item).join(", ");
};
// The values chosen so far, as the options route reads them.
const draft = (state: ModelsState): string => JSON.stringify(Object.fromEntries(ORDER.filter(key => state.runtime.chosen[key]).map(key => [key, sent(undefined, key, state.runtime.chosen[key])])));
// A license left unchosen is not a change of its own: the harness that was picked decides it.
const runtimeMoved = (state: ModelsState): string[] => ORDER.filter(key => state.runtime.views[key] && state.runtime.chosen[key] !== state.runtime.initial[key] && (key !== LICENSE || Boolean(state.runtime.chosen[key])));
const postureMoved = (state: ModelsState): string[] => state.posture.order.filter(key => state.posture.views[key]?.editable && state.posture.chosen[key] !== state.posture.initial[key]);
// A conversation taken off its own harness follows the gateway's: which that is, and so its
// models, is known only once the change is saved.
const unpinning = (state: ModelsState): boolean => Boolean(state.runtime.initial[HARNESS]) && !state.runtime.chosen[HARNESS];

/** Something chosen that is not saved yet. */
export const modelsDirty = (state: ModelsState): boolean => runtimeMoved(state).length > 0 || postureMoved(state).length > 0;

let generation = 0;
const copyOf = (state: ModelsState): ModelsState => ({ ...state, runtime: { ...state.runtime, chosen: { ...state.runtime.chosen }, options: { ...state.runtime.options }, refused: {} }, posture: { ...state.posture, chosen: { ...state.posture.chosen } } });

/** Fill the form for `channelId`, from the server. */
export async function loadModels(host: ModelsHost, channelId: string, said = ""): Promise<void> {
  if (!channelId || host.ended()) return;
  const turn = ++generation;
  host.set({ ...emptyModels(), channelId, loading: true });
  try {
    // The stored fields first: a change that lands between the reads makes the save stale, never silent.
    const shown = await ask(host.api, channelId, "/shown");
    const [runtime, posture] = shown.status === 200
      ? await Promise.all([ask(host.api, channelId, "", { group: "runtime" }), ask(host.api, channelId, "", { group: "posture" })]) : [shown, shown];
    if (turn !== generation || host.ended()) return;
    if (runtime.status !== 200) return host.set({ ...emptyModels(), channelId, failed: refusalText(runtime, "This conversation's settings could not be loaded. Try again.") });
    const next = emptyModels();
    next.channelId = channelId;
    next.runtime.expected = isRecord(shown.data.expected) ? shown.data.expected : undefined;
    next.runtime.status = said;
    for (const view of viewsOf(runtime.data).filter(item => ORDER.includes(item.key))) {
      next.runtime.views[view.key] = view;
      next.runtime.options[view.key] = optionsOf(view.options);
      next.runtime.initial[view.key] = next.runtime.chosen[view.key] = held(view.key, view.value);
    }
    next.runtime.order = ORDER.filter(key => next.runtime.views[key]);
    // Mode and options: only what the layer shows as a choice or a switch.
    for (const view of posture.status === 200 ? viewsOf(posture.data) : []) {
      if (view.kind !== "choice" && !(view.kind === "toggle" && typeof view.value === "boolean")) continue;
      next.posture.views[view.key] = view;
      next.posture.order.push(view.key);
      next.posture.initial[view.key] = next.posture.chosen[view.key] = held(view.key, view.value);
    }
    host.set(next);
  } catch {
    if (turn === generation && !host.ended()) host.set({ ...emptyModels(), channelId, failed: "This conversation's settings could not be loaded. Try again." });
  }
}

async function choose(host: ModelsHost, key: string, value: string): Promise<void> {
  const state = copyOf(host.get());
  const form = state.runtime;
  if (form.busy || !form.views[key]) return;
  form.chosen[key] = value;
  form.status = ""; form.problem = "";
  // Back on the conversation's own harness, its own license is the choice again.
  const ownLicense = (name: string): boolean => name === LICENSE && Boolean(form.initial[LICENSE]) && form.chosen[HARNESS] === form.initial[HARNESS] && form.chosen[LICENSE] === form.initial[LICENSE];
  if (key === HARNESS && value === form.initial[HARNESS] && form.initial[LICENSE]) form.chosen[LICENSE] = form.initial[LICENSE];
  const depend = (AFTER[key] || []).filter(name => form.views[name]);
  if (unpinning(state)) {
    for (const name of ORDER) if (name !== HARNESS) form.chosen[name] = "";
    return host.set(state);
  }
  if (!depend.length) return host.set(state);
  const turn = ++generation;
  form.busy = true;
  host.set(state);
  const done = copyOf(state);
  done.runtime.busy = false;
  try {
    const loaded = await Promise.all(depend.map(name => ask(host.api, state.channelId, "/options", { key: name, draft: draft(state) })));
    if (turn !== generation || host.ended()) return;
    const refused = loaded.find(answer => answer.status !== 200);
    if (refused) done.runtime.problem = refusalText(refused, LOAD_FAILED);
    else depend.forEach((name, index) => {
      done.runtime.options[name] = optionsOf(loaded[index].data.options);
      // A choice the new list does not offer goes back to the default.
      if (done.runtime.chosen[name] && !ownLicense(name) && !done.runtime.options[name].some(option => option.value === done.runtime.chosen[name])) done.runtime.chosen[name] = "";
    });
  } catch {
    if (turn !== generation || host.ended()) return;
    done.runtime.problem = LOAD_FAILED;
  }
  host.set(done);
}

async function save(host: ModelsHost, which: "runtime" | "posture"): Promise<void> {
  const state = copyOf(host.get());
  const form = state[which];
  if (form.busy || host.ended()) return;
  const keys = which === "runtime" ? runtimeMoved(state) : postureMoved(state);
  if (!keys.length) return;
  const changes = keys.map(key => ({ key, value: sent(form.views[key], key, form.chosen[key]) }));
  form.busy = true; form.status = ""; form.problem = ""; form.refused = {};
  host.set(state);
  const channelId = state.channelId;
  let answer = null;
  try { answer = await ask(host.api, channelId, "", {}, { scope: "channel", changes, ...(which === "runtime" ? { expected: state.runtime.expected } : {}) }); } catch { /* said below */ }
  if (host.get().channelId !== channelId || host.ended()) return;
  if (answer?.status === 200 && answer.data.ok === true) {
    const outcomes = Array.isArray(answer.data.changed) ? answer.data.changed : [];
    const notes = Array.isArray(answer.data.notes) ? answer.data.notes.map(text).filter(Boolean) : [];
    const said = [outcomes.length ? `Saved: ${outcomes.map((outcome: { said?: unknown }) => text(outcome.said)).filter(Boolean).join("; ")}.` : "Nothing changed.", ...notes].join(" ");
    return loadModels(host, channelId, said);
  }
  if (answer?.status === 409) {
    await loadModels(host, channelId);
    const fresh = host.get();
    if (fresh.channelId === channelId) host.set({ ...fresh, [which]: { ...fresh[which], status: "", problem: STALE } });
    return;
  }
  const after = copyOf(host.get());
  const failed = after[which];
  failed.busy = false;
  const named = text(answer?.data.refusal?.key);
  const words = answer ? refusalText(answer, SAVE_FAILED) : SAVE_FAILED;
  if (named && failed.views[named]) failed.refused = { [named]: words }; else failed.problem = words;
  host.set(after);
}

// ---------------------------------------------------------------------------------------------
// Views.

function runtimeRow(state: ModelsState, key: string): Child {
  const form = state.runtime;
  const view = form.views[key];
  if (!view) return null;
  const choices = form.options[key] || [];
  // A harness with one license here has no license to choose.
  if (key === LICENSE && !choices.length) return null;
  const items: RowChoice[] = [];
  const inherited = view.inheritedFrom && labelOf(state, key, view.effective)
    ? `Default: ${labelOf(state, key, view.effective)} (from ${FOLLOWS[view.inheritedFrom] || "the gateway default"})` : "";
  // An inherited value is the stored harness's: under another harness chosen in the form it is not what would run.
  const elsewhere = key !== HARNESS && form.chosen[HARNESS] !== form.initial[HARNESS] && Boolean(form.chosen[HARNESS]);
  if (key !== LICENSE) items.push({ value: "", label: elsewhere ? `Default for ${labelOf(state, HARNESS, form.chosen[HARNESS])}` : inherited || FOLLOW });
  else if (!form.initial[key] || form.chosen[HARNESS] !== form.initial[HARNESS]) items.push({ value: "", label: form.chosen[HARNESS] === form.initial[HARNESS] && inherited ? inherited : "The harness's usual license" });
  for (const option of choices) items.push({ ...option, label: option.label || option.value });
  // What is stored but no longer offered (a model that was removed) stays selectable.
  const chosen = form.chosen[key] || "";
  if (chosen && !choices.some(option => option.value === chosen)) items.push({ value: chosen, label: `${labelOf(state, key, key === LICENSE ? chosen.split(",") : chosen)} (current)` });
  const locked = key !== HARNESS && unpinning(state);
  return settingRow({ view, value: chosen, choices: items, action: "models-choose", disabled: form.busy || locked,
    hint: locked ? LOCKED_HINT : form.initial[key] ? OWN_HINT : "", refused: form.refused[key] });
}

function postureRow(state: ModelsState, key: string): Child {
  const form = state.posture;
  const view = form.views[key];
  const stored = form.initial[key] ?? "";
  let choices: RowChoice[];
  if (view.kind === "toggle") {
    const accepts = Array.isArray(view.accepts) ? view.accepts.filter((value): value is boolean => typeof value === "boolean") : null;
    const accepted = (choice: RowChoice) => !accepts || accepts.includes(choice.value === "true");
    choices = TOGGLE.filter(choice => choice.value === stored || accepted(choice)).map(choice => (choice.value === stored && !accepted(choice) ? { ...choice, locked: true as const } : choice));
  } else {
    choices = optionsOf(view.options);
    if (stored && !choices.some(choice => choice.value === stored)) choices.push({ value: stored, label: stored, locked: true });
  }
  return settingRow({ view, value: form.chosen[key] ?? "", choices, action: "posture-choose", disabled: form.busy, hint: text(view.description), refused: form.refused[key] });
}

function footer(form: FormPart, id: string, action: string, label: string, moved: number, editable: boolean): Child {
  return [
    h("p", { class: "settings-saved", attrs: { id: `${id}-status`, role: "status" }, aria: { live: "polite" } }, form.status),
    h("p", { class: "settings-error", attrs: { id: `${id}-error`, role: "alert" } }, form.problem),
    editable ? h("div", { class: "settings-form-actions" },
      h("button", { class: "settings-button primary", attrs: { id: `${id}-save`, type: "button", disabled: form.busy || !moved }, dataset: { action } }, form.busy ? "Saving…" : label)) : null,
  ];
}

export function modelsView(state: ModelsState, { personal }: { personal: boolean }): Child[] {
  if (state.failed) return [card("Default model", "", h("p", { class: "settings-error", attrs: { role: "alert" } }, state.failed))];
  if (state.loading || !state.channelId) return [card("Default model", "", empty("Loading…"))];
  const runtime = state.runtime, posture = state.posture;
  const who = personal ? "your direct messages run" : "this conversation runs";
  const model = card("Default model",
    `What every thread of ${who} on unless it has a choice of its own. A change applies from the next message: a request that is running finishes on what it started with, and a thread with its own choice keeps it.`,
    h("div", { class: "channel-settings", attrs: { id: "channel-models" }, aria: { busy: runtime.busy } }, runtime.order.map(key => runtimeRow(state, key))),
    footer(runtime, "channel-models", "models-save", "Save default model", runtimeMoved(state).length, runtime.order.some(key => runtime.views[key].editable)));
  if (!posture.order.length) return [model];
  const mode = card("Mode and options",
    personal ? "What the agent may do in your direct messages." : "What the agent may do here. In a shared conversation these are an organization admin's to change.",
    h("div", { class: "channel-settings", attrs: { id: "channel-posture" }, aria: { busy: posture.busy } }, posture.order.map(key => postureRow(state, key))),
    footer(posture, "channel-posture", "posture-save", "Save mode and options", postureMoved(state).length, posture.order.some(key => posture.views[key].editable)));
  return [model, mode];
}

// ---------------------------------------------------------------------------------------------
// Actions, by the names the views use.

export type ModelsAction = (host: ModelsHost, action: ActionEvent) => unknown;

export const modelsActions: Readonly<Record<string, ModelsAction>> = {
  "models-choose": (host, action) => choose(host, action.data.setting ?? "", action.value),
  "models-save": host => save(host, "runtime"),
  "posture-choose": (host, action) => {
    const state = copyOf(host.get());
    const key = action.data.setting ?? "";
    if (!state.posture.views[key] || state.posture.busy) return;
    state.posture.chosen[key] = action.value;
    state.posture.status = ""; state.posture.problem = ""; state.posture.refused = {};
    host.set(state);
  },
  "posture-save": host => save(host, "posture"),
};
