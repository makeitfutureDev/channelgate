// The Acknowledge button on a Google Chat reminder card (gateway/reminder-acks.ts). The click
// envelope controls.onCard already verified names the space, the message and the clicker; the
// clicker must be admitted to that conversation (`isAuthorized`) and the card must be one of the
// reminder's own notices. Success edits every notice; a refusal is answered privately.
//
// The decision is the card action router's `reminder.ack` (gateway/card-actions.ts); this module
// hands it the connector that repaints the reminder's notices and keeps the card's Chat look
// (./ui-actions.ts): the decision repaints every notice itself, and a private reply that cannot be
// delivered is only logged.
import { REMINDER_ACK_ACTION } from "../../gateway/reminder-acks.ts";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { routeChatCardClick, type CardRoute, type ChatCardConnector, type ChatCardEvent, type ChatCardRoute } from "./ui-actions.ts";

export function createGoogleChatReminderAckControls({ connector, log = console, route = routeCardAction }:
  { connector: ChatCardConnector & { platform: string }; log?: { warn?: (message: string) => void }; route?: CardRoute }) {
  const cardRoute: ChatCardRoute = {
    actions: [REMINDER_ACK_ACTION],
    transport: () => ({ connector }),
    look: { repaintsItself: true, replyFailed: "reminder acknowledgement reply failed" },
  };
  // One click on this card alone, through the router (controls.js routes every card click at once).
  const onAction = (event: ChatCardEvent, { action = REMINDER_ACK_ACTION, data }: { action?: string; data: Record<string, unknown> }) =>
    routeChatCardClick(event, { action, data, connector, routes: [cardRoute], route, log });
  return { onAction, cardRoute };
}
