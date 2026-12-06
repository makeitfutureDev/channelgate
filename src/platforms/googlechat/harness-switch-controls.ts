// Google Chat's "ask before switching harness" card: a turn that failed on a replay-safe provider
// failure gets a Cards v2 card with Switch and Try again instead of a silent switch of harness.
//
// The card and the decision (what the card says, who may answer, what an answer does) are the
// shared ones in ../harness-switch-choice.ts (harnessSwitchCard), drawn by Chat's renderer of the
// card model (./ui-render.ts) and reached through the card action router (gateway/card-actions.ts,
// harness.switch / harness.retry). The card exists only where clicks can arrive (the HTTP endpoint
// connection): over Pub/Sub `available()` is false, the turn is never told to ask, and failover
// stays automatic. Clicks arrive through the ordinary card path (verified event → controls.onCard),
// so the conversation and the clicker come from Google's envelope, never the card data. This module
// posts the card, hands the router this transport's durable intake of an accepted choice, and keeps
// the card's Chat look (./ui-actions.ts): a settled choice replaces the shared card with its outcome
// line; a refusal goes only to the clicker.
import { HARNESS_RETRY_ACTION, HARNESS_SWITCH_ACTION, harnessSwitchCard, type AcceptHarnessRerun, type HarnessSwitchAsk } from "../harness-switch-choice.ts";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { renderUiCard } from "./ui-render.ts";
import { routeChatCardClick, type CardRoute, type ChatCardEvent, type ChatCardRoute } from "./ui-actions.ts";

type Connector = {
  platform: string;
  // The transport's durable intake of an accepted choice (googlechat/transport.js).
  rerunTurn?: AcceptHarnessRerun;
  capabilities?: Record<string, unknown>;
  post: (payload: Record<string, unknown>) => Promise<unknown>;
  postCard?: (payload: Record<string, unknown>) => Promise<unknown>;
  updateCard?: (payload: Record<string, unknown>) => Promise<unknown>;
};
type Notice = { message: { rawConversationId: string; threadKey: string }; choiceId: string; ask: HarnessSwitchAsk; text: string };

export function createGoogleChatHarnessSwitchControls({ connector, log = console, route = routeCardAction }: { connector: Connector; log?: Pick<Console, "warn">; route?: CardRoute }) {
  // Without click delivery (the Pub/Sub connection) the buttons could never answer.
  // Nor could an accepted one run anything without the transport's durable intake.
  const available = () => connector.capabilities?.buttons === true && typeof connector.postCard === "function" && typeof connector.rerunTurn === "function";
  async function notice({ message, choiceId, ask, text }: Notice) {
    if (!available()) throw new Error("Google Chat buttons are unavailable on this connection.");
    const card = renderUiCard(harnessSwitchCard(choiceId, ask), { capabilities: connector.capabilities });
    if (!card) throw new Error("Google Chat cannot show this choice on this connection.");
    return connector.postCard!({ conversationId: message.rawConversationId, threadKey: message.threadKey, card, text });
  }
  const cardRoute: ChatCardRoute = {
    actions: [HARNESS_SWITCH_ACTION, HARNESS_RETRY_ACTION],
    transport: () => (connector.rerunTurn ? { rerunTurn: (run) => connector.rerunTurn!(run) } : {}),
    // The outcome becomes the message text and the card (with its buttons) is removed.
    look: { label: "harness choice card", lineWhenSettled: true },
  };
  // One click on this card alone, through the router (controls.js routes every card click at once).
  // `event` is the verified, normalized click; `action` and `data` its parsed card values.
  const onAction = (event: ChatCardEvent, { action, data }: { action: string; data: Record<string, unknown> }) =>
    routeChatCardClick(event, { action, data, connector, routes: [cardRoute], route, log });
  return { available, notice, onAction, cardRoute };
}
