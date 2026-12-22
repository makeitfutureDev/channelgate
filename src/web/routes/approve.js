// The public surface of link-based approvals: two routes, no admin session, no cookie.
//
//   GET  /approve/<token>   → a confirmation page. Reads. Decides nothing.
//   POST /approve/<token>   → the decision, exactly once, through the SAME appliers the Slack
//                             buttons and the admin API use.
//
// The GET/POST split is not ceremony. Slack unfurls links in messages, Teams' preview service
// fetches them, mail and corporate proxies pre-open everything inbound, and browsers prefetch. A
// GET that decided anything would mean the unfurler approving the request before a human ever saw
// it. So the page is the only thing a fetch can obtain, and the decision needs a deliberate form
// submission carrying the same token.
//
// Authority: the token is a bearer credential minted FOR one person (the requester) and delivered
// privately, so possession is the first factor — but never the only one. Every POST re-runs the
// approval's own authorization (`canResolveApproval`) against the requester the link was minted
// for, so a link cannot outlive the person's access, and a tier the requester could not satisfy by
// clicking (an admin-tier control-plane sign-off, "approve forever") is refused here too. Minting
// already withholds those links; this is the check that makes the refusal true rather than
// cosmetic.
//
// The same two routes serve the card link rung (token kind `card`, src/platforms/ui-plan.ts): GET
// draws the card its record holds now (../card-link-page.ts) and decides nothing; POST spends the
// link, then hands the decision to the card action router (gateway/card-actions.ts) as the person
// the link was minted for, in the conversation the card's own record names — so the action's
// handler re-checks that person's authority exactly as it does for a click. Only a card link's
// POST reads a body (the card's inputs, read against the stored form by the handler).
import { randomBytes } from "node:crypto";
import express, { Router } from "express";

import { applyApprovalDecision, canResolveApproval, lookupApproval } from "../../gateway/approvals.ts";
import { applyThreadChoice, busyThreadChoices, BUSY_THREAD_CHOICE_KIND, BUSY_THREAD_CHOICES, isQueuedMessageChoice, threadChoiceKeptWaiting } from "../../platforms/queue-choice.ts";
import { consumeApprovalLinkToken, inspectApprovalLinkToken, retireApprovalLinkTokens } from "../../gateway/approval-link-tokens.js";
import { approvalLinkBase, buildCardLinks, CARD_LINK_KIND, reissueApprovalLinkToken, verifyApprovalLinkToken } from "../approval-links.js";
import { routeCardAction } from "../../gateway/card-actions.ts";
import { liveConnector } from "../../platforms/live.js";
import { platformOfConversation } from "../../platforms/ids.js";
import { cardAllowsLinks, cardLinkRoute, cardLinkTtl } from "../../platforms/ui-plan.ts";
import { CARD_LINK_STYLE, cardLinkDoneBody, cardLinkPageBody } from "../card-link-page.ts";
import { clientKey, createLoginLimiter } from "../security.js";
import { getChannelEntry, getUsers } from "../../config/store.js";
import { logEvent } from "../../util/logger.js";

// The principal a link decision is recorded as. `actorId` is what the waiting agent receives as
// `decided_by`, and it is deliberately the WORD "link" rather than the requester's user id: the
// decision came through a bearer URL, and an agent (or an auditor) reading `decided_by` should see
// the channel it arrived by, not a claim that someone clicked in the chat client. The requester's
// identity rides the actor LABEL (which is what the card shows) and the audit event.
export const APPROVAL_LINK_PRINCIPAL = "link";

// Failed token lookups are the one thing a stranger can drive here, so they get the same per-IP
// exponential backoff as a failed admin login. A CORRECT token never records a failure, so a
// person retrying their own link is never slowed down. "Per-IP" is per REAL client: these URLs are
// opened from the internet through a loopback tunnel, and keying on the socket would let six bad
// tokens from anywhere lock out every legitimate link — once the operator has declared the proxy
// whose header names the client (see clientKey in ../security.js and the `trustProxy` setting).
const DEFAULT_LIMITER = { freeAttempts: 5, baseDelayMs: 1_000, maxDelayMs: 60_000 };

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));

// Cache-control + noindex on every response: these URLs are single-use credentials, and a cached
// or indexed one is a credential in a place nobody is watching. The CSP is the tightest one a page
// can have — no scripts at all, one nonce'd stylesheet, and `form-action 'self'` so nothing can
// re-target the Confirm button at another origin.
function pageHeaders(res, nonce) {
  res.set({
    "Cache-Control": "no-store, max-age=0",
    Pragma: "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  });
}

const STYLE = `body{margin:0;background:#f7f6f3;color:#252421;font:15px/1.55 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:grid;place-items:center;min-height:100vh}
.card{max-width:640px;margin:24px;padding:28px 30px;background:#fff;border:1px solid #ddd8cf;border-radius:16px;box-shadow:0 12px 40px #0001}
h1{margin:0 0 4px;font-size:21px}.sub{margin:0 0 18px;color:#75716a;font-size:13px}
dl{margin:0 0 18px;display:grid;grid-template-columns:auto 1fr;gap:6px 14px;font-size:13px}
dt{color:#75716a}dd{margin:0;word-break:break-word}
pre{margin:0 0 18px;padding:12px 14px;background:#f3f1ec;border:1px solid #e3ded5;border-radius:10px;overflow:auto;max-height:320px;white-space:pre-wrap;word-break:break-word;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.act{margin:0 0 18px;padding:12px 14px;border-radius:10px;background:#fdf6ee;border:1px solid #f0dfc8;font-weight:600}
.act.deny{background:#fdf1f1;border-color:#f0cccc}
button{appearance:none;border:0;border-radius:10px;padding:11px 20px;font-size:15px;font-weight:650;cursor:pointer;background:#087a5b;color:#fff}
button.deny{background:#b33030}
.note{margin:14px 0 0;color:#75716a;font-size:12px}
.ok{color:#087a5b;font-weight:650}.bad{color:#b33030;font-weight:650}`;

function page(res, status, title, bodyHtml, extraStyle = "") {
  const nonce = randomBytes(16).toString("base64url");
  pageHeaders(res, nonce);
  return res.status(status).type("html").send(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">` +
      `<title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}${extraStyle ? `\n${extraStyle}` : ""}</style></head><body><main class="card">${bodyHtml}</main></body></html>`,
  );
}

// Every dead end reads the same and says nothing about any other request: an unknown token, a
// token for someone else's approval and a token that was already spent must not be tellable apart
// by someone fishing. The only distinction kept is used/expired vs unknown, because that is the
// difference between "you already answered this" and "this was never a link".
function deadEnd(res, reason) {
  if (reason === "forbidden") {
    // The holder of this link IS the person it was minted for, so telling them their authority
    // changed leaks nothing they did not already know and is the only message they can act on.
    return page(res, 403, "Approval link", '<h1>Not yours to decide</h1><p class="sub">This link can no longer be honoured: deciding this request now needs authority you do not have in that conversation. Someone who does can still answer the card there.</p>');
  }
  const known = reason === "used" || reason === "expired" || reason === "resolved";
  const message =
    reason === "used"
      ? // A spent link and a RETIRED one read the same in the ledger (approval-link-tokens.js sets
        // the same column when a request is decided elsewhere or its queued message starts), so
        // the sentence must be true of both: a person whose never-pressed Cancel link went stale
        // because the message started was told "already used" and nothing else.
        "This approval link no longer works: it was already used, or its request has since been decided, started or cancelled another way. Each link works exactly once."
      : reason === "expired"
        ? "This approval link has expired. Ask the agent again, or answer the card in the conversation."
        : reason === "resolved"
          ? "This request was already decided — in the conversation, from the admin UI, or by another link."
          : "This approval link is not valid. It may have expired, been used, or been copied incompletely.";
  return page(res, known ? 410 : 404, "Approval link", `<h1>Nothing to decide</h1><p class="sub">${escapeHtml(message)}</p>`);
}

const clip = (value, max = 1_600) => {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}\n… (+${text.length - max} more characters not shown)` : text;
};

const ACTION_LABEL = {
  approve: { once: "Approve once", thread: "Approve for this thread", forever: "Approve forever (this channel)" },
  deny: { "": "Deny" },
  merge: { "": "Merge this message into the previous queued request" },
  steer: { "": "Steer the conversation with this message" },
  queue: { "": "Add this message to the queue" },
  cancel: { "": "Cancel this message" },
};

export function approvalLinkActionLabel(action, scope = "") {
  return ACTION_LABEL[action]?.[scope || ""] || ACTION_LABEL[action]?.[""] || ACTION_LABEL[action]?.once || action;
}

// The conversation's slug for a card that does not carry one. An approval entry is minted with
// its slug (requestApproval is given both), but a busy-thread record is built from a raw Slack
// event and knows only the channel id — so the page would name the conversation "C0123456789" and
// the audit row would carry no slug at all, which is the one field every other approval event is
// queryable by. The channels index is the same place the admin approvals list reads.
async function slugForChannel(channelId) {
  if (!channelId) return "";
  const entry = await getChannelEntry(channelId).catch(() => null);
  return entry?.slug || "";
}

// ── One resolution of "what does this token point at, and may it still act?" ────
// Shared by GET and POST so the page can never describe a request the POST would refuse. Returns
// either a refusal reason or everything both halves need — `slug` included, so the confirmation
// page and the audit row name the conversation the same way on both kinds of card.
async function resolveToken(claims) {
  if (claims.kind === "thread_choice") {
    // A record from before queued cards never decides anything: it reads as already decided.
    const record = busyThreadChoices.list().find((row) => row.id === claims.id);
    if (!record || !isQueuedMessageChoice(record)) return { ok: false, reason: "resolved" };
    if (!BUSY_THREAD_CHOICES.includes(claims.action)) return { ok: false, reason: "invalid" };
    const channelId = record.channelId || record.event?.channel || "";
    return {
      ok: true,
      kind: "thread_choice",
      record,
      slug: record.slug || (await slugForChannel(channelId)),
      requesterId: record.authorId || record.event?.user || "",
    };
  }
  const { entry, durable, resolved } = lookupApproval(claims.id);
  if (!entry) return { ok: false, reason: resolved ? "resolved" : "invalid" };
  const requesterId = entry.authorId || "";
  const authority = await canResolveApproval(entry, requesterId);
  if (!authority.allowed) return { ok: false, reason: "forbidden" };
  // Approving is tiered; denying never is. "Forever" changes the channel's posture and stays an
  // admin's call, exactly as it is on the buttons.
  if (claims.action === "approve") {
    if (!authority.meetsTier) return { ok: false, reason: "forbidden" };
    if (claims.scope === "forever" && !authority.clickerIsAdmin) return { ok: false, reason: "forbidden" };
    if (durable && claims.scope && claims.scope !== "once") return { ok: false, reason: "invalid" };
  } else if (claims.action !== "deny") {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, kind: "approval", entry, durable, slug: entry.slug || "", requesterId };
}

// ── The card link rung: what a `card` token points at, and may it still act? ─────
// The token names the platform, the card action and the record; the live connection of that
// platform says how the record is opened (ui-plan.ts addCardLinkRoute). A refusal here never
// spends the link. The ledger row must be the one minted for exactly this token, and the record's
// own person must be the one the link was minted for.

async function resolveCardToken(claims) {
  const row = claims.ledger;
  if (!row || row.kind !== CARD_LINK_KIND || row.approvalId !== claims.id || row.action !== claims.action || row.scope !== claims.scope) {
    return { ok: false, reason: "invalid" };
  }
  const connector = liveConnector(claims.scope);
  if (!connector) return { ok: false, reason: "offline" };
  const route = cardLinkRoute(connector, claims.action);
  if (!route) return { ok: false, reason: "invalid" };
  const target = await route.open(claims.id);
  if (!target) return { ok: false, reason: "resolved" };
  if (platformOfConversation(target.conversationId) !== claims.scope) return { ok: false, reason: "invalid" };
  if (!row.requester || row.requester !== target.requesterId) return { ok: false, reason: "forbidden" };
  const button = target.card.actions.find((item) => item.kind === "action" && item.action === claims.action);
  // A card that may not travel as links (a secret input, an action without a link) is never served.
  if (!button || !cardAllowsLinks(target.card)) return { ok: false, reason: "invalid" };
  const entry = await getChannelEntry(target.conversationId).catch(() => null);
  return { ok: true, connector, route, target, button, slug: entry?.slug || "", requesterId: target.requesterId };
}

// A form's fields from the POST body: only the inputs the card declares, in a prototype-free copy.
function cardValues(body, fields = []) {
  const out = Object.create(null);
  if (!body || typeof body !== "object") return out;
  for (const field of fields) if (Object.hasOwn(body, field.id)) out[field.id] = body[field.id];
  return out;
}

export function createApprovalLinkRouter({
  slack,
  limiter = createLoginLimiter(DEFAULT_LIMITER),
  now = () => Date.now(),
} = {}) {
  const router = Router();
  // No body parser for an approval or a busy-thread link: their POST carries everything it needs in
  // the URL and their form has no fields, so a body is never read. Only a card link's POST reads one:
  // the card's inputs, bounded here and read against the stored form by the action's handler — and
  // only once the token has passed the limiter, its signature, the ledger and the record's checks,
  // so a stranger's request is refused before a byte of its body is parsed.
  const cardBody = express.urlencoded({ extended: false, limit: "256kb", parameterLimit: 400 });
  // → null once read, else the parser's error (a too-large body, a bad encoding).
  const readCardBody = (req, res) => new Promise((resolve) => { cardBody(req, res, (error) => resolve(error || null)); });
  // The address the backoff counts against: the forwarded client when the request came through
  // the loopback proxy hop, the socket otherwise. Never `req.ip` alone — behind cloudflared that
  // is 127.0.0.1 for every caller on earth.
  const clientIp = (req) => clientKey(req);

  // Verify signature + expiry and check the single-use ledger WITHOUT spending it. Both verbs
  // start here; only POST goes on to spend, and only after every refusal has been ruled out — a
  // link that could not be honoured must still be there when the reason is fixed. A bad token is
  // the only thing that counts against the limiter; a well-signed token that is merely spent is
  // the same person clicking twice, not an attack.
  const openToken = (req, res) => {
    const ip = clientIp(req);
    const wait = limiter.retryAfterMs(ip, now());
    if (wait > 0) {
      res.set("Retry-After", String(Math.ceil(wait / 1000)));
      page(res, 429, "Approval link", '<h1>Too many attempts</h1><p class="sub">Too many invalid approval links from this address. Wait a moment and try your link again.</p>');
      return null;
    }
    const verified = verifyApprovalLinkToken(req.params.token, { now: now() });
    if (!verified.ok) {
      limiter.recordFailure(ip, now());
      deadEnd(res, verified.reason === "expired" ? "expired" : "invalid");
      return null;
    }
    const ledger = inspectApprovalLinkToken(verified.claims.nonce, now());
    if (!ledger.ok) {
      deadEnd(res, ledger.reason === "unknown" ? "invalid" : ledger.reason);
      return null;
    }
    limiter.recordSuccess(ip);
    return verified.claims.kind === CARD_LINK_KIND ? { ...verified.claims, ledger: ledger.row } : verified.claims;
  };

  // Spend the nonce. This is the point of no return, and it is one atomic UPDATE: two simultaneous
  // Confirms carrying the same token both pass every check above, and exactly one of them gets
  // past here.
  const spendToken = (res, claims) => {
    const spent = consumeApprovalLinkToken(claims.nonce, now());
    if (!spent.ok) {
      deadEnd(res, spent.reason === "unknown" ? "invalid" : spent.reason);
      return false;
    }
    return true;
  };

  // ── A waiting message's choice that was NOT taken ──────────────────────────────
  // Two cases, told apart by the shared answer (src/platforms/queue-choice.ts), never by a chat
  // system: the message is STILL waiting (a Steer kept queued behind another person's run, a session
  // being cleared, a Merge with nothing to merge into) — then nothing was decided, so the card's
  // other links stay live, nothing is recorded as resolved, and the spent link (single use is the
  // point of these URLs) is replaced on the page by a fresh one for the same choice that expires when
  // it would have; or the message was NO LONGER waiting (it started, was cancelled or merged
  // meanwhile) — then nothing changed and its links die with it.
  const choiceNotApplied = async (res, { claims, target, result, audit }) => {
    const label = approvalLinkActionLabel(claims.action);
    const why = String(result?.text || "").trim();
    if (threadChoiceKeptWaiting(result)) {
      const fresh = reissueApprovalLinkToken({ id: claims.id, kind: claims.kind, action: claims.action, scope: claims.scope || "",
        requester: target.requesterId, expiresAt: claims.expiresAt, now: now() });
      await logEvent("approval_not_applied_by_link", { ...audit, stillQueued: true, linkReissued: Boolean(fresh) });
      return page(
        res,
        409,
        "Not applied",
        `<h1><span class="bad">Not applied</span></h1><p class="sub">${escapeHtml(label)} — not applied.</p>` +
          (why ? `<p>${escapeHtml(why)}</p>` : "") +
          `<p>Your message is still queued and runs automatically when the work ahead of it finishes. Your other links for this message (such as Cancel) and the buttons in the conversation still work.</p>` +
          (fresh
            ? `<form method="post" action="${escapeHtml(fresh)}"><button type="submit">Try again — ${escapeHtml(label)}</button></form>` +
              `<p class="note">The link you opened has been used. The button above is a new one for the same choice, valid until that link would have expired; it applies only if the message can take it then.</p>`
            : `<p class="note">The link you opened has been used. You can close this page.</p>`),
      );
    }
    retireApprovalLinkTokens(claims.id, now());
    await logEvent("approval_not_applied_by_link", { ...audit, stillQueued: false });
    return page(
      res,
      410,
      "Nothing changed",
      `<h1>Nothing changed</h1><p class="sub">${escapeHtml(label)} — not applied, because the message was no longer waiting.</p>` +
        `<p>${escapeHtml(why || "This message has already started, finished or been cancelled.")}</p>` +
        `<p class="note">The other links for this message no longer work. You can close this page.</p>`,
    );
  };

  const notNow = (res) => page(res, 503, "Card link", '<h1>Not right now</h1><p class="sub">The chat connection this card belongs to is not available. Try your link again in a moment; it has not been used.</p>');

  const cardPage = async (res, claims, resolved, token, error = "") => {
    const users = await getUsers().catch(() => ({}));
    const facts = [["Conversation", resolved.slug || resolved.target.conversationId], ["For", users[resolved.requesterId]?.name || resolved.requesterId]];
    return page(res, error ? 422 : 200, "Confirm", cardLinkPageBody({ card: resolved.target.card, button: resolved.button, token, facts, error,
      expiresInMinutes: (claims.expiresAt - now()) / 60000, personName: (id) => users[id]?.name || "" }), CARD_LINK_STYLE);
  };

  // ── GET (card): the card as its record holds it now, never a decision ─────────
  const showCard = async (req, res, claims) => {
    const resolved = await resolveCardToken(claims);
    if (!resolved.ok) return resolved.reason === "offline" ? notNow(res) : deadEnd(res, resolved.reason);
    return cardPage(res, claims, resolved, req.params.token);
  };

  // ── POST (card): spend the link, then the router decides as the link's person ─
  const decideCard = async (req, res, claims) => {
    const resolved = await resolveCardToken(claims);
    if (!resolved.ok) return resolved.reason === "offline" ? notNow(res) : deadEnd(res, resolved.reason);
    const { connector, route, target, button, requesterId } = resolved;
    // The inputs, read before the link is spent: a body that cannot be read leaves the link unused.
    const unread = button.submitsInputs ? await readCardBody(req, res) : null;
    if (unread) {
      const status = Number(unread.status) >= 400 && Number(unread.status) < 500 ? Number(unread.status) : 400;
      return page(res, status, "Card link", '<h1>Not applied</h1><p class="sub">The answers could not be read. Nothing was decided, and your link has not been used.</p>');
    }
    if (!spendToken(res, claims)) return;
    const result = await routeCardAction({
      platform: claims.scope, conversationId: target.conversationId, actorId: requesterId, messageId: target.messageId || "",
      threadKey: target.threadKey || "", action: claims.action, data: { r: claims.id },
      values: button.submitsInputs ? cardValues(req.body, target.card.fields) : {},
      transport: await route.transport(target, claims.id),
    });
    await logEvent("card_resolved_by_link", { channel: target.conversationId, author: requesterId, slug: resolved.slug, platform: claims.scope,
      approvalId: claims.id, action: claims.action, principal: APPROVAL_LINK_PRINCIPAL, final: result.final === true,
      ...(result.denied ? { denied: true } : {}), ...(result.failed ? { failed: true } : {}) });
    if (result.final) {
      try { await route.settle?.(target, result, claims.id); } catch { /* the decision stands; the shared card says so later */ }
      retireApprovalLinkTokens(claims.id, now());
      return page(res, 200, "Done", cardLinkDoneBody({ title: "Done", text: result.text }));
    }
    if (result.denied && !result.failed) return page(res, 403, "Card link", cardLinkDoneBody({ title: "Not applied", text: result.text, ok: false }));
    // The decision itself failed (the router logged why): the card may still be open.
    const why = result.failed ? "This could not be completed right now. Nothing was decided; try again." : result.form?.error || result.text;
    // Still open (a form to correct, an answer that could not be queued yet, a click already being
    // handled): the same person gets a fresh link to the card as it stands now, since this one is spent.
    const again = await route.open(claims.id);
    const mintedAt = now(); // one reading for the lifetime and the mint, so the link never outlives the card's record
    const fresh = again && again.requesterId === requesterId ? buildCardLinks({
      baseUrl: approvalLinkBase({ capabilities: connector.capabilities, requester: requesterId }), platform: claims.scope, ref: claims.id,
      requester: requesterId, choices: [{ action: claims.action, label: button.label }], now: mintedAt, ttlMs: cardLinkTtl(again.expiresAt || 0, mintedAt) })[0] : null;
    if (!fresh) return page(res, 409, "Card link", cardLinkDoneBody({ title: "Not applied", text: why, ok: false }));
    return cardPage(res, { ...claims, expiresAt: fresh.expiresAt }, { ...resolved, target: again }, fresh.token, why);
  };

  // ── GET: describe, never decide ──────────────────────────────────────────────
  router.get("/:token", async (req, res, next) => {
    try {
      const claims = openToken(req, res);
      if (!claims) return;
      if (claims.kind === CARD_LINK_KIND) return await showCard(req, res, claims);
      const target = await resolveToken(claims);
      if (!target.ok) return deadEnd(res, target.reason);

      const users = await getUsers().catch(() => ({}));
      const requesterName = users[target.requesterId]?.name || target.requesterId || "unknown";
      const label = approvalLinkActionLabel(claims.action, claims.scope);
      const expiresIn = Math.max(1, Math.round((claims.expiresAt - now()) / 60000));
      const deny = claims.action === "deny" || claims.action === "cancel";

      const rows =
        target.kind === "thread_choice"
          ? [["Conversation", target.slug || target.record.channelId || ""], ["Requested by", requesterName]]
          : [
              ["Tool", target.entry.toolName || ""],
              ["Conversation", target.slug || target.entry.channelId || ""],
              ["Requested by", requesterName],
            ];
      const preview =
        target.kind === "thread_choice"
          ? clip(target.record.event?.text || "", 600)
          : clip(target.entry.target || "");

      return page(
        res,
        200,
        "Confirm approval",
        `<h1>${escapeHtml(target.kind === "thread_choice" ? "A message is waiting on you" : "Approval requested")}</h1>` +
          `<p class="sub">Review this, then confirm. Opening this page changed nothing.</p>` +
          `<dl>${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join("")}` +
          `<dt>Link expires</dt><dd>in about ${expiresIn} minute${expiresIn === 1 ? "" : "s"}</dd></dl>` +
          (preview ? `<pre>${escapeHtml(preview)}</pre>` : "") +
          `<p class="act${deny ? " deny" : ""}">This link performs: ${escapeHtml(label)}</p>` +
          // A RELATIVE action (the token alone) posts back to this exact URL, so the page keeps
          // working when the gateway is reached through a reverse proxy that mounts it under a
          // path prefix. The token's charset is closed to [A-Za-z0-9._-] by verification above.
          `<form method="post" action="${escapeHtml(req.params.token)}">` +
          `<button class="${deny ? "deny" : ""}" type="submit">Confirm — ${escapeHtml(label)}</button></form>` +
          `<p class="note">This link works once and only for this request. Nothing happens until you press Confirm.</p>`,
      );
    } catch (e) {
      next(e);
    }
  });

  // ── POST: the decision, through the shared appliers ──────────────────────────
  router.post("/:token", async (req, res, next) => {
    try {
      const claims = openToken(req, res);
      if (!claims) return;
      if (claims.kind === CARD_LINK_KIND) return await decideCard(req, res, claims);
      const target = await resolveToken(claims);
      if (!target.ok) return deadEnd(res, target.reason);

      const users = await getUsers().catch(() => ({}));
      const requesterName = users[target.requesterId]?.name || target.requesterId || "someone";
      const client = slack?.getClient?.() || null;

      if (target.kind === "thread_choice") {
        // The message is already queued: every answer is daemon-side, connected chat client or not.
        if (!spendToken(res, claims)) return;
        const outcome = busyThreadChoices.takeAsAdmin(claims.id);
        if (!outcome.ok) return deadEnd(res, "resolved");
        const record = outcome.record;
        const channel = record.channelId || record.event?.channel || "";
        const result = await applyThreadChoice({
          choiceId: claims.id,
          record,
          choice: claims.action,
          client,
          channel,
          messageTs: record.choiceMessageTs || "",
          // A thread_choice link is minted for, and delivered only to, the sender.
          decidedBy: target.requesterId,
        });
        if (result?.expired) return deadEnd(res, "resolved");
        const audit = {
          channel,
          author: target.requesterId,
          slug: target.slug,
          approvalId: claims.id,
          principal: APPROVAL_LINK_PRINCIPAL,
          decision: claims.action,
          scope: "",
          kind: BUSY_THREAD_CHOICE_KIND,
          outcome: String(result?.outcome || ""),
        };
        if (!result?.accepted) return await choiceNotApplied(res, { claims, target, result, audit });
        retireApprovalLinkTokens(claims.id, now());
        await logEvent("approval_resolved_by_link", audit);
        return page(
          res,
          200,
          "Done",
          `<h1><span class="ok">Done</span></h1><p class="sub">${escapeHtml(approvalLinkActionLabel(claims.action))} — recorded for ${escapeHtml(requesterName)}.</p>` +
            `<p class="note">${escapeHtml(result?.cancelled ? "The waiting message was dropped; the run already in progress keeps going." : "The message was handed back to the conversation.")} You can close this page.</p>`,
        );
      }

      const decision = claims.action === "deny" ? "deny" : "approve";
      if (!spendToken(res, claims)) return;
      const result = await applyApprovalDecision({
        id: claims.id,
        entry: target.entry,
        durable: target.durable,
        decision,
        scope: decision === "approve" ? claims.scope || "once" : "once",
        // `decided_by` reads "link"; the card names the person the link was minted for.
        actorId: APPROVAL_LINK_PRINCIPAL,
        actorLabel: `${target.requesterId ? `<@${target.requesterId}>` : requesterName} (approval link)`,
        client,
      });
      if (!result.ok && result.code !== 502) {
        return page(res, result.code || 400, "Approval link", `<h1><span class="bad">Not applied</span></h1><p class="sub">${escapeHtml(result.error || "This request could not be resolved.")}</p>`);
      }
      // Every other link for this request dies with it — a live "deny" URL after an approval is
      // the link equivalent of a dead button that still fires.
      retireApprovalLinkTokens(claims.id, now());
      await logEvent("approval_resolved_by_link", {
        channel: target.entry.channelId || "",
        author: target.requesterId,
        slug: target.slug,
        approvalId: claims.id,
        principal: APPROVAL_LINK_PRINCIPAL,
        decision: result.decision || decision,
        scope: result.scope || "",
        tool: target.entry.toolName || "",
        durable: Boolean(target.durable),
        ...(result.ok ? {} : { started: false, error: String(result.error || "").slice(0, 240) }),
      });
      if (!result.ok) {
        return page(res, 502, "Approval link", `<h1><span class="bad">Approved, but it could not start</span></h1><p class="sub">${escapeHtml(String(result.error || "The approved job could not start."))}</p><p class="note">The approval itself is consumed and cannot be replayed.</p>`);
      }
      return page(
        res,
        200,
        "Done",
        `<h1><span class="${decision === "approve" ? "ok" : "bad"}">${decision === "approve" ? "Approved" : "Denied"}</span></h1>` +
          `<p class="sub">${escapeHtml(approvalLinkActionLabel(claims.action, claims.scope))} — recorded for ${escapeHtml(requesterName)}.</p>` +
          `<p class="note">The card in the conversation has been updated${target.entry.toolName ? ` for <strong>${escapeHtml(target.entry.toolName)}</strong>` : ""}. You can close this page.</p>`,
      );
    } catch (e) {
      next(e);
    }
  });

  return router;
}
