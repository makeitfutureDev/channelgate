// Google Chat text triggers. A Chat app is told about a space message only when it is really
// @mentioned (picked from the mention list). People also type the app's name as plain text —
// "@atlas", "#atlas" — which Chat leaves as text and never delivers to the app. Workspace Events
// deliver EVERY new message of a subscribed space (`google.workspace.chat.message.v1.created`,
// the same per-space subscriptions that carry reactions and edits), so the transport can treat a
// whole-word trigger in the text as an address to the app. This module only parses and matches;
// the transport decides (src/platforms/googlechat/transport.js).
import { isMessageName, isUserName } from "./api.js";
import { EDIT_MAX_AGE_MS } from "./edits.js";
export { parseTextTriggers, defaultTextTriggers, matchTextTrigger, stripTextTriggers } from "../text-triggers.js";

export const MESSAGE_CREATED = "google.workspace.chat.message.v1.created";
export const MESSAGE_BATCH_CREATED = "google.workspace.chat.message.v1.batchCreated";
const FUTURE_SKEW_MS = 5 * 60_000;

export function isMessageCreatedEventType(type) {
  return type === MESSAGE_CREATED || type === MESSAGE_BATCH_CREATED;
}

// A Workspace Events message payload (`{ message }` or `{ messages: [...] }`), as opposed to a Chat
// interaction event delivered over Pub/Sub under the same ce-type (`{ chat: … }` for an add-on,
// `{ type: "MESSAGE", … }` for a standalone app). Only the former is a space subscription's.
export function isWorkspaceEventsPayload(envelope) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return false;
  if ("chat" in envelope || "type" in envelope || "commonEventObject" in envelope) return false;
  return Boolean(envelope.message && typeof envelope.message === "object") || Array.isArray(envelope.messages);
}

// Single `{ message }` and batch `{ messages: [{ message }] }` payloads, like edits.
export function parseMessageCreatedEvent(envelope, attributes = {}) {
  const type = String(attributes["ce-type"] || "");
  const time = String(attributes["ce-time"] || "");
  const items = type === MESSAGE_BATCH_CREATED
    ? (Array.isArray(envelope?.messages) ? envelope.messages.map(item => item?.message) : [])
    : type === MESSAGE_CREATED ? [envelope?.message] : [];
  const out = [];
  for (const message of items) {
    const name = String(message?.name || "");
    if (!isMessageName(name)) continue;
    const sender = message?.sender || {};
    out.push({
      message,
      messageName: name,
      space: name.split("/messages/")[0],
      senderName: isUserName(sender.name) ? String(sender.name) : "",
      senderType: String(sender.type || ""),
      senderDisplayName: String(sender.displayName || ""),
      createTime: String(message?.createTime || ""),
      eventTime: time || String(message?.createTime || ""),
    });
  }
  return out;
}

// A new message acts only while it is recent: Pub/Sub keeps undelivered events for days, and an
// outage must not start long-forgotten requests. Invalid or future times never act.
export function createdIsFresh(item, now = Date.now()) {
  const at = Date.parse(item?.createTime || item?.eventTime);
  return Number.isFinite(at) && at <= now + FUTURE_SKEW_MS && now - at <= EDIT_MAX_AGE_MS;
}

