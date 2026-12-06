// Teams' busy-thread card: a message that has to wait behind running work in its session is already
// queued and runs on its own; its card offers Slack's three answers (Added to queue, Steer
// Conversation, Cancel Request).
//
// The card and the decision (what it says, who may answer, what an answer does) are the shared ones
// in ../queue-choice.ts (queuedCard), drawn by Teams' renderer of the card model (./ui-render.ts) and
// reached through the card action router (gateway/card-actions.ts, queue.queue / queue.steer /
// queue.cancel). This module posts the card, hands the router this transport's queued-message intake
// and its connector (whose member roster an admin's live membership is read from), and keeps the
// card's Teams look: the outcome as one bold line, and the three buttons again for a sender whose
// message still waits.
import {
  QUEUE_ACTIONS, QUEUE_CANCEL_ACTION, QUEUE_DONE_TEXT, QUEUE_EVENT_ID, QUEUE_QUEUE_ACTION, QUEUE_STEER_ACTION,
  createQueuedCardTracker, parseQueueRef, queueRef, queuedCard, queuedNoticeText, stillQueuedCard,
} from "../queue-choice.ts";
import { renderUiCard } from "./ui-render.ts";
import { routeTeamsCardClick } from "./ui-actions.ts";
import { routeCardAction } from "../../gateway/card-actions.ts";

export { QUEUE_QUEUE_ACTION, QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION, QUEUE_DONE_TEXT };
const LANES = new Set(["bot", "graph"]);

// A card names its waiting row as its ref; a row whose id fits no ref is sealed as `q`/`e`, the
// keys cards posted before the card model carry.
const render = (card, event) => renderUiCard(card, card.ref ? {} : { sealed: { q: event.kind, e: event.eventId } }).card;

export function queuedMessageCard({ position, queuedEvent }) {
  return render(queuedCard(position, queueRef(queuedEvent)), queuedEvent);
}

const outcomeCard = text => ({ type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", text, wrap: true, weight: "Bolder" }] });

// The waiting row a click names: the card model's `r`, or `q` and `e` on cards posted before it.
const eventOf = (data = {}) => (typeof data.r === "string" && parseQueueRef(data.r)) || { kind: data.q, eventId: data.e };

export function createTeamsQueueControls({ connector, conversation, log = console, route = routeCardAction } = {}) {
  const cards = createQueuedCardTracker({ platform: "msteams", log, update: async (posted, text) => {
    if (typeof connector.updateCard !== "function") return;
    await connector.updateCard({ conversationId: posted.conversationId, messageId: posted.messageId, card: outcomeCard(text), text });
  } });
  connector.queuedEventStarted = event => cards.started(event);

  async function notice({ message, position, queuedEvent, isQueued }) {
    if (typeof connector.postCard !== "function" || !LANES.has(queuedEvent?.kind) || !QUEUE_EVENT_ID.test(queuedEvent?.eventId || "")) return false;
    const posted = await connector.postCard({ conversationId: message.rawConversationId, threadKey: message.threadKey,
      card: queuedMessageCard({ position, queuedEvent }), text: queuedNoticeText(position) });
    cards.remember(queuedEvent, { conversationId: message.rawConversationId, messageId: posted?.messageId });
    // It may have started (or been stopped) while the card was being sent.
    if (!isQueued()) await cards.retire(queuedEvent, QUEUE_DONE_TEXT);
    return true;
  }

  const cardRoute = {
    actions: QUEUE_ACTIONS,
    transport: () => ({ queue: { lanes: LANES, store: connector, conversation, auditEvent: "teams_queue_choice" }, connector }),
    look: {
      line: "bold",
      lineWhenSettled: true,
      // A settled card is no longer this module's to retire when its message starts.
      done: interaction => cards.forget(eventOf(interaction.data)),
      // The sender keeps the three buttons while the message still waits; a refused stranger does not.
      answer: (interaction, result) => {
        if (result.denied) return null;
        const event = eventOf(interaction.data);
        return render(stillQueuedCard(result.text, queueRef(event)), event);
      },
    },
  };

  // One click on this card alone, through the router (controls.js routes every card click at once).
  const onAction = (interaction, { respond }) => routeTeamsCardClick(interaction, { respond, connector, routes: [cardRoute], route });

  return { notice, onAction, cardRoute };
}
