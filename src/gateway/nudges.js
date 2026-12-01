// Opt-in, single-thread "no-response" nudges. The only state is a per-thread timestamp + a couple
// of flags held in memory (lost on restart, which is fine for a best-effort nudge). When the user
// who requested the bot's last reply has reminders enabled, and that reply has gone unanswered
// past the threshold (default 24h), the daemon posts ONE gentle reminder addressed to that user in
// the same thread — never scanning other channels, never persisting cross-conversation state.
import { getUser } from "../config/store.js";
import { getNoResponseReminderHours, userNudgesEnabled } from "../config/settings.js";
import { logEvent } from "../util/logger.js";
import { postNotice } from "../platforms/notify.js";
import { threadIsComplete } from "./thread-completion.js";
import { getSlackThread, slackThreadIsDone } from "./slack-threads.js";
import { sendPlatformNudge } from "./platform-followups.ts";
import { platformSupports } from "../platforms/registry.js";
import { platformOfConversation } from "../platforms/ids.js";

const threads = new Map(); // "<slug>::<threadKey>" -> { channelId, slug, threadKey, userId, lastBotTs, awaitingUser, reminded }
const key = (slug, threadKey) => `${slug}::${threadKey}`;

// How long a tracked thread may live before it's forgotten. Entries only leave the map when the
// user replies — reminded threads (and never-answered ones owned by users who never opt in) would
// otherwise accumulate forever. Well past the nudge threshold (default 24h), so nothing expires
// before its reminder is due.
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Drop entries older than the TTL. Exported for tests (pure over the passed map).
export function pruneExpired(map, nowMs, ttlMs = TTL_MS) {
  for (const [k, rec] of map) {
    if (nowMs - (rec.lastBotTs || 0) > ttlMs) map.delete(k);
  }
}

// The bot just replied in a thread → it's now (potentially) awaiting the user.
// `replyThreadKey`/`userName`: on a surface whose session key is not its native reply address
// (Teams, Google Chat), where the nudge is posted and whom its native mention names.
export function noteBotReply(channelId, slug, threadKey, userId, { map = threads, nowMs = Date.now(), replyThreadKey = undefined, userName = "" } = {}) {
  if (!slug || !threadKey || !userId) return;
  const rec = { channelId, slug, threadKey, userId, lastBotTs: nowMs, awaitingUser: true, reminded: false };
  if (replyThreadKey !== undefined) rec.replyThreadKey = String(replyThreadKey || "");
  if (userName) rec.userName = String(userName);
  map.set(key(slug, threadKey), rec);
}

// The user posted in a thread → any pending reminder is answered; stop tracking it.
export function noteUserActivity(slug, threadKey) {
  if (!slug || !threadKey) return;
  threads.delete(key(slug, threadKey));
}

function client(slack) {
  return slack?.snapshot?.().connected ? slack.getClient?.() ?? null : null;
}

// Slack threads (`followupDigests: "history"`) are verified against Slack and posted through the
// Slack client; Teams and Google Chat threads (`"turns"`) through their own live connector and
// Activity completion (platform-followups.ts), so one surface being down never holds another.
export async function sweepNudges(slack, {
  map = threads,
  nowMs = Date.now(),
  thresholdMs = getNoResponseReminderHours() * 60 * 60 * 1000,
  loadUser = getUser,
  post = postNotice,
  log = logEvent,
  platformNudge = sendPlatformNudge,
} = {}) {
  pruneExpired(map, nowMs); // TTL first, even when Slack is disconnected
  const c = client(slack);
  for (const rec of map.values()) {
    const source = platformSupports(platformOfConversation(rec.channelId), "followupDigests");
    if (source === "turns") {
      try {
        await platformNudge(rec, { nowMs, thresholdMs, loadUser, log, isCurrent: () => map.get(key(rec.slug, rec.threadKey)) === rec });
      } catch { /* one surface's failure never stops the sweep */ }
      continue;
    }
    if (source !== "history" || !c) continue;
    if (!rec.awaitingUser || rec.reminded) continue;
    if (nowMs - rec.lastBotTs < thresholdMs) continue;
    let user;
    try {
      user = await loadUser(rec.userId);
    } catch {
      user = null;
    }
    if (!userNudgesEnabled(user)) continue;
    try {
      if (await threadIsComplete(c, rec.channelId, rec.threadKey)) continue;
    } catch {
      // Unknown completion state: defer until the next sweep rather than remind a closed thread.
      continue;
    }
    // A user message/new bot reply may have replaced this entry while Slack was being read.
    if (map.get(key(rec.slug, rec.threadKey)) !== rec) continue;
    if (slackThreadIsDone(getSlackThread(rec.channelId, rec.threadKey))) continue;
    rec.reminded = true;
    rec.awaitingUser = false;
    try {
      await post(c, {
        conversationId: rec.channelId,
        threadKey: rec.threadKey,
        text: `👋 <@${rec.userId}> Just checking in — this thread's been quiet for a while. Reply here if you'd like me to keep going, or ignore this and I'll stand down.`,
      });
      await log("nudge_sent", { slug: rec.slug, channel: rec.channelId, author: rec.userId });
    } catch {
      /* couldn't post — leave it reminded so we don't retry-spam */
    }
  }
}

// Start the periodic sweep (default every 30 min). Returns the timer.
export function startNudgeSweep({ slack, intervalMs = 30 * 60 * 1000 } = {}) {
  const timer = setInterval(() => {
    sweepNudges(slack).catch((e) => console.error("[nudges] sweep error:", e?.message || e));
  }, intervalMs);
  timer.unref?.();
  console.log("[nudges] no-response reminder sweep started");
  return timer;
}
