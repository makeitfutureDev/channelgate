// "Run again" on a Teams request interrupted by a restart (or a failed handler). The gateway never
// replays such a request by itself — its outcome is unknown and external actions may already have
// happened — so the notice hands the decision to the person who asked. The card names only a held
// durable record; the transport checks the clicker against that record's author and conversation,
// and the replay passes every ordinary message gate again when it runs.
//
// The click is the card action router's `recovery.retry` (gateway/card-actions.ts), registered here:
// the card exists on Teams only, until the restart-rule work retires it.
import { logEvent } from "../../util/logger.js";
import { defineCardAction, routeCardAction } from "../../gateway/card-actions.ts";
import { renderUiCard } from "./ui-render.ts";
import { uiActionButton, uiCard, uiNotice } from "../ui-intent.ts";
import { routeTeamsCardClick } from "./ui-actions.ts";

export const RECOVERY_RETRY_ACTION = "recovery.retry";
const RETRY_ID = /^[0-9a-f-]{36}$/;
const RUNNING_AGAIN = "🔁 Running the interrupted request again.";
const CHECK_FIRST = "Check the conversation first. If it should run again, the person who asked can choose Run again within 24 hours.";

export function interruptedCard(text, retryId) {
  return renderUiCard(uiCard({ ref: retryId, title: "⚠️ Interrupted", text: `⚠️ Interrupted\n${text}\n${CHECK_FIRST}`,
    body: [{ kind: "text", md: text }, { kind: "text", md: CHECK_FIRST }],
    actions: [uiActionButton({ action: RECOVERY_RETRY_ACTION, label: "Run again" })] })).card;
}

const REASONS = {
  owner: "Only the person who sent the interrupted request can run it again.",
  conversation: "This control belongs to a different conversation.",
  expired: "This request is more than 24 hours old. Send it again if it is still needed.",
  gone: "This request was already run again or is no longer available. Send it again if it is still needed.",
};

const privately = (text, denied) => ({ final: false, text, reply: { text, privately: true }, ...(denied ? { denied: true } : {}) });

// The transport's own record decides: `retryInterrupted` (msteams/transport.js) checks the clicker
// against the held request's author and conversation, both from the verified envelope.
export const recoveryRetryAction = {
  name: RECOVERY_RETRY_ACTION,
  refPattern: RETRY_ID,
  async handle(click) {
    const connector = click.transport.connector;
    if (typeof connector?.retryInterrupted !== "function") return privately(REASONS.gone);
    const result = connector.retryInterrupted({ id: click.ref, actorId: click.actorId, conversationId: click.conversationId });
    await logEvent("teams_interrupted_retry", { channel: click.conversationId, author: click.actorId,
      outcome: result.ok ? "queued" : result.reason });
    if (!result.ok) return privately(REASONS[result.reason] || REASONS.gone, result.reason === "owner" || result.reason === "conversation");
    // The shared card loses its button for everyone, not only for the clicker.
    return { final: true, text: RUNNING_AGAIN, replace: uiNotice("Interrupted request", RUNNING_AGAIN) };
  },
};
defineCardAction(recoveryRetryAction);

export function createTeamsRecoveryControls({ connector, route = routeCardAction } = {}) {
  const cardRoute = { actions: [RECOVERY_RETRY_ACTION], transport: () => ({ connector }), look: { lineWhenSettled: true } };
  // One click on this card alone, through the router (controls.js routes every card click at once).
  const onAction = (interaction, { respond }) => routeTeamsCardClick(interaction, { respond, connector, routes: [cardRoute], route });
  return { onAction, cardRoute };
}
