// Google Chat's side of the one card action router (src/gateway/card-actions.ts). A click Google's
// verified event carried (controls.js onCard has checked its space, message and thread names, and
// googleChatActionData has read its action and parameters) becomes the router's CardClick, and the
// router's answer is written back through the Chat REST API: a card click arrives through the
// durable control inbox, after Google's synchronous answer window, so nothing is answered inline.
//
// - Identity is the event's: the namespaced conversation, the clicker and the clicked message come
//   from the verified event, never from the card's parameters (the router drops any such key).
// - `final` with a new state: the clicked card is repainted for everyone with updateCard on the
//   event's message — the outcome line as the message text with the card removed (queue, harness),
//   or the settled notice — unless the decision repaints its own cards (approvals, reminders), the
//   record's own message is the shared card (question forms), or the feature already settled it (the
//   queue card this process posted). A repaint that fails is logged and its line goes to the clicker privately.
// - A private answer is a private message to the clicker (their user resource name, else the
//   sender name, else the id), or a private card where the feature answers with one.
// - A form not yet submittable is drawn again on the clicked card, and its reason goes privately.
// - A dialog's card (`open`) reaches the clicker privately, and its submission is a click like any
//   other, named by Google's verified event: nothing about it is held in memory, so a restart
//   between opening and sending it loses nothing (the dialog rung, ../ui-plan.ts).
// - Each card keeps the look it has always had on Google Chat (ChatCardLook): the router decides,
//   this module and the feature's look only render. Nothing here decides who may click.
//
// Over Pub/Sub no click arrives: the renderers strip action buttons there (card-controls.ts).
import { routeCardAction, type CardActionResult, type CardActionTransport, type CardClick } from "../../gateway/card-actions.ts";
import { uiCardOfForm, type UiCard, type UiForm, type UiNotice } from "../ui-intent.ts";
import { renderUiCard, renderUiNotice } from "./ui-render.ts";

// Every click this module routes is a Google Chat click: controls.js names its conversation `gchat:…`.
const PLATFORM = "googlechat";

type Json = Record<string, any>;
// The verified, normalized click (events.js normalizeCardEvent, checked by controls.js onCard).
export interface ChatCardEvent {
  conversationId: string;
  rawConversationId: string;
  userId: string;
  messageId: string;
  threadKey?: string;
  userResourceName?: string;
  formInputs?: Json | null;
  raw?: { senderName?: string; space?: Json; user?: Json } | null;
}
export type ChatCardConnector = {
  capabilities?: Record<string, unknown>;
  post: (payload: Record<string, unknown>) => Promise<unknown>;
  postCard?: (payload: Record<string, unknown>) => Promise<unknown>;
  updateCard?: (payload: Record<string, unknown>) => Promise<unknown>;
};
type Log = { warn?: (message: string) => void };
// The card's own parameters, as googleChatActionData read them.
type CardData = Record<string, unknown>;

export interface ChatCardLook {
  // What a failed repaint's log line calls this card ("queue card" → "queue card could not be updated").
  label?: string;
  // A settled card reads as its outcome line alone: the line becomes the message text and the card
  // (with its buttons) is removed (the queue and harness cards).
  lineWhenSettled?: boolean;
  // The decision itself repaints every posted card of its record: the clicked card is not repainted again.
  repaintsItself?: boolean;
  // A failed repaint is the click's failure, reported by controls.js as every failed control is.
  strictRepaint?: boolean;
  // When a repaint fails, a failed private line is the click's failure too, reported by controls.js (the queue).
  strictReply?: boolean;
  // The shared card is repainted through the record's own message, not the clicked one (question forms).
  repaint?: (event: ChatCardEvent, result: CardActionResult, data: CardData) => Promise<unknown>;
  // Told once the card's question is settled, before any repaint. True: the clicked card is already settled.
  done?: (event: ChatCardEvent, result: CardActionResult, data: CardData) => boolean | void | Promise<boolean | void>;
  // The clicker's private answer as a card, as Google Chat has always shown it (the queue's two buttons
  // again, a job's status). Null: the plain line.
  answer?: (event: ChatCardEvent, result: CardActionResult, data: CardData) => Json | null;
  // How that private card reaches the clicker, when not as a new private card (a job's Refresh repaints its own).
  deliver?: (event: ChatCardEvent, card: Json) => Promise<unknown>;
  // The form again (question forms keep their own parameter key and look).
  form?: (form: UiForm, error: string) => Json | null;
  // A private line that cannot be delivered is logged under this phrase, not reported (reminders).
  replyFailed?: string;
}

// What a feature hands the router on Google Chat: the actions its cards carry, the connector hooks its
// handler needs, and how its answers look.
export interface ChatCardRoute {
  actions: readonly string[];
  transport?: (event: ChatCardEvent) => CardActionTransport | Promise<CardActionTransport>;
  look?: ChatCardLook;
}

export type CardRoute = (click: CardClick) => Promise<CardActionResult>;

/** Who a private answer goes to: the clicker as Google names them. */
export const chatViewer = (event: ChatCardEvent): string => event.userResourceName || event.raw?.senderName || event.userId;

const isCard = (value: UiCard | UiNotice): value is UiCard => Array.isArray((value as UiCard).body) && Array.isArray((value as UiCard).actions);

// A new state with something on it is a card; a title and a line is a notice.
function renderSettled(replace: UiCard | UiNotice, capabilities: ChatCardConnector["capabilities"]): Json {
  if (isCard(replace) && (replace.body.length || replace.actions.length || replace.fields?.length)) {
    const card = renderUiCard(replace, { capabilities });
    if (card) return card;
  }
  return renderUiNotice({ title: replace.title, text: replace.text });
}

/** The router's answer, as Google Chat shows it: the clicked card repainted when settled, else a private answer. */
export async function applyCardResult(event: ChatCardEvent, result: CardActionResult,
  { connector, look = {}, data = {}, log = console }: { connector: ChatCardConnector; look?: ChatCardLook; data?: CardData; log?: Log }) {
  const where = { conversationId: event.rawConversationId, threadKey: event.threadKey || "" };
  const privately = async (text: string) => {
    const sent = connector.post({ ...where, ephemeralTo: chatViewer(event), text });
    if (!look.replyFailed) return sent;
    return Promise.resolve(sent).catch((error) => log.warn?.(`[googlechat] ${look.replyFailed}: ${(error as Error)?.message || error}`));
  };
  const warn = (error: unknown) => log.warn?.(`[googlechat] ${look.label || "card"} could not be updated: ${(error as Error)?.message || error}`);

  // Not submitted yet: the form goes back into the clicked card, the reason to the clicker.
  if (result.form) {
    const { form, error } = result.form;
    const card = look.form ? look.form(form, error) : renderUiCard(uiCardOfForm(form), { capabilities: connector.capabilities, error });
    if (card && typeof connector.updateCard === "function") {
      await connector.updateCard({ conversationId: event.rawConversationId, messageId: event.messageId, card, text: form.title }).catch(warn);
    }
    return privately(result.text);
  }
  const settled = result.final ? (await look.done?.(event, result, data)) === true : false;
  if (result.final && result.replace) {
    // A card no longer decidable (`gone`) was repainted by no decision: it is repainted here.
    if ((look.repaintsItself && !result.gone) || settled) return;
    const replace = result.replace;
    const line = look.lineWhenSettled === true;
    const repaint = look.repaint ? () => look.repaint!(event, result, data)
      : () => connector.updateCard!({ conversationId: event.rawConversationId, messageId: event.messageId,
        card: line ? null : renderSettled(replace, connector.capabilities), text: line ? result.text : replace.title });
    if (look.strictRepaint) { await repaint(); return; }
    try { await repaint(); }
    catch (error) {
      warn(error);
      const sent = privately(result.text);
      await (look.strictReply ? sent : Promise.resolve(sent).catch(() => {}));
      return;
    }
    // The clicker of a card no longer decidable is also told why, privately.
    if (result.gone && result.reply) await Promise.resolve(privately(result.reply.text)).catch(() => {});
    return;
  }
  const card = look.answer?.(event, result, data);
  if (card) {
    if (look.deliver) return look.deliver(event, card);
    return connector.postCard!({ ...where, privateTo: chatViewer(event), text: "", card });
  }
  // A card the router answers with and no look claims: rendered for this connection, privately.
  const neutral = result.reply?.card || result.open;
  const rendered = neutral ? renderUiCard(neutral, { capabilities: connector.capabilities }) : null;
  if (rendered && typeof connector.postCard === "function") {
    return connector.postCard({ ...where, privateTo: chatViewer(event), text: "", card: rendered });
  }
  return privately(result.reply?.text ?? result.text);
}

// A decision that failed (the router logged why) is answered as every failed Google Chat control:
// controls.js's private "Action unavailable" card with its generic advice, since the reason may name
// a host path or a REST body (googleChatControlMessage shows only deliberate guidance).
function decisionFailed(): Error {
  return Object.assign(new Error("The card action could not be completed."), { code: "card_action_failed" });
}

/**
 * One Google Chat card click through the router: the click is built from the verified event alone,
 * the owning feature (by action) supplies its transport hooks and look, and the answer is applied.
 * An action no route names still goes to the router, which refuses it with its one sentence.
 */
export async function routeChatCardClick(event: ChatCardEvent, { action, data, connector, routes = [], route = routeCardAction, log = console }:
  { action: string; data: CardData; connector: ChatCardConnector; routes?: readonly ChatCardRoute[]; route?: CardRoute; log?: Log }) {
  const owner = routes.find((item) => item.actions.includes(action));
  const transport = (await owner?.transport?.(event)) || {};
  const result = await route({
    platform: PLATFORM, conversationId: event.conversationId, actorId: event.userId,
    messageId: event.messageId || "", threadKey: event.threadKey || "",
    // Chat's card inputs are read into the parameters (googleChatActionData) or, for a form, by its
    // own decoder against the rendered form (transport.readSubmission).
    action, data, values: {}, transport,
  });
  if (result.failed) throw decisionFailed();
  return applyCardResult(event, result, { connector, look: owner?.look, data, log });
}
