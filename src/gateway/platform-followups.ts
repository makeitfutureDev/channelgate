// Pending-response digests and quiet-thread nudges on surfaces whose follow-up source is the
// gateway's own turns (`followupDigests: "turns"` — Microsoft Teams and Google Chat).
//
// Slack observes the whole channel stream and re-reads Slack history and reactions before it
// reminds anyone (followups.js, nudges.js). These surfaces only hand the gateway the messages it
// is addressed in — plus, where the operator granted all-message delivery, the rest of a channel's
// messages — so tracking is built from what the gateway itself handled:
//   • every admitted (or delivered-but-unaddressed) human message in a channel/space records a
//     participant and "who spoke last" in the same `followup_threads` rows Slack uses, keyed by the
//     qualified conversation id and the native thread root;
//   • every delivered answer records the gateway as the last author;
//   • completion is the Activity entry's shared Done state plus the person's own ✅ dismissals
//     (`followup_done`), the same predicate as Slack's digest;
//   • the digest goes to the person's 1:1 through postNotice, is one message, and a newer digest
//     replaces the previous one in place (the connector's edit), as a ✅ on it edits it to say so.
// Robot (activation) reactions never count as an acknowledgement — only the ✅ intent does.
import { getUsers as loadUsers } from "../config/store.js";
import { getFollowupRemindersEnabled, getFollowupDigestHours, getFollowupTimeZone, userNudgesEnabled } from "../config/settings.js";
import { userFollowupDigestsEnabled } from "../config/user-preferences.js";
import { getDb, metaGet, metaSet } from "../db/index.js";
import { logEvent } from "../util/logger.js";
import { liveConnector } from "../platforms/live.js";
import { PLATFORM_IDS, platformOr, platformSupports } from "../platforms/registry.js";
import { parseConversationId, platformOfConversation, qualifyConversationId } from "../platforms/ids.js";
import { postNotice as postNoticeJs } from "../platforms/notify.js";
import { rememberOwnMessage } from "../platforms/own-messages-delete.ts";
import { rememberReplySession } from "../platforms/reply-sessions.js";
import {
  recordActivity, recordGatewayReply, pendingForUser, saveDigestSnapshot as saveDigestSnapshotJs, digestSnapshotsFor, deleteDigestSnapshot,
  pruneDigestSnapshots, dueDigestSlots, nowInTz, fmtWaited, getDigestSnapshot, applyDigestDoneReaction, removeDigestDoneReaction,
} from "./followups.js";
import { getPlatformThread, platformThreadUrl } from "./platform-threads.js";

// The JavaScript stores infer their option shapes from their defaults; these are their real ones.
type UserRecord = { platform?: string; approved?: boolean; isAdmin?: boolean; name?: string };
const postNotice = postNoticeJs as unknown as (target: unknown, options: Record<string, unknown>) => Promise<unknown>;
const saveDigestSnapshot = saveDigestSnapshotJs as unknown as (snapshot: Record<string, unknown>) => boolean;
const getUsers = loadUsers as unknown as () => Promise<Record<string, UserRecord>>;

const MAX_DIGEST_LINES = 25;
export const DIGEST_FOOTER = "_Reply in a thread to answer — it clears automatically once you do. Or react ✅ here to dismiss every listed thread; remove the ✅ to bring them back._";
export const DIGEST_REPLACED = "_This follow-up digest was replaced by a newer one._";
// The on-demand `/pending` list shown in place to one person (a private message in a shared
// conversation): a reaction on it is not the digest's ✅, so it names the other ways to clear one.
export const PENDING_PRIVATE_FOOTER = "_Reply in a thread to answer — it clears automatically once you do. Mark a thread Done in Activity to clear it for everyone._";

export interface FollowupConnector {
  platform: string;
  capabilities?: Record<string, unknown>;
  botId?: string;
  ready?: () => boolean;
  openDm: (userId: string) => Promise<string>;
  edit: (payload: Record<string, unknown>) => Promise<unknown>;
  post: (payload: Record<string, unknown>) => Promise<unknown>;
}

type Connector = FollowupConnector;

interface InboundLike {
  platform: string;
  conversationId: string;
  rawConversationId?: string;
  kind: string;
  trigger?: string;
  threadKey?: string;
  userId: string;
  userName?: string;
  text?: string;
  mentionsBot?: boolean;
  raw?: { activity?: { timestamp?: string }; message?: { createTime?: string } } | null;
}

interface FollowupRecord { channelId: string; channelName?: string; threadTs: string; lastTs: number; lastText?: string }

export function usesTurnFollowups(platform: string): boolean {
  return platformSupports(platform, "followupDigests") === "turns";
}

// The identity the gateway's own answers are recorded under. Bot Framework gives Teams one; a
// surface without one gets a stable per-platform marker (participants are platform ids, so the
// marker can never be mistaken for a person).
export function followupBotId(connector: { platform: string; botId?: string } | null | undefined): string {
  return String(connector?.botId || "") || `gateway:${connector?.platform || ""}`;
}

function messageMs(message: InboundLike): number | undefined {
  const at = Date.parse(message.raw?.activity?.timestamp || message.raw?.message?.createTime || "");
  return Number.isSafeInteger(at) && at > 0 ? at : undefined;
}

// A human message in a channel/space thread. `addressed` = a mention or a reply the gateway
// admitted under its own post (it latches the thread as an AI thread, as Slack's mention does).
// DMs and flat group chats are never tracked — Slack skips DMs and multi-person DMs too.
export function observePlatformFollowupMessage({ message, slug, channelName = "", addressed = false }:
  { message: InboundLike; slug: string; channelName?: string; addressed?: boolean }): boolean {
  if (!usesTurnFollowups(message.platform) || !getFollowupRemindersEnabled()) return false;
  if (message.kind !== "channel" || (message.trigger && message.trigger !== "message") || !message.threadKey || !message.userId || !slug) return false;
  recordActivity({ channelId: message.conversationId, slug, channelName, threadTs: message.threadKey, userId: message.userId,
    isBot: false, aiTurn: Boolean(addressed || message.mentionsBot), text: message.text || "", tsMs: messageMs(message) });
  return true;
}

// The gateway answered in that thread: it spoke last, so the ball is in the participants' court.
export function recordPlatformFollowupAnswer({ connector, message, slug, channelName = "", at = Date.now() }:
  { connector: { platform: string; botId?: string }; message: InboundLike; slug: string; channelName?: string; at?: number }): void {
  if (!usesTurnFollowups(message.platform) || message.kind !== "channel" || !message.threadKey) return;
  recordGatewayReply({ channelId: message.conversationId, slug, channelName, threadTs: message.threadKey,
    botUserId: followupBotId(connector), isDM: false, tsMs: at });
}

// Closed for everyone (the Activity entry is Done) — the shared completion gate. A person's own
// ✅ dismissal lives in followup_done and is applied by pendingForUser like Slack's.
export function platformThreadClosed(channelId: string, threadKey: string): boolean {
  return Number(getPlatformThread(channelId, threadKey)?.done_ms || 0) > 0;
}

export function platformPendingFor(userId: string, platform: string, botId: string): FollowupRecord[] {
  return (pendingForUser(userId, botId) as FollowupRecord[])
    .filter(rec => platformOfConversation(rec.channelId) === platform && !platformThreadClosed(rec.channelId, rec.threadTs));
}

const label = (value: string): string => value.replace(/[[\]]/g, (c) => (c === "[" ? "(" : ")")).replace(/\s+/g, " ").trim().slice(0, 80);

// One Markdown message (the surface formatter degrades it), at most MAX_DIGEST_LINES threads and
// never over the surface's message cap: the listed threads are exactly what a ✅ dismisses.
export function formatPlatformDigest(pending: FollowupRecord[], nowMs: number, { maxChars = 4000, footer = DIGEST_FOOTER, linkFor = (rec: FollowupRecord) => platformThreadUrl(getPlatformThread(rec.channelId, rec.threadTs)) } = {}):
  { text: string; listed: FollowupRecord[] } {
  const budget = Math.max(600, maxChars - footer.length - 200);
  const lines: string[] = [];
  const listed: FollowupRecord[] = [];
  for (const rec of pending.slice(0, MAX_DIGEST_LINES)) {
    const where = label(rec.channelName || rec.channelId) || "conversation";
    const link = linkFor(rec);
    const preview = rec.lastText ? ` — “${rec.lastText}”` : "";
    const line = `• ${link ? `[${where}](${link})` : where} · waiting ${fmtWaited(nowMs - rec.lastTs)}${preview}`;
    if (lines.length && lines.join("\n").length + line.length + 1 > budget) break;
    lines.push(line);
    listed.push(rec);
  }
  const more = pending.length > listed.length ? `\n…and ${pending.length - listed.length} more.` : "";
  const header = `🤖 **I'm waiting on your decision in ${pending.length} thread${pending.length === 1 ? "" : "s"}:**`;
  return { text: `${header}\n${lines.join("\n")}${more}\n\n${footer}`, listed };
}

function formatted(platform: string, text: string): { text: string; mentions: unknown[] } {
  const chunk = platformOr(platform).formatOutbound(text).chunks[0];
  return { text: chunk?.text || text, mentions: chunk?.mentions || [] };
}

// A digest just posted in the person's direct message (`conversationId` qualified): it replaces
// the previous one in place — one live list per person, not a growing pile — and is remembered so
// a ✅ on it dismisses exactly the threads it lists. The scheduled digest and `/pending` both end here.
export async function recordPlatformDigest(connector: Connector, userId: string,
  { conversationId, messageId, text, listed, nowMs = Date.now() }: { conversationId: string; messageId: string; text: string; listed: FollowupRecord[]; nowMs?: number }): Promise<void> {
  if (!messageId) return;
  for (const old of digestSnapshotsFor(userId, conversationId)) {
    if (old.messageTs === messageId) continue;
    if (!Number.isFinite(old.dismissedMs) && connector.capabilities?.messageEdit === true) {
      await connector.edit({ conversationId: parseConversationId(conversationId).id, messageId: old.messageTs, text: DIGEST_REPLACED, mentions: [] }).catch(() => {});
    }
    deleteDigestSnapshot(conversationId, old.messageTs);
  }
  saveDigestSnapshot({ channelId: conversationId, messageTs: messageId, userId, createdMs: nowMs, text,
    threads: listed.map(({ channelId, threadTs }) => ({ channelId, threadTs })) });
  pruneDigestSnapshots(nowMs);
}

// Build and post one person's digest. Returns how many threads it lists (0 = nothing sent).
export async function sendPlatformDigest(connector: Connector, userId: string, nowMs = Date.now()): Promise<number> {
  const platform = connector.platform;
  const pending = platformPendingFor(userId, platform, followupBotId(connector));
  if (!pending.length) return 0;
  try {
    const dm = await connector.openDm(userId);
    if (!dm) return 0;
    const maxChars = Number(connector.capabilities?.maxMessageChars) || 4000;
    const { text, listed } = formatPlatformDigest(pending, nowMs, { maxChars });
    const body = formatted(platform, text);
    const posted = await postNotice(connector, { conversationId: dm, text: body.text, mentions: body.mentions, ownPost: false }) as
      { messageId?: string; conversationId?: string } | null;
    if (!posted) return 0;
    await recordPlatformDigest(connector, userId, { conversationId: qualifyConversationId(platform, posted.conversationId || dm),
      messageId: posted.messageId || "", text: body.text, listed, nowMs });
    await logEvent("followup_digest_sent", { user: userId, pending: pending.length, platform });
    return pending.length;
  } catch (error) {
    await logEvent("followup_digest_error", { user: userId, platform, error: (error as Error)?.message || String(error) });
    return 0;
  }
}

// ✅ on a digest: dismiss every listed thread for its recipient and edit the digest to say so.
// Removing the ✅ reopens exactly those dismissals and restores the list. Returns false when the
// message is not this person's digest, so the caller falls through to its other ✅ meanings.
export async function applyPlatformDigestReaction({ connector, conversationId, messageId, userId, done, at = Date.now() }:
  { connector: Connector | null; conversationId: string; messageId: string; userId: string; done: boolean; at?: number }): Promise<boolean> {
  const snapshot = getDigestSnapshot(conversationId, messageId);
  if (!snapshot || snapshot.userId !== userId) return false;
  const changed = done ? applyDigestDoneReaction(userId, conversationId, messageId, at) : removeDigestDoneReaction(userId, conversationId, messageId);
  if (!changed) return false;
  if (snapshot.text && connector?.capabilities?.messageEdit === true) {
    const count = snapshot.threads?.length || 0;
    const text = done
      ? `${snapshot.text}\n\n✅ Dismissed ${count} thread${count === 1 ? "" : "s"}. Remove the ✅ to bring ${count === 1 ? "it" : "them"} back.`
      : snapshot.text;
    await connector.edit({ conversationId: parseConversationId(conversationId).id, messageId, text, mentions: [] }).catch(() => {});
  }
  return true;
}

// ── Quiet-thread nudges ────────────────────────────────────────────────────────────────────────

interface NudgeRecord { channelId: string; slug: string; threadKey: string; replyThreadKey?: string; userId: string; userName?: string;
  lastBotTs: number; awaitingUser: boolean; reminded: boolean }

function dismissedSince(userId: string, channelId: string, threadKey: string, since: number): boolean {
  const row = getDb().prepare("SELECT done_ms FROM followup_done WHERE user_id = ? AND thread_key = ?").get(userId, `${channelId}::${threadKey}`) as { done_ms?: number } | undefined;
  return Number(row?.done_ms || 0) >= since;
}

export async function sendPlatformNudge(rec: NudgeRecord, { nowMs, thresholdMs, loadUser, log, isCurrent, connectorFor = liveConnector }:
  { nowMs: number; thresholdMs: number; loadUser: (id: string) => Promise<unknown>; log: (event: string, data: Record<string, unknown>) => Promise<unknown>;
    isCurrent: () => boolean; connectorFor?: (platform: string) => Connector | null }): Promise<boolean> {
  if (!rec.awaitingUser || rec.reminded || nowMs - rec.lastBotTs < thresholdMs) return false;
  let user = null;
  try { user = await loadUser(rec.userId); } catch { user = null; }
  if (!userNudgesEnabled(user)) return false;
  const platform = platformOfConversation(rec.channelId);
  const connector = connectorFor(platform);
  if (!connector || connector.ready?.() === false) return false;
  if (platformThreadClosed(rec.channelId, rec.threadKey) || dismissedSince(rec.userId, rec.channelId, rec.threadKey, rec.lastBotTs)) return false;
  if (!isCurrent()) return false;
  rec.reminded = true;
  rec.awaitingUser = false;
  // A channel thread is somebody's thread, so a reply there still mentions the bot; in a flat chat
  // a reply quoting this nudge continues the same session (it is mapped below), as a DM reply does.
  const flat = !rec.replyThreadKey;
  const text = flat
    ? "👋 Just checking in — this conversation's been quiet for a while. Reply to this message if you'd like me to keep going, or ignore this and I'll stand down."
    : "👋 Just checking in — this thread's been quiet for a while. Mention me here if you'd like me to keep going, or ignore this and I'll stand down.";
  const body = platformOr(platform).formatOutbound(text, { requester: { id: rec.userId, name: rec.userName || (user as { name?: string } | null)?.name || rec.userId } }).chunks[0] || { text, mentions: [] };
  try {
    const posted = await postNotice(connector, { conversationId: parseConversationId(rec.channelId).id, threadKey: rec.replyThreadKey || "",
      text: body.text, mentions: body.mentions || [], ownPost: { kind: "nudge" } }) as { messageId?: string } | null;
    if (posted?.messageId) {
      rememberReplySession(rec.channelId, posted.messageId, rec.threadKey);
      rememberOwnMessage(rec.channelId, posted.messageId, rec.threadKey);
    }
    await log("nudge_sent", { slug: rec.slug, channel: rec.channelId, author: rec.userId, platform });
  } catch {
    /* couldn't post — leave it reminded so we don't retry-spam */
  }
  return true;
}

// ── Digest schedule ────────────────────────────────────────────────────────────────────────────

const slotKey = (platform: string, hour: number): string => `followup_digest_last:${platform}:${hour}`;

export async function runPlatformDigestTick({ now = nowInTz(getFollowupTimeZone()), connectorFor = liveConnector, platforms = PLATFORM_IDS, users = getUsers }:
  { now?: { dateKey: string; hour: number; minute: number }; connectorFor?: (platform: string) => Connector | null; platforms?: readonly string[]; users?: () => Promise<Record<string, { platform?: string; approved?: boolean; isAdmin?: boolean; followupDigests?: boolean }>> } = {}): Promise<number> {
  if (!getFollowupRemindersEnabled()) return 0;
  let sent = 0;
  for (const platform of platforms) {
    if (!usesTurnFollowups(platform) || platformSupports(platform, "proactiveDm") !== true) continue;
    const due = dueDigestSlots({ ...now, hours: getFollowupDigestHours(), firedDateFor: (h: number) => metaGet(slotKey(platform, h)) });
    if (!due.length) continue;
    const connector = connectorFor(platform);
    // Transport down: leave the markers so the slot stays due and is caught up when it returns.
    if (!connector || connector.ready?.() === false) continue;
    for (const h of due) metaSet(slotKey(platform, h), now.dateKey);
    for (const [userId, user] of Object.entries(await users())) {
      if (user?.platform !== platform || !(user.approved || user.isAdmin)) continue;
      if (!userFollowupDigestsEnabled(user)) continue;
      if (await sendPlatformDigest(connector, userId)) sent++;
    }
  }
  return sent;
}

export function startPlatformFollowupDigest(): NodeJS.Timeout {
  const timer = setInterval(() => {
    runPlatformDigestTick().catch((error: Error) => console.error("[followups] platform digest error:", error?.message || error));
  }, 60_000);
  timer.unref?.();
  return timer;
}
