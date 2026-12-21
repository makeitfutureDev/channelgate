// Which rung of the ladder a card (./ui-intent.ts) is shown on, for ONE connection, read from its
// capabilities alone (never a chat system's name):
//
//   inline  the card in the conversation, its buttons clickable (`buttons`)
//   dialog  the same, and its button opens a dialog where the connection has them (`modals`)
//   link    no click ever arrives (Google Chat over Pub/Sub), but the connection can send the card's
//           decision as signed, single-use browser links (`cardLinks`), one per action, to the ONE
//           person who may take it, privately (their direct message), never in the shared space
//   text    the text rung (./ui-text.ts): the card as words, decided by typing or not at all
//
// The link rung, end to end: `sendCardLinks` mints the links (src/web/approval-links.js
// buildCardLinks: the approval links' key, nonce ledger, expiry and single use) and delivers them
// with postPrivately. The page is src/web/routes/approve.js: GET shows the card (src/web/
// card-link-page.ts) and changes nothing; POST spends the link, then hands the decision to the card
// action router (src/gateway/card-actions.ts) as the person the link was minted for, in the
// conversation the card's own record names, so every handler re-checks that person's authority
// exactly as it does for a click. A chat system says how its cards are reached from a link with
// `addCardLinkRoute`: how a record is opened, the hooks its handler needs, how the shared card is
// repainted once decided.
//
// Only the actions named in CARD_LINK_ACTIONS allow links: each one's handler re-reads its record
// and re-checks the actor on every call. The card model has no secret input; a future one must
// never travel this rung (a browser form is not where a credential is typed), so a card carrying
// one is refused here.
//
// The dialog rung's own state, end to end: a dialog's submission may name no conversation (Slack's
// view_submission carries only the person), so the chat system that opens one keeps where it was
// opened from in memory and, beside it, IN the dialog (`sealCardDialog`): the conversation, the
// person, the card's message and thread, sealed with the gateway's one card key
// (gateway/card-action-seal.ts) over the action, the card's record and the button's own data. A
// submission whose memory a restart wiped is read back from that seal alone (`openCardDialog`): only
// for the person it was opened for, only before it expires, and only when nothing in it was changed.
// A seal grants nothing: the action's handler re-reads its record and re-checks the person, as for a
// click. A chat system whose dialog answers with its own verified envelope keeps nothing to recover.
import type { CardActionResult, CardActionTransport } from "../gateway/card-actions.ts";
import { sealCardAction, verifyCardAction } from "../gateway/card-action-seal.ts";
import { retireApprovalLinkTokens } from "../gateway/approval-link-tokens.js";
import { APPROVAL_LINK_TTL_MS, approvalLinkBase as linkBase, approvalLinksMessage, buildCardLinks } from "../web/approval-links.js";
import { postPrivately } from "./notify.js";
import { setCardLinksSwitch } from "./card-link-switch.ts";
import type { UiActionButton, UiCard } from "./ui-intent.ts";

// The JavaScript helpers as this module calls them (their parameters are inferred from defaults).
type CardLink = { action: string; label: string; url: string; token: string; expiresAt: number };
const approvalLinkBase = linkBase as unknown as (options: { capabilities?: unknown; requester?: string }) => string;
const mintCardLinks = buildCardLinks as unknown as (options: { baseUrl: string; platform: string; ref: string; requester: string; choices: { action: string; label: string }[]; now?: number; ttlMs?: number }) => CardLink[];
const linksMessage = approvalLinksMessage as unknown as (options: { toolName: string; links: CardLink[]; expiresAt: number; native: boolean }) => string;
const privately = postPrivately as unknown as (target: unknown, message: { conversationId: string; threadKey: string; userId: string; text: string }) => Promise<unknown>;

export type UiPlan = "inline" | "dialog" | "link" | "text";
type Capabilities = Readonly<Record<string, unknown>> | null | undefined;

// The card actions a link may take (their handlers: src/gateway/card-action-handlers.ts). The names
// are their owners' (platforms/question-forms.ts, platforms/harness-switch-choice.ts,
// platforms/queue-choice.ts QUEUE_LINK_ACTIONS); test/card-link-rung.test.ts holds them together.
export const CARD_LINK_ACTIONS: readonly string[] = Object.freeze(["questions.submit", "questions.cancel", "harness.switch", "harness.retry",
  "queue.merge", "queue.steer", "queue.cancel"]);

const actionButtons = (card: UiCard): UiActionButton[] => card.actions.filter((button): button is UiActionButton => button.kind === "action");

/** May this card's decision travel as links? Every action allows it, the card names its record, and no input is secret. */
export function cardAllowsLinks(card: UiCard): boolean {
  const actions = actionButtons(card);
  if (!card.ref || !actions.length) return false;
  if ((card.fields || []).some((field) => (field as { secret?: unknown }).secret === true)) return false;
  return actions.every((button) => CARD_LINK_ACTIONS.includes(button.action));
}

/** The rung this card is shown on, for a connection with these capabilities. */
export function planFor(capabilities: Capabilities, card: UiCard): UiPlan {
  const caps = capabilities || {};
  const actions = actionButtons(card);
  if (!actions.length) return caps.richCards && caps.richCards !== "none" ? "inline" : "text";
  if (caps.buttons === true) return caps.modals === true && actions.some((button) => button.opens === "dialog") ? "dialog" : "inline";
  return caps.cardLinks === true && cardAllowsLinks(card) ? "link" : "text";
}

/** Can this connection send card links right now (the connection has the rung, and the operator has not turned links off)? */
export function cardLinksAvailable(capabilities: Capabilities): boolean {
  return capabilities?.cardLinks === true && Boolean(approvalLinkBase({ capabilities }));
}

// The adapters' live capabilities read the operator's switch through the dependency-free
// ./card-link-switch.ts (a connection without clicks has a link base unless links are off).
setCardLinksSwitch(() => Boolean(approvalLinkBase({ capabilities: null })));

/** How long a card's links may live: the links' own lifetime, never past the record's expiry (0 = none known). */
export function cardLinkTtl(recordExpiresAt = 0, now = Date.now()): number {
  return recordExpiresAt > 0 ? Math.max(1, Math.min(APPROVAL_LINK_TTL_MS, recordExpiresAt - now)) : APPROVAL_LINK_TTL_MS;
}

// ── How a chat system's cards are reached from a link ───────────────────────────────────────

/** The card a link points at, read from its durable record when the link is opened. */
export interface CardLinkTarget {
  /** The namespaced conversation the record belongs to (platforms/ids.js). */
  conversationId: string;
  /** The shared message the card is in ("" when unknown). */
  messageId: string;
  threadKey: string;
  /** The one person the links of this card are minted for. */
  requesterId: string;
  /** When the record stops waiting (ms), when it expires on its own: a link never outlives it. */
  expiresAt?: number;
  /** What the page shows: the card as it stands now (a form's saved draft included). */
  card: UiCard;
}
export interface CardLinkRoute {
  actions: readonly string[];
  /** The record's card while it is still undecided, else null. A read: opening a link changes nothing. */
  open: (ref: string) => CardLinkTarget | null | Promise<CardLinkTarget | null>;
  /** The connector hooks the action's handler needs (as a click on this chat system hands them). */
  transport: (target: CardLinkTarget, ref: string) => CardActionTransport | Promise<CardActionTransport>;
  /** The shared card's new state once the decision is taken (best effort). */
  settle?: (target: CardLinkTarget, result: CardActionResult, ref: string) => unknown;
}

const routes = new WeakMap<object, CardLinkRoute[]>();

/** A chat system's connector declares how one feature's cards are reached from a link. */
export function addCardLinkRoute(connector: object, route: CardLinkRoute): void {
  const list = routes.get(connector) || [];
  if (route.actions.some((action) => !CARD_LINK_ACTIONS.includes(action))) throw new TypeError("A card link route names an action that allows no links.");
  routes.set(connector, [...list.filter((item) => !item.actions.some((action) => route.actions.includes(action))), route]);
}

/** The route of one action on this connector, or null. */
export function cardLinkRoute(connector: object | null | undefined, action: string): CardLinkRoute | null {
  if (!connector || !CARD_LINK_ACTIONS.includes(action)) return null;
  return (routes.get(connector) || []).find((route) => route.actions.includes(action)) || null;
}

type LinkConnector = { platform?: string; capabilities?: Capabilities };
/**
 * Mints one link per action for the person who may decide and sends them to that person privately.
 * `requester` is the person's gateway id (whom the links are minted for); `recipient` is the address
 * the chat system's direct message reaches them at, when that differs (default: the gateway id).
 * `expiresAt` is the record's own expiry, which no link outlives.
 * → how many links were delivered; 0 means none was (the caller shows nothing that depends on them).
 */
export async function sendCardLinks(connector: LinkConnector, { platform, conversationId, threadKey = "", ref, requester, recipient = "", expiresAt = 0, title, choices }: {
  platform: string; conversationId: string; threadKey?: string; ref: string; requester: string; recipient?: string; expiresAt?: number; title: string;
  choices: { action: string; label: string }[];
}): Promise<number> {
  if (!cardLinksAvailable(connector.capabilities) || !(recipient || requester)) return 0;
  // ONE clock reading for the lifetime and for the mint: read twice, a link outlives its record by
  // the milliseconds between the two.
  const now = Date.now();
  const links = mintCardLinks({ baseUrl: approvalLinkBase({ capabilities: connector.capabilities, requester }), platform, ref, requester,
    choices: choices.filter((choice) => CARD_LINK_ACTIONS.includes(choice.action)), now, ttlMs: cardLinkTtl(expiresAt, now) });
  if (!links.length) return 0;
  const text = linksMessage({ toolName: title, links, expiresAt: links[0].expiresAt, native: false });
  const sent = await privately(connector, { conversationId, threadKey, userId: recipient || requester, text }).catch(() => null);
  if (!sent) {
    // Links nobody received must not stay spendable.
    try { retireApprovalLinkTokens(ref); } catch { /* best effort */ }
    return 0;
  }
  return links.length;
}

// ── A dialog that outlives the process ──────────────────────────────────────────────────────

/** Where a dialog was opened from: what its submission answers for. */
export interface CardDialogOrigin {
  /** The conversation as the chat system's click envelope names it. */
  conversationId: string;
  /** The one person the dialog was opened for. */
  actorId: string;
  /** The card's message ("" where the chat system gives none) and its thread. */
  messageId: string;
  threadKey: string;
  /** The card was the clicker's alone (an ephemeral message). */
  ephemeral?: boolean;
}
/** How long a dialog may be answered once it opened (in memory or from its seal alike). */
export const CARD_DIALOG_TTL_MS = 60 * 60_000;
/** The keys a dialog's seal adds to its data, beside the card's record (`r`) and the button's own data. */
export const CARD_DIALOG_KEYS: readonly string[] = Object.freeze(["dc", "du", "dm", "dt", "de", "dx", "ds"]);
const DIALOG_SEAL = "cg-card-dialog/1";

const isDialogKey = (key: string) => CARD_DIALOG_KEYS.includes(key);
// The button's own data, in key order, as one sealed string: a changed, added or dropped answer (or
// a number where a string was) changes it.
const dialogData = (data: Record<string, unknown>): string =>
  JSON.stringify(Object.keys(data).filter((key) => key !== "r" && !isDialogKey(key)).sort().map((key) => [key, data[key]]));
// What the seal covers besides the action and the conversation (which the seal binds as its own).
const sealedFields = (ref: string, data: Record<string, unknown>, origin: CardDialogOrigin, expiresAt: string) => ({
  k: DIALOG_SEAL, r: ref, d: dialogData(data), du: origin.actorId, dm: origin.messageId, dt: origin.threadKey, de: origin.ephemeral ? "1" : "", dx: expiresAt,
});

/**
 * The data a dialog carries so its submission can be answered after a restart: its origin and the
 * seal over it, the action, the card's record (`ref`) and the button's own `data`. {} when it cannot
 * be sealed (the dialog then lives in memory only, as before).
 */
export function sealCardDialog(action: string, ref: string, data: Record<string, unknown> | undefined, origin: CardDialogOrigin,
  { now = Date.now(), ttlMs = CARD_DIALOG_TTL_MS }: { now?: number; ttlMs?: number } = {}): Record<string, string> {
  try {
    const expiresAt = String(now + ttlMs);
    const fields = sealedFields(ref, data || {}, origin, expiresAt);
    const { s } = sealCardAction(action, origin.conversationId, fields);
    return { dc: origin.conversationId, du: fields.du, dm: fields.dm, dt: fields.dt, de: fields.de, dx: expiresAt, ds: s };
  } catch { return {}; }
}

/**
 * The origin of a dialog read back from its own data, for the person who submitted it: null when the
 * data is missing, altered, sealed for another action, record or person, or expired.
 */
export function openCardDialog(action: string, ref: string, data: Record<string, unknown> | null | undefined, actorId: string,
  { now = Date.now() }: { now?: number } = {}): CardDialogOrigin | null {
  if (!data || typeof data !== "object" || typeof actorId !== "string" || !actorId) return null;
  const read = (key: string) => (Object.hasOwn(data, key) && typeof data[key] === "string" ? data[key] as string : null);
  const [conversationId, du, dm, dt, de, dx, ds] = CARD_DIALOG_KEYS.map(read);
  if (!conversationId || du !== actorId || dm === null || dt === null || (de !== "" && de !== "1") || !dx || !ds) return null;
  if (!/^\d{1,16}$/.test(dx) || Number(dx) < now) return null;
  const origin: CardDialogOrigin = { conversationId, actorId: du, messageId: dm, threadKey: dt, ephemeral: de === "1" };
  const fields = sealedFields(typeof ref === "string" ? ref : "", data, origin, dx);
  const verified = verifyCardAction(action, conversationId, { ...fields, s: ds }, { fields: Object.keys(fields) });
  return verified && !verified.legacy ? origin : null;
}

/** The dialog's data without its seal: what the action's handler is handed. */
export function withoutCardDialogSeal<T>(data: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(data).filter(([key]) => !isDialogKey(key)));
}
