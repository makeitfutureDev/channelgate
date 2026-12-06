// One sealing key for every card button that must carry facts of its own (a session, a requester, a
// file) and keep working on old messages and across restarts, where no server-side record holds
// them. The seal is an HMAC-SHA256 under one per-deployment key kept in the database (`_meta`
// card_action_key), over the action, the conversation the button was posted in and the sealed
// fields. The conversation is NOT carried in the button: it is bound by the seal and supplied at
// verification from the chat system's verified envelope, so a button lifted into another
// conversation verifies nowhere.
//
// Before this key, the Teams and Google Chat reply menus sealed their buttons with a key each
// (msteams/reply-menu.js, googlechat/reply-menu.js), over `[kind, conversation, session, requester,
// path]` with the native conversation id inside the button. `verifyCardAction` still accepts those
// seals, for `menu.<kind>` actions only and only when the button's conversation is the envelope's
// own native one, so buttons on replies posted before the move keep working. A legacy key is only
// ever read here, never created: a deployment without one has no such buttons.
//
// A seal proves only that this gateway made the button for this conversation. It grants nothing:
// whoever handles the click still re-reads the person's live authority.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { metaGet, metaSetDefault } from "../db/index.js";

export const CARD_ACTION_KEY = "card_action_key";
export const LEGACY_MENU_KEYS: readonly string[] = Object.freeze(["teams_reply_menu_key", "googlechat_reply_menu_key"]);
// The same closed pattern the router and the card model accept for an action name.
const ACTION_NAME = /^[a-z][a-z0-9_.-]{0,79}$/;
// A sealed field's name: short, and never the seal's own `s`.
const FIELD_NAME = /^(?!s$)[a-z][A-Za-z0-9]{0,15}$/;
const MAX_FIELD = 2000;
const VERSION = "cg-card-action/1";

export type SealedFields = Record<string, string>;
export interface VerifiedCardAction {
  fields: SealedFields;
  // True for a button sealed under a retired reply-menu key: its fields are k, c, t, u and p.
  legacy: boolean;
}

function currentKey(): Buffer {
  // INSERT OR IGNORE then read back: two processes racing on first use agree on one key.
  if (!metaGet(CARD_ACTION_KEY)) metaSetDefault(CARD_ACTION_KEY, randomBytes(32).toString("base64"));
  return Buffer.from(String(metaGet(CARD_ACTION_KEY)), "base64");
}

const mac = (key: Buffer, payload: string) => createHmac("sha256", key).update(payload).digest();
// Fields in name order, so the order a caller lists them in never changes the seal.
const payload = (action: string, conversationId: string, fields: SealedFields) =>
  JSON.stringify([VERSION, action, conversationId, Object.keys(fields).sort().map((name) => [name, fields[name]])]);

function sameMac(expected: Buffer, supplied: unknown): boolean {
  if (typeof supplied !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(supplied)) return false;
  const given = Buffer.from(supplied, "base64url");
  // Only the canonical spelling: the last of 43 characters carries two spare bits that decoding
  // ignores, so without this four different strings would verify as the same seal.
  if (given.toString("base64url") !== supplied) return false;
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function checkFields(fields: Record<string, unknown>): SealedFields {
  const out: SealedFields = {};
  for (const [name, value] of Object.entries(fields || {})) {
    if (!FIELD_NAME.test(name)) throw new TypeError(`A sealed card field needs a short name (${name}).`);
    if (typeof value !== "string" || value.length > MAX_FIELD) throw new TypeError(`Sealed card field ${name} must be a short string.`);
    out[name] = value;
  }
  return out;
}

// → the button's data: the fields as given plus `s`, the seal. The conversation is the one the
// button is posted in, as the chat system's verified envelope will name it on a click.
export function sealCardAction(action: string, conversationId: string, fields: Record<string, unknown> = {}): SealedFields & { s: string } {
  if (!ACTION_NAME.test(String(action || ""))) throw new TypeError("A sealed card action needs a closed action name.");
  if (typeof conversationId !== "string" || !conversationId) throw new TypeError("A sealed card action needs its conversation.");
  const checked = checkFields(fields);
  return { ...checked, s: mac(currentKey(), payload(action, conversationId, checked)).toString("base64url") };
}

// A retired reply-menu seal: `menu.<kind>`, its native conversation `c` equal to the envelope's,
// HMAC over [k, c, t, u, p] under either retired key that exists.
function verifyLegacy(action: string, data: Record<string, unknown>, nativeConversationId: string): VerifiedCardAction | null {
  const kind = action.startsWith("menu.") ? action.slice(5) : "";
  if (!kind || !nativeConversationId || data.k !== kind || data.c !== nativeConversationId) return null;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const fields = { k: kind, c: nativeConversationId, t: text(data.t), u: text(data.u), p: text(data.p) };
  const sealed = JSON.stringify([fields.k, fields.c, fields.t, fields.u, fields.p]);
  let ok = false;
  for (const name of LEGACY_MENU_KEYS) {
    const stored = metaGet(name);
    // Every existing key is tried, so the time taken does not say which one matched.
    if (typeof stored === "string" && stored && sameMac(mac(Buffer.from(stored, "base64"), sealed), data.s)) ok = true;
  }
  return ok ? { fields, legacy: true } : null;
}

// → the sealed fields, or null for anything this gateway did not seal for this action and this
// conversation. `fields` names the fields the action seals (any other key in `data` is ignored and
// not returned); `nativeConversationId` is the envelope's native conversation id, needed only to
// accept a retired reply-menu seal.
export function verifyCardAction(action: string, conversationId: string, data: Record<string, unknown> | null | undefined,
  { fields = [], nativeConversationId = "" }: { fields?: readonly string[]; nativeConversationId?: string } = {}): VerifiedCardAction | null {
  if (!ACTION_NAME.test(String(action || "")) || typeof conversationId !== "string" || !conversationId || !data || typeof data !== "object") return null;
  const sealed: SealedFields = {};
  let complete = true;
  for (const name of fields) {
    const value = (data as Record<string, unknown>)[name];
    if (!FIELD_NAME.test(name) || !Object.hasOwn(data, name) || typeof value !== "string" || value.length > MAX_FIELD) { complete = false; break; }
    sealed[name] = value;
  }
  if (complete && sameMac(mac(currentKey(), payload(action, conversationId, sealed)), (data as Record<string, unknown>).s)) return { fields: sealed, legacy: false };
  return verifyLegacy(action, data as Record<string, unknown>, nativeConversationId);
}
