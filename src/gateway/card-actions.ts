// One action router for every card click, on every chat system. A chat system's folder decodes a
// click from its own verified envelope (who clicked, in which conversation, on which message), its
// renderer decodes the inputs, and both are handed here as one CardClick. The router finds the
// feature's handler by the action's closed name and hands it the click; the handler answers with a
// CardActionResult the chat system renders in its own way (replace the shared card, a private reply,
// the form again with its error, a dialog).
//
// What the router guarantees, and nothing more:
//   - Identity is the envelope's. `platform`, `conversationId`, `actorId` and `messageId` are read
//     from the click's own fields, which the chat system took from its verified envelope; a card's
//     data naming a conversation, a person or a message is dropped before any handler sees it.
//   - Only registered actions run, and only with a reference their own pattern accepts. Anything
//     else (and any handler failure) gets one fixed sentence and an audit row, never a raw error.
// What it does NOT do: authorize. Every handler re-reads its own durable record (an approval, a
// question, a queued message, a waiting harness choice, a job, a reminder) and re-checks the
// clicker's live authority exactly as it did before the router existed; the router adds no check
// and removes none, so a handler is as safe called from here as from its chat system.
import { logEvent } from "../util/logger.js";
import { platformOfConversation } from "../platforms/ids.js";
import type { UiCard, UiForm, UiNotice, UiRawSubmission } from "../platforms/ui-intent.ts";
import type { AcceptHarnessRerun, ConversationMember } from "../platforms/harness-switch-choice.ts";
import type { AcceptQuestionContinuation, QuestionSurface } from "../platforms/question-forms.ts";

// The pattern every chat system's click normalizer accepts for an action (ui-intent.ts, interactions.js).
export const CARD_ACTION_NAME = /^[a-z][a-z0-9_.-]{0,79}$/;
export const CARD_ACTION_REFUSED_TEXT = "This button is no longer available. Use the latest card, or send your request again.";
// Card data keys that name an identity or a place. Only the envelope may say these.
const ENVELOPE_KEYS = new Set(["platform", "conversationId", "nativeConversationId", "rawConversationId", "actorId", "userId",
  "authorId", "messageId", "responseMessageId", "threadKey", "tenantId"]);

// The queued-message operations of a transport's durable intake (platforms/queued-events.js) and
// its live session lanes (platforms/conversation-controls.js), as the busy-thread choice uses them.
export interface CardQueuePort {
  lanes: ReadonlySet<string>;
  store: unknown;
  conversation: unknown;
  // The transport's own audit event name for a choice (kept as each transport writes it today).
  auditEvent: string;
}
// Connector hooks a handler may need. Each is the chat system's own; none carries authority.
export interface CardActionTransport {
  // The durable intake of a message re-run by an answered harness choice (platforms/harness-switch-choice.ts).
  rerunTurn?: AcceptHarnessRerun;
  // Live membership of the conversation, where the chat system can tell it (Slack): an admin who
  // answers another person's harness choice must be a member.
  isMember?: ConversationMember;
  // The durable intake of a submitted question form, already shaped as the requester's message.
  continueWithAnswers?: AcceptQuestionContinuation;
  // A session key's native thread on this chat system, or null.
  threadFor?: (sessionKey: string) => string | null;
  // The chat system's own decoder of a submitted form, read against the form that was rendered:
  // a chat system whose inputs need their field kinds to decode (Teams sends a multi-select as
  // "0,1" and a written answer may hold commas) supplies it; without it `values` is the submission.
  readSubmission?: (form: UiForm) => UiRawSubmission;
  // The question surface the form was posted through (platforms/question-forms.ts).
  questions?: QuestionSurface;
  queue?: CardQueuePort;
  // What a handler that repaints other posted cards (a reminder's notices) writes through.
  connector?: { platform?: string; capabilities?: Record<string, unknown>; updateCard?: (payload: Record<string, unknown>) => Promise<unknown> };
}

export interface CardClick {
  platform: string;
  // The namespaced conversation id (platforms/ids.js), from the verified envelope.
  conversationId: string;
  // The person who clicked, from the verified envelope.
  actorId: string;
  // The message the clicked card is, from the verified envelope ("" where the chat system gives none).
  messageId: string;
  threadKey: string;
  action: string;
  // The card's own data: the record it names, never an identity.
  data: Record<string, unknown>;
  // The inputs the chat system's decoder read, by input id (checked later against the rendered form).
  values: UiRawSubmission;
  transport: CardActionTransport;
}
export interface RoutedCardClick extends Readonly<CardClick> {
  // The record reference, already checked against the action's pattern.
  ref: string;
}

export interface CardActionResult {
  // The card's question is settled: the shared card should lose its buttons.
  final: boolean;
  // The outcome in one plain line: what a chat system shows when it renders nothing richer.
  text: string;
  // The clicker may not answer this card at all; the shared card stays as it is for whoever may.
  denied?: boolean;
  // The shared card's new state, for everyone.
  replace?: UiCard | UiNotice;
  // The shared card is closed: a chat system whose delete leaves no trace deletes it; any other shows `replace`.
  remove?: true;
  // The card's record can no longer be decided for a reason of its own (replaced by a newer card,
  // closed): nothing decided it, so nothing repainted it. The chat system shows `replace` on the
  // clicked card even where its look says a decision repaints its own card, and tells the clicker
  // `reply` as well.
  gone?: true;
  // A message only the clicker sees (a card, when the answer has buttons of its own).
  reply?: { text: string; privately: true; card?: UiCard };
  // The form again, with what the clicker must fix.
  form?: { form: UiForm; error: string };
  // A dialog to open for the clicker.
  open?: UiCard;
  // The decision itself failed (it threw or answered nothing): the card may still be live, so a chat
  // system may say so in its own words instead of the refusal sentence `text` carries.
  failed?: true;
}

export interface CardActionDefinition {
  name: string;
  // What a valid reference to this action's record looks like.
  refPattern: RegExp;
  // Where this action's cards keep their reference. Default: `r`, as the card renderers write it.
  refOf?: (data: Record<string, unknown>) => unknown;
  handle: (click: RoutedCardClick) => Promise<CardActionResult> | CardActionResult;
}

const refusal = (): CardActionResult => ({ final: false, denied: true, text: CARD_ACTION_REFUSED_TEXT,
  reply: { text: CARD_ACTION_REFUSED_TEXT, privately: true } });
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;

// Keys that would reach an object's prototype rather than name a field.
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// A copy of the card's data without anything that could pass for envelope identity. It has no
// prototype, so a `__proto__` field of JSON-parsed data cannot bring a dropped key back as an
// inherited one.
function cardData(data: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;
  for (const [key, value] of Object.entries(data)) if (!ENVELOPE_KEYS.has(key) && !PROTOTYPE_KEYS.has(key)) out[key] = value;
  return out;
}

export function createCardActionRouter({ audit = logEvent }: { audit?: (event: string, fields: Record<string, unknown>) => unknown } = {}) {
  const actions = new Map<string, CardActionDefinition>();

  function define(definition: CardActionDefinition): CardActionDefinition {
    const name = definition?.name;
    if (typeof name !== "string" || !CARD_ACTION_NAME.test(name)) throw new TypeError(`A card action needs a closed dotted name (${String(name)}).`);
    if (actions.has(name)) throw new Error(`Card action ${name} is already registered.`);
    // A global or sticky pattern remembers where it last matched, so the same ref could pass once and fail once.
    if (!(definition.refPattern instanceof RegExp) || definition.refPattern.global || definition.refPattern.sticky) {
      throw new TypeError(`Card action ${name} needs a plain reference pattern.`);
    }
    if (typeof definition.handle !== "function") throw new TypeError(`Card action ${name} needs a handler.`);
    if (definition.refOf !== undefined && typeof definition.refOf !== "function") throw new TypeError(`Card action ${name} has an invalid reference reader.`);
    const frozen = Object.freeze({ ...definition });
    actions.set(name, frozen);
    return frozen;
  }

  async function route(click: CardClick): Promise<CardActionResult> {
    const platform = click?.platform, conversationId = click?.conversationId, actorId = click?.actorId;
    const name = typeof click?.action === "string" && CARD_ACTION_NAME.test(click.action) ? click.action : "";
    // The audit row names only what the envelope vouched for and a name that passed the pattern.
    const refuse = async (reason: string) => {
      await Promise.resolve(audit("card_action_refused", { channel: nonEmpty(conversationId) ? conversationId : "",
        author: nonEmpty(actorId) ? actorId : "", platform: nonEmpty(platform) ? platform : "", action: name, reason })).catch(() => {});
      return refusal();
    };
    if (!nonEmpty(platform) || !nonEmpty(conversationId) || !nonEmpty(actorId)
      || platformOfConversation(conversationId) !== platform) return refuse("envelope");
    const definition = name ? actions.get(name) : undefined;
    if (!definition) return refuse("unknown");
    const data = cardData(click.data);
    const ref = definition.refOf ? definition.refOf(data) : data.r;
    if (typeof ref !== "string" || !definition.refPattern.test(ref)) return refuse("ref");
    const routed: RoutedCardClick = Object.freeze({
      platform, conversationId, actorId,
      messageId: typeof click.messageId === "string" ? click.messageId : "",
      threadKey: typeof click.threadKey === "string" ? click.threadKey : "",
      action: name, data: Object.freeze(data),
      values: click.values && typeof click.values === "object" && !Array.isArray(click.values) ? click.values : {},
      transport: click.transport || {}, ref,
    });
    try {
      const result = await definition.handle(routed);
      if (!result || typeof result.final !== "boolean" || typeof result.text !== "string") throw new Error("A card action answered nothing.");
      return result;
    } catch (error) {
      // The handler's own words stay in the daemon's log; the clicker gets the fixed sentence.
      await Promise.resolve(audit("card_action_failed", { channel: conversationId, author: actorId, platform, action: name,
        error: String((error as Error)?.message || error).slice(0, 300) })).catch(() => {});
      return { ...refusal(), failed: true };
    }
  }

  return {
    define,
    route,
    has: (name: string) => actions.has(name),
    names: () => [...actions.keys()].sort(),
  };
}
export type CardActionRouter = ReturnType<typeof createCardActionRouter>;

// The gateway's one router. The neutral handlers register themselves on it
// (./card-action-handlers.ts); a chat system routes every card click through `routeCardAction`,
// which loads them first, so importing this module alone never yields a router with nothing on it.
// (`cardActions.route` skips that load: it is for code that already imported the handlers.)
export const cardActions: CardActionRouter = createCardActionRouter();
export const defineCardAction = (definition: CardActionDefinition) => cardActions.define(definition);
export const routeCardAction = async (click: CardClick): Promise<CardActionResult> => {
  await import("./card-action-handlers.ts");
  return cardActions.route(click);
};
