// Google Chat's question form (`ask_questions`): the neutral form intent (../ui-intent.ts, built
// by src/gateway/question-form.ts) rendered as ONE Cards v2 card — a selectionInput per choice
// question, a textInput per written answer, Submit answers and Cancel — and a click decoded back
// into `{ input → strings }`.
//
// Everything that decides (who may answer, what an answer may be, when the form closes and the
// answers become the requester's next message) is the shared ../question-forms.ts; this module
// renders, decodes and delivers. The form exists only where clicks can arrive (the HTTP endpoint
// connection): over Pub/Sub `available()` is false, the `questionForms` capability is off, and the
// tool is not registered. Clicks arrive through the ordinary card path (verified event →
// controls.onCard), so the conversation, the card's message and the clicker come from Google's
// envelope, never the card data, which names the durable record only.
import { chatAction, chatButtons, chatCard, chatText } from "./cards.js";
import { isThreadName } from "./api.js";
import {
  answerQuestionForm, isQuestionAction, postQuestionForm, questionCardAction, settleQuestionForms,
  type AcceptQuestionContinuation, type QuestionContext, type QuestionSurface,
} from "../question-forms.ts";
import type { QuestionRecord } from "../../gateway/question-form.ts";
import type { UiField, UiForm, UiNotice, UiRawSubmission } from "../ui-intent.ts";

type Json = Record<string, any>;
type Connector = {
  platform: string;
  capabilities?: Record<string, unknown>;
  post: (payload: Record<string, unknown>) => Promise<unknown>;
  postCard?: (payload: Record<string, unknown>) => Promise<{ messageId?: string } | null | undefined>;
  updateCard?: (payload: Record<string, unknown>) => Promise<unknown>;
  // The transport's durable intake of a submitted form (googlechat/transport.js).
  continueWithAnswers?: (run: { id: string; event: Json; threadKey: string; sessionKey: string }) => { accepted?: boolean; duplicate?: boolean } | null | undefined;
  askQuestions?: (context: QuestionContext, input: unknown) => Promise<QuestionRecord>;
  settleQuestions?: (records: QuestionRecord[]) => Promise<void>;
};
interface CardEvent {
  conversationId: string; rawConversationId: string; userId: string; messageId: string; threadKey?: string; userResourceName?: string;
  formInputs?: Json | null; raw?: { senderName?: string; space?: Json; user?: Json } | null;
}

// The question itself is a paragraph above its input: Chat cuts a long input label short.
function widgets(field: UiField): Json[] {
  if (field.kind === "text") {
    return [chatText(field.label), { textInput: { name: field.id, label: "Your answer", type: field.multiline ? "MULTIPLE_LINE" : "SINGLE_LINE",
      ...(field.value ? { value: field.value } : {}) } }];
  }
  return [chatText(field.label), { selectionInput: { name: field.id, label: field.kind === "multi-choice" ? "Choose any" : "Choose one",
    type: field.kind === "multi-choice" ? "CHECK_BOX" : "RADIO_BUTTON",
    items: field.options.map((item) => ({ text: item.label, value: item.value, selected: field.selected.includes(item.value) })) } }];
}

// The card names the durable record only; never an identity, a session or an answer.
export function questionFormChatCard(form: UiForm, { error = "" }: { error?: string } = {}) {
  return chatCard(form.title, [
    ...(error ? [chatText(`⚠️ ${error}`)] : []),
    ...form.fields.flatMap(widgets),
    chatButtons(form.actions.map((item) => chatAction(item.label, questionCardAction(item.id), "", { q: form.ref }))),
  ]);
}

export function questionNoticeChatCard(notice: UiNotice) {
  return chatCard(notice.title, [chatText(notice.text)]);
}

// The requester as a Chat message sender, from the gateway's own record of them.
function requesterSender(authorId: string, requester: Json | null): Json | null {
  const email = /^[^@\s]+@[^@\s]+$/.test(authorId) ? authorId : "";
  const name = [authorId, requester?.googleChatUserName].find((value) => /^users\/[A-Za-z0-9_-]+$/.test(String(value || ""))) || "";
  return email || name ? { name, email, displayName: String(requester?.name || email || name) } : null;
}

// Chat hands every input back as a list of strings under its name (`formInputs`).
export function googleChatQuestionSubmission(form: UiForm, formInputs: Json | null | undefined): UiRawSubmission {
  const out: UiRawSubmission = {};
  for (const field of form.fields) {
    const values = formInputs && Object.hasOwn(formInputs, field.id) ? formInputs[field.id]?.stringInputs?.value : undefined;
    if (Array.isArray(values)) out[field.id] = values;
  }
  return out;
}

export function createGoogleChatQuestionControls({ connector, log = console }: { connector: Connector; log?: Pick<Console, "warn"> }) {
  // Without click delivery (the Pub/Sub connection) Submit could never arrive, and without the
  // transport's durable intake a submitted form could continue nothing.
  const available = () => connector.capabilities?.questionForms === true && connector.capabilities?.buttons === true
    && typeof connector.postCard === "function" && typeof connector.continueWithAnswers === "function";
  const native = (threadKey: string) => isThreadName(threadKey) ? threadKey : "";
  const surface: QuestionSurface = {
    platform: connector.platform,
    connector,
    available,
    show: (record, form) => connector.postCard!({ conversationId: record.channelId, threadKey: native(record.threadKey), card: questionFormChatCard(form), text: form.title }),
    settle: async (record, notice) => {
      if (!record.messageTs || typeof connector.updateCard !== "function") return;
      await connector.updateCard({ conversationId: record.channelId, messageId: record.messageTs, card: questionNoticeChatCard(notice), text: notice.title });
    },
    // Someone the gateway knows only by a synthetic id has no sender Google would name, so an
    // admin's answers could never be queued as that person's message.
    canContinueAs: (record, requester) => Boolean(requesterSender(record.authorId, requester)),
  };
  const post = (context: QuestionContext, input: unknown) => postQuestionForm(context, input, surface);
  // The gateway tool reaches the form through the live connector (src/platforms/googlechat.js).
  connector.askQuestions = post;
  // Forms closed away from their card (a typed reply, /stop, /clear): the card says so.
  connector.settleQuestions = (records) => settleQuestionForms(records, surface,
    (error) => log.warn?.(`[googlechat] question card could not be updated: ${(error as Error)?.message || error}`));

  // `event` is the verified, normalized click (controls.onCard has already checked its space,
  // message and thread names); `action` and `data` its parsed card values.
  async function onAction(event: CardEvent, { action, data }: { action: string; data: Record<string, unknown> }) {
    // The answers become the REQUESTER's message in the form's session. When the requester clicked,
    // Google's verified `user` is that message's sender; when an organization admin answered on
    // their behalf (the shared decision admitted them), the sender is the requester as the
    // gateway knows them — their e-mail or resource name, which is the record's own author id.
    const accept: AcceptQuestionContinuation = ({ record, text, onBehalf, requester }) => {
      const thread = native(record.threadKey), space = event.raw?.space || {};
      const user = onBehalf ? requesterSender(record.authorId, requester) : event.raw?.user || {};
      // Someone the gateway knows only by a synthetic id has no sender Google would name.
      if (!user) throw new Error("the requester cannot be named as this message's sender");
      return connector.continueWithAnswers!({ id: record.id, sessionKey: record.threadKey, threadKey: thread, event: { type: "message",
        space: { name: event.rawConversationId, displayName: String(space.displayName || ""), spaceType: String(space.spaceType || space.type || "") },
        message: { name: record.messageTs || event.messageId, text, argumentText: text, ...(thread ? { thread: { name: thread } } : {}), threadReply: Boolean(thread),
          createTime: new Date().toISOString(), annotations: [],
          sender: { name: /^users\/[A-Za-z0-9_-]+$/.test(String(user.name || "")) ? user.name : "", email: String(user.email || ""),
            displayName: String(user.displayName || user.email || ""), type: "HUMAN" } } } });
    };
    const result = await answerQuestionForm({ action, data, read: (form) => googleChatQuestionSubmission(form, event.formInputs),
      conversationId: event.conversationId, actorId: event.userId, messageId: event.messageId, surface, accept: connector.continueWithAnswers && accept });
    const viewer = event.userResourceName || event.raw?.senderName || event.userId;
    const privately = () => connector.post({ conversationId: event.rawConversationId, threadKey: event.threadKey || "", ephemeralTo: viewer, text: result.text });
    const warn = (error: unknown) => log.warn?.(`[googlechat] question card could not be updated: ${(error as Error)?.message || error}`);
    if (result.final && result.notice && result.record) {
      // The outcome replaces the form (and its buttons) for everyone.
      try { await surface.settle(result.record, result.notice); }
      catch (error) { warn(error); await privately().catch(() => {}); }
      return;
    }
    // Not submitted yet: the requester's saved draft goes back into the card, the reason to them.
    if (result.form && typeof connector.updateCard === "function") {
      await connector.updateCard({ conversationId: event.rawConversationId, messageId: event.messageId, card: questionFormChatCard(result.form), text: result.form.title }).catch(warn);
    }
    return privately();
  }
  return { available, post, onAction, isAction: isQuestionAction };
}
