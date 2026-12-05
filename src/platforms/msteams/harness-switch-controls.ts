// Teams' "ask before switching harness" card: a turn that failed on a replay-safe provider failure
// gets an Adaptive Card with Switch and Try again instead of a silent switch of harness.
//
// The decision (what the card says, who may answer, what an answer does) is the shared one in
// ../harness-switch-choice.ts; this module renders it as Adaptive Cards and answers in the invoke
// response, like the busy-thread card beside it (queue-controls.js).
import {
  answerHarnessSwitchChoice, isHarnessSwitchAction, type AcceptHarnessRerun, type HarnessSwitchAsk,
} from "../harness-switch-choice.ts";

interface Interaction { action: string; data: Record<string, unknown>; actorId: string; conversationId: string; nativeConversationId?: string; responseMessageId?: string }
type Respond = (card: unknown) => unknown;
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

export function createTeamsHarnessSwitchControls({ connector }: { connector: Connector; log?: Pick<Console, "warn"> }) {
  // Without the transport's durable intake an accepted click could run nothing.
  const available = () => typeof connector.postCard === "function" && typeof connector.rerunTurn === "function";
  async function notice({ message, choiceId, text, buttons }: Notice) {
    if (!available()) throw new Error("Teams cards are unavailable.");
    return connector.postCard!({ conversationId: message.rawConversationId, threadKey: message.threadKey,
      card: harnessSwitchCard({ choiceId, text, buttons }), text });
  }
  async function onAction(interaction: Interaction, { respond }: { respond: Respond }) {
    const result = await answerHarnessSwitchChoice({ action: interaction.action, data: interaction.data,
      conversationId: interaction.conversationId, actorId: interaction.actorId, platform: connector.platform,
      accept: connector.rerunTurn && (run => connector.rerunTurn!(run)) });
    // A refusal is the clicker's own answer: the shared card stays as it is for whoever may answer.
    if (result.final && interaction.responseMessageId && typeof connector.updateCard === "function") {
      await connector.updateCard({ conversationId: interaction.nativeConversationId, messageId: interaction.responseMessageId,
        card: card(result.text), text: result.text }).catch(() => {});
    }
    return respond(card(result.text));
  }
  return { available, notice, onAction, isAction: isHarnessSwitchAction };
}
