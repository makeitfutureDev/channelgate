// Google Chat's "ask before switching harness" card: a turn that failed on a replay-safe provider
// failure gets a Cards v2 card with Switch and Try again instead of a silent switch of harness.
//
// The decision (what the card says, who may answer, what an answer does) is the shared one in
// ../harness-switch-choice.ts. The card exists only where clicks can arrive (the HTTP endpoint
// connection): over Pub/Sub `available()` is false, the turn is never told to ask, and failover
// stays automatic. Clicks arrive through the ordinary card path (verified event → controls.onCard),
// so the conversation and the clicker come from Google's envelope, never the card data. A settled
// choice replaces the shared card with its outcome line; a refusal goes only to the clicker.
import { chatAction, chatButtons, chatCard, chatText } from "./cards.js";
import {
  answerHarnessSwitchChoice, isHarnessSwitchAction, type AcceptHarnessRerun, type HarnessSwitchAsk,
} from "../harness-switch-choice.ts";

type Connector = {
  platform: string;
  // The transport's durable intake of an accepted choice (googlechat/transport.js).
  rerunTurn?: AcceptHarnessRerun;
  capabilities?: Record<string, unknown>;
  post: (payload: Record<string, unknown>) => Promise<unknown>;
  postCard?: (payload: Record<string, unknown>) => Promise<unknown>;
  updateCard?: (payload: Record<string, unknown>) => Promise<unknown>;
};
interface CardEvent { conversationId: string; rawConversationId: string; userId: string; messageId: string; threadKey?: string; userResourceName?: string; raw?: { senderName?: string } | null }
type Notice = { message: { rawConversationId: string; threadKey: string }; choiceId: string; ask: HarnessSwitchAsk; text: string; buttons: { action: string; label: string }[] };

export const HARNESS_SWITCH_CARD_TITLE = "⚠️ Nothing ran for your message";

// The card names the waiting record only; never an identity, a session or a harness.
export function harnessSwitchChatCard({ choiceId, text, buttons }: Pick<Notice, "choiceId" | "text" | "buttons">) {
  return chatCard(HARNESS_SWITCH_CARD_TITLE, [chatText(text), chatButtons(buttons.map(item => chatAction(item.label, item.action, "", { h: choiceId })))]);
}

export function createGoogleChatHarnessSwitchControls({ connector, log = console }: { connector: Connector; log?: Pick<Console, "warn"> }) {
  // Without click delivery (the Pub/Sub connection) the buttons could never answer.
  // Nor could an accepted one run anything without the transport's durable intake.
  const available = () => connector.capabilities?.buttons === true && typeof connector.postCard === "function" && typeof connector.rerunTurn === "function";
  async function notice({ message, choiceId, text, buttons }: Notice) {
    if (!available()) throw new Error("Google Chat buttons are unavailable on this connection.");
    return connector.postCard!({ conversationId: message.rawConversationId, threadKey: message.threadKey,
      card: harnessSwitchChatCard({ choiceId, text, buttons }), text });
  }
  // `event` is the verified, normalized click (controls.onCard has already checked its space,
  // message and thread names); `data` its parsed card values.
  async function onAction(event: CardEvent, { action, data }: { action: string; data: Record<string, unknown> }) {
    const result = await answerHarnessSwitchChoice({ action, data, conversationId: event.conversationId, actorId: event.userId, platform: connector.platform,
      accept: connector.rerunTurn && (run => connector.rerunTurn!(run)) });
    const viewer = event.userResourceName || event.raw?.senderName || event.userId;
    const privately = () => connector.post({ conversationId: event.rawConversationId, threadKey: event.threadKey || "", ephemeralTo: viewer, text: result.text });
    if (!result.final) return privately();
    // The outcome becomes the message text and the card (with its buttons) is removed.
    try {
      if (typeof connector.updateCard !== "function") throw new Error("no card update");
      await connector.updateCard({ conversationId: event.rawConversationId, messageId: event.messageId, card: null, text: result.text });
    } catch (error) {
      log.warn?.(`[googlechat] harness choice card could not be updated: ${(error as Error)?.message || error}`);
      await privately().catch(() => {});
    }
  }
  return { available, notice, onAction, isAction: isHarnessSwitchAction };
}
