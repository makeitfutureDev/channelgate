// Google Chat's "ask before switching harness" card: a turn that failed on a replay-safe provider
// failure gets a Cards v2 card with Switch and Try again instead of a silent switch of harness.
//
// The card and the decision (what the card says, who may answer, what an answer does) are the
// shared ones in ../harness-switch-choice.ts (harnessSwitchCard), drawn by Chat's renderer of the
// card model (./ui-render.ts) and reached through the card action router (gateway/card-actions.ts,
// harness.switch / harness.retry). Over the HTTP endpoint connection it is a card in the thread and
// clicks arrive through the ordinary card path (verified event → controls.onCard), so the
// conversation and the clicker come from Google's envelope, never the card data. This module posts
// the card, hands the router this transport's durable intake of an accepted choice, and keeps the
// card's Chat look (./ui-actions.ts): a settled choice replaces the shared card with its outcome
// line; a refusal goes only to the clicker.
//
// Over Pub/Sub no click arrives, so the admin's "ask" setting is honoured through the card link
// rung (../ui-plan.ts): the thread says what failed and that a private link was sent, and the
// message's sender gets one link per move by direct message, decided by the same router and the
// same decision as a click, as that person. Without links (turned off), or for a sender no direct
// message can reach, the turn is never told to ask, and failover stays automatic as before.
import { HARNESS_RETRY_ACTION, HARNESS_SWITCH_ACTION, HARNESS_SWITCH_CARD_TITLE, harnessSwitchCard, harnessSwitchChoices,
  type AcceptHarnessRerun, type HarnessSwitchAsk } from "../harness-switch-choice.ts";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { getUser } from "../../config/store.js";
import { parseConversationId } from "../ids.js";
import { addCardLinkRoute, cardLinksAvailable, planFor, sendCardLinks } from "../ui-plan.ts";
import { renderUiCard } from "./ui-render.ts";
import { googleChatDirectRecipient } from "./question-controls.ts";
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
// `raw.senderName` is the sender's `users/NNN`, which the inbound message carries (googlechat/events.js).
type Message = { conversationId?: string; rawConversationId: string; threadKey: string; userId?: string; raw?: { senderName?: string } | null };
type Notice = { message: Message; choiceId: string; ask: HarnessSwitchAsk; text: string };

// What the thread says while the choice waits behind private links.
export const HARNESS_LINK_SENT_TEXT = "🔗 A private link to choose was sent to you by direct message.";
// The notices posted for link choices, so a decision can replace them (best effort; lost on restart).
const LINK_NOTICES_KEPT = 200;

export function createGoogleChatHarnessSwitchControls({ connector, log = console, route = routeCardAction }: { connector: Connector; log?: Pick<Console, "warn">; route?: CardRoute }) {
  // An accepted choice runs nothing without the transport's durable intake; and the question must be
  // answerable — by a click, or through a private link where no click arrives, which needs a sender
  // a direct message can reach (asked with the message the turn would ask about; none = no).
  const clickable = () => connector.capabilities?.buttons === true && typeof connector.postCard === "function";
  const reachable = (message?: Message | null) => Boolean(message && googleChatDirectRecipient(String(message.userId || ""), { resourceName: String(message.raw?.senderName || "") }));
  const available = (message?: Message | null) => typeof connector.rerunTurn === "function"
    && (clickable() || (cardLinksAvailable(connector.capabilities) && reachable(message)));
  const linkNotices = new Map<string, string>();
  async function noticeByLink({ message, choiceId, ask, text }: Notice) {
    const ui = harnessSwitchCard(choiceId, ask);
    const sender = String(message.userId || "");
    const user = sender ? await getUser(sender).catch(() => null) as Record<string, unknown> | null : null;
    const recipient = googleChatDirectRecipient(sender, { user, resourceName: String(message.raw?.senderName || "") });
    // No link outlives the choice it decides.
    const sent = sender && recipient ? await sendCardLinks(connector, { platform: connector.platform, conversationId: message.conversationId || message.rawConversationId,
      threadKey: message.threadKey, ref: choiceId, requester: sender, recipient, expiresAt: harnessSwitchChoices.get(choiceId)?.expiresAt || 0, title: HARNESS_SWITCH_CARD_TITLE,
      choices: ui.actions.map((button) => ({ action: button.kind === "action" ? button.action : "", label: button.label })) }) : 0;
    if (!sent) throw new Error("The private links for this choice could not be sent.");
    const posted = await connector.post({ conversationId: message.rawConversationId, threadKey: message.threadKey, text: `${text}\n\n${HARNESS_LINK_SENT_TEXT}` }) as { messageId?: string } | null;
    if (posted?.messageId) {
      linkNotices.set(choiceId, posted.messageId);
      for (const key of linkNotices.keys()) { if (linkNotices.size <= LINK_NOTICES_KEPT) break; linkNotices.delete(key); }
    }
    return posted;
  }
  async function notice({ message, choiceId, ask, text }: Notice) {
    if (!available(message)) throw new Error("Google Chat buttons are unavailable on this connection.");
    if (!clickable() && planFor(connector.capabilities, harnessSwitchCard(choiceId, ask)) === "link") return noticeByLink({ message, choiceId, ask, text });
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

  // The card link rung: a link opens the waiting choice while it still waits, and its decision
  // reaches the router with this transport's durable intake, as a click's does. Once settled, the
  // thread's notice reads as the outcome line, as a settled card does.
  addCardLinkRoute(connector, {
    actions: [HARNESS_SWITCH_ACTION, HARNESS_RETRY_ACTION],
    open(ref) {
      const record = harnessSwitchChoices.get(ref);
      if (!record || record.platform !== connector.platform) return null;
      return { conversationId: record.channelId, messageId: linkNotices.get(ref) || "", threadKey: record.threadKey, requesterId: record.authorId,
        expiresAt: record.expiresAt, card: harnessSwitchCard(ref, record.ask) };
    },
    transport: () => (connector.rerunTurn ? { rerunTurn: (run) => connector.rerunTurn!(run) } : {}),
    async settle(target, result, ref) {
      linkNotices.delete(ref);
      if (!result.final || !target.messageId || typeof connector.updateCard !== "function") return;
      await connector.updateCard({ conversationId: parseConversationId(target.conversationId).id, messageId: target.messageId, card: null, text: result.text });
    },
  });
  return { available, notice, onAction, cardRoute };
}
