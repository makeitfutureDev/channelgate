// Teams' answer to Slack's busy-thread card: a message that has to wait behind running work in its
// session gets an Adaptive Card with Steer conversation and Cancel request. It is already queued and
// runs on its own; the card only offers the two ways to change that.
//
// The decision (who may answer, what a steer may interrupt) is the shared one in ../queue-choice.js,
// reached through the card action router (gateway/card-actions.ts, queue.steer / queue.cancel). This
// module posts the card, hands the router this transport's queued-message intake, and keeps the
// card's Teams look: the outcome as one bold line, and the two buttons again for a sender whose
// message still waits.
import {
  QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION, QUEUE_DONE_TEXT, QUEUE_EVENT_ID, QUEUED_CARD_LINES, STILL_QUEUED_TITLE,
  createQueuedCardTracker, queuedCardTitle, queuedNoticeText,
} from "../queue-choice.js";
import { routeTeamsCardClick } from "./ui-actions.ts";
import { routeCardAction } from "../../gateway/card-actions.ts";

export { QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION, QUEUE_DONE_TEXT };
const LANES = new Set(["bot", "graph"]);

const block = (text, extra = {}) => ({ type: "TextBlock", text, wrap: true, ...extra });
const card = (title, body = [], actions = []) => ({ type: "AdaptiveCard", version: "1.4",
  body: [block(title, { weight: "Bolder" }), ...body.map(text => block(text))], ...(actions.length ? { actions } : {}) });
const button = (title, verb, data) => ({ type: "Action.Execute", title, verb, data: { cgAction: verb, ...data },
  fallback: { type: "Action.Submit", title, data: { cgAction: verb, ...data } } });
const buttons = data => [button("Steer conversation", QUEUE_STEER_ACTION, data), button("Cancel request", QUEUE_CANCEL_ACTION, data)];

export function queuedMessageCard({ position, queuedEvent }) {
  return card(queuedCardTitle(position), QUEUED_CARD_LINES, buttons({ q: queuedEvent.kind, e: queuedEvent.eventId }));
}

const outcomeCard = text => card(text);

// The waiting row a click names: `q` and `e` on the cards this module posts, or the router's `r`
// (`lane:eventId`) on a card rendered from the card model.
function eventOf(data = {}) {
  if (typeof data.r === "string" && data.r.includes(":")) {
    const split = data.r.indexOf(":");
    return { kind: data.r.slice(0, split), eventId: data.r.slice(split + 1) };
  }
  return { kind: data.q, eventId: data.e };
}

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
    actions: [QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION],
    transport: () => ({ queue: { lanes: LANES, store: connector, conversation, auditEvent: "teams_queue_choice" } }),
    look: {
      line: "bold",
      lineWhenSettled: true,
      // A settled card is no longer this module's to retire when its message starts.
      done: interaction => cards.forget(eventOf(interaction.data)),
      // The sender keeps both buttons while the message still waits; a refused stranger does not.
      answer: (interaction, result) => {
        if (result.denied) return null;
        const event = eventOf(interaction.data);
        return card(STILL_QUEUED_TITLE, [result.text], buttons({ q: event.kind, e: event.eventId }));
      },
    },
  };

  // One click on this card alone, through the router (controls.js routes every card click at once).
  const onAction = (interaction, { respond }) => routeTeamsCardClick(interaction, { respond, connector, routes: [cardRoute], route });

  return { notice, onAction, cardRoute };
}
