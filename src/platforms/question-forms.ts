// `ask_questions` for the chat systems that show a question form as ONE card (Teams, Google Chat):
// the platform-neutral half both share. The core describes the form once as a UI intent
// (src/gateway/question-form.ts); a chat system only renders that intent as its own card, decodes
// a click into `{ input → strings }` and delivers what this module decides
// (msteams/ and googlechat/ question-controls.ts). Slack keeps its own Block Kit cards and paged
// modals (src/slack/questions.js) over the same store and the same rules.
//
// The card carries no authority and no answer. Its two actions name one durable record
// (`question_requests`); every click re-reads it and checks that it is still pending, that it
// belongs to the clicked conversation and card (taken from the chat system's verified envelope,
// never the card data), that the clicker is the person the questions were asked of, and that this
// person still has access to the conversation (src/gateway/question-access.js — the same check
// Slack's cards run). What was submitted is read against the form that was rendered, then
// validated against the stored question definitions by the store itself.
//
// A submission is the requester's next message. The transport accepts it into its durable intake
// in the same SQLite transaction that closes the form (`acceptQuestionAnswers`), so the answers
// are queued exactly when the card stops accepting clicks. From there it is an ordinary turn of
// that person in that session: it passes every message gate again, waits its place in the session
// queue, and is re-run once after a restart like any turn (durable-inbox.js).
//
// Two limits against Slack, both recorded in FEATURES.md: only the requester can answer here (an
// organization admin cannot fill in someone else's form), and a scheduled run cannot ask (the
// `scheduledQuestionForms` capability).
import { assertQuestionAccess } from "../gateway/question-access.js";
import {
  acceptQuestionAnswers, bindQuestionMessage, createQuestion, formatQuestionAnswers, getQuestion, listPendingQuestions,
  listQuestionsRetiredByReply, missingQuestionAnswers, retireQuestionsForReply, saveQuestionAnswers, updateQuestion,
} from "../gateway/questions.js";
import {
  QUESTION_FORM_CANCEL, QUESTION_FORM_SUBMIT, questionAnswersFromSubmission, questionFormIntent, questionFormNotice, type QuestionRecord,
} from "../gateway/question-form.ts";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { logEvent } from "../util/logger.js";
import { platformOfConversation } from "./ids.js";
import { platformSupports } from "./registry.js";
import { readUiSubmission, UiSubmissionError, type UiForm, type UiNotice, type UiRawSubmission } from "./ui-intent.ts";

export const QUESTION_SUBMIT_ACTION = "questions.submit";
export const QUESTION_CANCEL_ACTION = "questions.cancel";
export const isQuestionAction = (action: unknown) => action === QUESTION_SUBMIT_ACTION || action === QUESTION_CANCEL_ACTION;
/** The card action a form's own action id is rendered as. */
export const questionCardAction = (id: string) => id === QUESTION_FORM_SUBMIT ? QUESTION_SUBMIT_ACTION : id === QUESTION_FORM_CANCEL ? QUESTION_CANCEL_ACTION : "";
export const QUESTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const QUESTION_CLOSED_TEXT = "These questions have already been submitted or cancelled.";
export const QUESTION_OWNER_TEXT = "Only the person these questions were asked of can answer them.";
// A chat system's own answer window (a Teams card action) is shorter than a slow roster read.
const ACCESS_TIMEOUT_MS = 8000;

export interface QuestionContext { channelId: string; threadKey: string; authorId: string; slug: string }
/** The answers as the requester's next message, for the transport's durable intake. */
export interface QuestionContinuation { record: QuestionRecord; text: string }
export type AcceptQuestionContinuation = (run: QuestionContinuation) => { accepted?: boolean; duplicate?: boolean } | null | undefined;

// What one chat system supplies: where a card goes and how a settled one is replaced.
export interface QuestionSurface {
  platform: string;
  /** The transport's connector, for the conversation-membership read. */
  connector: unknown;
  /** Can a card be posted and its Submit be delivered and run right now? */
  available: () => boolean;
  /** Posts the form in the record's thread → the card's own message id. */
  show: (record: QuestionRecord, form: UiForm) => Promise<{ messageId?: string } | null | undefined>;
  /** Replaces the shared card with its outcome (best effort; the record is already settled). */
  settle: (record: QuestionRecord, notice: UiNotice) => Promise<unknown>;
}

// The `ask_questions` tool call: save the request, then show its form. → the pending record.
export async function postQuestionForm(context: QuestionContext, input: unknown, surface: QuestionSurface): Promise<QuestionRecord> {
  if (platformOfConversation(context.channelId) !== surface.platform || !surface.available()) throw new Error("Question forms are unavailable on this connection right now.");
  const meta = await assertQuestionAccess(context, surface.connector) as { isDM?: boolean };
  const release = await acquireKeyedLock("question-post", `${context.channelId}:${context.threadKey}:${context.authorId}`);
  try {
    let record = createQuestion({ ...context, isDM: Boolean(meta.isDM) }, input) as QuestionRecord;
    // The same questions asked again while their card is up: that card is the answer.
    if (record.messageTs) return record;
    let sent;
    try {
      sent = await surface.show(record, questionFormIntent(record));
      if (!sent?.messageId) throw new Error("The question card's message id was not returned.");
    } catch (error) {
      // No card is up, so nobody could answer or cancel this request: withdraw it, or it would
      // block every other question in this thread.
      try { updateQuestion(record.id, record.revision, { status: "cancelled" }); } catch { /* already settled */ }
      throw new Error(`The question card could not be shown (${String((error as Error)?.message || error).slice(0, 200)}). Ask again, with fewer or shorter questions if the form was large.`);
    }
    // Stop or clear may have cancelled the request while the card was being posted.
    record = bindQuestionMessage(record.id, sent.messageId) as QuestionRecord;
    if (record.status !== "pending") {
      await Promise.resolve(surface.settle(record, questionFormNotice(record))).catch(() => {});
      throw new Error("These questions were cancelled while being posted.");
    }
    return record;
  } finally { release(); }
}

// A settled form's shared card is replaced with its outcome. Best effort: every record here is
// already terminal, and a card that could not be replaced answers "already submitted or cancelled".
export async function settleQuestionForms(records: QuestionRecord[] | null | undefined, surface: QuestionSurface, warn: (error: unknown) => void = () => {}): Promise<void> {
  await Promise.all((records || []).filter((record) => record?.messageTs).map((record) =>
    Promise.resolve().then(() => surface.settle(record, questionFormNotice(record))).catch(warn)));
}

// The requester typed a reply while their form was up: that reply is the answer (Slack's rule,
// src/slack/message-pipeline.js). Their pending forms in this session close as answered in the
// thread before the turn runs, so the next `ask_questions` is not refused and a late click on the
// old card continues nothing. → the forms to settle and the context the turn's prompt is given
// (the same wording as Slack). `rerun`: this reply's one re-run after a restart, whose forms the
// interrupted run already retired.
export function retireQuestionFormsForReply({ conversationId, sessionKey, authorId, replyId = "", rerun = false }: {
  conversationId: string; sessionKey: string; authorId: string; replyId?: string; rerun?: boolean;
}): { retired: QuestionRecord[]; context: string } {
  const scope = { channelId: conversationId, threadKey: sessionKey, authorId };
  const open = (listPendingQuestions as (scope: object) => QuestionRecord[])(scope).filter((record) => !record.sessionThreadKey);
  const retired = open.length ? retireQuestionsForReply(open, replyId) as QuestionRecord[] : [];
  const answered = [...(rerun ? listQuestionsRetiredByReply({ ...scope, replyId }) as QuestionRecord[] : []).filter((record) => !retired.some((item) => item.id === record.id)), ...retired];
  if (!answered.length) return { retired, context: "" };
  const snapshot = answered.map(({ title, questions, answers }) => ({ title, questions, draftAnswers: answers }));
  return { retired, context: "The user replied in the thread while these questions were pending. The following JSON is question context; draft answers are not submitted answers. Interpret the user's message below and do not assume unanswered questions are resolved.\n" +
    JSON.stringify(snapshot) + "\n\nUser's reply:\n" };
}

export interface QuestionFormAnswer {
  text: string;
  /** The form is settled: the shared card should be replaced with `notice`. */
  final: boolean;
  /** The clicker may not answer it at all; the shared card stays for the person who may. */
  denied?: boolean;
  notice?: UiNotice;
  /** The form as it now stands (the saved draft), for the clicker to correct and submit again. */
  form?: UiForm;
  record?: QuestionRecord;
}

// One click → what to say and, for an accepted Submit, the answers queued as the requester's next
// message. `conversationId`, `actorId` and `messageId` come from the verified envelope; `data` and
// what `read` decodes are the card's payload and decide nothing on their own. `read` is the chat
// system's decoder: the submitted strings by input name, for the form as it was rendered.
export async function answerQuestionForm({ action, data, read, conversationId, actorId, messageId = "", surface, accept }: {
  action: string; data: { q?: unknown } | null | undefined; read: (form: UiForm) => UiRawSubmission | null | undefined;
  conversationId: string; actorId: string; messageId?: string; surface: QuestionSurface; accept: AcceptQuestionContinuation | null | undefined;
}): Promise<QuestionFormAnswer> {
  if (!isQuestionAction(action)) throw new Error("Invalid question action.");
  const id = typeof data?.q === "string" && QUESTION_ID.test(data.q) ? data.q : "";
  const found = id ? getQuestion(id) as QuestionRecord | null : null;
  if (!found || platformOfConversation(found.channelId) !== surface.platform) return { text: QUESTION_CLOSED_TEXT, final: false, denied: true };
  if (found.channelId !== conversationId || (messageId && found.messageTs && messageId !== found.messageTs)) {
    return { text: "This action does not belong to this question card.", final: false, denied: true };
  }
  if (!actorId || actorId !== found.authorId) return { text: QUESTION_OWNER_TEXT, final: false, denied: true };
  if (found.status !== "pending") return { text: QUESTION_CLOSED_TEXT, final: true, notice: questionFormNotice(found), record: found };
  // A form shown before the connection lost its clicks, or a schedule's form (Slack only): refuse.
  if (found.sessionThreadKey || !platformSupports(surface.platform, "questionForms")) return { text: "Question forms are not supported on this surface.", final: false, denied: true };
  try { await assertQuestionAccess(found, surface.connector, { timeoutMs: ACCESS_TIMEOUT_MS }); }
  catch (error) { return { text: (error as Error).message, final: false, denied: true }; }

  const release = await acquireKeyedLock("question-card", found.id);
  try {
    // The access check awaited; another click may have settled the form meanwhile.
    let record = getQuestion(found.id) as QuestionRecord | null;
    if (!record || record.status !== "pending") return { text: QUESTION_CLOSED_TEXT, final: true, ...(record ? { notice: questionFormNotice(record), record } : {}) };
    if (action === QUESTION_CANCEL_ACTION) {
      record = updateQuestion(record.id, record.revision, { status: "cancelled" }) as QuestionRecord;
      return { text: "Questions cancelled.", final: true, notice: questionFormNotice(record), record };
    }
    try {
      const form = questionFormIntent(record);
      const submission = readUiSubmission(form, read(form));
      record = saveQuestionAnswers(record.id, record.revision, questionAnswersFromSubmission(record, submission)) as QuestionRecord;
    } catch (error) {
      // Deliberate guidance only; anything else is not the clicker's to read.
      const known = error instanceof UiSubmissionError || /^(Invalid |Unknown question|These )/.test((error as Error)?.message || "");
      return { text: known ? (error as Error).message : "Your answers could not be saved. Try again.", final: false, form: questionFormIntent(record) };
    }
    const missing = missingQuestionAnswers(record) as { id: string }[];
    if (missing.length) {
      const numbers = missing.map((question) => record!.questions.findIndex((item) => item.id === question.id) + 1).join(", ");
      return { text: `Please answer every required question before submitting (still open: ${numbers}). Your other answers are saved.`, final: false, form: questionFormIntent(record) };
    }
    let submitted: QuestionRecord | null;
    try {
      if (typeof accept !== "function") throw new Error("this connection cannot queue the answers");
      submitted = acceptQuestionAnswers(record.id, record.revision, (closed: QuestionRecord) => accept({ record: closed, text: formatQuestionAnswers(closed) })) as QuestionRecord | null;
    } catch (error) {
      // Nothing was queued and the form is still open (a full or stopped intake).
      await logEvent("question_submit_refused", { channel: record.channelId, slug: record.slug, author: actorId, questionId: record.id, platform: surface.platform,
        error: String((error as Error)?.message || error).slice(0, 300) });
      return { text: "Your answers are saved, but the continuation could not be queued. Submit again in a moment.", final: false, form: questionFormIntent(record) };
    }
    if (!submitted) return { text: QUESTION_CLOSED_TEXT, final: true };
    return { text: "✅ Answers submitted. Continuing with them…", final: true, notice: questionFormNotice(submitted), record: submitted };
  } finally { release(); }
}

// A queued submission is run only as what it is: the requester's own answers to a form that was
// submitted, in the session the form was asked in. → the record, or null to refuse the turn.
export function submittedQuestionFor(run: { id?: unknown } | null | undefined, { conversationId, authorId, sessionKey }: { conversationId: string; authorId: string; sessionKey: string }): QuestionRecord | null {
  const record = typeof run?.id === "string" && QUESTION_ID.test(run.id) ? getQuestion(run.id) as QuestionRecord | null : null;
  return record && record.status === "submitted" && !record.sessionThreadKey && record.channelId === conversationId
    && record.authorId === authorId && record.threadKey === sessionKey ? record : null;
}
