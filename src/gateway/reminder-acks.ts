// Reminder acknowledgement with a button, on every chat system whose cards carry buttons
// (`buttons`), independent of reaction delivery. The reminder's card is defined once in the neutral
// model (src/platforms/ui-intent.ts) and each chat system renders it. The scheduler's
// acknowledgement row (config/acks.js) is the single record on every surface: its escalation chain
// (2nd notice, then a DM to the creator, then close) is unchanged; an Acknowledge button or a ✅
// reaction on any of its notices deletes the row, which is what ends the chain.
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
import { updateNoticeUi } from "../platforms/notify.js";
import { liveConnector } from "../platforms/live.js";
import { plainSlackControls } from "../platforms/notify-mentions.ts";
import { uiActionButton, uiCard, type UiBlock, type UiCard } from "../platforms/ui-intent.ts";

export const REMINDER_ACK_ACTION = "reminder.ack";
export const CHECKMARK_ACK_EMOJIS: readonly string[] = ["white_check_mark", "✅", "2705_whiteheavycheckmark"];
const ACK_ID = /^[0-9a-f]{8}$/;

export interface ReminderAck {
  id: string; channelId: string; messageTs: string; messageTsList?: string[]; threadTs?: string;
  title?: string; text?: string; ackEmoji?: string; createdBy?: string;
}

export const newAckId = (): string => randomUUID().slice(0, 8);
export const ackByCheckmark = (ack: { ackEmoji?: string } | null | undefined): boolean => CHECKMARK_ACK_EMOJIS.includes(String(ack?.ackEmoji || "white_check_mark"));

// Whether this conversation's notices carry the Acknowledge button: wherever its cards carry buttons.
export function reminderAckButtons(conversationId: string): boolean {
  return platformSupports(platformOfConversation(conversationId), "buttons") === true;
}

// ── Cards ──────────────────────────────────────────────────────────────────────────────────────

const bounded = (value: unknown, max = 2400): string => {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// `reaction` names the reaction that also acknowledges, where the chat system takes any emoji
// (Slack's `:eyes:`); otherwise ✅ is offered when it is the reminder's emoji.
export function reminderAckHint(ackEmoji = "white_check_mark", reaction = ""): string {
  if (reaction) return `Choose Acknowledge, or react ${reaction}.`;
  return ackByCheckmark({ ackEmoji }) ? "Choose Acknowledge, or react ✅." : "Choose Acknowledge.";
}

// The reminder notice with its Acknowledge button. The button names only the ack row (the card's
// ref). `person` is the reminder's notify ping as a person the renderer mentions in the chat
// system's own syntax (a Teams mention entity rides the card); a ping that is text in the chat
// system (Google Chat) rides the message text instead.
export function reminderAckUi({ ackId, heading, body, ackEmoji = "white_check_mark", reaction = "", person = "" }:
  { ackId: string; heading: string; body: string; ackEmoji?: string; reaction?: string; person?: string }): UiCard {
  if (!ACK_ID.test(ackId)) throw new Error("A reminder card needs its acknowledgement id");
  const text = bounded(body);
  const blocks: UiBlock[] = [...(person ? [{ kind: "person", userId: person } as UiBlock] : []),
    ...(text ? [{ kind: "text", md: text } as UiBlock] : []), { kind: "text", md: reminderAckHint(ackEmoji, reaction) }];
  return uiCard({ ref: ackId, title: bounded(heading, 120), text: `${bounded(heading, 120)}: ${text || "Reminder"}`, body: blocks,
    actions: [uiActionButton({ action: REMINDER_ACK_ACTION, label: "Acknowledge", style: "primary" })] });
}

// Every notice of an acknowledged reminder: no button, and who acknowledged it.
export function reminderAckedUi({ heading, body, by }: { heading: string; body: string; by: string }): UiCard {
  const closed = `✅ Acknowledged by ${bounded(by, 120)} — reminder closed.`;
  const text = bounded(body);
  return uiCard({ title: bounded(heading, 120), text: `${text}\n\n${closed}`,
    body: [...(text ? [{ kind: "text", md: text } as UiBlock] : []), { kind: "text", md: closed }] });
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

interface CardConnector { platform?: string; capabilities?: Record<string, unknown>; updateUi?: (payload: Record<string, unknown>) => Promise<unknown> }

// Every notice of an acknowledged reminder loses its button and names who acknowledged it, through
// the given connector or, without one (a click whose chat system hands none to the router), the
// conversation's live one.
export async function closeReminderCards(connector: CardConnector | null | undefined, ack: ReminderAck, by: string): Promise<number> {
  const target = connector || liveConnector(platformOfConversation(ack.channelId));
  if (!target || typeof target.updateUi !== "function") return 0;
  // The stored line is the author's own (Slack markup included): shown as words, like the posted card.
  const ui = reminderAckedUi({ heading: "⏰ Reminder", body: plainSlackControls(String(ack.title || ack.text || "Reminder")), by });
  let updated = 0;
  const raw = parseConversationId(ack.channelId).id;
  for (const messageId of new Set([ack.messageTs, ...(ack.messageTsList || [])].filter(Boolean))) {
    try {
      if (await updateNoticeUi(target, { conversationId: raw, messageId, ui, text: `✅ Acknowledged by ${by}` })) updated++;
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
