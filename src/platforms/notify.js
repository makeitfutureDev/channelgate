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
// `blocks` is a SLACK-ONLY rich payload. It is accepted here (rather than at a raw client call)
// precisely so the connector can decide: a platform without Block Kit ignores it and the plain
// `text` still delivers, instead of the call failing or posting nothing.
// `card` is an Adaptive Card and `chatCard` a Google Chat Cards v2 card, each sent only where that
// format renders natively; `text` is still the message's fallback, and the whole notice on every
// other surface.
//
// `mentions` are native mention entities that already match `text` (a surface formatter's output);
// `ownPost` describes the post for surfaces that let a reply under the bot's own unattended post
// continue it without a mention (`ownPostReplies`, src/platforms/own-posts.ts): `{ kind,
// sessionKey, ownerId }`, or `false` for a post nobody replies under. Slack ignores both.
/** @param {any} target @param {{ conversationId?: string, threadKey?: string, text?: string, blocks?: any, card?: any, chatCard?: any, ephemeralTo?: string, clientMessageId?: string, mentions?: any, ownPost?: any, persona?: any }} [options] */
export async function postNotice(target, { conversationId, threadKey = "", text, blocks = null, card = null, chatCard = null, ephemeralTo = "", clientMessageId = "", mentions = null, ownPost = {}, persona = null } = {}) {
  const connector = asConnector(target);
  if (!connector) return null;
  // A hidden secret's egress placeholder is never shown on any surface (src/util/redact.js). A
  // turn's own output is already redacted; this backstop covers every unattended post. A rich
  // payload is copied only when it carries one, so callers otherwise keep their own object.
  if (typeof text === "string") text = redactSecretValues(text);
  const scrub = (payload) => (payload && /cgph_|sbp_c9f0c9f/.test(JSON.stringify(payload)) ? redactSecretFields(payload) : payload);
  blocks = scrub(blocks);
  card = scrub(card);
  chatCard = scrub(chatCard);
  if (persona?.fallbackText) persona = { ...persona, fallbackText: redactSecretValues(persona.fallbackText) };
  const richCards = connector.capabilities?.richCards;
  const native = richCards === "adaptive-cards" ? card : richCards === "cards-v2" ? chatCard : null;
  const remember = (posted) => {
    if (ownPost !== false && !ephemeralTo && connector.capabilities?.ownPostReplies === true) {
      rememberPostedOwn(connector.platform, posted, { kind: ownPost?.kind || "notice", sessionKey: ownPost?.sessionKey || "", ownerId: ownPost?.ownerId || "", root: !threadKey });
    }
    return posted;
  };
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
  if (blocks && connector.capabilities?.richCards === "block-kit") payload.blocks = blocks;
  if (Array.isArray(mentions) && mentions.length && connector.capabilities?.mentionSyntax !== "slack") payload.mentions = mentions;
  return remember(await connector.post(payload));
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
export async function postDirectMessage(target, { userId, text, blocks = null, clientMessageId = "" } = {}) {
  const connector = asConnector(target);
  if (!connector) return null;
  const conversationId = await connector.openDm(userId);
  if (!conversationId) return null;
  return postNotice(connector, { conversationId, text, blocks, clientMessageId, ownPost: false });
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
