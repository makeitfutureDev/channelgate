// Teams' "ask before switching harness" card: a turn that failed on a replay-safe provider failure
// gets an Adaptive Card with Switch and Try again instead of a silent switch of harness.
//
// The decision (what the card says, who may answer, what an answer does) is the shared one in
// ../harness-switch-choice.ts, reached through the card action router (gateway/card-actions.ts,
// harness.switch / harness.retry). This module posts the card, hands the router this transport's
// durable intake of an accepted choice, and keeps the card's Teams look: every answer one plain line.
import { HARNESS_RETRY_ACTION, HARNESS_SWITCH_ACTION, type AcceptHarnessRerun, type HarnessSwitchAsk } from "../harness-switch-choice.ts";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { routeTeamsCardClick, type CardRoute, type TeamsCardInteraction, type TeamsCardRoute, type TeamsRespond } from "./ui-actions.ts";

type Connector = {
  platform: string;
  // The transport's durable intake of an accepted choice (msteams/transport.js).
  rerunTurn?: AcceptHarnessRerun;
  postCard?: (payload: Record<string, unknown>) => Promise<unknown>;
  updateCard?: (payload: Record<string, unknown>) => Promise<unknown>;
};
type Notice = { message: { rawConversationId: string; threadKey: string }; choiceId: string; ask: HarnessSwitchAsk; text: string; buttons: { action: string; label: string }[] };

const block = (text: string) => ({ type: "TextBlock", text, wrap: true });
const card = (text: string, actions: unknown[] = []) => ({ type: "AdaptiveCard", version: "1.4", body: [block(text)], ...(actions.length ? { actions } : {}) });
const button = (title: string, verb: string, data: Record<string, unknown>) => ({ type: "Action.Execute", title, verb, data: { cgAction: verb, ...data },
  fallback: { type: "Action.Submit", title, data: { cgAction: verb, ...data } } });

// The card names the waiting record only; never an identity, a session or a harness.
export function harnessSwitchCard({ choiceId, text, buttons }: Pick<Notice, "choiceId" | "text" | "buttons">) {
  return card(text, buttons.map(item => button(item.label, item.action, { h: choiceId })));
}

export function createTeamsHarnessSwitchControls({ connector, route = routeCardAction }: { connector: Connector; log?: Pick<Console, "warn">; route?: CardRoute }) {
  // Without the transport's durable intake an accepted click could run nothing.
  const available = () => typeof connector.postCard === "function" && typeof connector.rerunTurn === "function";
  async function notice({ message, choiceId, text, buttons }: Notice) {
    if (!available()) throw new Error("Teams cards are unavailable.");
    return connector.postCard!({ conversationId: message.rawConversationId, threadKey: message.threadKey,
      card: harnessSwitchCard({ choiceId, text, buttons }), text });
  }
  const cardRoute: TeamsCardRoute = {
    actions: [HARNESS_SWITCH_ACTION, HARNESS_RETRY_ACTION],
    transport: () => (connector.rerunTurn ? { rerunTurn: (run) => connector.rerunTurn!(run) } : {}),
    look: { lineWhenSettled: true },
  };
  // One click on this card alone, through the router (controls.js routes every card click at once).
  const onAction = (interaction: TeamsCardInteraction, { respond }: { respond: TeamsRespond }) =>
    routeTeamsCardClick(interaction, { respond, connector, routes: [cardRoute], route });
  return { available, notice, onAction, cardRoute };
}
