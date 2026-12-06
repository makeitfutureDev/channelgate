// Google Chat's busy-thread card: a message that has to wait behind running work in its session is
// already queued and runs on its own; under its "Queued in this session" line a card offers Slack's
// three answers (Added to queue, Steer Conversation, Cancel Request).
//
// The card and the decision (what it says, who may answer, what an answer does) are the shared ones
// in ../queue-choice.ts (queuedCard), drawn by Chat's renderer of the card model (./ui-render.ts) and
// reached through the card action router (gateway/card-actions.ts, queue.queue / queue.steer /
// queue.cancel). The card is posted only where clicks can arrive (the HTTP endpoint connection), and
// its clicks arrive through the ordinary card path (HTTP endpoint → verified event → control inbox →
// controls.onCard), so the conversation and the clicker come from Google's envelope, never the card
// data. This module posts the card, hands the router this transport's queued-message intake and its
// connector (whose member roster an admin's live membership is read from), and keeps the card's Chat
// look (./ui-actions.ts): a settled choice replaces the shared card with its outcome line; a refusal,
// or "still queued" with the three buttons again, goes only to the clicker as a private message.
//
// Over Pub/Sub no click arrives: the thread gets the plain "Queued in this session" line, and the
// sender gets Steer Conversation and Cancel Request as private single-use links (the card link rung,
// ../ui-plan.ts), decided by the same router and decision as a click, as that person. Added to queue
// needs no link: the message is queued either way.
import {
  QUEUE_ACTIONS, QUEUE_CANCEL_ACTION, QUEUE_DONE_TEXT, QUEUE_EVENT_ID, QUEUE_LINK_ACTIONS, QUEUE_QUEUE_ACTION, QUEUE_STEER_ACTION,
  createQueuedCardTracker, parseQueueRef, queueRef, queuedCard, queuedCardTitle, queuedNoticeText, stillQueuedCard,
} from "../queue-choice.ts";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { getUser } from "../../config/store.js";
import { addCardLinkRoute, cardLinksAvailable, sendCardLinks } from "../ui-plan.ts";
import { googleChatDirectRecipient } from "./question-controls.ts";
import { renderUiCard } from "./ui-render.ts";
import { routeChatCardClick } from "./ui-actions.ts";

export { QUEUE_QUEUE_ACTION, QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION, QUEUE_DONE_TEXT };
// Google Chat has one intake lane per subscription (the transport's message namespace).
export const GOOGLE_CHAT_QUEUE_LANE = "chat";
const LANES = new Set([GOOGLE_CHAT_QUEUE_LANE]);
const CLICKABLE = Object.freeze({ buttons: true });

// A card names its waiting row as its ref; a row whose id fits no ref is sealed as `q`/`e`, the
// keys cards posted before the card model carry.
const render = (card, event, capabilities = CLICKABLE) =>
  renderUiCard(card, { capabilities, ...(card.ref ? {} : { sealed: { q: event.kind, e: event.eventId } }) });

// The card names the waiting row only (lane + durable id); never an identity or a session.
export function queuedMessageChatCard({ queuedEvent, position = 1, capabilities = CLICKABLE }) {
  return render(queuedCard(position, queueRef(queuedEvent)), queuedEvent, capabilities);
}

// The waiting row a click names: the card model's `r`, or `q` and `e` on cards posted before it.
const eventOf = (data = {}) => (typeof data.r === "string" && parseQueueRef(data.r)) || { kind: data.q, eventId: data.e };

export function createGoogleChatQueueControls({ connector, conversation, log = console, route = routeCardAction } = {}) {
  // A settled card keeps only its outcome line: the message text becomes the outcome and the card
  // (with its buttons) is removed.
  const settle = ({ conversationId, messageId }, text) => connector.updateCard({ conversationId, messageId, card: null, text });
  const cards = createQueuedCardTracker({ platform: "googlechat", log, update: settle });
  connector.queuedEventStarted = event => cards.started(event);
  const port = () => ({ lanes: LANES, store: connector, conversation, auditEvent: "googlechat_queue_choice" });

  // Pub/Sub: Steer and Cancel as the sender's private links (best effort: the plain line says the
  // message is queued either way, and `/stop` still reaches it).
  async function linksFor({ message, position, queuedEvent }) {
    const ref = queueRef(queuedEvent);
    const sender = String(message.userId || "");
    if (!ref || !sender || !cardLinksAvailable(connector.capabilities)) return;
    const user = await getUser(sender).catch(() => null);
    const recipient = googleChatDirectRecipient(sender, { user, resourceName: String(message.raw?.senderName || "") });
    if (!recipient) return;
    const card = queuedCard(position, ref, { acknowledge: false });
    await sendCardLinks(connector, { platform: connector.platform, conversationId: message.conversationId || message.rawConversationId,
      threadKey: message.threadKey, ref, requester: sender, recipient, title: queuedCardTitle(position),
      choices: card.actions.map(button => ({ action: button.action, label: button.label })) });
  }

  async function notice({ message, position, queuedEvent, isQueued }) {
    if (!LANES.has(queuedEvent?.kind) || !QUEUE_EVENT_ID.test(queuedEvent?.eventId || "")) return false;
    // Without click delivery (the Pub/Sub connection) the buttons could never answer: the shared
    // text notice is posted instead, and the sender gets the links.
    if (connector.capabilities?.buttons !== true) {
      await linksFor({ message, position, queuedEvent }).catch(error => log.warn?.(`[googlechat] queue links could not be sent: ${error?.message || error}`));
      return false;
    }
    if (typeof connector.postCard !== "function") return false;
    const posted = await connector.postCard({ conversationId: message.rawConversationId, threadKey: message.threadKey,
      card: queuedMessageChatCard({ queuedEvent, position, capabilities: connector.capabilities }), text: queuedNoticeText(position) });
    cards.remember(queuedEvent, { conversationId: message.rawConversationId, messageId: posted?.messageId });
    // It may have started (or been stopped) while the card was being sent.
    if (!isQueued()) await cards.retire(queuedEvent, QUEUE_DONE_TEXT);
    return true;
  }

  const cardRoute = {
    actions: QUEUE_ACTIONS,
    transport: () => ({ queue: port(), connector }),
    look: {
      label: "queue card",
      lineWhenSettled: true,
      // The clicker's line after a failed repaint was always awaited bare: if it fails too, onCard's
      // private "Action unavailable" card says so.
      strictReply: true,
      // The shared card this process posted is settled first; the clicked one after it, unless it is
      // that same card (it may be a private "still queued" copy, or — after a restart — a card this
      // process never saw).
      async done(event, result, data) {
        const queued = eventOf(data);
        const shared = cards.posted(queued);
        await cards.retire(queued, result.text);
        return shared?.messageId === event.messageId;
      },
      // A refused stranger gets the reason only; the sender keeps the three buttons while it still waits.
      answer: (_event, result, data) => {
        if (result.denied) return null;
        const queued = eventOf(data);
        return render(stillQueuedCard(result.text, queueRef(queued)), queued, connector.capabilities);
      },
    },
  };

  // One click on this card alone, through the router (controls.js routes every card click at once).
  // `event` is the verified, normalized click; `action` and `data` its parsed card values.
  const onAction = (event, { action, data }) => routeChatCardClick(event, { action, data, connector, routes: [cardRoute], route, log });

  // The card link rung: a link opens the waiting message's card while it still waits, and its
  // decision reaches the router with this transport's intake, as a click's does.
  addCardLinkRoute(connector, {
    actions: QUEUE_LINK_ACTIONS,
    open(ref) {
      const queued = parseQueueRef(ref);
      if (!queued || !LANES.has(queued.kind) || typeof connector.queuedEvent !== "function") return null;
      const row = connector.queuedEvent(queued);
      if (!row || row.status !== "queued") return null;
      const ahead = connector.queuedAhead?.(queued) || [];
      return { conversationId: row.conversationId, messageId: "", threadKey: row.sessionKey || "", requesterId: row.authorId,
        card: queuedCard(ahead.length + 1, ref, { acknowledge: false }) };
    },
    transport: () => ({ queue: port(), connector }),
  });

  return { notice, onAction, cardRoute };
}
