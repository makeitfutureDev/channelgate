// Google Chat's busy-thread Steer / Cancel card: a message that has to wait behind running work in
// its session is already queued and runs on its own; under its "Queued in this session" line a
// Cards v2 card offers Steer conversation and Cancel request.
//
// The decision (who may answer, what a steer may interrupt) is the shared one in ../queue-choice.js,
// reached through the card action router (gateway/card-actions.ts, queue.steer / queue.cancel). The
// card is posted only where clicks can arrive (the HTTP endpoint connection). Clicks arrive through
// the ordinary card path (HTTP endpoint → verified event → control inbox → controls.onCard), so the
// conversation and the clicker come from Google's envelope, never the card data. This module posts
// the card, hands the router this transport's queued-message intake, and keeps the card's Chat look
// (./ui-actions.ts): a settled choice replaces the shared card's buttons with its outcome; a refusal,
// or "still queued" with both buttons again, goes only to the clicker as a private message.
import { chatAction, chatButtons, chatCard, chatText } from "./cards.js";
import {
  QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION, QUEUE_DONE_TEXT, QUEUE_EVENT_ID, QUEUED_CARD_LINES, STILL_QUEUED_TITLE,
  createQueuedCardTracker, queuedNoticeText,
} from "../queue-choice.js";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { routeChatCardClick } from "./ui-actions.ts";

// Google Chat has one intake lane per subscription (the transport's message namespace).
export const GOOGLE_CHAT_QUEUE_LANE = "chat";
const LANES = new Set([GOOGLE_CHAT_QUEUE_LANE]);
export const QUEUED_CARD_TITLE = "⏳ Waiting behind work in this session";
const FALLBACK_LINE = "Buttons not responding? `/stop` stops this session's work, including this message.";

const buttons = data => chatButtons([chatAction("Steer conversation", QUEUE_STEER_ACTION, "", data), chatAction("Cancel request", QUEUE_CANCEL_ACTION, "", data)]);

// The card names the waiting row only (lane + durable id); never an identity or a session.
export function queuedMessageChatCard({ queuedEvent }) {
  return chatCard(QUEUED_CARD_TITLE, [...QUEUED_CARD_LINES.map(chatText), chatText(FALLBACK_LINE),
    buttons({ q: queuedEvent.kind, e: queuedEvent.eventId })]);
}

// The waiting row a click names: `q` and `e` on the cards this module posts, or the router's `r`
// (`lane:eventId`) on a card rendered from the card model.
function eventOf(data = {}) {
  if (typeof data.r === "string" && data.r.includes(":")) {
    const split = data.r.indexOf(":");
    return { kind: data.r.slice(0, split), eventId: data.r.slice(split + 1) };
  }
  return { kind: data.q, eventId: data.e };
}

export function createGoogleChatQueueControls({ connector, conversation, log = console, route = routeCardAction } = {}) {
  // A settled card keeps only its outcome line: the message text becomes the outcome and the card
  // (with its buttons) is removed.
  const settle = ({ conversationId, messageId }, text) => connector.updateCard({ conversationId, messageId, card: null, text });
  const cards = createQueuedCardTracker({ platform: "googlechat", log, update: settle });
  connector.queuedEventStarted = event => cards.started(event);

  async function notice({ message, position, queuedEvent, isQueued }) {
    // Without click delivery (the Pub/Sub connection) the buttons could never answer: the shared
    // text notice is posted instead, and `/stop` still reaches the queued work.
    if (connector.capabilities?.buttons !== true) return false;
    if (typeof connector.postCard !== "function" || !LANES.has(queuedEvent?.kind) || !QUEUE_EVENT_ID.test(queuedEvent?.eventId || "")) return false;
    const posted = await connector.postCard({ conversationId: message.rawConversationId, threadKey: message.threadKey,
      card: queuedMessageChatCard({ queuedEvent }), text: queuedNoticeText(position) });
    cards.remember(queuedEvent, { conversationId: message.rawConversationId, messageId: posted?.messageId });
    // It may have started (or been stopped) while the card was being sent.
    if (!isQueued()) await cards.retire(queuedEvent, QUEUE_DONE_TEXT);
    return true;
  }

  const cardRoute = {
    actions: [QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION],
    transport: () => ({ queue: { lanes: LANES, store: connector, conversation, auditEvent: "googlechat_queue_choice" } }),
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
      // A refused stranger gets the reason only; the sender keeps both buttons while it still waits.
      answer: (_event, result, data) => {
        if (result.denied) return null;
        const queued = eventOf(data);
        return chatCard(STILL_QUEUED_TITLE, [chatText(result.text), buttons({ q: queued.kind, e: queued.eventId })]);
      },
    },
  };

  // One click on this card alone, through the router (controls.js routes every card click at once).
  // `event` is the verified, normalized click; `action` and `data` its parsed card values.
  const onAction = (event, { action, data }) => routeChatCardClick(event, { action, data, connector, routes: [cardRoute], route, log });

  return { notice, onAction, cardRoute };
}
