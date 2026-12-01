// Reminder acknowledgement on surfaces with native buttons (Teams Adaptive Cards, Google Chat
// Cards v2), independent of reaction delivery. The scheduler's acknowledgement row (config/acks.js)
// is the single record on every surface: its escalation chain (2nd notice, then a DM to the
// creator, then close) is unchanged; an Acknowledge button or a ✅ reaction on any of its notices
// deletes the row, which is what ends the chain — exactly as a Slack reaction does.
//
// Card data carries only the ack id. The conversation and the clicker come from the verified
// envelope, the notice the click came from must be one of the row's own notices, and the caller has
// already admitted the clicker to the conversation (`isAuthorized`). As on Slack, any admitted
// participant may acknowledge; the bot itself never can.
import { randomUUID } from "node:crypto";
import { deleteAck, findAckByMessage, getAck } from "../config/acks.js";
import { logEvent } from "../util/logger.js";
import { parseConversationId, platformOfConversation } from "../platforms/ids.js";
import { platformSupports } from "../platforms/registry.js";
import { chatAction, chatButtons, chatCard, chatText } from "../platforms/googlechat/cards.js";
import type { NotifyMention } from "../platforms/notify-mentions.ts";

export const REMINDER_ACK_ACTION = "reminder.ack";
export const CHECKMARK_ACK_EMOJIS: readonly string[] = ["white_check_mark", "✅", "2705_whiteheavycheckmark"];
const ACK_ID = /^[0-9a-f]{8}$/;

export interface ReminderAck {
  id: string; channelId: string; messageTs: string; messageTsList?: string[]; threadTs?: string;
  title?: string; text?: string; ackEmoji?: string; createdBy?: string;
}

export const newAckId = (): string => randomUUID().slice(0, 8);
export const ackByCheckmark = (ack: { ackEmoji?: string } | null | undefined): boolean => CHECKMARK_ACK_EMOJIS.includes(String(ack?.ackEmoji || "white_check_mark"));

// Whether this conversation's notices carry the Acknowledge button.
export function reminderAckButtons(conversationId: string): boolean {
  const platform = platformOfConversation(conversationId);
  const cards = platformSupports(platform, "richCards");
  return platformSupports(platform, "buttons") === true && (cards === "adaptive-cards" || cards === "cards-v2");
}

// ── Cards ──────────────────────────────────────────────────────────────────────────────────────

const block = (text: string, extra: Record<string, unknown> = {}) => ({ type: "TextBlock", text, wrap: true, ...extra });
const adaptive = (body: unknown[], actions: unknown[] = []) => ({ type: "AdaptiveCard", version: "1.4", body, ...(actions.length ? { actions } : {}) });
const bounded = (value: unknown, max = 2400): string => {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export function reminderAckHint(ackEmoji = "white_check_mark"): string {
  return ackByCheckmark({ ackEmoji }) ? "Choose Acknowledge, or react ✅." : "Choose Acknowledge.";
}

// `mention` is the reminder's notify ping as Teams mention entities (platforms/notify-mentions.ts):
// the `<at>` tag goes in its own TextBlock and the entities in the card's `msteams.entities`, which
// is how a bot's Adaptive Card notifies a person. Text-only mentions (Google Chat) ride the message
// text instead, so a mention without entities is ignored here.
export function reminderAckCard({ ackId, heading, body, ackEmoji = "white_check_mark", mention = null }:
  { ackId: string; heading: string; body: string; ackEmoji?: string; mention?: NotifyMention | null }) {
  if (!ACK_ID.test(ackId)) throw new Error("A reminder card needs its acknowledgement id");
  const data = { cgAction: REMINDER_ACK_ACTION, a: ackId };
  const entities = mention?.tag && mention.mentions?.length ? mention.mentions : [];
  const card = adaptive([block(bounded(heading, 200), { weight: "Bolder" }), ...(entities.length ? [block(mention!.tag)] : []),
    block(bounded(body)), block(reminderAckHint(ackEmoji), { isSubtle: true })],
  [{ type: "Action.Execute", title: "Acknowledge", verb: REMINDER_ACK_ACTION, data, fallback: { type: "Action.Submit", title: "Acknowledge", data } }]);
  return entities.length ? { ...card, msteams: { entities } } : card;
}

export function reminderAckedCard({ heading, body, by }: { heading: string; body: string; by: string }) {
  return adaptive([block(bounded(heading, 200), { weight: "Bolder" }), block(bounded(body)), block(`✅ Acknowledged by ${bounded(by, 120)} — reminder closed.`)]);
}

export function reminderAckChatCard({ ackId, heading, body, ackEmoji = "white_check_mark" }: { ackId: string; heading: string; body: string; ackEmoji?: string }) {
  if (!ACK_ID.test(ackId)) throw new Error("A reminder card needs its acknowledgement id");
  return chatCard(bounded(heading, 120), [chatText(bounded(body)), chatText(reminderAckHint(ackEmoji)),
    chatButtons([chatAction("Acknowledge", REMINDER_ACK_ACTION, "", { a: ackId })])]);
}

export function reminderAckedChatCard({ heading, body, by }: { heading: string; body: string; by: string }) {
  return chatCard(bounded(heading, 120), [chatText(bounded(body)), chatText(`✅ Acknowledged by ${bounded(by, 120)} — reminder closed.`)]);
}

// ── Resolution ─────────────────────────────────────────────────────────────────────────────────

export type AckResult = { ok: true; ack: ReminderAck } | { ok: false; reason: "gone" | "conversation" | "actor" };

export async function acknowledgeReminder({ conversationId, messageId = "", ackId = "", actorId, platform = "", via = "reaction" }:
  { conversationId: string; messageId?: string; ackId?: string; actorId: string; platform?: string; via?: string }): Promise<AckResult> {
  if (!actorId) return { ok: false, reason: "actor" };
  const id = String(ackId || "");
  const ack = (id ? (ACK_ID.test(id) ? getAck(id) : null) : findAckByMessage(conversationId, messageId)) as ReminderAck | null;
  if (!ack) return { ok: false, reason: "gone" };
  if (ack.channelId !== conversationId) return { ok: false, reason: "conversation" };
  // A button names its row; the click must still come from one of that row's own notices.
  const notices = [ack.messageTs, ...(ack.messageTsList || [])].filter(Boolean);
  if (id && messageId && !notices.includes(messageId)) return { ok: false, reason: "conversation" };
  if (!deleteAck(ack.id)) return { ok: false, reason: "gone" };
  await logEvent("ack_resolved", { id: ack.id, by: actorId, platform: platform || platformOfConversation(conversationId), via });
  return { ok: true, ack };
}

interface CardConnector { capabilities?: Record<string, unknown>; updateCard?: (payload: Record<string, unknown>) => Promise<unknown> }

// Every notice of an acknowledged reminder loses its button and names who acknowledged it.
export async function closeReminderCards(connector: CardConnector | null | undefined, ack: ReminderAck, by: string): Promise<number> {
  if (!connector || typeof connector.updateCard !== "function") return 0;
  const cards = connector.capabilities?.richCards;
  const heading = "⏰ Reminder";
  const body = String(ack.title || ack.text || "Reminder");
  const card = cards === "adaptive-cards" ? reminderAckedCard({ heading, body, by }) : cards === "cards-v2" ? reminderAckedChatCard({ heading, body, by }) : null;
  if (!card) return 0;
  let updated = 0;
  const raw = parseConversationId(ack.channelId).id;
  for (const messageId of new Set([ack.messageTs, ...(ack.messageTsList || [])].filter(Boolean))) {
    try {
      await connector.updateCard({ conversationId: raw, messageId, card, text: `✅ Acknowledged by ${by}` });
      updated++;
    } catch { /* a notice someone deleted stays deleted */ }
  }
  return updated;
}

export const REMINDER_ACK_REASONS: Record<string, string> = {
  gone: "This reminder is no longer waiting for an acknowledgement.",
  conversation: "This button belongs to a different reminder or conversation.",
  actor: "This acknowledgement could not be attributed to you.",
  denied: "You're not authorized to acknowledge reminders in this conversation.",
};
