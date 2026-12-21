// The card actions whose decision already lives in the core, registered on the one router
// (./card-actions.ts) and adapted to its answer. Each handler calls the SAME decision function the
// Teams and Google Chat controls call today, with the identity the router took from the verified
// envelope, and only translates the decision into a CardActionResult. None of them authorizes
// anything itself: each decision re-reads its own durable record and re-checks the clicker, as it
// does from the chat systems' own controls.
//
//   queue.queue, .steer, .cancel     answerQueueChoice (platforms/queue-choice.ts)            the waiting row of its lane
//   harness.switch, harness.retry    answerHarnessSwitchChoice (platforms/harness-switch-choice.ts)  active_runs choice
//   questions.submit, .cancel        answerQuestionForm (platforms/question-forms.ts)         question_requests
//   approval.respond                 handlePlatformApproval (gateway/approvals.ts)            approval_requests / pending
//   bgjob.status                     backgroundAccessEntry + backgroundJobStatus              the job and its log
//   reminder.ack                     backgroundAccessEntry + acknowledgeReminder              acks
//
// Each card names its record under `r`, as the UiCard renderers of every chat system write it (for
// the queue, `r` is `lane:eventId`); without `r`, the key cards posted before the card model already
// carry (`q`/`e`, `h`, `q`, `id`, `id`, `a`) is read, so their buttons answer the same way. Either
// way the action's pattern checks the value.
import { getUser } from "../config/store.js";
import { handlePlatformApproval } from "./approvals.ts";
import { BACKGROUND_ACCESS_DENIED, BACKGROUND_STATUS_ACTION, backgroundAccessEntry, backgroundJobStatus, backgroundStatusUi } from "./background-status.js";
import { REMINDER_ACK_ACTION, REMINDER_ACK_REASONS, acknowledgeReminder, closeReminderCards } from "./reminder-acks.ts";
import { QUEUE_ACTIONS, QUEUE_REF, answerQueueChoice, parseQueueRef, queueChoiceResult, rosterMembership } from "../platforms/queue-choice.ts";
import { HARNESS_CHOICE_ID, HARNESS_RETRY_ACTION, HARNESS_SWITCH_ACTION, answerHarnessSwitchChoice } from "../platforms/harness-switch-choice.ts";
import { QUESTION_CANCEL_ACTION, QUESTION_ID, QUESTION_SUBMIT_ACTION, answerQuestionForm } from "../platforms/question-forms.ts";
import { uiNotice, type UiCard } from "../platforms/ui-intent.ts";
import { updateNoticeUi } from "../platforms/notify.js";
import { liveConnector } from "../platforms/live.js";
import { parseConversationId } from "../platforms/ids.js";
import { cardActions, type CardActionDefinition, type CardActionResult, type CardActionRouter, type RoutedCardClick } from "./card-actions.ts";

// The reference shapes each decision itself accepts (queue-choice.ts QUEUE_REF: a lane word and its
// row's id; background-status.js JOB_ID; reminder-acks.ts ACK_ID; an approval's own id).
const JOB_REF = /^[a-f0-9-]{4,40}$/i;
const ACK_REF = /^[0-9a-f]{8}$/;
const APPROVAL_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const privately = (text: string, extra: Partial<CardActionResult> = {}): CardActionResult =>
  ({ final: false, text, reply: { text, privately: true }, ...extra });
const settled = (title: string, text: string): CardActionResult => ({ final: true, text, replace: uiNotice(title, text) });

// An input the chat system's decoder read, else the same key in the card's data (Teams sends a
// card's inputs inside its data). A decoder's one-value list is that value; anything else is passed
// on as it came, for the decision to refuse.
function input(click: RoutedCardClick, key: string): unknown {
  const value = Object.hasOwn(click.values, key) ? click.values[key] : click.data[key];
  return Array.isArray(value) && value.length === 1 && typeof value[0] === "string" ? value[0] : value;
}

export interface NeutralCardActionDeps {
  approve?: typeof handlePlatformApproval;
  access?: (conversationId: string, userId: string) => Promise<unknown>;
  acknowledge?: typeof acknowledgeReminder;
  loadUser?: (id: string) => Promise<{ name?: string } | null>;
  // The live background jobs (background.js getActiveBackgroundJobs()); default: the daemon's own.
  jobs?: unknown;
}

export function neutralCardActions({ approve = handlePlatformApproval, access = backgroundAccessEntry, acknowledge = acknowledgeReminder,
  loadUser = getUser as (id: string) => Promise<{ name?: string } | null>, jobs }: NeutralCardActionDeps = {}): CardActionDefinition[] {
  // The busy-thread choice: Added to queue / Steer Conversation / Cancel Request on a message
  // already queued. An admin answering another person's card must be a live member of the
  // conversation: the chat system's own check (`isMember`), else its member roster.
  const queue = (name: string): CardActionDefinition => ({
    name,
    refPattern: QUEUE_REF,
    refOf: (data) => data.r ?? (typeof data.q === "string" && typeof data.e === "string" ? `${data.q}:${data.e}` : undefined),
    async handle(click) {
      const port = click.transport.queue;
      if (!port) throw new Error("This connection has no queued-message intake.");
      const event = parseQueueRef(click.ref);
      if (!event) throw new Error("Invalid queue control.");
      const answer = await answerQueueChoice({ action: click.action, data: { q: event.kind, e: event.eventId },
        conversationId: click.conversationId, actorId: click.actorId, lanes: port.lanes, store: port.store as never, conversation: port.conversation as never,
        auditEvent: port.auditEvent, isMember: click.transport.isMember ?? rosterMembership(click.platform, click.transport.connector) });
      // Settled: the card's line (or, for Added to queue where a delete leaves nothing, no card);
      // the sender is told why it still waits with the three buttons again; a refused stranger
      // gets the reason only.
      return queueChoiceResult(answer, { platform: click.platform, event });
    },
  });

  // Ask before switching harness: Switch / Try again on a turn that failed over to the person.
  const harness = (name: string): CardActionDefinition => ({
    name,
    refPattern: HARNESS_CHOICE_ID,
    refOf: (data) => data.r ?? data.h,
    async handle(click) {
      const rerun = click.transport.rerunTurn;
      // The clicked card shows the outcome at once (Slack's behaviour), through the live connection.
      const showing = click.messageId ? async (ui: UiCard | string) => {
        await updateNoticeUi(liveConnector(click.platform), { conversationId: parseConversationId(click.conversationId).id, messageId: click.messageId,
          ui: typeof ui === "string" ? uiNotice("Harness choice", ui) : ui });
      } : null;
      const result = await answerHarnessSwitchChoice({ action: click.action, data: { h: click.ref }, conversationId: click.conversationId,
        actorId: click.actorId, platform: click.platform, accept: rerun && ((run) => rerun(run)), isMember: click.transport.isMember ?? null, showing });
      if (result.final) return settled("Harness choice", result.text);
      return privately(result.text, result.denied ? { denied: true } : {});
    },
  });

  // ask_questions: Submit answers / Cancel on the question form.
  const questions = (name: string): CardActionDefinition => ({
    name,
    refPattern: QUESTION_ID,
    refOf: (data) => data.r ?? data.q,
    async handle(click) {
      const surface = click.transport.questions;
      if (!surface) throw new Error("This connection has no question surface.");
      // The chat system decodes its submission against the rendered form when it needs the form to.
      const decode = click.transport.readSubmission;
      const result = await answerQuestionForm({ action: click.action, data: { q: click.ref }, read: (form) => (decode ? decode(form) : click.values),
        conversationId: click.conversationId, actorId: click.actorId, messageId: click.messageId, surface, accept: click.transport.continueWithAnswers });
      // Not submitted yet: the form comes back with the reason (the requester's draft is saved).
      if (result.form) return privately(result.text, { form: { form: result.form, error: result.text } });
      // Settled: the outcome replaces the form, and its buttons, for everyone.
      if (result.final && result.notice) return { final: true, text: result.text, replace: result.notice };
      return privately(result.text, { final: result.final, ...(result.denied ? { denied: true } : {}) });
    },
  });

  const approval: CardActionDefinition = {
    name: "approval.respond",
    refPattern: APPROVAL_REF,
    refOf: (data) => data.r ?? data.id,
    async handle(click) {
      const result = await approve({ id: click.ref, decision: input(click, "decision") as string, scope: input(click, "scope") as string,
        comment: input(click, "comment") as string, conversationId: click.conversationId, messageId: click.messageId, actorId: click.actorId });
      if (result.ok) return settled("Approval recorded", String(result.outcome || "Handled."));
      // A card replaced by a newer one, or closed because the call waiting on it ended: the clicked
      // card is rewritten to say so (its repaint at the time may not have reached it), and the
      // clicker is told why.
      if (result.gone && result.error) {
        return { final: true, gone: true, text: result.error, replace: result.gone, reply: { text: result.error, privately: true } };
      }
      // A refusal is the clicker's own: the card stays live for whoever may still decide it.
      const reason = String(result.error || "this request cannot be decided here.");
      return { final: false, denied: true, text: reason, reply: { text: `Approval unavailable: ${reason}`, privately: true } };
    },
  };

  const backgroundStatus: CardActionDefinition = {
    name: BACKGROUND_STATUS_ACTION,
    refPattern: JOB_REF,
    refOf: (data) => data.r ?? data.id,
    async handle(click) {
      // The job is read only for the conversation the envelope names, once the clicker is admitted to it.
      const entry = await access(click.conversationId, click.actorId) as { slug?: string } | null;
      if (!entry) return privately(BACKGROUND_ACCESS_DENIED, { denied: true });
      const status = backgroundJobStatus({ jobId: click.ref, slug: entry.slug, ...(jobs ? { jobs } : {}) } as Parameters<typeof backgroundJobStatus>[0]);
      const card = backgroundStatusUi(status) as UiCard;
      // The answer is the clicker's own; the started notice stays as it is.
      return { final: false, text: card.text, reply: { text: card.text, privately: true, card } };
    },
  };

  const reminder: CardActionDefinition = {
    name: REMINDER_ACK_ACTION,
    refPattern: ACK_REF,
    refOf: (data) => data.r ?? data.a,
    async handle(click) {
      if (!await access(click.conversationId, click.actorId)) return privately(REMINDER_ACK_REASONS.denied, { denied: true });
      const result = await acknowledge({ conversationId: click.conversationId, messageId: click.messageId, ackId: click.ref,
        actorId: click.actorId, platform: click.platform, via: "button" });
      if (!result.ok) return privately(REMINDER_ACK_REASONS[result.reason] || REMINDER_ACK_REASONS.gone, result.reason === "gone" ? {} : { denied: true });
      const by = (await loadUser(click.actorId).catch(() => null))?.name || "a participant";
      // Every notice of the reminder loses its button and names who acknowledged it.
      await closeReminderCards(click.transport.connector, result.ack, by);
      const body = String(result.ack.title || result.ack.text || "Reminder");
      return { final: true, text: `✅ Acknowledged by ${by}`, replace: uiNotice("⏰ Reminder", `${body}\n\n✅ Acknowledged by ${by} — reminder closed.`) };
    },
  };

  return [
    ...QUEUE_ACTIONS.map(queue),
    harness(HARNESS_SWITCH_ACTION), harness(HARNESS_RETRY_ACTION),
    questions(QUESTION_SUBMIT_ACTION), questions(QUESTION_CANCEL_ACTION),
    approval, backgroundStatus, reminder,
  ];
}

export function registerNeutralCardActions(router: CardActionRouter = cardActions, deps: NeutralCardActionDeps = {}): CardActionRouter {
  for (const definition of neutralCardActions(deps)) router.define(definition);
  return router;
}

// The gateway's router answers these from the moment this module is loaded.
registerNeutralCardActions();
