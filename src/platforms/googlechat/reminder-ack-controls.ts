// The Acknowledge button on a Google Chat reminder card (gateway/reminder-acks.ts). The click
// envelope controls.onCard already verified names the space, the message and the clicker; the
// clicker must be admitted to that conversation (`isAuthorized`) and the card must be one of the
// reminder's own notices. Success edits every notice; a refusal is answered privately.
import { getUser } from "../../config/store.js";
import { backgroundAccessEntry } from "../../gateway/background-status.js";
import { REMINDER_ACK_ACTION, REMINDER_ACK_REASONS, acknowledgeReminder, closeReminderCards } from "../../gateway/reminder-acks.ts";

interface ClickEvent { conversationId: string; rawConversationId: string; threadKey?: string; messageId: string; userId: string;
  userResourceName?: string; raw?: { senderName?: string } }

export function createGoogleChatReminderAckControls({ connector, access = backgroundAccessEntry, acknowledge = acknowledgeReminder, loadUser = getUser, log = console }:
  { connector: { platform: string; capabilities?: Record<string, unknown>; post: (payload: Record<string, unknown>) => Promise<unknown>; updateCard?: (payload: Record<string, unknown>) => Promise<unknown> };
    access?: (conversationId: string, userId: string) => Promise<unknown>; acknowledge?: typeof acknowledgeReminder;
    loadUser?: (id: string) => Promise<{ name?: string } | null>; log?: { warn?: (message: string) => void } }) {
  async function onAction(event: ClickEvent, { data }: { data: Record<string, unknown> }) {
    const privately = (text: string) => connector.post({ conversationId: event.rawConversationId, threadKey: event.threadKey || "",
      ephemeralTo: event.userResourceName || event.raw?.senderName || event.userId, text })
      .catch((error: Error) => log.warn?.(`[googlechat] reminder acknowledgement reply failed: ${error?.message || error}`));
    if (!await access(event.conversationId, event.userId)) { await privately(REMINDER_ACK_REASONS.denied); return; }
    const result = await acknowledge({ conversationId: event.conversationId, messageId: event.messageId, ackId: String(data?.a ?? ""),
      actorId: event.userId, platform: connector.platform, via: "button" });
    if (!result.ok) { await privately(REMINDER_ACK_REASONS[result.reason] || REMINDER_ACK_REASONS.gone); return; }
    const by = (await loadUser(event.userId).catch(() => null))?.name || "a participant";
    await closeReminderCards(connector, result.ack, by);
  }
  return { onAction, isAction: (action: string) => action === REMINDER_ACK_ACTION };
}
