// The Google Chat REST surface the connector needs, and nothing else.
//
// Every resource name that reaches a URL path is validated against the documented character set
// first. These names arrive from an inbound event — i.e. from outside — and `spaces/${name}` with
// an unvalidated `name` is a path-traversal primitive against our own API client (Hermes learned
// the same lesson on the Teams side; their conversation-id regex is the direct precedent).
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createSpacePacer, parseRetryAfter, retryDelay } from "./write-pacer.ts";
import { MAX_CHAT_MESSAGE_CHARS } from '../format/gchat.js';

const BASE = "https://chat.googleapis.com/v1";
// Keep the API cap equal to the formatter's 4096-character chunks; the cap here is the
// last line of defence for text the formatter never saw (an edit payload, a raw notice).
export const MAX_CHAT_TEXT = MAX_CHAT_MESSAGE_CHARS;
// The formatter writes standard Markdown (`**bold**`, `[label](url)`, `<chat-user …>` mentions).
// A Chat app's default syntax depends on when it was created — older apps default to Chat syntax,
// where those render as literal asterisks and brackets — so every text write names the syntax.
export const MARKUP_SYNTAX = "MARKUP_SYNTAX_MARKDOWN";

const SPACE_RE = /^spaces\/[A-Za-z0-9_-]+$/;
const MESSAGE_RE = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/;
const THREAD_RE = /^spaces\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_.-]+$/;
const USER_RE = /^users\/[A-Za-z0-9_-]+$/;

export const isSpaceName = (v) => SPACE_RE.test(String(v || ""));
export const isMessageName = (v) => MESSAGE_RE.test(String(v || ""));
export const isThreadName = (v) => THREAD_RE.test(String(v || ""));
export const isUserName = (v) => USER_RE.test(String(v || ""));
export const isPrivateViewerName = v => isUserName(v) || /^users\/[^\s/@]+@[^\s/@]+\.[^\s/@]+$/.test(String(v || ''));

function requireName(value, test, what) {
  const name = String(value || "");
  if (!test(name)) throw new Error(`Google Chat ${what} is not a valid resource name`);
  return name;
}

// Retry only what is actually transient. A 403 means the app was removed from the space or its
// permissions were revoked — retrying that three times just delays the truthful error.
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
// A Retry-After beyond this is not slept through: the caller gets the error naming the wait.
export const MAX_RETRY_AFTER_MS = 30_000;
// Google's per-space write quota (1/s, shared by every app in the space).
export const SPACE_WRITE_INTERVAL_MS = 1000;

const spaceOf = (name) => /^spaces\/[A-Za-z0-9_-]+/.exec(String(name || ""))?.[0] || "";

// `onWait({ reason, ms, method, space, status })` hears every wait the client takes (pacing or
// retry) so the transport can log it; the waits themselves are bounded (see write-pacer.ts).
export function createChatApi({ auth, fetchImpl = fetch, sleep = delay, attempts = 3, baseDelayMs = 500,
  paceMs = SPACE_WRITE_INTERVAL_MS, maxRetryAfterMs = MAX_RETRY_AFTER_MS, now = Date.now, random = Math.random,
  newRequestId = randomUUID, onWait = null } = {}) {
  if (!auth?.token) throw new TypeError("createChatApi requires a Google auth provider");
  const pacer = createSpacePacer({ intervalMs: paceMs, now, sleep });
  const announce = (info) => { if (info.ms > 0) try { onWait?.(info); } catch {} };

  // `space` marks a WRITE against that space's shared quota: it is paced, and a 429 slows every
  // write to the space, not just this one. `idempotent` says a replay cannot duplicate an effect:
  // reads, patches and deletes are; a create is only when it carries a requestId (Google returns
  // the existing message for a repeated requestId). A non-idempotent call is retried only when the
  // failure proves nothing happened (a 429 or a 401 is refused before the request is processed).
  async function call(path, { signal = undefined, method = "GET", query = null, body = null, raw = false, space = "", idempotent = method !== "POST" } = {}) {
    const url = new URL(`${BASE}/${path}`);
    for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, String(v));

    let lastErr = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      signal?.throwIfAborted();
      if (space) announce({ reason: "pace", ms: await pacer.acquire(space), method, space });
      const token = await auth.token();
      let res;
      try {
        res = await fetchImpl(url, {
          method,
          ...(signal ? { signal } : {}),
          headers: {
            authorization: `Bearer ${token}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      } catch (error) {
        // The connection failed: whether Google acted on the request is unknown, so only a call
        // that cannot duplicate an effect goes again.
        if (signal?.aborted || !idempotent || attempt >= attempts) throw error;
        lastErr = error;
        const ms = retryDelay({ attempt, baseMs: baseDelayMs, random });
        announce({ reason: "retry", ms, method, space, status: 0 });
        await sleep(ms);
        continue;
      }
      // `raw` hands back the Response itself (its body still unread) so an attachment can stream
      // into the channel folder under the shared cap instead of being buffered here.
      if (res.ok) return raw ? res : await res.json().catch(() => ({}));

      const text = await res.text().catch(() => "");
      const err = new Error(`Google Chat ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
      err.status = res.status;
      // A 401 on a call means the cached token died early (key rotated/revoked). Drop it and let the
      // next attempt re-mint — if the key is genuinely gone the retry fails the same way and the
      // error surfaces honestly.
      if (res.status === 401) auth.reset?.();
      if (!RETRYABLE.has(res.status) && res.status !== 401) throw err;
      // A 5xx may have landed after the write took effect: replaying a non-idempotent create
      // would post the message twice.
      if (res.status >= 500 && !idempotent) throw err;
      lastErr = err;
      if (attempt >= attempts) break;
      const retryAfterMs = parseRetryAfter(res.headers?.get?.("retry-after"), now());
      if (retryAfterMs != null && retryAfterMs > maxRetryAfterMs) {
        err.retryAfterMs = retryAfterMs;
        err.message += ` (Google asked to wait ${Math.ceil(retryAfterMs / 1000)}s before retrying)`;
        if (space) pacer.defer(space, retryAfterMs);
        throw err;
      }
      const ms = retryDelay({ attempt, baseMs: baseDelayMs, retryAfterMs, random });
      announce({ reason: "retry", ms, method, space, status: res.status });
      // A paced write waits in its space's queue, so the other writes to that space slow too.
      if (space && res.status === 429) pacer.defer(space, ms);
      else await sleep(ms);
    }
    throw lastErr;
  }

  // A Chat API that refuses the markupSyntax field (an older API surface, a proxy that validates the
  // schema) must not turn every reply into a failure: drop the field once, remember that for this
  // client, and deliver the text in the app's default syntax rather than not at all.
  let markupRefused = false;
  async function callWithMarkup(path, opts) {
    if (markupRefused) delete opts.body.markupSyntax;
    if (!opts.body.markupSyntax) return call(path, opts);
    try {
      return await call(path, opts);
    } catch (err) {
      if (err?.status !== 400 || !/markup_?syntax/i.test(err.message)) throw err;
      markupRefused = true;
      delete opts.body.markupSyntax;
      // The 400 proves nothing was created, so the corrected create gets a request id of its own:
      // Google answers a repeated id with the FIRST request's outcome.
      if (opts.query?.requestId) opts.query = { ...opts.query, requestId: newRequestId() };
      return call(path, opts);
    }
  }

  // The raw roster read, page by page up to `maxPages` (pageSize at most 1000, Google's cap),
  // reporting whether it reached the end: { memberships, complete }. A display may show a capped
  // read as partial; a proof must not (listMemberships below). null = a malformed answer.
  async function listMembershipPages(space, { pageSize = 1000, maxPages = 10 } = {}) {
    const parent = requireName(space, isSpaceName, "space");
    const size = Math.max(1, Math.min(1000, Math.floor(Number(pageSize) || 1000)));
    const out = [];
    const tokens = new Set();
    let pageToken = "";
    for (let page = 0; page < maxPages; page += 1) {
      const res = await call(`${parent}/members`, { query: { pageSize: size, showGroups: true, pageToken: pageToken || null } });
      if (res?.memberships != null && !Array.isArray(res.memberships)) return null;
      for (const m of res?.memberships || []) out.push(m);
      pageToken = res?.nextPageToken || "";
      if (!pageToken) return { memberships: out, complete: true };
      if (tokens.has(pageToken)) return null;
      tokens.add(pageToken);
    }
    return { memberships: out, complete: false };
  }

  return {
    // `threadName` present ⇒ we MUST also send messageReplyOption. Without it Chat silently ignores
    // the thread and starts a new one ("Default. Starts a new thread. Using this option ignores any
    // thread ID"), which reads as a bot that cannot follow a conversation.
    async createMessage(space, { text, threadName = "", cardsV2 = null, privateMessageViewer = null } = {}) {
      const parent = requireName(space, isSpaceName, "space");
      const body = { text: String(text ?? "").slice(0, MAX_CHAT_TEXT), markupSyntax: MARKUP_SYNTAX };
      if (cardsV2) body.cardsV2 = cardsV2;
      if (privateMessageViewer) body.privateMessageViewer = { name: requireName(
        typeof privateMessageViewer === 'string' ? privateMessageViewer : privateMessageViewer.name,
        isPrivateViewerName, 'private viewer') };
      // requestId makes the create idempotent (a replay returns the message the first attempt made),
      // which is what lets a 5xx or a dropped connection be retried without posting twice.
      const query = { requestId: newRequestId() };
      if (threadName) {
        body.thread = { name: requireName(threadName, isThreadName, "thread") };
        if (!threadName.startsWith(`${parent}/threads/`)) throw new Error('Google Chat thread belongs to another space');
        // FALLBACK_TO_NEW_THREAD rather than OR_FAIL: a thread can legitimately disappear, and a
        // delivered answer in a new thread beats a dropped one.
        query.messageReplyOption = "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
      }
      const res = await callWithMarkup(`${parent}/messages`, { method: "POST", query, body, space: parent, idempotent: true });
      // spaceType lets the caller tell a DM's thread from a space's (seen-threads.ts).
      const spaceType = String(res?.space?.spaceType || (res?.space?.type === "DM" ? "DIRECT_MESSAGE" : res?.space?.type ? "SPACE" : ""));
      return { messageId: res?.name || "", threadName: res?.thread?.name || "", spaceType };
    },

    // patch, not delete+create: Chat leaves a "Message deleted by its author" tombstone behind every
    // delete, so an edit-polling progress renderer built on delete would spray the space with them.
    // `thread` is immutable and must never appear in a patch body.
    async patchMessage(messageName, { text, cardsV2 = null } = {}) {
      const name = requireName(messageName, isMessageName, "message");
      const body = {};
      const mask = [];
      // markupSyntax rides beside text but is NOT an updateMask path (Chat rejects it there).
      if (text != null) { body.text = String(text).slice(0, MAX_CHAT_TEXT); body.markupSyntax = MARKUP_SYNTAX; mask.push("text"); }
      if (cardsV2) { body.cardsV2 = cardsV2; mask.push("cardsV2"); }
      if (!mask.length) return { messageId: name };
      const res = await callWithMarkup(name, { method: "PATCH", query: { updateMask: mask.join(",") }, body, space: spaceOf(name) });
      return { messageId: res?.name || name };
    },

    async deleteMessage(messageName) {
      const name = requireName(messageName, isMessageName, "message");
      await call(name, { method: "DELETE", space: spaceOf(name) });
    },

    async getSpace(space) {
      return call(requireName(space, isSpaceName, "space"));
    },

    // One message, for a reaction event that names only the message. chat.bot reaches the app's own
    // messages and the ones addressed to it; the admin-approved chat.app.messages.readonly token
    // also reaches other public messages in a space the app belongs to.
    async getMessage(messageName, { signal } = {}) {
      return call(requireName(messageName, isMessageName, "message"), { signal });
    },

    // The newest public messages of one space (or one of its threads), returned oldest → newest.
    // Needs the admin-approved chat.app.messages.readonly app scope; chat.bot cannot list messages.
    // Private messages (privateMessageViewer) are never returned to an app-authenticated caller.
    async listMessages(space, { threadName = "", limit = 30, pageSize = 100 } = {}) {
      const parent = requireName(space, isSpaceName, "space");
      const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 30)));
      let filter = null;
      if (threadName) {
        const thread = requireName(threadName, isThreadName, "thread");
        if (!thread.startsWith(`${parent}/threads/`)) throw new Error('Google Chat thread belongs to another space');
        filter = `thread.name = ${thread}`;
      }
      const out = [];
      let pageToken = "";
      do {
        const res = await call(`${parent}/messages`, { query: {
          pageSize: Math.min(pageSize, max - out.length), orderBy: "createTime desc", filter, pageToken: pageToken || null,
        } });
        for (const message of res?.messages || []) if (isMessageName(message?.name)) out.push(message);
        pageToken = res?.nextPageToken || "";
      } while (pageToken && out.length < max);
      return out.slice(0, max).reverse();
    },

    // Every space the app is a member of (chat.bot). Reaction subscriptions are per space.
    async listSpaces({ pageSize = 1000, limit = 5000 } = {}) {
      const out = [];
      let pageToken = "";
      do {
        const res = await call("spaces", { query: { pageSize, pageToken: pageToken || null } });
        for (const space of res?.spaces || []) if (isSpaceName(space?.name)) out.push(space);
        pageToken = res?.nextPageToken || "";
      } while (pageToken && out.length < limit);
      return out;
    },

    // The 1:1 space with a user, created on first use. `name` is the user's Chat resource name
    // (users/123…), which is why the inbound normalizer keeps it alongside the email.
    async findDirectMessage(userName) {
      const name = requireName(userName, isUserName, "user");
      const res = await call("spaces:findDirectMessage", { query: { name } });
      return res?.name || "";
    },

    // Human members of a space, for @-mention resolution. Bots are skipped: an outbound mention of
    // another app is never what the model meant.
    async listMembers(space, { pageSize = 100 } = {}) {
      const parent = requireName(space, isSpaceName, "space");
      const out = [];
      let pageToken = "";
      do {
        const res = await call(`${parent}/members`, { query: { pageSize, pageToken: pageToken || null } });
        for (const m of res?.memberships || []) {
          const member = m?.member || {};
          if (member.type === "BOT") continue;
          if (member.name && member.displayName) out.push({ id: member.name, name: member.displayName, email: member.email || "" });
        }
        pageToken = res?.nextPageToken || "";
      } while (pageToken && out.length < 1000);
      return out;
    },

    // The COMPLETE membership roster of a space, for proofs that need every reader (the agent
    // directory's audience check, agent mail's requester check). Unlike listMembers it keeps the
    // raw state/type and Google Group memberships (showGroups), and answers null when the roster
    // is longer than `maxPages` pages: a truncated roster proves nothing.
    async listMemberships(space, { pageSize = 1000, maxPages = 10 } = {}) {
      const read = await listMembershipPages(space, { pageSize, maxPages });
      return read && read.complete ? read.memberships : null;
    },

    listMembershipPages,

    // Inbound attachment bytes. Only the bot path (attachmentDataRef.resourceName → media.download)
    // is implemented: `downloadUri` is minted for USER OAuth tokens and answers 401 to a service
    // account, and a Drive-picker share without a resourceName needs a Drive scope we deliberately
    // do not request. Both degrade to "attachment skipped" rather than a broken download.
    async downloadAttachment(resourceName) {
      const name = String(resourceName || "");
      // Media resource names are opaque and DO legitimately contain "/" and ".", so the character
      // class alone is not enough: "../../" is spelled entirely in allowed characters. A dot-dot
      // segment or a leading slash is a traversal attempt, not a resource name.
      if (!/^[A-Za-z0-9_\-./+=]+$/.test(name) || name.startsWith("/") || name.split("/").includes("..")) {
        throw new Error("Google Chat attachment resource name is not valid");
      }
      return call(`media/${name}`, { query: { alt: "media" }, raw: true });
    },
  };
}
