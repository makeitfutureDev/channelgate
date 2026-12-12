// What every section of Activity → Settings is built from: the page's state, the section's view
// of it, and the cards, rows, fields and forms the server-rendered page drew (the same classes, so
// the shared layout.css styles both). Every value is a text node or an attribute; a secret field
// is never filled in, and after a form is sent its secret fields are emptied whatever the answer.
import type { ActivityShellBoot } from "../../contracts/boot.ts";
import type { ApiTokenConversation, ApiTokenList, SettingsChange, UserSettings } from "../../contracts/settings.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import type { Api } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { formatDate } from "../../kit/format.ts";
import type { platformCopy } from "../../kit/platform-copy.ts";
import type { SkillPickerState } from "../skill-picker.ts";
import type { ConnectionsState } from "./connections.ts";
import type { DepartmentSkillsState } from "./department-skills.ts";
import type { SectionId } from "./nav.ts";

export type Theme = "system" | "light" | "dark";

// What is being edited: an email account, an MCP server or a variable, by name.
export interface Editing { kind: "email" | "mcp" | "variable"; name: string }

export interface TokenState {
  // The conversations a token can be made in (null until loaded), the one picked, its tokens.
  channels: ApiTokenConversation[] | null;
  channelId: string;
  list: ApiTokenList | null;
  loading: boolean;
  message: string;
}

export interface SettingsState {
  section: SectionId;
  settings: UserSettings | null;
  loadFailed: boolean;
  // A change is being sent: every control is locked until it settles.
  busy: boolean;
  // The session ended: the page shows how to sign in again and nothing else.
  ended: boolean;
  notice: string;
  noticeKind: "" | "ok" | "error";
  editing: Editing | null;
  // A refusal, shown beside the form (by its `data-form`) that caused it.
  formError: { form: string; message: string } | null;
  // What was typed into the form being sent (its write-only fields left out), shown again while it
  // is sent and after a refusal, so a refusal never throws away what the person typed.
  draft: { form: string; values: Readonly<Record<string, string>> } | null;
  theme: Theme;
  tokens: TokenState;
  connections: ConnectionsState;
  // The person's own skills (Settings → Skills), or a conversation's on the Channels page.
  skills: SkillPickerState;
  // The departments the person manages and the one whose skills are shown (Settings → Skills).
  departments: DepartmentSkillsState;
}

// What a section's actions may do. The page implements it.
export interface SettingsPage {
  readonly api: Api;
  readonly boot: ActivityShellBoot;
  state(): SettingsState;
  set(fields: Partial<SettingsState> | ((state: SettingsState) => Partial<SettingsState>)): void;
  // Send one change to the person's settings; the answer's settings replace the page's. A refusal
  // is shown beside the submitted form `from` (or as the page's notice). True when it was saved.
  send(change: SettingsChange, from?: ActionEvent): Promise<boolean>;
  // Ask before a destructive change.
  confirm(question: string): boolean;
}

export type SectionAction = (page: SettingsPage, action: ActionEvent) => unknown;

// What a section renders from.
export interface SectionView {
  readonly state: SettingsState;
  readonly data: UserSettings;
  readonly boot: ActivityShellBoot;
  readonly platforms: ReturnType<typeof platformCopy>;
  // Controls are disabled (a change is being sent).
  readonly locked: boolean;
}

export interface Section {
  view(view: SectionView): Child[];
  actions?: Readonly<Record<string, SectionAction>>;
  // Told each time the section is opened.
  enter?(page: SettingsPage): unknown;
}

// ---------------------------------------------------------------------------------------------
// Values.

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "");
export const list = <T>(value: unknown): T[] => (Array.isArray(value) ? value.filter(isRecord) as T[] : []);

// A stored date (epoch milliseconds or an ISO string) as "Dec 6, 2026", or "" when there is none.
export function when(value: unknown): string {
  if (value === null || value === undefined || value === "" || value === 0) return "";
  const date = new Date(typeof value === "number" ? value : String(value));
  return Number.isFinite(date.getTime()) ? formatDate(date) : "";
}

// ---------------------------------------------------------------------------------------------
// Building blocks.

export function card(title: string, description = "", ...children: Child[]): HTMLElement {
  return h("section", { class: "settings-card" }, h("h2", null, title), description ? h("p", { class: "settings-copy" }, description) : null, children);
}

export function copy(value: string): HTMLElement {
  return h("p", { class: "settings-copy" }, value);
}

export function empty(value: string): HTMLElement {
  return h("p", { class: "settings-empty" }, value);
}

export function row(primary: string, secondary: string, actions: Child[] = [], key?: string): HTMLElement {
  return h("div", { class: "settings-row", dataset: key ? { key } : undefined },
    h("div", { class: "settings-row-text" },
      h("div", { class: "settings-row-title" }, primary),
      secondary ? h("div", { class: "settings-row-meta" }, secondary) : null),
    h("div", { class: "settings-row-actions" }, actions));
}

export interface ButtonOptions {
  kind?: "" | "primary" | "danger" | "ghost";
  data?: Readonly<Record<string, string>>;
  disabled?: boolean;
}

// A button that runs the section action `action`; `data` travels as data-* attributes.
export function button(label: string, action: string, { kind = "", data = {}, disabled = false }: ButtonOptions = {}): HTMLButtonElement {
  return h("button", { class: ["settings-button", kind], attrs: { type: "button", disabled }, dataset: { action, ...data } }, label);
}

// An On/Off row with the button that flips it.
export function toggle(on: boolean, action: string, locked: boolean): HTMLElement {
  return row(on ? "On" : "Off", "", [button(on ? "Turn off" : "Turn on", action, { kind: on ? "" : "primary", data: { enabled: String(!on) }, disabled: locked })]);
}

export interface InputOptions {
  type?: "text" | "password" | "email" | "url";
  placeholder?: string;
  value?: string;
  // The browser's own length limit (maxlength). A paste longer than it is cut without a word, so
  // a field whose server refuses an over-limit value in words passes null: the person sees that
  // refusal beside the form and the stored value stays as it was. Say the limit in the hint.
  max?: number | null;
  multiline?: boolean;
  // A write-only field (every password field, and a marked text area such as a variable's value):
  // never filled in, and emptied once its form is sent.
  secret?: boolean;
  disabled?: boolean;
}

export function input(name: string, { type = "text", placeholder = "", value, max = 300, multiline = false, secret = false, disabled = false }: InputOptions = {}): HTMLElement {
  const hidden = secret || type === "password";
  const attrs = { name, placeholder, maxlength: max, autocomplete: type === "password" ? "new-password" : "off", spellcheck: "false", disabled };
  const dataset = hidden ? { secret: "1" } : undefined;
  if (multiline) return h("textarea", { class: "settings-input", attrs, dataset }, hidden ? "" : value ?? "");
  return h("input", { class: "settings-input", attrs: { ...attrs, type, ...(hidden || value === undefined ? {} : { value }) }, dataset });
}

// A select; with `action` it runs that section action on change.
export function select(name: string, options: readonly string[], current: string, labels: Readonly<Record<string, string>>, { disabled = false, action }: { disabled?: boolean; action?: string } = {}): HTMLElement {
  return h("select", { class: "settings-input", attrs: { name, disabled }, dataset: action ? { action } : undefined },
    options.map(value => h("option", { attrs: { value, selected: value === current } }, Object.hasOwn(labels, value) ? labels[value] : value)));
}

export function field(label: string, control: Node, hint = ""): HTMLElement {
  return h("label", { class: "settings-field" }, h("span", { class: "settings-label" }, label), control, hint ? h("span", { class: "settings-hint" }, hint) : null);
}

export interface FormOptions {
  // The section action that cancels an edit.
  cancel?: string;
  locked: boolean;
  state: SettingsState;
}

// A form that runs the section action `action` on submit. `id` names it (a refusal is shown
// beside it) and, with the edited item, keys it, so switching between adding and editing builds a
// fresh form rather than reusing one that holds typed text.
export function form(id: string, key: string, fields: Child[], submit: string, action: string, { cancel, locked, state }: FormOptions): HTMLElement {
  const error = state.formError?.form === id ? state.formError.message : "";
  return h("form", { class: "settings-form", attrs: { novalidate: true }, dataset: { action, form: id, key: `${id}:${key}` } },
    fields,
    h("p", { class: "settings-error", attrs: { role: "alert" } }, error),
    h("div", { class: "settings-form-actions" },
      cancel ? button("Cancel", cancel, { kind: "ghost", disabled: locked }) : null,
      h("button", { class: "settings-button primary", attrs: { type: "submit", disabled: locked } }, submit)));
}

// A field's value: what was typed into the form when it was last sent, else `fallback`.
export function drafted(state: SettingsState, form: string, name: string, fallback: string): string {
  const draft = state.draft?.form === form ? state.draft.values : null;
  return draft && Object.hasOwn(draft, name) ? draft[name] : fallback;
}

// A submitted form's field, as text.
export function value(action: ActionEvent, name: string): string {
  const raw = action.values?.[name];
  return Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
}

// A submitted checkbox: present (checked) or not.
export const checked = (action: ActionEvent, name: string): boolean => action.values !== undefined && Object.hasOwn(action.values, name);

// The form a submit action came from.
export const formOf = (action: ActionEvent): HTMLFormElement | null => (action.element.localName === "form" ? action.element as HTMLFormElement : null);

// Empty a form's write-only fields.
export function clearSecrets(form: Element | null | undefined): void {
  for (const control of Array.from(form?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("[data-secret]") ?? [])) control.value = "";
}
