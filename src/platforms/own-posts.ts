// The bot's own unattended posts on surfaces that declare `ownPostReplies` (Teams, Google Chat):
// schedule announcements and results, reminders, follow-up digests, nudges and background reports.
// A reply under one of them — in the post's thread, or quoting it in a flat chat — is a reply to
// the bot, so the mention gate admits it (ingest.js), and when the post carries a session binding
// (a schedule result) the reply continues that session instead of starting a blind one.
//
// Ids only, scoped to the qualified conversation, bounded per conversation and by age, kept in the
// `_meta` key/value table (no schema change). Admission still runs `isAuthorized()` for the
// replying person; a remembered post grants nothing on its own. Slack keeps its mention gate and
// never records anything here.
import { getDb, metaGet, metaSet } from "../db/index.js";
import { platformOfConversation, qualifyConversationId } from "./ids.js";
import { platformSupports } from "./registry.js";

export const OWN_POST_LIMIT = 200;
export const OWN_POST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ID = /^[^\s]{1,512}$/;

export interface OwnPost {
  id: string;       // the platform message id of our post
  thread: string;   // the native thread the post was made in ("" = conversation top level)
  root: boolean;    // the post started its thread (posted at top level), so the thread is a reply to it
  session: string;  // the session key the post continues ("" = the thread's own session)
  owner: string;    // who that session belongs to (a schedule's creator)
  kind: string;     // schedule | reminder | digest | nudge | background | notice
  at: number;
}

interface InboundLike {
  platform?: string;
  conversationId: string;
  isDM?: boolean;
  trigger?: string;
  threadKey?: string;
  replyToId?: string;
  userId?: string;
}

const metaKey = (conversationId: string): string => `own_posts:${conversationId}`;
const text = (value: unknown, max = 512): string => {
  const out = String(value ?? "").trim();
  return out.length <= max && (!out || ID.test(out)) ? out : "";
};

export function ownPostRepliesSupported(conversationId: string): boolean {
  if (!conversationId) return false;
  return platformSupports(platformOfConversation(conversationId), "ownPostReplies") === true;
}

function read(conversationId: string): OwnPost[] {
  let parsed: unknown;
  try { parsed = JSON.parse(metaGet(metaKey(conversationId)) || "[]"); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const list: OwnPost[] = [];
  for (const raw of parsed) {
    const id = text(raw?.id);
    if (!id) continue;
    list.push({ id, thread: text(raw.thread), root: raw.root === true, session: text(raw.session), owner: text(raw.owner),
      kind: text(raw.kind, 32) || "notice", at: Number.isSafeInteger(raw.at) ? raw.at : 0 });
  }
  return list;
}

// Remember one post (or refresh what we know about it). A later call can add the session binding
// to a post an earlier, generic call recorded without one.
export function rememberOwnPost({ conversationId, messageId, threadKey = "", root = false, sessionKey = "", ownerId = "", kind = "notice", now = Date.now() }:
  { conversationId: string; messageId: string; threadKey?: string; root?: boolean; sessionKey?: string; ownerId?: string; kind?: string; now?: number }): boolean {
  const id = text(messageId);
  if (!id || !ownPostRepliesSupported(conversationId)) return false;
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const list = read(conversationId).filter(item => now - item.at <= OWN_POST_TTL_MS);
    const existing = list.find(item => item.id === id);
    const entry: OwnPost = existing || { id, thread: "", root: false, session: "", owner: "", kind: "notice", at: now };
    entry.thread = text(threadKey) || entry.thread;
    entry.root = entry.root || root === true;
    if (text(sessionKey)) { entry.session = text(sessionKey); entry.owner = text(ownerId); }
    if (kind && (kind !== "notice" || !existing)) entry.kind = text(kind, 32) || entry.kind;
    entry.at = now;
    const next = [...list.filter(item => item !== existing), entry].sort((a, b) => a.at - b.at).slice(-OWN_POST_LIMIT);
    metaSet(metaKey(conversationId), JSON.stringify(next));
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Remember what a connector just posted ({ messageId, conversationId (native), threadKey }).
// `root`: the post was made at the conversation's top level (no thread was asked for), so a thread
// under it — Teams' reply chain, or the thread Google Chat opened for it — is a reply to it.
export function rememberPostedOwn(platform: string, posted: unknown, options: { kind?: string; sessionKey?: string; ownerId?: string; root?: boolean } = {}): number {
  let count = 0;
  for (const sent of Array.isArray(posted) ? posted : [posted]) {
    const item = sent as { messageId?: string; conversationId?: string; threadKey?: string; ephemeral?: boolean } | null;
    if (!item?.messageId || !item.conversationId || item.ephemeral) continue;
    try {
      if (rememberOwnPost({ conversationId: qualifyConversationId(platform, item.conversationId), messageId: item.messageId,
        threadKey: item.threadKey || "", ...options })) count++;
    } catch { /* remembering is best-effort: the post itself already landed */ }
  }
  return count;
}

export function forgetOwnPosts(conversationId: string): void {
  getDb().prepare("DELETE FROM _meta WHERE key = ?").run(metaKey(conversationId));
}

export function listOwnPosts(conversationId: string): OwnPost[] {
  return read(conversationId);
}

// The remembered post a message replies under: the post it quotes, or the post that started its
// thread. A post the bot made inside somebody else's thread (a nudge, a background report there)
// does not turn that whole thread into a reply to the bot: there, quote it or mention the bot.
// A post with a session binding wins.
export function ownPostFor(message: InboundLike, now = Date.now()): OwnPost | null {
  if (!message?.conversationId || !ownPostRepliesSupported(message.conversationId)) return null;
  const quoted = text(message.replyToId);
  const thread = text(message.threadKey);
  if (!quoted && !thread) return null;
  const matches = read(message.conversationId).filter(item => now - item.at <= OWN_POST_TTL_MS
    && (quoted && item.id === quoted || thread && (item.id === thread || item.root && item.thread === thread)));
  if (!matches.length) return null;
  return matches.sort((a, b) => Number(Boolean(b.session)) - Number(Boolean(a.session)) || b.at - a.at)[0];
}

// The mention gate's own-post exception: an ordinary new message (not an edit or a reaction)
// outside a DM that replies under one of our remembered unattended posts.
export function admitsOwnPostReply(message: InboundLike): boolean {
  if (!message || message.isDM || (message.trigger && message.trigger !== "message")) return false;
  return Boolean(ownPostFor(message));
}

// A reply under a schedule result continues that run's engine session: the thread adopts the
// bound session row the first time it is answered. Only for the session's owner (the person the
// run acted as), only when the thread has no session of its own yet, and never across channels.
export function adoptOwnPostSession({ slug, message, sessionKey }: { slug: string; message: InboundLike; sessionKey: string }): boolean {
  if (!slug || !sessionKey || !message?.userId) return false;
  const post = ownPostFor(message);
  if (!post?.session || post.session === sessionKey || !post.owner || post.owner !== message.userId) return false;
  const result = getDb().prepare(`INSERT INTO sessions(slug, thread_key, session_id, engine, runtime)
    SELECT slug, ?, session_id, engine, runtime FROM sessions WHERE slug = ? AND thread_key = ? AND session_id != ''
    ON CONFLICT(slug, thread_key) DO NOTHING`).run(sessionKey, slug, post.session);
  return Number(result.changes) > 0;
}
