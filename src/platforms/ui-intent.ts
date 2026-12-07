// A UI intent: what a person should see and be able to do, with no chat system's format in it.
//
// A feature in the core describes a form once, in these types. Each chat system has one renderer
// that turns the description into its own card (an Adaptive Card on Teams, a Cards v2 card on
// Google Chat) and one decoder that turns a click back into `{ input id → submitted strings }`.
// The feature never sees a native payload, and a renderer never sees the feature's records.
//
// This is deliberately the smallest model the first feature needs — the question form of
// `ask_questions` (src/gateway/question-form.ts): single-choice, multi-choice and free-text
// inputs, a required flag, a submit and a cancel action, and the plain text every card must
// carry for a surface (or a notification) that shows no card. Slack keeps its own Block Kit
// renderer for that feature (cards with per-click drafts and paged modals), which this one-card
// model does not describe.
//
// What a submission may contain is decided HERE, from the form that was rendered, and never by
// the payload: `readUiSubmission` keeps only the declared inputs and only the declared options
// (the input allow-list). The feature then validates the result against its own stored record.
//
// The CARD half (below the form half) is the wider model the other cards move onto: a title, the
// required plain-text fallback, display blocks (Markdown text, a fenced preview, a person, facts),
// optional inputs and up to eight buttons (actions and links). `uiCard` is the only way one is
// made; a form is a card through `uiCardOfForm`. ./ui-text.ts is the text rung every chat system
// can show.

export interface UiOption {
  /** An opaque token the form's builder chose; it carries no meaning to a renderer. */
  value: string;
  label: string;
}

export interface UiChoiceField {
  kind: "single-choice" | "multi-choice";
  /** The input's name in the native card and in a submission. */
  id: string;
  label: string;
  required: boolean;
  options: UiOption[];
  /** Option values shown as already chosen. */
  selected: string[];
}

export interface UiTextField {
  kind: "text";
  id: string;
  label: string;
  required: boolean;
  multiline: boolean;
  /** The text shown as already written. */
  value: string;
  maxLength: number;
}

export type UiField = UiChoiceField | UiTextField;

export interface UiAction {
  /** A closed word the feature recognizes ("submit", "cancel"). */
  id: string;
  label: string;
  primary: boolean;
  /** false: the action is taken without the form's inputs (Cancel). */
  submitsInputs: boolean;
}

export interface UiForm {
  /** The durable record this form belongs to. The only thing a rendered action names. */
  ref: string;
  title: string;
  /** The whole form as plain text: the fallback where no card is shown. */
  text: string;
  fields: UiField[];
  actions: UiAction[];
}

/** A card with nothing to click: what a settled form is replaced with. */
export interface UiNotice {
  title: string;
  text: string;
}

/** What a decoder hands back: every string the native payload carried, by input name. */
export type UiRawSubmission = Record<string, unknown>;
/** A submission checked against its form: every declared input, and nothing else. */
export type UiSubmission = Record<string, string[]>;

export const UI_FORM_LIMITS = Object.freeze({ fields: 40, options: 25, actions: 4, label: 400, optionLabel: 100, title: 120, text: 4000 });
const INPUT_ID = /^[a-z][a-z0-9]{0,15}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const clip = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);

export function uiChoiceField(field: { id: string; label: string; multi?: boolean; required?: boolean; options: UiOption[]; selected?: string[] }): UiChoiceField {
  return { kind: field.multi ? "multi-choice" : "single-choice", id: field.id, label: clip(field.label, UI_FORM_LIMITS.label), required: field.required === true,
    options: field.options.map((item) => ({ value: String(item.value), label: clip(item.label, UI_FORM_LIMITS.optionLabel) })),
    selected: [...(field.selected || [])] };
}

export function uiTextField(field: { id: string; label: string; required?: boolean; multiline?: boolean; value?: string; maxLength?: number }): UiTextField {
  return { kind: "text", id: field.id, label: clip(field.label, UI_FORM_LIMITS.label), required: field.required === true, multiline: field.multiline === true,
    value: String(field.value ?? ""), maxLength: field.maxLength ?? 2000 };
}

// The one way a form is made. A form that could not be rendered or decoded the same way on every
// chat system is a programming error here, never a card that half works on one of them.
export function uiForm(form: { ref: string; title: string; text: string; fields: UiField[]; actions: UiAction[] }): UiForm {
  if (!REF.test(String(form.ref || ""))) throw new TypeError("A form needs the id of its durable record.");
  const title = clip(form.title, UI_FORM_LIMITS.title), text = clip(form.text, UI_FORM_LIMITS.text);
  if (!title || !text) throw new TypeError("A form needs a title and its plain-text fallback.");
  if (!form.fields.length || form.fields.length > UI_FORM_LIMITS.fields) throw new TypeError("A form needs between one and forty inputs.");
  checkFields(form.fields);
  const actions = new Set(form.actions.map((item) => item.id));
  if (!form.actions.length || form.actions.length > UI_FORM_LIMITS.actions || actions.size !== form.actions.length
    || form.actions.some((item) => !/^[a-z][a-z0-9]{0,15}$/.test(item.id) || !item.label)) throw new TypeError("A form needs between one and four distinct actions.");
  return { ref: form.ref, title, text, fields: form.fields, actions: form.actions };
}

// Every input of a form (and of a card that carries inputs) checked the same way.
function checkFields(fields: UiField[]): void {
  const ids = new Set<string>();
  for (const field of fields) {
    if (!INPUT_ID.test(field.id) || ids.has(field.id)) throw new TypeError(`Form input ids must be unique short names (${field.id}).`);
    ids.add(field.id);
    if (!field.label) throw new TypeError(`Form input ${field.id} needs a label.`);
    if (field.kind === "text") {
      if (!Number.isSafeInteger(field.maxLength) || field.maxLength < 1 || field.maxLength > 8000) throw new TypeError(`Form input ${field.id} has an invalid length limit.`);
      continue;
    }
    const values = field.options.map((item) => item.value);
    if (!values.length || values.length > UI_FORM_LIMITS.options || new Set(values).size !== values.length
      // A chat system may hand several chosen values back as one comma-separated string.
      || values.some((value) => !/^[A-Za-z0-9_-]{1,40}$/.test(value)) || field.options.some((item) => !item.label)) {
      throw new TypeError(`Form input ${field.id} needs unique, simple option values.`);
    }
    if (field.selected.some((value) => !values.includes(value)) || (field.kind === "single-choice" && field.selected.length > 1)) {
      throw new TypeError(`Form input ${field.id} preselects an option it does not offer.`);
    }
  }
}

export class UiSubmissionError extends Error {}

// A decoded click checked against the form it claims to answer. Inputs the form did not declare
// are dropped; a declared input holding anything the form could not have produced is refused.
export function readUiSubmission(form: UiForm, raw: UiRawSubmission | null | undefined): UiSubmission {
  const out: UiSubmission = {};
  for (const field of form.fields) {
    const supplied = raw && Object.hasOwn(raw, field.id) ? raw[field.id] : [];
    const values = (Array.isArray(supplied) ? supplied : [supplied]).filter((value) => value !== undefined && value !== null && value !== "");
    if (values.some((value) => typeof value !== "string")) throw new UiSubmissionError("That form could not be read. Use the latest card.");
    const strings = values as string[];
    if (field.kind === "text") {
      if (strings.length > 1 || (strings[0] || "").length > field.maxLength) throw new UiSubmissionError(`A written answer can have at most ${field.maxLength} characters.`);
      out[field.id] = strings[0]?.trim() ? [strings[0]] : [];
      continue;
    }
    const offered = new Set(field.options.map((item) => item.value));
    if (strings.some((value) => !offered.has(value)) || new Set(strings).size !== strings.length
      || (field.kind === "single-choice" && strings.length > 1)) throw new UiSubmissionError("That form names a choice it does not offer. Use the latest card.");
    out[field.id] = strings;
  }
  return out;
}

// ── The card half ─────────────────────────────────────────────────────────────────────────────

export interface UiTextBlock { kind: "text"; md: string }
/** Model-controlled text shown fenced, and never cut silently: a renderer shows `max` characters and says how many it hid (uiPreviewCut). */
export interface UiPreviewBlock { kind: "preview"; text: string; max: number }
/** A person, written with the chat system's own mention syntax by its renderer: the raw id never appears as text. */
export interface UiPersonBlock { kind: "person"; userId: string; prefix?: string; suffix?: string }
export interface UiFactsBlock { kind: "facts"; items: [string, string][] }
export type UiBlock = UiTextBlock | UiPreviewBlock | UiPersonBlock | UiFactsBlock;

export interface UiActionButton {
  kind: "action";
  /** A closed dotted word the feature recognizes. A rendered click names it and the card's ref, nothing else. */
  action: string;
  label: string;
  style?: "primary" | "danger";
  /** false: the action is taken without the card's inputs. */
  submitsInputs: boolean;
  /** The click opens a dialog (where the chat system has one) instead of deciding at once. */
  opens?: "dialog";
  /** Fixed words this one button adds to its click beside the card's ref: which of several answers
   *  of one action it is (an approval's scope). Never an identity, a session or a harness. */
  data?: Record<string, string>;
}
export interface UiLinkButton { kind: "link"; label: string; url: string }
export type UiButton = UiActionButton | UiLinkButton;

export interface UiCard {
  /** The durable record a click belongs to; a rendered action names only this, never an identity, session or harness. */
  ref?: string;
  title: string;
  /** The whole card as plain text: the notification text and the fallback where no card is shown. */
  text: string;
  body: UiBlock[];
  fields?: UiField[];
  actions: UiButton[];
}

export const UI_CARD_LIMITS = Object.freeze({ blocks: 40, facts: 40, buttons: UI_FORM_LIMITS.actions * 2, preview: UI_FORM_LIMITS.text, person: 200 });
// The pattern the Teams click normalizer accepts for a card action (msteams/interactions.js).
const ACTION_NAME = /^[a-z][a-z0-9_.-]{0,79}$/;
// A button's own data: a few short words under plain names (`r` is the card's ref).
const BUTTON_DATA = Object.freeze({ keys: 4, key: /^[a-z][A-Za-z0-9]{0,31}$/, value: /^[A-Za-z0-9_.:-]{1,64}$/ });

const isString = (value: unknown): value is string => typeof value === "string";

function buttonData(action: string, data: unknown): Record<string, string> | undefined {
  if (data === undefined) return undefined;
  const entries = data && typeof data === "object" && !Array.isArray(data) ? Object.entries(data) : null;
  if (!entries?.length || entries.length > BUTTON_DATA.keys || entries.some(([key, value]) => !BUTTON_DATA.key.test(key) || key === "r"
    || !isString(value) || !BUTTON_DATA.value.test(value))) throw new TypeError(`Card action ${action} carries invalid button data.`);
  return Object.fromEntries(entries) as Record<string, string>;
}

export function uiActionButton(button: { action: string; label: string; style?: "primary" | "danger"; submitsInputs?: boolean; opens?: "dialog"; data?: Record<string, string> }): UiActionButton {
  if (!isString(button.action) || !ACTION_NAME.test(button.action)) throw new TypeError(`A card action must be a short dotted word (${String(button.action)}).`);
  const label = clip(button.label, UI_FORM_LIMITS.label);
  if (!label) throw new TypeError(`Card action ${button.action} needs a label.`);
  if (button.style !== undefined && button.style !== "primary" && button.style !== "danger") throw new TypeError(`Card action ${button.action} has an unknown style.`);
  if (button.opens !== undefined && button.opens !== "dialog") throw new TypeError(`Card action ${button.action} opens something unknown.`);
  if (button.submitsInputs !== undefined && typeof button.submitsInputs !== "boolean") throw new TypeError(`Card action ${button.action} must say whether it submits the inputs.`);
  const data = buttonData(button.action, button.data);
  return { kind: "action", action: button.action, label, ...(button.style ? { style: button.style } : {}),
    submitsInputs: button.submitsInputs === true, ...(button.opens ? { opens: button.opens } : {}), ...(data ? { data } : {}) };
}

export function uiLinkButton(button: { label: string; url: string }): UiLinkButton {
  const label = clip(button.label, UI_FORM_LIMITS.label);
  if (!label) throw new TypeError("A card link needs a label.");
  let url: URL;
  try { url = new URL(String(button.url ?? "")); } catch { throw new TypeError(`Card link ${label} needs an absolute http(s) address.`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError(`Card link ${label} needs an absolute http(s) address.`);
  return { kind: "link", label, url: url.href };
}

function uiBlock(block: UiBlock): UiBlock {
  switch (block?.kind) {
    case "text": {
      const md = clip(block.md, UI_FORM_LIMITS.text);
      if (!md) throw new TypeError("A card text block needs text.");
      return { kind: "text", md };
    }
    case "preview":
      if (!isString(block.text)) throw new TypeError("A card preview needs text.");
      if (!Number.isSafeInteger(block.max) || block.max < 1 || block.max > UI_CARD_LIMITS.preview) throw new TypeError("A card preview has an invalid length limit.");
      return { kind: "preview", text: block.text, max: block.max };
    case "person": {
      const userId = isString(block.userId) ? block.userId.trim() : "";
      if (!userId || userId.length > UI_CARD_LIMITS.person) throw new TypeError("A card person needs a user id.");
      return { kind: "person", userId, ...(block.prefix ? { prefix: String(block.prefix).slice(0, UI_FORM_LIMITS.label) } : {}),
        ...(block.suffix ? { suffix: String(block.suffix).slice(0, UI_FORM_LIMITS.label) } : {}) };
    }
    case "facts": {
      if (!Array.isArray(block.items) || !block.items.length || block.items.length > UI_CARD_LIMITS.facts) throw new TypeError("A card facts block needs between one and forty facts.");
      return { kind: "facts", items: block.items.map((item) => {
        const label = clip(item?.[0], UI_FORM_LIMITS.label);
        if (!label) throw new TypeError("Every card fact needs a label.");
        return [label, clip(item?.[1], UI_FORM_LIMITS.text)] as [string, string];
      }) };
    }
    default:
      throw new TypeError(`Unknown card block (${String((block as { kind?: unknown })?.kind)}).`);
  }
}

// A card's input after the form checks, rebuilt from its declared keys (fresh arrays included).
function uiCardField(field: UiField): UiField {
  if (field.kind === "text") {
    return { kind: "text", id: field.id, label: field.label, required: field.required === true, multiline: field.multiline === true,
      value: String(field.value ?? ""), maxLength: field.maxLength };
  }
  if (field.kind !== "single-choice" && field.kind !== "multi-choice") throw new TypeError(`Unknown card input (${String((field as { kind?: unknown })?.kind)}).`);
  return { kind: field.kind, id: field.id, label: field.label, required: field.required === true,
    options: field.options.map((item) => ({ value: item.value, label: item.label })), selected: [...field.selected] };
}

// The one way a card is made. Every part is rebuilt from what it declares, so nothing a caller
// adds to a block, an input or a button (an identity, a session, a harness) can reach a renderer.
export function uiCard(card: { ref?: string; title: string; text: string; body?: UiBlock[]; fields?: UiField[]; actions?: UiButton[] }): UiCard {
  if (card.ref !== undefined && !REF.test(String(card.ref))) throw new TypeError("A card's ref must be the id of its durable record.");
  const title = clip(card.title, UI_FORM_LIMITS.title), text = clip(card.text, UI_FORM_LIMITS.text);
  if (!title || !text) throw new TypeError("A card needs a title and its plain-text fallback.");
  const body = (card.body || []).map(uiBlock);
  if (body.length > UI_CARD_LIMITS.blocks) throw new TypeError("A card has too many blocks.");
  const given = card.fields || [];
  if (given.length) {
    if (card.ref === undefined) throw new TypeError("A card with inputs needs the id of its durable record.");
    if (given.length > UI_FORM_LIMITS.fields) throw new TypeError("A card has too many inputs.");
    checkFields(given);
  }
  const fields = given.map(uiCardField);
  const buttons = card.actions || [];
  if (buttons.length > UI_CARD_LIMITS.buttons) throw new TypeError(`A card has at most ${UI_CARD_LIMITS.buttons} buttons.`);
  const seen = new Set<string>();
  const actions = buttons.map((button): UiButton => {
    const made = button?.kind === "link" ? uiLinkButton(button) : button?.kind === "action" ? uiActionButton(button) : null;
    if (!made) throw new TypeError("Unknown card button.");
    const key = JSON.stringify(made.kind === "action" ? ["action", made.action, made.label, made.data ?? null] : ["link", made.url, made.label]);
    if (seen.has(key)) throw new TypeError(`A card repeats the button ${made.label}.`);
    seen.add(key);
    return made;
  });
  return { ...(card.ref !== undefined ? { ref: card.ref } : {}), title, text, body, ...(fields.length ? { fields } : {}), actions };
}

/** A card with nothing to click: what a settled card is replaced with. It is also a UiNotice. */
export const uiNotice = (title: string, text: string): UiCard => uiCard({ title, text });

/** A form as a card: same ref, title, text and inputs, its actions as action buttons. */
export function uiCardOfForm(form: UiForm): UiCard {
  return uiCard({ ref: form.ref, title: form.title, text: form.text, fields: form.fields, actions: form.actions.map((item) =>
    uiActionButton({ action: item.id, label: item.label, ...(item.primary ? { style: "primary" as const } : {}), submitsInputs: item.submitsInputs })) });
}

/** What a preview shows and how many characters it hides, both counted in characters (code points), so a cut never splits one. */
export function uiPreviewCut(block: UiPreviewBlock): { shown: string; hidden: number } {
  const { text, max } = block;
  let end = 0;
  for (let count = 0; end < text.length && count < max; count += 1) end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
  if (end >= text.length) return { shown: text, hidden: 0 };
  let hidden = 0;
  for (const _char of text.slice(end)) hidden += 1;
  return { shown: text.slice(0, end), hidden };
}
