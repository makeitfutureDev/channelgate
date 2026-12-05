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
  const ids = new Set<string>();
  for (const field of form.fields) {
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
  const actions = new Set(form.actions.map((item) => item.id));
  if (!form.actions.length || form.actions.length > UI_FORM_LIMITS.actions || actions.size !== form.actions.length
    || form.actions.some((item) => !/^[a-z][a-z0-9]{0,15}$/.test(item.id) || !item.label)) throw new TypeError("A form needs between one and four distinct actions.");
  return { ref: form.ref, title, text, fields: form.fields, actions: form.actions };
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
