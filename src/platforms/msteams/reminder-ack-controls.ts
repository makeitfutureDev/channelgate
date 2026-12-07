// The Acknowledge button on a Teams reminder card (gateway/reminder-acks.ts). The conversation and
// the clicker come from the verified invoke envelope; the clicker must be admitted to that
// conversation (`isAuthorized`), and the card must be one of the reminder's own notices. On success
// every notice of the reminder loses its button and names who acknowledged it.
//
// The decision is the card action router's `reminder.ack` (gateway/card-actions.ts), which also
// repaints every notice through this connector; this module hands it the connector and keeps the
// acknowledged card's look.
import { routeCardAction, type CardActionResult } from "../../gateway/card-actions.ts";
import { REMINDER_ACK_ACTION, reminderAckedUi } from "../../gateway/reminder-acks.ts";
import { renderUiCard } from "./ui-render.ts";
import { routeTeamsCardClick, type CardRoute, type TeamsCardInteraction, type TeamsCardRoute, type TeamsRespond } from "./ui-actions.ts";

type Connector = { platform: string; capabilities?: Record<string, unknown>; updateCard?: (payload: Record<string, unknown>) => Promise<unknown>; updateUi?: (payload: Record<string, unknown>) => Promise<unknown> };

const ACKED_BY = "✅ Acknowledged by ";

// The router's settled notice ("<body>\n\n✅ Acknowledged by <name> — reminder closed.") as the
// card every notice of the reminder now shows (reminderAckedUi, the card closeReminderCards paints).
// The acknowledger comes from the outcome line, never from the notice: a long body clips the
// notice's text (and its closing line) at the card model's limit, while reminderAckedUi bounds the
// body far below it anyway.
export function teamsAckedCard(result: CardActionResult) {
  const notice = result.replace;
  if (!notice || !result.text.startsWith(ACKED_BY)) return null;
  const suffix = `\n\n${result.text} — reminder closed.`;
  const cut = notice.text.endsWith(suffix) ? notice.text.length - suffix.length : notice.text.lastIndexOf(`\n\n${result.text}`);
  return renderUiCard(reminderAckedUi({ heading: notice.title, body: cut >= 0 ? notice.text.slice(0, cut) : notice.text, by: result.text.slice(ACKED_BY.length) })).card;
}

export function createTeamsReminderAckControls({ connector, route = routeCardAction }: { connector: Connector; route?: CardRoute }) {
  const cardRoute: TeamsCardRoute = {
    actions: [REMINDER_ACK_ACTION],
    transport: () => ({ connector }),
    look: { repaintsItself: true, settled: teamsAckedCard },
  };
  // One click on this card alone, through the router (controls.js routes every card click at once).
  const onAction = (interaction: TeamsCardInteraction, { respond }: { respond: TeamsRespond }) =>
    routeTeamsCardClick(interaction, { respond, connector, routes: [cardRoute], route });
  return { onAction, cardRoute };
}
