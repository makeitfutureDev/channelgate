// The Acknowledge button on a Teams reminder card (gateway/reminder-acks.ts). The conversation and
// the clicker come from the verified invoke envelope; the clicker must be admitted to that
// conversation (`isAuthorized`), and the card must be one of the reminder's own notices. On success
// every notice of the reminder loses its button and names who acknowledged it.
import { getUser } from "../../config/store.js";
import { backgroundAccessEntry } from "../../gateway/background-status.js";
import {
  REMINDER_ACK_ACTION, REMINDER_ACK_REASONS, acknowledgeReminder, closeReminderCards, reminderAckedCard,
} from "../../gateway/reminder-acks.ts";

interface Interaction { action: string; data: Record<string, unknown>; actorId: string; conversationId: string; responseMessageId?: string }
type Respond = (card: unknown) => unknown;

const notice = (text: string) => ({ type: "AdaptiveCard", version: "1.4", body: [{ type: "TextBlock", text, wrap: true }] });

export function createTeamsReminderAckControls({ connector, access = backgroundAccessEntry, acknowledge = acknowledgeReminder, loadUser = getUser }:
  { connector: { platform: string; capabilities?: Record<string, unknown>; updateCard?: (payload: Record<string, unknown>) => Promise<unknown> };
    access?: (conversationId: string, userId: string) => Promise<unknown>; acknowledge?: typeof acknowledgeReminder;
    loadUser?: (id: string) => Promise<{ name?: string } | null> }) {
  async function onAction(interaction: Interaction, { respond }: { respond: Respond }) {
    if (!await access(interaction.conversationId, interaction.actorId)) return respond(notice(REMINDER_ACK_REASONS.denied));
    const result = await acknowledge({ conversationId: interaction.conversationId, messageId: interaction.responseMessageId || "",
      ackId: String(interaction.data?.a ?? ""), actorId: interaction.actorId, platform: connector.platform, via: "button" });
    if (!result.ok) return respond(notice(REMINDER_ACK_REASONS[result.reason] || REMINDER_ACK_REASONS.gone));
    const by = (await loadUser(interaction.actorId).catch(() => null))?.name || "a participant";
    await closeReminderCards(connector, result.ack, by);
    return respond(reminderAckedCard({ heading: "⏰ Reminder", body: String(result.ack.title || result.ack.text || "Reminder"), by }));
  }
  return { onAction, isAction: (action: string) => action === REMINDER_ACK_ACTION };
}
