// Google Chat's question form (`ask_questions`): the neutral form intent (../ui-intent.ts, built
// by src/gateway/question-form.ts) rendered by the Chat card renderer (./ui-render.ts) as ONE
// Cards v2 card — a selectionInput per choice question, a textInput per written answer, Submit
// answers and Cancel — and a click decoded back into `{ input → strings }`.
//
// Everything that decides (who may answer, what an answer may be, when the form closes and the
// answers become the requester's next message) is the shared ../question-forms.ts, reached through
// the card action router (gateway/card-actions.ts, questions.submit / questions.cancel); this module
// renders, decodes and delivers, and keeps the form's Chat look (./ui-actions.ts). The form exists only where clicks can arrive (the HTTP endpoint
// connection): over Pub/Sub `available()` is false, the `questionForms` capability is off, and the
// tool is not registered. Clicks arrive through the ordinary card path (verified event →
// controls.onCard), so the conversation, the card's message and the clicker come from Google's
// envelope, never the card data, which names the durable record only.
import { chatCard, chatText } from "./cards.js";
import { isThreadName } from "./api.js";
import { chatUiSubmission, renderUiCard, renderUiNotice } from "./ui-render.ts";
import {
  QUESTION_CANCEL_ACTION, QUESTION_SUBMIT_ACTION, postQuestionForm, questionCardAction, settleQuestionForms,
  type AcceptQuestionContinuation, type QuestionContext, type QuestionSurface,
} from "../question-forms.ts";
import type { QuestionRecord } from "../../gateway/question-form.ts";
import { getQuestion } from "../../gateway/questions.js";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { routeChatCardClick, type CardRoute, type ChatCardEvent, type ChatCardRoute } from "./ui-actions.ts";
import { uiActionButton, uiCard, type UiForm, type UiNotice, type UiRawSubmission } from "../ui-intent.ts";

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

// The form as a card: its own actions become the question card actions a click names.
export function questionChatUiCard(form: UiForm) {
  return uiCard({ ref: form.ref, title: form.title, text: form.text, fields: form.fields, actions: form.actions.map((item) =>
    uiActionButton({ action: questionCardAction(item.id), label: item.label, ...(item.primary ? { style: "primary" as const } : {}), submitsInputs: item.submitsInputs })) });
}

// The card names the durable record only (as `q`, the shape posted cards already carry); never an
// identity, a session or an answer. A form is shown only where clicks arrive (`available()`), so the
// default connection is one with buttons; where none could arrive the form is its plain text.
export function questionFormChatCard(form: UiForm, { error = "", capabilities = { buttons: true } }: { error?: string; capabilities?: Record<string, unknown> } = {}) {
  return renderUiCard(questionChatUiCard(form), { capabilities, error, refKey: "q" }) ?? chatCard(form.title, [chatText(form.text)]);
}

export function questionNoticeChatCard(notice: UiNotice) {
  return renderUiNotice(notice);
}

// The requester as a Chat message sender, from the gateway's own record of them.
function requesterSender(authorId: string, requester: Json | null): Json | null {
  const email = /^[^@\s]+@[^@\s]+$/.test(authorId) ? authorId : "";
  const name = [authorId, requester?.googleChatUserName].find((value) => /^users\/[A-Za-z0-9_-]+$/.test(String(value || ""))) || "";
  return email || name ? { name, email, displayName: String(requester?.name || email || name) } : null;
}

// Chat hands every input back as a list of strings under its name (`formInputs`).
export function googleChatQuestionSubmission(form: UiForm, formInputs: Json | null | undefined): UiRawSubmission {
  return chatUiSubmission(form.fields, formInputs);
}

export function createGoogleChatQuestionControls({ connector, log = console, route = routeCardAction }: { connector: Connector; log?: Pick<Console, "warn">; route?: CardRoute }) {
  // Without click delivery (the Pub/Sub connection) Submit could never arrive, and without the
  // transport's durable intake a submitted form could continue nothing.
  const available = () => connector.capabilities?.questionForms === true && connector.capabilities?.buttons === true
    && typeof connector.postCard === "function" && typeof connector.continueWithAnswers === "function";
  const native = (threadKey: string) => isThreadName(threadKey) ? threadKey : "";
  const surface: QuestionSurface = {
    platform: connector.platform,
    connector,
    available,
    show: (record, form) => connector.postCard!({ conversationId: record.channelId, threadKey: native(record.threadKey), card: questionFormChatCard(form, { capabilities: connector.capabilities }), text: form.title }),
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

  // The hooks a click hands the router: this connection's question surface, its decoder of the
  // submitted inputs (Chat hands them back under their names, `formInputs`), and the durable intake
  // of the answers. `event` is the verified, normalized click (controls.onCard has already checked
  // its space, message and thread names).
  function transport(event: ChatCardEvent) {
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
    return { questions: surface, readSubmission: (form: UiForm) => googleChatQuestionSubmission(form, event.formInputs),
      ...(connector.continueWithAnswers ? { continueWithAnswers: accept } : {}) };
  }
  const cardRoute: ChatCardRoute = {
    actions: [QUESTION_SUBMIT_ACTION, QUESTION_CANCEL_ACTION],
    transport,
    look: {
      label: "question card",
      // Not submitted yet: the requester's saved draft goes back into the card, the reason to them.
      form: (form) => questionFormChatCard(form, { capabilities: connector.capabilities }),
      // The outcome replaces the form (and its buttons) for everyone, on the record's own card.
      repaint: async (_event, result, data) => {
        const id = data.r ?? data.q;
        const record = typeof id === "string" ? getQuestion(id) as QuestionRecord | null : null;
        if (!record || !result.replace) throw new Error("the form's record is gone");
        await surface.settle(record, { title: result.replace.title, text: result.replace.text });
      },
    },
  };
  // One click on this card alone, through the router (controls.js routes every card click at once).
  // `action` and `data` are the click's parsed card values.
  const onAction = (event: ChatCardEvent, { action, data }: { action: string; data: Record<string, unknown> }) =>
    routeChatCardClick(event, { action, data, connector, routes: [cardRoute], route, log });
  return { available, post, onAction, cardRoute };
}
