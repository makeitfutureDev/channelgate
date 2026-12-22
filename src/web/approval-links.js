// Link-based approvals — the platform-neutral half of "someone has to say yes".
//
// Slack's Block Kit buttons are the nicest way to answer an approval card, and they stay exactly
// as they were. They are also the ONLY way, which is a problem the moment the conversation is on
// a surface whose interactive primitive we do not drive (Microsoft Teams and Google Chat today
// name the actions in text and have no click to give), and it is a problem for automation and QA,
// which cannot click anything at all. A signed URL works everywhere a message can carry a link.
//
// The shape of the thing:
//
//   token   = "2.<approvalId>.<kind a|t>.<action>.<scope>.<expiry base36>.<nonce>.<HMAC-SHA256/128 b64url>"
//   card    = "2.<b64url ref>.c.<b64url card action>.<platform>.<expiry base36>.<nonce>.<tag>"
//
// The card kind (`c`) is the card link rung (src/platforms/ui-plan.ts): a card whose buttons can
// never be clicked on its connection (Google Chat over Pub/Sub) is decided through one link per
// (action, record) instead. A card action and its record reference may hold dots, so both ride
// base64url; the platform names whose card it is. Same key, same nonce ledger, same expiry, same
// single use, and the same page: the POST hands the decision to the card action router
// (gateway/card-actions.ts), whose handler re-checks the person's authority.
//
// Version 2 (security audit batch 5) signs with the approval-link key DERIVED from the daemon's
// secret (src/util/purpose-keys.js) instead of the raw secret, which also signs run capabilities
// and authenticates loopback IPC. A version-1 link (at most 30 minutes old at the upgrade) no longer
// verifies and shows the ordinary "not valid" page; the card in the conversation still works.
//   link    = <publicUrl>/approve/<token>
//   GET     renders a confirmation page and changes NOTHING
//   POST    performs the decision, exactly once
//
// Three properties are load-bearing and each exists for a specific failure:
//
//  1. The HMAC covers the id, the action, the scope AND the expiry, so a recipient cannot promote
//     their own "deny" link into an "approve for this channel forever" one by editing the URL.
//     Verification is constant-time.
//  2. The nonce is recorded in `approval_link_tokens` at mint time and spent by one atomic UPDATE,
//     so a link works exactly once even though Slack, mail clients and corporate proxies happily
//     copy URLs around and retry them.
//  3. GET never acts. Slack unfurls links, Teams' link preview service fetches them, and scanning
//     proxies pre-open everything in an inbound message — a GET with a side effect would mean the
//     unfurler approves the request before the human sees it.
//
// This module is deliberately free of any chat/HTTP dependency: it mints, it verifies, it builds
// URLs. The Express surface is src/web/routes/approve.js; delivery is the caller's business
// (src/gateway/approvals.ts posts the links as an ephemeral to the requester).
import crypto from "node:crypto";

import { getApprovalLinks, getAiTestingUsers, getPublicUrl } from "../config/settings.js";
import { recordApprovalLinkToken } from "../gateway/approval-link-tokens.js";
import { KEY_PURPOSES, purposeKey } from "../util/purpose-keys.js";

// A link lives as long as the card it belongs to plus a little slack for a person who is reading
// their notifications. Volatile permission cards expire after 4 minutes on their own; durable
// background-shell rows never expire, but a bearer link that never expires is a credential nobody
// can revoke, so links get their own ceiling regardless.
export const APPROVAL_LINK_TTL_MS = 30 * 60 * 1000;

// What a link may do, per kind of card. `scope` only means something for a permission approval.
export const APPROVAL_LINK_KINDS = Object.freeze(["approval", "thread_choice"]);
export const APPROVAL_LINK_ACTIONS = Object.freeze(["approve", "deny", "steer", "queue", "merge", "cancel"]);
export const APPROVAL_LINK_SCOPES = Object.freeze(["", "once", "thread", "forever"]);
// The card link rung's kind. Its actions are the card action router's closed names and its scope
// field is the platform id, both checked here rather than against the two lists above.
export const CARD_LINK_KIND = "card";
const CARD_ACTION = /^[a-z][a-z0-9_.-]{0,79}$/;
const CARD_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CARD_PLATFORM = /^[a-z][a-z0-9]{0,31}$/;
const KIND_CODES = Object.freeze({ approval: "a", thread_choice: "t", [CARD_LINK_KIND]: "c" });
const KIND_OF_CODE = Object.freeze({ a: "approval", t: "thread_choice", c: CARD_LINK_KIND });

const SEP = ".";
const TOKEN_VERSION = "2";
// A 128-bit tag is the standard truncation for HMAC-SHA256 and keeps the URL short enough to read
// aloud. Truncation does not weaken the forgery bound that matters here.
const TAG_BYTES = 16;
const NONCE_BYTES = 9; // 12 base64url characters

const b64 = (buf) => Buffer.from(buf).toString("base64url");
// A card field back from base64url, or "" when it is not exactly what b64 would have written.
function unb64(text) {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(text)) return "";
  const decoded = Buffer.from(text, "base64url").toString("utf8");
  return b64(decoded) === text ? decoded : "";
}

function secretOf(explicit) {
  const secret = String(explicit || process.env.CG_APPROVAL_SECRET || "");
  if (!secret) throw new Error("no CG_APPROVAL_SECRET — approval links cannot be signed");
  return secret;
}

// The signed payload is the token minus its tag, so a verifier re-signs exactly the bytes it read
// rather than a re-serialization of them (a re-serialization is where a canonicalization bug and
// therefore a signature bypass would live).
function sign(payload, secret) {
  return b64(crypto.createHmac("sha256", purposeKey(secretOf(secret), KEY_PURPOSES.APPROVAL_LINK)).update(payload).digest().subarray(0, TAG_BYTES));
}

// Field values may not contain the separator; ids are UUIDs and actions/scopes come from the
// closed lists above, so this is an assertion about our own callers rather than input validation.
function field(value, name) {
  const text = String(value ?? "");
  if (text.includes(SEP)) throw new Error(`approval link ${name} may not contain "${SEP}"`);
  return text;
}

export function mintApprovalLinkToken({
  id,
  kind = "approval",
  action,
  scope = "",
  expiresAt,
  nonce = b64(crypto.randomBytes(NONCE_BYTES)),
  secret = "",
} = {}) {
  if (!id) throw new Error("approval link needs an approval id");
  const card = kind === CARD_LINK_KIND;
  if (card) {
    if (!CARD_REF.test(String(id))) throw new Error("card link needs the id of its record");
    if (!CARD_ACTION.test(String(action))) throw new Error(`unknown card link action: ${action}`);
    if (!CARD_PLATFORM.test(String(scope))) throw new Error(`card link needs its platform: ${scope}`);
  } else {
    if (!APPROVAL_LINK_KINDS.includes(kind)) throw new Error(`unknown approval link kind: ${kind}`);
    if (!APPROVAL_LINK_ACTIONS.includes(action)) throw new Error(`unknown approval link action: ${action}`);
    if (!APPROVAL_LINK_SCOPES.includes(scope)) throw new Error(`unknown approval link scope: ${scope}`);
  }
  const expiry = Number(expiresAt) || Date.now() + APPROVAL_LINK_TTL_MS;
  const payload = [
    TOKEN_VERSION,
    card ? b64(String(id)) : field(id, "id"),
    KIND_CODES[kind],
    card ? b64(String(action)) : action,
    scope,
    Math.floor(expiry).toString(36),
    field(nonce, "nonce"),
  ].join(SEP);
  return { token: `${payload}${SEP}${sign(payload, secret)}`, nonce, expiresAt: expiry, id: String(id), kind, action, scope };
}

// Verify signature + expiry and hand back the claims. Never touches the database: single-use is a
// separate, deliberately explicit step (inspect for a GET, consume for a POST), because the one
// thing this function must never do is have a side effect on a page load.
export function verifyApprovalLinkToken(token, { secret = "", now = Date.now() } = {}) {
  const raw = String(token ?? "");
  // Bound the work a stranger can make us do, and keep the character set to what we mint.
  if (!raw || raw.length > 400 || !/^[A-Za-z0-9._-]+$/.test(raw)) return { ok: false, reason: "malformed" };
  const cut = raw.lastIndexOf(SEP);
  if (cut <= 0) return { ok: false, reason: "malformed" };
  const payload = raw.slice(0, cut);
  const tag = raw.slice(cut + 1);
  const parts = payload.split(SEP);
  if (parts.length !== 7) return { ok: false, reason: "malformed" };
  const [version, idField, kindCode, actionField, scope, expiry36, nonce] = parts;
  if (version !== TOKEN_VERSION) return { ok: false, reason: "malformed" };

  let expected;
  try {
    expected = sign(payload, secret);
  } catch {
    return { ok: false, reason: "unsigned" };
  }
  // Constant-time, and over equal-length Buffers: a length check first would leak the tag length,
  // and timingSafeEqual throws on a mismatch.
  const a = Buffer.from(tag);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "bad-signature" };

  const kind = Object.hasOwn(KIND_OF_CODE, kindCode) ? KIND_OF_CODE[kindCode] : "";
  const card = kind === CARD_LINK_KIND;
  const id = card ? unb64(idField) : idField;
  const action = card ? unb64(actionField) : actionField;
  const valid = card
    ? CARD_REF.test(id) && CARD_ACTION.test(action) && CARD_PLATFORM.test(scope)
    : APPROVAL_LINK_ACTIONS.includes(action) && APPROVAL_LINK_SCOPES.includes(scope);
  if (!kind || !valid || !id || !nonce) return { ok: false, reason: "malformed" };
  const expiresAt = Number.parseInt(expiry36, 36);
  if (!Number.isFinite(expiresAt)) return { ok: false, reason: "malformed" };
  if (expiresAt <= now) return { ok: false, reason: "expired", claims: { id, kind, action, scope, nonce, expiresAt } };
  return { ok: true, claims: { id, kind, action, scope, nonce, expiresAt } };
}

// ── Where a link points ─────────────────────────────────────────────────────────
// `publicUrl` is the operator's externally reachable base URL. Without one there is nowhere for a
// person outside this machine to click, which is why `auto` will not put links in a Slack thread
// that already has working buttons. `always` falls back to the loopback address so an operator (or
// a test) on this host still gets a usable link.
export function localBaseUrl() {
  return `http://127.0.0.1:${process.env.PORT || 4747}`;
}

export function approvalLinkUrl(baseUrl, token) {
  let base;
  try {
    base = new URL(String(baseUrl || ""));
  } catch {
    return "";
  }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) return "";
  base.search = "";
  base.hash = "";
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/approve/${token}`;
  return base.toString();
}

// Should this conversation get links at all, and from which base URL? One function so the Slack
// path, the busy-thread path and the Settings copy can never disagree about what `auto` means.
//
//   off     — never.
//   auto    — a platform whose buttons we actually drive (Slack) gets links only as an ADDITION,
//             for selected Testing with AI users only, once `publicUrl` is set; a platform without working buttons gets them from
//             whatever base URL exists, because there they are the only way to decide.
//   always  — eligible recipients get links wherever a base can be built, loopback included.
// Neither mode bypasses the opt-in list for a surface with working native buttons.
export function approvalLinkBase({ mode = getApprovalLinks(), capabilities = null, publicUrl = getPublicUrl(), requester = "" } = {}) {
  if (mode === "off") return "";
  const nativeButtons = Boolean(capabilities?.buttons) && capabilities?.richCards === "block-kit";
  if (nativeButtons && !getAiTestingUsers().includes(requester)) return "";
  if (mode === "auto" && nativeButtons) return publicUrl || "";
  return publicUrl || localBaseUrl();
}

// ── The set of links one card offers ────────────────────────────────────────────
// `choices` is [{ action, scope, label }]. Each becomes a minted token, a recorded nonce and a
// URL. A choice whose URL cannot be built (no base) is dropped rather than rendered dead.
export function buildApprovalLinks({ baseUrl, id, kind = "approval", requester = "", choices = [], now = Date.now(), ttlMs = APPROVAL_LINK_TTL_MS, secret = "" } = {}) {
  if (!baseUrl || !id || !choices.length) return [];
  const expiresAt = now + Math.max(1, Number(ttlMs) || APPROVAL_LINK_TTL_MS);
  const links = [];
  for (const choice of choices) {
    let minted;
    try {
      minted = mintApprovalLinkToken({ id, kind, action: choice.action, scope: choice.scope || "", expiresAt, secret });
    } catch {
      continue; // an unsignable or malformed choice must not take the rest of the card with it
    }
    const url = approvalLinkUrl(baseUrl, minted.token);
    if (!url) continue;
    try {
      recordApprovalLinkToken({
        nonce: minted.nonce,
        approvalId: String(id),
        kind,
        action: choice.action,
        scope: choice.scope || "",
        requester: String(requester || ""),
        expiresAt,
      });
    } catch {
      continue; // no durable single-use guarantee → no link, rather than a replayable one
    }
    links.push({ action: choice.action, scope: choice.scope || "", label: choice.label || choice.action, url, expiresAt });
  }
  return links;
}

// A fresh token for the SAME choice a spent link carried, for the same person and expiring when the
// spent one would have: used when that choice was refused while its message is still waiting (a
// Steer kept queued behind another person's run), so the person can try again from the page without
// the spent link ever working twice. The bare token, not a URL: the page posts it to a relative
// action. "" when the link has (nearly) expired or cannot be signed or recorded — never a replayable one.
export function reissueApprovalLinkToken({ id, kind, action, scope = "", requester = "", expiresAt, now = Date.now(), secret = "" } = {}) {
  if (!id || !(Number(expiresAt) - now > 1_000)) return "";
  try {
    const minted = mintApprovalLinkToken({ id, kind, action, scope: scope || "", expiresAt: Number(expiresAt), secret });
    recordApprovalLinkToken({ nonce: minted.nonce, approvalId: String(id), kind, action, scope: scope || "", requester: String(requester || ""), expiresAt: Number(expiresAt) });
    return minted.token;
  } catch {
    return "";
  }
}

// The card link rung's links (src/platforms/ui-plan.ts): one per (action, record), minted for the
// ONE person who may take that decision and recorded in the same single-use ledger, under the
// record's own id so a decision retires its siblings. `choices` is [{ action, label }]. A choice
// whose link cannot be signed, built or recorded is dropped, never rendered replayable.
export function buildCardLinks({ baseUrl, platform, ref, requester = "", choices = [], now = Date.now(), ttlMs = APPROVAL_LINK_TTL_MS, secret = "" } = {}) {
  if (!baseUrl || !ref || !requester || !choices.length) return [];
  const expiresAt = now + Math.max(1, Number(ttlMs) || APPROVAL_LINK_TTL_MS);
  const links = [];
  for (const choice of choices) {
    let minted;
    try {
      minted = mintApprovalLinkToken({ id: ref, kind: CARD_LINK_KIND, action: choice.action, scope: platform, expiresAt, secret });
    } catch {
      continue;
    }
    const url = approvalLinkUrl(baseUrl, minted.token);
    if (!url) continue;
    try {
      recordApprovalLinkToken({ nonce: minted.nonce, approvalId: String(ref), kind: CARD_LINK_KIND, action: choice.action, scope: platform,
        requester: String(requester), expiresAt });
    } catch {
      continue;
    }
    links.push({ action: choice.action, scope: "", label: choice.label || choice.action, url, token: minted.token, expiresAt });
  }
  return links;
}

// The ephemeral body. Deliberately one line per choice with the raw URL visible: an approval link
// is a thing you decide to click, and a link whose destination is hidden behind display text is
// exactly the shape of a phishing message.
export function approvalLinksMessage({ toolName = "", links = [], expiresAt = 0, native = true, now = Date.now() } = {}) {
  if (!links.length) return "";
  const minutes = expiresAt ? Math.max(1, Math.round((expiresAt - now) / 60000)) : Math.round(APPROVAL_LINK_TTL_MS / 60000);
  const head = native
    ? `🔗 *${toolName || "Approval"}* — you can also decide this from a browser (the buttons in the thread still work):`
    : `🔗 *${toolName || "Approval"}* — decide this from a browser:`;
  const body = links.map((link) => `• *${link.label}* — ${link.url}`).join("\n");
  return `${head}\n${body}\n_Each link opens a confirmation page, works once, and expires in about ${minutes} minutes. Only you can see this message — don't forward these links._`;
}
