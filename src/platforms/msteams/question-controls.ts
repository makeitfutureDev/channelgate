// Teams' question form (`ask_questions`): the neutral form intent (../ui-intent.ts, built by
// src/gateway/question-form.ts) rendered by the Teams card renderer (./ui-render.ts) as ONE
// Adaptive Card — an Input.ChoiceSet per choice question, an Input.Text per written answer,
// Submit answers and Cancel — and a click decoded back into `{ input → strings }`.
//
// Everything that decides (who may answer, what an answer may be, when the form closes and the
// answers become the requester's next message) is the shared ../question-forms.ts, reached through
// the card action router (gateway/card-actions.ts, questions.submit / questions.cancel); this module
// renders, decodes and delivers. The clicker and the conversation come from the verified invoke
// (interactions.js), never from the card's data, which names the durable record only.
import {
  QUESTION_CANCEL_ACTION, QUESTION_SUBMIT_ACTION, postQuestionForm, questionCardAction, settleQuestionForms,
  type AcceptQuestionContinuation, type QuestionContext, type QuestionSurface,
} from "../question-forms.ts";
import type { QuestionRecord } from "../../gateway/question-form.ts";
import { uiActionButton, uiCard, type UiForm, type UiNotice, type UiRawSubmission } from "../ui-intent.ts";
import { renderUiCard, renderUiNotice, teamsUiSubmission } from "./ui-render.ts";
import { makeInbound } from "../inbound.js";
import { rememberReplySession } from "../reply-sessions.js";
import { getChannelEntry } from "../../config/store.js";
import { getQuestion } from "../../gateway/questions.js";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { routeTeamsCardClick, type CardRoute, type TeamsCardInteraction, type TeamsCardRoute, type TeamsRespond } from "./ui-actions.ts";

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

const STORE_KIND: Record<string, "dm" | "group" | "channel"> = { im: "dm", mpim: "group" };

// The form as a card: its own actions become the question card actions a click names.
export function questionUiCard(form: UiForm) {
  return uiCard({ ref: form.ref, title: form.title, text: form.text, fields: form.fields, actions: form.actions.map((item) =>
    uiActionButton({ action: questionCardAction(item.id), label: item.label, ...(item.primary ? { style: "primary" as const } : {}), submitsInputs: item.submitsInputs })) });
}

// The card names the durable record only (as `q`, the shape posted cards already carry); never an
// identity, a session or an answer. The size is checked where the card is posted (connector.js),
// as before: a re-render answered in the invoke response keeps its earlier behaviour.
export function questionFormCard(form: UiForm, { error = "" }: { error?: string } = {}) {
  return renderUiCard(questionUiCard(form), { error, refKey: "q", checkSize: false }).card;
}

export function questionNoticeCard(notice: UiNotice) {
  return renderUiNotice(notice);
}

export function teamsQuestionSubmission(form: UiForm, data: Record<string, unknown> | null | undefined): UiRawSubmission {
  return teamsUiSubmission(form.fields, data);
}

export function createTeamsQuestionControls({ connector, log = console, route = routeCardAction }: { connector: Connector; log?: Pick<Console, "warn">; route?: CardRoute }) {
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

  // The hooks a click hands the router: this connection's question surface, its decoder of a
  // submitted form, and the durable intake of the answers as the REQUESTER's message, whoever
  // clicked Submit (the shared decision admits the requester or an organization admin on their
  // behalf). The conversation's kind is read here, before the synchronous step that closes the form
  // and queues it.
  async function transport(interaction: TeamsCardInteraction) {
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
    return { questions: surface, readSubmission: (form: UiForm) => teamsQuestionSubmission(form, interaction.data),
      ...(connector.continueWithAnswers ? { continueWithAnswers: accept } : {}) };
  }
  // A settled form becomes its notice on the shared card (the router's answer); a refusal is the
  // clicker's own plain line; a form not yet submittable comes back with its reason.
  const cardRoute: TeamsCardRoute = {
    actions: [QUESTION_SUBMIT_ACTION, QUESTION_CANCEL_ACTION],
    transport,
    bindsMessage: false,
    look: {
      form: (form, error) => questionFormCard(form, { error }),
      // The record's own card (its saved message) is the shared one, whichever copy was clicked.
      repaint: async (interaction, result) => {
        const id = interaction.data.r ?? interaction.data.q;
        const record = typeof id === "string" ? getQuestion(id) as QuestionRecord | null : null;
        if (!record || !result.replace) return;
        await Promise.resolve(surface.settle(record, { title: result.replace.title, text: result.replace.text }))
          .catch((error) => log.warn?.(`[msteams] question card could not be updated: ${(error as Error)?.message || error}`));
      },
    },
  };
  // One click on this card alone, through the router (controls.js routes every card click at once).
  const onAction = (interaction: TeamsCardInteraction, { respond }: { respond: TeamsRespond }) =>
    routeTeamsCardClick(interaction, { respond, connector, routes: [cardRoute], route });
  return { available, post, onAction, cardRoute };
}
