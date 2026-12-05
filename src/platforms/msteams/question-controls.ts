// Teams' question form (`ask_questions`): the neutral form intent (../ui-intent.ts, built by
// src/gateway/question-form.ts) rendered as ONE Adaptive Card — an Input.ChoiceSet per choice
// question, an Input.Text per written answer, Submit answers and Cancel — and a click decoded
// back into `{ input → strings }`.
//
// Everything that decides (who may answer, what an answer may be, when the form closes and the
// answers become the requester's next message) is the shared ../question-forms.ts; this module
// renders, decodes and delivers. The clicker and the conversation come from the verified invoke
// (interactions.js), never from the card's data, which names the durable record only.
import {
  QUESTION_CANCEL_ACTION, answerQuestionForm, isQuestionAction, postQuestionForm, questionCardAction, settleQuestionForms,
  type AcceptQuestionContinuation, type QuestionContext, type QuestionSurface,
} from "../question-forms.ts";
import type { QuestionRecord } from "../../gateway/question-form.ts";
import type { UiField, UiForm, UiNotice, UiRawSubmission } from "../ui-intent.ts";
import { makeInbound } from "../inbound.js";
import { rememberReplySession } from "../reply-sessions.js";
import { getChannelEntry } from "../../config/store.js";

interface Interaction { action: string; data: Record<string, unknown>; actorId: string; conversationId: string; nativeConversationId?: string; serviceUrl?: string; responseMessageId?: string }
type Respond = (card: unknown) => unknown;
type Connector = {
  platform: string;
  capabilities?: Record<string, unknown>;
  threadFor?: (key: string) => string | null;
  postCard?: (payload: Record<string, unknown>) => Promise<{ messageId?: string } | null | undefined>;
  updateCard?: (payload: Record<string, unknown>) => Promise<unknown>;
  // The transport's durable intake of a submitted form (msteams/transport.js).
  continueWithAnswers?: (run: { id: string; inbound: unknown; sessionKey: string; serviceUrl?: string }) => { accepted?: boolean; duplicate?: boolean } | null | undefined;
  askQuestions?: (context: QuestionContext, input: unknown) => Promise<QuestionRecord>;
  settleQuestions?: (records: QuestionRecord[]) => Promise<void>;
};

const block = (text: string, extra: Record<string, unknown> = {}) => ({ type: "TextBlock", text, wrap: true, ...extra });
const STORE_KIND: Record<string, "dm" | "group" | "channel"> = { im: "dm", mpim: "group" };

function input(field: UiField) {
  const required = field.required ? { isRequired: true, errorMessage: field.kind === "text" ? "Write an answer." : "Choose an option." } : {};
  if (field.kind === "text") {
    return { type: "Input.Text", id: field.id, label: field.label, isMultiline: field.multiline, maxLength: field.maxLength,
      ...(field.value ? { value: field.value } : {}), ...required };
  }
  return { type: "Input.ChoiceSet", id: field.id, label: field.label, style: "expanded", isMultiSelect: field.kind === "multi-choice",
    choices: field.options.map((item) => ({ title: item.label, value: item.value })),
    ...(field.selected.length ? { value: field.selected.join(",") } : {}), ...required };
}

// The card names the durable record only; never an identity, a session or an answer.
export function questionFormCard(form: UiForm, { error = "" }: { error?: string } = {}) {
  // `fallbackText` is what a client that cannot render the card shows instead: the whole form.
  return { type: "AdaptiveCard", version: "1.4", fallbackText: form.text,
    body: [block(form.title, { weight: "Bolder", size: "Medium" }), ...(error ? [block(error, { color: "Attention" })] : []), ...form.fields.map(input)],
    actions: form.actions.map((item) => {
      const verb = questionCardAction(item.id), data = { cgAction: verb, q: form.ref };
      // Cancel is taken without the form's inputs, so an unanswered required one cannot block it.
      const inputs = item.submitsInputs ? {} : { associatedInputs: "none" };
      return { type: "Action.Execute", title: item.label, verb, data, ...inputs, ...(item.primary ? { style: "positive" } : {}),
        fallback: { type: "Action.Submit", title: item.label, data, ...inputs } };
    }) };
}

export function questionNoticeCard(notice: UiNotice) {
  return { type: "AdaptiveCard", version: "1.4", body: [block(notice.title, { weight: "Bolder", size: "Medium" }), block(notice.text)] };
}

// Teams hands every input back as one string beside the action's own data; several chosen values
// of a multi-select arrive comma-separated (option values are plain tokens, ui-intent.ts).
export function teamsQuestionSubmission(form: UiForm, data: Record<string, unknown> | null | undefined): UiRawSubmission {
  const out: UiRawSubmission = {};
  for (const field of form.fields) {
    const value = data && Object.hasOwn(data, field.id) ? data[field.id] : undefined;
    if (value === undefined || value === null || value === "") continue;
    out[field.id] = field.kind === "text" || typeof value !== "string" ? value : value.split(",").filter(Boolean);
  }
  return out;
}

export function createTeamsQuestionControls({ connector, log = console }: { connector: Connector; log?: Pick<Console, "warn"> }) {
  // Without the transport's durable intake a submitted form could continue nothing.
  const available = () => connector.capabilities?.questionForms === true && typeof connector.postCard === "function" && typeof connector.continueWithAnswers === "function";
  const surface: QuestionSurface = {
    platform: connector.platform,
    connector,
    available,
    // A schedule's form without a thread has no session yet: the card goes to the conversation.
    show: (record, form) => connector.postCard!({ conversationId: record.channelId, threadKey: record.threadKey, card: questionFormCard(form), text: form.title }),
    settle: async (record, notice) => {
      if (!record.messageTs || typeof connector.updateCard !== "function") return;
      await connector.updateCard({ conversationId: record.channelId, messageId: record.messageTs, card: questionNoticeCard(notice), text: `${notice.title}: ${notice.text.split("\n")[0]}` });
    },
  };
  const post = (context: QuestionContext, input: unknown) => postQuestionForm(context, input, surface);
  // The gateway tool reaches the form through the live connector (src/platforms/msteams.js).
  connector.askQuestions = post;
  // Forms closed away from their card (a typed reply, /stop, /clear): the card says so.
  connector.settleQuestions = (records) => settleQuestionForms(records, surface,
    (error) => log.warn?.(`[msteams] question card could not be updated: ${(error as Error)?.message || error}`));

  async function onAction(interaction: Interaction, { respond }: { respond: Respond }) {
    // The continuation is the REQUESTER's message, whoever clicked Submit (the shared decision
    // admits the requester or an organization admin on their behalf). The conversation's kind is
    // read here, before the synchronous step that closes the form and queues it.
    const entry = interaction.action === QUESTION_CANCEL_ACTION ? null
      : await getChannelEntry(interaction.conversationId).catch(() => null) as { name?: string; type?: string } | null;
    const accept: AcceptQuestionContinuation = ({ record, text, requester }) => {
      const thread = connector.threadFor?.(record.threadKey) || "";
      const messageId = `question-${record.id}`;
      const inbound = (makeInbound as (message: Record<string, unknown>) => unknown)({
        platform: "msteams", conversationId: interaction.nativeConversationId, conversationName: entry?.name || "",
        kind: STORE_KIND[String(entry?.type || "")] || "channel", threadKey: thread, messageId,
        userId: record.authorId, userName: String(requester?.name || ""), text,
        // Submitting the bot's own form addresses the bot: that is the mention.
        mentionsBot: true, attachments: [], raw: { questionForm: record.id },
      });
      // A flat chat's session is not a reply address: the message is mapped to the form's session.
      if (!thread) rememberReplySession(record.channelId, messageId, record.threadKey);
      return connector.continueWithAnswers!({ id: record.id, inbound, sessionKey: record.threadKey, serviceUrl: interaction.serviceUrl || "" });
    };
    const result = await answerQuestionForm({ action: interaction.action, data: interaction.data, read: (form) => teamsQuestionSubmission(form, interaction.data),
      conversationId: interaction.conversationId, actorId: interaction.actorId, surface, accept: connector.continueWithAnswers && accept });
    // A settled form replaces the shared card; a refusal is the clicker's own answer.
    if (result.final && result.notice && result.record) {
      await Promise.resolve(surface.settle(result.record, result.notice)).catch((error) => log.warn?.(`[msteams] question card could not be updated: ${(error as Error)?.message || error}`));
    }
    if (result.form) return respond(questionFormCard(result.form, { error: result.text }));
    return respond(result.final && result.notice ? questionNoticeCard(result.notice) : { type: "AdaptiveCard", version: "1.4", body: [block(result.text)] });
  }
  return { available, post, onAction, isAction: isQuestionAction };
}
