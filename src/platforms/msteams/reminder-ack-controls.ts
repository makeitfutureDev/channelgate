// The Acknowledge button on a Teams reminder card (gateway/reminder-acks.ts). The conversation and
// the clicker come from the verified invoke envelope; the clicker must be admitted to that
// conversation (`isAuthorized`), and the card must be one of the reminder's own notices. On success
// every notice of the reminder loses its button and names who acknowledged it.
//
// The decision is the card action router's `reminder.ack` (gateway/card-actions.ts), which also
// repaints every notice through this connector; this module hands it the connector and keeps the
// acknowledged card's Teams look.
import { routeCardAction, type CardActionResult } from "../../gateway/card-actions.ts";
import { REMINDER_ACK_ACTION, reminderAckedCard } from "../../gateway/reminder-acks.ts";
import { routeTeamsCardClick, type CardRoute, type TeamsCardInteraction, type TeamsCardRoute, type TeamsRespond } from "./ui-actions.ts";

type Connector = { platform: string; capabilities?: Record<string, unknown>; updateCard?: (payload: Record<string, unknown>) => Promise<unknown> };

const ACKED_BY = "✅ Acknowledged by ";

// The router's settled notice ("<body>\n\n✅ Acknowledged by <name> — reminder closed.") as the
// three-line card every notice of the reminder now shows (reminderAckedCard).
export function teamsAckedCard(result: CardActionResult) {
  const notice = result.replace;
  if (!notice || !result.text.startsWith(ACKED_BY)) return null;
  const suffix = `\n\n${result.text} — reminder closed.`;
  if (!notice.text.endsWith(suffix)) return null;
  return reminderAckedCard({ heading: notice.title, body: notice.text.slice(0, -suffix.length), by: result.text.slice(ACKED_BY.length) });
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
