// Teams' side of the one card action router (src/gateway/card-actions.ts). A click Teams' verified
// invoke carried (normalized by interactions.js) becomes the router's CardClick, and the router's
// answer becomes the invoke response — and, once the card's question is settled, the shared card.
//
// - Identity is the envelope's: the namespaced conversation, the clicker and the clicked message come
//   from the normalized interaction, never from the card's data (the router drops any such key).
// - `final` with a new state: the shared card is repainted for everyone with updateCard on the clicked
//   message, as the harness and queue cards always did, unless the feature's own decision already
//   repainted every card of its record (approvals, reminders). The clicker's response shows the same.
// - A private answer is the invoke response only. A form comes back with what to fix.
// - A dialog's card (`open`) is the clicker's answer, and its submission is a click like any other,
//   named by Teams' verified envelope: nothing about it is held in memory, so a restart between
//   opening and sending it loses nothing (the dialog rung, ../ui-plan.ts).
// - Each card keeps the look it has always had on Teams (TeamsCardLook): the router decides, this
//   module and the feature's look only render. A feature hands its look and its transport hooks over
//   as a TeamsCardRoute; nothing here decides who may click.
import { routeCardAction, type CardActionResult, type CardActionTransport, type CardClick } from "../../gateway/card-actions.ts";
import { uiCardOfForm, type UiCard, type UiForm, type UiNotice } from "../ui-intent.ts";
import { renderUiCard, renderUiNotice } from "./ui-render.ts";

// Every click this module routes is a Teams click: interactions.js names its conversation `teams:…`.
const PLATFORM = "msteams";

export interface TeamsCardInteraction {
  action: string;
  data: Record<string, unknown>;
  actorId: string;
  conversationId: string;
  nativeConversationId?: string;
  threadKey?: string;
  invokeName?: string;
  responseMessageId?: string;
  serviceUrl?: string;
}
export type TeamsRespond = (card: unknown) => unknown;
export type TeamsCardConnector = { updateCard?: (payload: Record<string, unknown>) => Promise<unknown> };
// A rendered Adaptive Card (ui-render.ts) or a card a feature has always built by hand.
type AdaptiveCardLike = object;

export interface TeamsCardLook {
  // The card's answers read as their one line alone, as these cards always have on Teams: bold
  // (the queued-message card) or plain (default).
  line?: "bold" | "plain";
  // A settled answer reads as this line, not as the router's notice with its title (harness, queue, recovery).
  lineWhenSettled?: boolean;
  // The decision itself repaints every posted card of its record: the shared card is not repainted again.
  repaintsItself?: boolean;
  // The shared card is repainted through the record's own message, not the clicked one (question forms).
  repaint?: (interaction: TeamsCardInteraction, result: CardActionResult) => Promise<unknown>;
  // The settled card as Teams has always shown it, when it is not the notice the router returns.
  settled?: (result: CardActionResult) => AdaptiveCardLike | null;
  // The clicker's private answer as Teams has always shown it (the queue's two buttons again, a job's
  // status card, an approval refusal). Null: the plain line.
  answer?: (interaction: TeamsCardInteraction, result: CardActionResult) => AdaptiveCardLike | null | Promise<AdaptiveCardLike | null>;
  // The form again, with its error (question forms keep their own data key).
  form?: (form: UiForm, error: string) => unknown;
  // Told once the card's question is settled, before the shared card is repainted.
  done?: (interaction: TeamsCardInteraction, result: CardActionResult) => void;
}

// What a feature hands the router on Teams: the actions its cards carry, the connector hooks its
// handler needs, and how its answers look.
export interface TeamsCardRoute {
  actions: readonly string[];
  transport?: (interaction: TeamsCardInteraction) => CardActionTransport | Promise<CardActionTransport>;
  look?: TeamsCardLook;
  // false: the click is not bound to the message Teams says was clicked. A question form's record
  // keeps its own message; Teams has never held a form's click to the invoke's reply id.
  bindsMessage?: boolean;
}

export type CardRoute = (click: CardClick) => Promise<CardActionResult>;

const lineCard = (text: string, style: TeamsCardLook["line"] = "plain"): AdaptiveCardLike => ({ type: "AdaptiveCard", version: "1.4",
  body: [{ type: "TextBlock", text, wrap: true, ...(style === "bold" ? { weight: "Bolder" } : {}) }] });

const isCard = (value: UiCard | UiNotice): value is UiCard => Array.isArray((value as UiCard).body) && Array.isArray((value as UiCard).actions);

// A new state with something on it is a card; a title and a line is a notice.
function renderReplace(replace: UiCard | UiNotice): AdaptiveCardLike {
  if (isCard(replace) && (replace.body.length || replace.actions.length || replace.fields?.length)) return renderUiCard(replace, { checkSize: false }).card;
  return renderUiNotice({ title: replace.title, text: replace.text });
}

/** The router's answer, as Teams shows it: the invoke response, and the shared card when settled. */
export async function applyCardResult(interaction: TeamsCardInteraction, result: CardActionResult, respond: TeamsRespond,
  { connector = {}, look = {} }: { connector?: TeamsCardConnector; look?: TeamsCardLook } = {}) {
  if (result.form) {
    const { form, error } = result.form;
    return respond(look.form ? look.form(form, error) : renderUiCard(uiCardOfForm(form), { error, checkSize: false }).card);
  }
  // Told first, before any repaint is awaited: a card settled here is no longer anyone else's to
  // repaint (the queued-message card would otherwise be retired over its outcome when its message
  // starts while this repaint is still on its way).
  if (result.final) look.done?.(interaction, result);
  if (result.final && result.replace) {
    const line = look.lineWhenSettled === true;
    // A card no longer decidable (`gone`) shows its own notice: nothing decided it, so no look's
    // settled card and no decision repainted it.
    const card = (!result.gone && look.settled?.(result)) || (line ? lineCard(result.text, look.line) : renderReplace(result.replace));
    if (look.repaint) await look.repaint(interaction, result);
    else if ((!look.repaintsItself || result.gone) && interaction.responseMessageId && typeof connector.updateCard === "function") {
      // The message text beside the card: the outcome line, or the notice's title and first line.
      const text = line ? result.text : `${result.replace.title}: ${result.replace.text.split("\n")[0]}`;
      await connector.updateCard({ conversationId: interaction.nativeConversationId, messageId: interaction.responseMessageId, card, text }).catch(() => {});
    }
    return respond(card);
  }
  const answer = await look.answer?.(interaction, result);
  if (answer) return respond(answer);
  // A dialog has no Teams card of its own here yet: its card is the clicker's answer.
  const card = result.reply?.card || result.open;
  if (card) return respond(renderUiCard(card, { checkSize: false }).card);
  return respond(lineCard(result.reply?.text ?? result.text, look.line));
}

/**
 * One Teams card click through the router: the click is built from the normalized interaction alone,
 * the owning feature (by action) supplies its transport hooks and look, and the answer is applied.
 * An action no route names still goes to the router, which refuses it with its one sentence. A
 * decision that fails is thrown back to the interaction handler, which answers it as before.
 */
export async function routeTeamsCardClick(interaction: TeamsCardInteraction, { respond, connector = {}, routes = [], route = routeCardAction }:
  { respond: TeamsRespond; connector?: TeamsCardConnector; routes?: readonly TeamsCardRoute[]; route?: CardRoute }) {
  const owner = routes.find((item) => item.actions.includes(interaction.action));
  const transport = (await owner?.transport?.(interaction)) || {};
  const result = await route({
    platform: PLATFORM, conversationId: interaction.conversationId, actorId: interaction.actorId,
    messageId: owner?.bindsMessage === false ? "" : interaction.responseMessageId || "", threadKey: interaction.threadKey || "",
    action: interaction.action, data: interaction.data, values: {}, transport,
  });
  // A decision that failed (the router logged why) is not a dead button: Teams answers it as it always
  // has, with the interaction handler's "Action could not be completed" card (interactions.js).
  if (result.failed) throw new Error("The card action could not be completed.");
  return applyCardResult(interaction, result, respond, { connector, look: owner?.look });
}
