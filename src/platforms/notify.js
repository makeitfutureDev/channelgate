// The one place daemon-side automation posts a message.
//
// Nine gateway modules — scheduler, background jobs, follow-up digests, nudges, self-diagnosis,
// restart recovery, API runs, shutdown, transcription — post unattended notices into a
// conversation. Each used to build the Slack wire payload itself (`chat.postMessage({ thread_ts })`,
// ~22 call sites), which meant a second surface would have needed twenty-two edits and would have
// silently broken on the first one anybody missed. They call postNotice() instead, and the
// connector owns the wire format.
//
// The bridge is deliberate: these call sites currently receive a raw Slack `client` through their
// existing plumbing, so `asConnector` accepts either a connector or a Slack client and wraps the
// latter. That keeps this slice a pure refactor. When the turn pipeline is extracted, the plumbing
// carries a connector end to end and the wrapping branch goes away.
import { createSlackConnector, slackAdapter } from "./slack.js";
import { liveConnector } from "./live.js";
import { platformOfConversation } from "./ids.js";
import { rememberPostedOwn } from "./own-posts.ts";
import { uiNotice } from "./ui-intent.ts";
import { renderUiText } from "./ui-text.ts";
import { redactSecretFields, redactSecretValues } from "../util/redact.js";

const wrapped = new WeakMap();

export function asConnector(clientOrConnector) {
  if (!clientOrConnector) return null;
  // A connector identifies itself; anything else with a Slack chat API is a legacy WebClient.
  if (clientOrConnector.platform && typeof clientOrConnector.post === "function") return clientOrConnector;
  if (!clientOrConnector.chat?.postMessage) return null;
  let connector = wrapped.get(clientOrConnector);
  if (!connector) {
    connector = createSlackConnector(clientOrConnector, { capabilities: slackAdapter.capabilities });
    wrapped.set(clientOrConnector, connector);
  }
  return connector;
}

// Post one unattended notice. Returns the posted message ({ messageId, conversationId, threadKey }),
// which several callers need — the follow-up digest edits its own message later and self-diagnosis
// uses the posted id as the session key for the thread it just opened.
//
// `ui` is the notice's card in the neutral model (./ui-intent.ts uiCard): defined once, rendered by
// the connector's own `renderUi` (Block Kit, an Adaptive Card, a Cards v2 card), so no caller builds
// a chat system's format. `text` stays the message's own line (the notification, and on Teams and
// Google Chat the text beside the card); without one the card's fallback text is used. Where the
// connection can show no card (its renderer returns null or refuses the card), the card's text rung
// (./ui-text.ts) is posted instead, every link written out. A private notice (`ephemeralTo`) is
// never a shared card: only a renderer whose output rides an ordinary post (Slack's blocks) keeps it.
//
// `keepText` keeps `text` as what the card shows where a card would hide the message's text (Slack
// hides it once blocks ride the post): the line, in the chat system's own markup with its live
// mentions, stands for the card's title and body and the card adds its buttons. Teams and Google
// Chat show `text` beside the card anyway. Only for a line the gateway formatted for that chat system.
//
// `blocks`, `card` and `chatCard` are the native payloads of callers not yet on the card model:
// `blocks` is Slack's Block Kit, `card` an Adaptive Card and `chatCard` a Google Chat Cards v2 card,
// each sent only where that format renders natively; `text` is still the message's fallback, and the
// whole notice on every other surface. `ui` wins over all three.
//
// `mentions` are native mention entities that already match `text` (a surface formatter's output);
// `ownPost` describes the post for surfaces that let a reply under the bot's own unattended post
// continue it without a mention (`ownPostReplies`, src/platforms/own-posts.ts): `{ kind,
// sessionKey, ownerId }`, or `false` for a post nobody replies under. Slack ignores both.
//
// `menu` is the core's reply menu (src/gateway/reply-menu.ts, an automation's notice: deliver.ts
// automationMenu) for a connector that draws it under a post (`replyMenu`), or inside the card a
// `ui` notice renders to there; a shared post only, never a private notice. Everywhere else it is
// ignored.
/** @param {any} target @param {{ conversationId?: string, threadKey?: string, text?: string, ui?: any, keepText?: boolean, blocks?: any, card?: any, chatCard?: any, ephemeralTo?: string, clientMessageId?: string, mentions?: any, ownPost?: any, persona?: any, menu?: any }} [options] */
export async function postNotice(target, { conversationId, threadKey = "", text, ui = null, keepText = false, blocks = null, card = null, chatCard = null, ephemeralTo = "", clientMessageId = "", mentions = null, ownPost = {}, persona = null, menu = null } = {}) {
  const connector = asConnector(target);
  if (!connector) return null;
  // A hidden secret's egress placeholder is never shown on any surface (src/util/redact.js). A
  // turn's own output is already redacted; this backstop covers every unattended post. A rich
  // payload is copied only when it carries one, so callers otherwise keep their own object.
  if (typeof text === "string") text = redactSecretValues(text);
  ui = scrub(ui);
  blocks = scrub(blocks);
  card = scrub(card);
  chatCard = scrub(chatCard);
  if (persona?.fallbackText) persona = { ...persona, fallbackText: redactSecretValues(persona.fallbackText) };
  const richCards = connector.capabilities?.richCards;
  let native = richCards === "adaptive-cards" ? card : richCards === "cards-v2" ? chatCard : null;
  const remember = (posted) => {
    if (ownPost !== false && !ephemeralTo && connector.capabilities?.ownPostReplies === true) {
      rememberPostedOwn(connector.platform, posted, { kind: ownPost?.kind || "notice", sessionKey: ownPost?.sessionKey || "", ownerId: ownPost?.ownerId || "", root: !threadKey });
    }
    return posted;
  };
  let uiBlocks = null;
  if (ui) {
    native = null;
    blocks = null;
    const shown = await renderNoticeUi(connector, ui, mentions, keepText && typeof text === "string" ? text : "");
    if (shown?.card && !ephemeralTo && typeof connector.postCard === "function") {
      // An automation's menu rides its card where the connector draws the core's menu (its
      // ⏰ Automation first in the card's own buttons: msteams/googlechat postCard).
      const cardMenu = menu?.conversationId && connector.replyMenu === true ? { menu } : {};
      return remember(await connector.postCard({ conversationId, threadKey, card: shown.card, text: text ?? redactSecretValues(ui.text), ...cardMenu }));
    }
    if (shown?.blocks) uiBlocks = shown.blocks;
    // No card here: the whole card as words, mentions in the chat system's own form. A connector
    // with no renderer at all (a disconnected surface's stand-in) keeps the caller's own line.
    else if (shown !== undefined || text === undefined) text = redactSecretValues(renderUiText(ui, { mention: mentionOf(mentions) }));
    if (text === undefined) text = redactSecretValues(ui.text);
  }
  if (native && !ephemeralTo && typeof connector.postCard === "function") {
    return remember(await connector.postCard({ conversationId, threadKey, card: native, text }));
  }
  // A request posted FOR a person: under their name and picture where the surface can
  // (`personaPosts`), otherwise the plain line that names them.
  const shownAs = persona?.username && !ephemeralTo && connector.capabilities?.personaPosts === true ? persona : null;
  if (persona && !shownAs) text = persona.fallbackText || text;
  const payload = { conversationId, threadKey, text, ephemeralTo };
  if (shownAs) payload.persona = shownAs;
  if (clientMessageId) payload.clientMessageId = clientMessageId;
  if (uiBlocks) payload.blocks = uiBlocks;
  else if (blocks && connector.capabilities?.richCards === "block-kit") payload.blocks = blocks;
  if (Array.isArray(mentions) && mentions.length && connector.capabilities?.mentionSyntax !== "inline-id") payload.mentions = mentions;
  if (menu?.conversationId && !ephemeralTo && !uiBlocks && connector.replyMenu === true) payload.menu = menu;
  return remember(await connector.post(payload));
}

// A payload carrying an egress placeholder (or the redactor's own probe) is copied redacted.
function scrub(payload) {
  return payload && /cgph_|sbp_c9f0c9f/.test(JSON.stringify(payload)) ? redactSecretFields(payload) : payload;
}

// The display name of each person the notice's mention entities name (a Teams mention needs one).
function personNames(mentions) {
  const names = new Map();
  for (const item of Array.isArray(mentions) ? mentions : []) {
    if (item?.mentioned?.id && item.mentioned.name) names.set(String(item.mentioned.id), String(item.mentioned.name));
  }
  return (userId) => names.get(String(userId)) || "";
}

// A person in the text rung: the tag of their mention entity (which rides the post), or nothing (the
// rung then writes "someone"), never a raw id.
function mentionOf(mentions) {
  return (userId) => {
    const entity = (Array.isArray(mentions) ? mentions : []).find((item) => String(item?.mentioned?.id || "") === String(userId));
    return entity?.text ? String(entity.text) : "";
  };
}

// The connector's native rendering of a card: `{ card }` (posted through postCard) or `{ blocks }`
// (riding an ordinary post), scrubbed like every rich payload; null where no card can be shown here
// (nothing left for this connection, or a card the chat system would refuse); undefined when the
// connector has no renderer.
async function renderNoticeUi(connector, ui, mentions, lead = "") {
  if (typeof connector.renderUi !== "function") return undefined;
  let shown;
  try { shown = await connector.renderUi(ui, { personName: personNames(mentions), ...(lead ? { lead } : {}) }); } catch { return null; }
  if (!shown || (!shown.card && !shown.blocks)) return null;
  return shown.card ? { card: scrub(shown.card) } : { blocks: scrub(shown.blocks) };
}

// Repaint a notice this gateway posted with a new card state: a card (./ui-intent.ts uiCard) or a
// settled notice ({ title, text }). Through the connector's `updateUi`, redacted like a post. Returns
// false where the connector cannot repaint a card.
export async function updateNoticeUi(target, { conversationId, messageId, ui, text } = {}) {
  const connector = typeof target?.updateUi === "function" ? target : asConnector(target);
  if (!connector || typeof connector.updateUi !== "function" || !ui) return false;
  const state = scrub(Array.isArray(ui.body) ? ui : uiNotice(ui.title, ui.text));
  await connector.updateUi({ conversationId, messageId, ui: state, text: redactSecretValues(typeof text === "string" ? text : state.text) });
  return true;
}

// Post something that must reach ONE person and nobody else — an approval link is a bearer
// credential minted for the requester, so the shared thread is the one place it may never appear.
//
// Where the platform has an ephemeral primitive (Slack) that is the delivery: it lands in the same
// thread the card is in, so the context is right there. Where it does not (Teams and Google Chat
// both declare `ephemeral: false`), the private equivalent is a 1:1 message. The ephemeral attempt
// is `ephemeralOnly`, which suppresses the connector's ordinary "fall back to a public post"
// behaviour — a failure here falls back to the DM, never to the channel.
export async function postPrivately(target, { conversationId, threadKey = "", userId, text, blocks = null } = {}) {
  const connector = asConnector(target);
  if (!connector || !userId || !text) return null;
  if (connector.capabilities?.ephemeral) {
    const payload = { conversationId, threadKey, text, ephemeralTo: userId, ephemeralOnly: true };
    if (blocks && connector.capabilities?.richCards === "block-kit") payload.blocks = blocks;
    const sent = await connector.post(payload).catch(() => null);
    if (sent?.ephemeral) return sent;
  }
  return postDirectMessage(connector, { userId, text, blocks }).catch(() => null);
}

// Open (or find) the 1:1 conversation with a user and post into it. The scheduler's acknowledgement
// DMs and the follow-up digest both need this, and "open a DM" is a different API on every surface.
// A 1:1 needs no mention, so its posts are never remembered as own-post reply targets.
/** @param {any} target @param {{ userId?: string, text?: string, ui?: any, blocks?: any, clientMessageId?: string }} [options] */
export async function postDirectMessage(target, { userId, text, ui = null, blocks = null, clientMessageId = "" } = {}) {
  const connector = asConnector(target);
  if (!connector) return null;
  const conversationId = await connector.openDm(userId);
  if (!conversationId) return null;
  return postNotice(connector, { conversationId, text, ui, blocks, clientMessageId, ownPost: false });
}

// What a post into `conversationId` goes through, given the client the caller already holds: that
// client when it belongs to the conversation's chat system, otherwise that system's live
// connector when it is ready. Null when the destination is not connected. The ONE readiness rule
// for unattended posts — `automationTarget` and the self-diagnosis both resolve through it.
export function deliveryTargetFor(client, conversationId) {
  const platform = platformOfConversation(conversationId);
  if (asConnector(client)?.platform === platform) return client;
  const live = liveConnector(platform);
  if (live && live.ready?.() !== false) return live;
  return null;
}

// Resolve readiness for the destination surface. An unrelated Slack outage must never hold a
// Chat/Teams result, and a Slack client must never receive a namespaced foreign conversation id.
export function automationTarget(slackManager, conversationId) {
  // Keep native Slack delivery (menus, images, trusted prefixes and permalink APIs) on its
  // WebClient path even when Slack also registers a live connector for directory reads.
  const client = slackManager?.snapshot?.().connected ? slackManager.getClient?.() : null;
  return deliveryTargetFor(client, conversationId);
}
