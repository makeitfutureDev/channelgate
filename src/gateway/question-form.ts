// The question form of `ask_questions` as a UI intent (src/platforms/ui-intent.ts): built here,
// once, from the stored question record (./questions.js), and rendered by each chat system that
// shows the form as one card. The same module turns a checked submission back into the answer
// shape the store validates, so a renderer never learns what a question or an option means.
//
// Nothing a card carries is an answer: an input is named by its question's POSITION (`c0` its
// choices, `t0` its written answer) and an option by its position in the stored definition, so
// only what the record defines can come back, whatever the labels and values are.
import { uiChoiceField, uiForm, uiTextField, type UiField, type UiForm, type UiNotice, type UiSubmission } from "../platforms/ui-intent.ts";

export interface QuestionOption { label: string; value: string }
export interface Question {
  id: string;
  prompt: string;
  type: "single" | "multi" | "text";
  options: QuestionOption[];
  required: boolean;
  allowCustom: boolean;
}
export interface QuestionAnswer { values: string[]; custom: string }
export interface QuestionRecord {
  privateAccess?: boolean;
  id: string;
  title: string;
  questions: Question[];
  answers: Record<string, QuestionAnswer | undefined>;
  status: string;
  revision: number;
  channelId: string;
  threadKey: string;
  authorId: string;
  slug: string;
  isDM?: boolean;
  messageTs?: string;
  /** A scheduled run's form: the run's own engine session, which the answers resume. */
  sessionThreadKey?: string;
  /** Closed by the requester's typed reply instead of a click. */
  answeredInThread?: boolean;
  /** An organization admin who submitted or cancelled the form for the requester, and both names as shown. */
  answeredBy?: string;
  answeredByName?: string;
  requesterName?: string;
}

export const QUESTION_FORM_SUBMIT = "submit";
export const QUESTION_FORM_CANCEL = "cancel";
export const CUSTOM_ANSWER_CHARS = 2000;

const choiceInput = (index: number) => `c${index}`;
const textInput = (index: number) => `t${index}`;
const answerOf = (record: QuestionRecord, question: Question): QuestionAnswer => record.answers?.[question.id] || { values: [], custom: "" };

// The whole form as plain text: the card's notification text and its fallback.
export function questionFormText(record: QuestionRecord): string {
  return [record.title, ...record.questions.map((question, index) => {
    const choices = question.options.length ? ` (${question.options.map((item) => item.label).join(" / ")})` : "";
    return `${index + 1}. ${question.prompt}${choices}${question.required ? "" : " (optional)"}`;
  })].join("\n");
}

export function questionFormIntent(record: QuestionRecord): UiForm {
  const fields: UiField[] = [];
  record.questions.forEach((question, index) => {
    const answer = answerOf(record, question);
    const label = `${index + 1}. ${question.prompt}${question.required ? "" : " (optional)"}`;
    if (question.type === "text") {
      fields.push(uiTextField({ id: textInput(index), label, required: question.required, multiline: true, value: answer.custom, maxLength: CUSTOM_ANSWER_CHARS }));
      return;
    }
    fields.push(uiChoiceField({ id: choiceInput(index), label, multi: question.type === "multi",
      // With a written answer allowed, either input answers the question; the store decides.
      required: question.required && !question.allowCustom,
      options: question.options.map((item, position) => ({ value: String(position), label: item.label })),
      selected: question.options.flatMap((item, position) => answer.values.includes(item.value) ? [String(position)] : []).slice(0, question.type === "multi" ? undefined : 1) }));
    if (question.allowCustom) {
      fields.push(uiTextField({ id: textInput(index), value: answer.custom, maxLength: CUSTOM_ANSWER_CHARS,
        label: question.type === "multi" ? "Or add your own answer" : "Or write your own answer (replaces the choice)" }));
    }
  });
  return uiForm({ ref: record.id, title: record.title, text: questionFormText(record), fields, actions: [
    { id: QUESTION_FORM_SUBMIT, label: "Submit answers", primary: true, submitsInputs: true },
    { id: QUESTION_FORM_CANCEL, label: "Cancel", primary: false, submitsInputs: false },
  ] });
}

// A submission (already checked against the form by `readUiSubmission`) as the store's answer
// patch: one entry per question, in the record's own option values. `saveQuestionAnswers` then
// validates every entry against the stored definition, as it does for a Slack click.
export function questionAnswersFromSubmission(record: QuestionRecord, submission: UiSubmission): Record<string, QuestionAnswer> {
  const patch: Record<string, QuestionAnswer> = {};
  record.questions.forEach((question, index) => {
    const positions = question.type === "text" ? [] : submission[choiceInput(index)] || [];
    const values = positions.map((position) => {
      const option = /^\d{1,2}$/.test(position) ? question.options[Number(position)] : undefined;
      if (!option) throw new Error("Invalid answer option.");
      return option.value;
    });
    const custom = question.type === "text" || question.allowCustom ? submission[textInput(index)]?.[0] || "" : "";
    Object.defineProperty(patch, question.id, { value: { values, custom }, enumerable: true, configurable: true, writable: true });
  });
  return patch;
}

// A stored display name as one short line of plain text.
export const questionPersonName = (name: unknown, fallback = "") => String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || fallback;

// " by <admin> (organization admin) on behalf of <requester>" when someone else settled the form.
export function questionOnBehalfSuffix(record: QuestionRecord): string {
  if (!record.answeredBy || record.answeredBy === record.authorId) return "";
  return ` by ${questionPersonName(record.answeredByName, "an organization admin")} (organization admin) on behalf of ${questionPersonName(record.requesterName, "the requester")}`;
}

// The answered-by line of a settled form, written once for every chat system's card: how the form
// ended and, when it was not the requester who ended it, who did and on whose behalf.
export function questionOutcomeLine(record: QuestionRecord): string {
  if (record.status === "submitted") return `Answers submitted${questionOnBehalfSuffix(record)}`;
  return record.answeredInThread ? "Continued with your reply in the thread" : `Questions cancelled${questionOnBehalfSuffix(record)}`;
}

// What the harness is told beside answers somebody else supplied; "" for the requester's own.
export function questionOnBehalfNote(record: QuestionRecord): string {
  const suffix = questionOnBehalfSuffix(record);
  return suffix ? `Note: these answers were submitted${suffix}.` : "";
}

// What a settled form is replaced with: its outcome and, once submitted, what was answered.
export function questionFormNotice(record: QuestionRecord): UiNotice {
  if (record.status !== "submitted") return { title: record.title, text: questionOutcomeLine(record) };
  return { title: record.title, text: [questionOutcomeLine(record), ...record.questions.map((question, index) => {
    const answer = answerOf(record, question);
    const labels = question.options.filter((item) => answer.values.includes(item.value)).map((item) => item.label);
    if (answer.custom) labels.push(answer.custom);
    const shown = labels.join("; ");
    return `${index + 1}. ${question.prompt}\n${shown.length > 300 ? `${shown.slice(0, 299)}…` : shown || "Not answered"}`;
  })].join("\n\n").slice(0, 3500) };
}
