// Google Chat's question form (`ask_questions`): the neutral form intent (../ui-intent.ts, built
// by src/gateway/question-form.ts) rendered by the Chat card renderer (./ui-render.ts) as ONE
// Cards v2 card — a selectionInput per choice question, a textInput per written answer, Submit
// answers and Cancel — and a click decoded back into `{ input → strings }`.
//
// Everything that decides (who may answer, what an answer may be, when the form closes and the
// answers become the requester's next message) is the shared ../question-forms.ts, reached through
// the card action router (gateway/card-actions.ts, questions.submit / questions.cancel); this module
// renders, decodes and delivers, and keeps the form's Chat look (./ui-actions.ts). Over the HTTP
// endpoint connection the form is a card in the thread and clicks arrive through the ordinary card
// path (verified event → controls.onCard), so the conversation, the card's message and the clicker
// come from Google's envelope, never the card data, which names the durable record only.
//
// Over Pub/Sub no click arrives, so the form takes the card link rung (../ui-plan.ts): the thread
// gets a short notice, and the requester gets two private links by direct message — Answer (the
// form in a browser) and Cancel. A link is decided by the same router and the same decision as a
// click, as the person it was minted for; its answers become their message exactly as a click's do.
import { chatCard, chatText } from "./cards.js";
import { isThreadName } from "./api.js";
import { chatUiSubmission, renderUiCard, renderUiNotice } from "./ui-render.ts";
import {
  QUESTION_CANCEL_ACTION, QUESTION_SUBMIT_ACTION, postQuestionForm, questionCardAction, settleQuestionForms,
  type AcceptQuestionContinuation, type QuestionContext, type QuestionSurface,
} from "../question-forms.ts";
import { questionFormIntent, type QuestionRecord } from "../../gateway/question-form.ts";
import { getQuestion } from "../../gateway/questions.js";
import { getUser } from "../../config/store.js";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { parseConversationId, platformOfConversation } from "../ids.js";
import { addCardLinkRoute, cardLinksAvailable, planFor, sendCardLinks, type CardLinkTarget } from "../ui-plan.ts";
import { routeChatCardClick, type CardRoute, type ChatCardEvent, type ChatCardRoute } from "./ui-actions.ts";
import { uiActionButton, uiCard, type UiForm, type UiNotice, type UiRawSubmission } from "../ui-intent.ts";

type Json = Record<string, any>;
type Connector = {
  platform: string;
  capabilities?: Record<string, unknown>;
  // Chat's REST client: the space a link's answers are posted as coming from (getSpace).
  api?: { getSpace?: (space: string) => Promise<Json | null | undefined> };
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

// Where a direct message reaches a person: Chat opens one only by their `users/NNN` resource name,
// while the gateway knows most people by e-mail (or as `gchat:users/NNN` when Chat hid it). So the
// resource is the id itself, the id's own when namespaced, the one the message carried, or the
// one the transport recorded for them (`googleChatUserName`); "" when none is known.
export function googleChatDirectRecipient(userId: string, { user = null, resourceName = "" }: { user?: Json | null; resourceName?: string } = {}): string {
  const isName = (value: unknown) => /^users\/[A-Za-z0-9_-]+$/.test(String(value || ""));
  const id = String(userId || "");
  const own = id.startsWith("gchat:") ? id.slice(6) : id;
  return [own, resourceName, user?.googleChatUserName].find(isName) || "";
}

// Chat hands every input back as a list of strings under its name (`formInputs`).
export function googleChatQuestionSubmission(form: UiForm, formInputs: Json | null | undefined): UiRawSubmission {
  return chatUiSubmission(form.fields, formInputs);
}

// What the thread shows while a form waits behind private links (the card link rung).
export function questionLinkNoticeText(form: UiForm, requesterName = ""): string {
  return `❓ *${form.title}*\nQuestions are waiting for an answer. A private link to answer them was sent to ${requesterName || "the person who asked"} by direct message. Replying here in the thread also answers them.`;
}

export function createGoogleChatQuestionControls({ connector, log = console, route = routeCardAction }: { connector: Connector; log?: Pick<Console, "warn">; route?: CardRoute }) {
  // Submit must be able to arrive — as a click, or through a private link where no click does —
  // and without the transport's durable intake a submitted form could continue nothing.
  const available = () => connector.capabilities?.questionForms === true && typeof connector.postCard === "function"
    && typeof connector.continueWithAnswers === "function" && (connector.capabilities?.buttons === true || cardLinksAvailable(connector.capabilities));
  const native = (threadKey: string) => isThreadName(threadKey) ? threadKey : "";
  // Over Pub/Sub: the links go to the requester first; only then does the thread say they were sent.
  async function showByLink(record: QuestionRecord, form: UiForm) {
    const requester = await getUser(record.authorId).catch(() => null) as Json | null;
    // The answers are posted as the requester's message: Google must be able to name them.
    if (!requesterSender(record.authorId, requester)) throw new Error("the requester cannot be named as a Google Chat sender");
    // The links travel only by direct message, which Chat opens by the person's resource name.
    const recipient = googleChatDirectRecipient(record.authorId, { user: requester });
    if (!recipient) throw new Error("the requester cannot be reached by a Google Chat direct message yet");
    const sent = await sendCardLinks(connector, { platform: connector.platform, conversationId: record.channelId, threadKey: native(record.threadKey),
      ref: record.id, requester: record.authorId, recipient, title: `Questions: ${form.title}`,
      choices: [{ action: QUESTION_SUBMIT_ACTION, label: "Answer the questions" }, { action: QUESTION_CANCEL_ACTION, label: "Cancel the questions" }] });
    if (!sent) throw new Error("the private link to answer these questions could not be sent (browser links may be turned off in Settings)");
    return connector.post({ conversationId: record.channelId, threadKey: native(record.threadKey), text: questionLinkNoticeText(form, String(requester?.name || "")) }) as
      Promise<{ messageId?: string; threadKey?: string } | null | undefined>;
  }
  const surface: QuestionSurface = {
    platform: connector.platform,
    connector,
    available,
    show: (record, form) => planFor(connector.capabilities, questionChatUiCard(form)) === "link" ? showByLink(record, form)
      : connector.postCard!({ conversationId: record.channelId, threadKey: native(record.threadKey), card: questionFormChatCard(form, { capabilities: connector.capabilities }), text: form.title }),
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

  // The card link rung: a link opens the record's form as it stands now (the saved draft included),
  // and its decision reaches the router with the same hooks a click hands it — the answers become
  // the requester's message in the form's session, posted as coming from them in that space. The
  // inputs come from the page (approve.js), so no Chat decoder is handed over.
  addCardLinkRoute(connector, {
    actions: [QUESTION_SUBMIT_ACTION, QUESTION_CANCEL_ACTION],
    open(ref) {
      const record = getQuestion(ref) as QuestionRecord | null;
      if (!record || record.status !== "pending" || platformOfConversation(record.channelId) !== connector.platform) return null;
      return { conversationId: record.channelId, messageId: record.messageTs || "", threadKey: native(record.threadKey), requesterId: record.authorId,
        card: questionChatUiCard(questionFormIntent(record)) };
    },
    async transport(target: CardLinkTarget) {
      const space = parseConversationId(target.conversationId).id;
      const record = getQuestion(target.card.ref || "") as QuestionRecord | null;
      const requester = await getUser(target.requesterId).catch(() => null) as Json | null;
      const named = await Promise.resolve(connector.api?.getSpace?.(space)).catch(() => null);
      const event: ChatCardEvent = { conversationId: target.conversationId, rawConversationId: space, userId: target.requesterId,
        messageId: target.messageId, threadKey: target.threadKey, userResourceName: "", formInputs: null,
        raw: { space: named?.name === space ? named : { name: space, spaceType: record?.isDM ? "DIRECT_MESSAGE" : "SPACE" },
          user: requesterSender(target.requesterId, requester) || undefined } };
      const { readSubmission: _decoder, ...hooks } = transport(event);
      return hooks;
    },
    async settle(_target, result, ref) {
      const record = getQuestion(ref) as QuestionRecord | null;
      if (result.final && result.replace && record) await surface.settle(record, { title: result.replace.title, text: result.replace.text });
    },
  });
  return { available, post, onAction, cardRoute };
}
