// Personal Activity index. Ownership comes from the Slack root or an admitted fork/voice root's
// durable creation record; participants have independent visibility without acquiring ownership.
// Runtime state stays in its existing tables; this index keeps bounded root previews and
// explicit completion/outcome facts.
import { activeNativeTurns, inactiveActivityRecord, onVisibleTurnStarted } from "./thread-turn-view.ts";
import { getDb, fromJson } from "../db/index.js";
import { slackThreadFor, isSlackTs } from "../platforms/thread-keys.ts";
import { messageHasCompletionReaction } from "./completion-reactions.js";
import { notifyThreadChanged } from "./thread-changes.js";
import { isOwnSlackPost } from "./slack-own-posts.ts";

export function getSlackThread(channelId, threadTs) {
  return getDb().prepare("SELECT * FROM slack_threads WHERE channel_id = ? AND thread_ts = ?").get(channelId, threadTs) || null;
}

// Called only by /fork after Slack creates its new root, with the authenticated requester.
// Do not infer fork ownership from root text, mentions, session history or a runtime author.
export function indexSlackFork({ channelId, slug, threadTs, sourceThreadTs, creatorId, botUserId, title }) {
  if (!channelId || !slug || !isSlackTs(threadTs) || !isSlackTs(sourceThreadTs)
    || threadTs === sourceThreadTs || !creatorId || !botUserId || creatorId === botUserId) return null;
  const at = Math.floor(Number(threadTs) * 1000);
  getDb().prepare(`INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms,last_message_ms,agent_engaged,fork_source_ts,fork_bot_user_id)
    VALUES(?,?,?,?,?,?,?,1,?,?) ON CONFLICT(channel_id,thread_ts) DO UPDATE SET
    starter_id=excluded.starter_id,title=excluded.title,agent_engaged=1,
    fork_source_ts=excluded.fork_source_ts,fork_bot_user_id=excluded.fork_bot_user_id
    WHERE slack_threads.starter_id='' AND slack_threads.fork_source_ts='' AND slack_threads.voice_bot_user_id=''`)
    .run(channelId, threadTs, slug, creatorId, String(title || "Fork").replace(/\s+/g, " ").trim().slice(0, 160), at, at, sourceThreadTs, botUserId);
  const row = getSlackThread(channelId, threadTs);
  if (row?.starter_id !== creatorId || row.fork_source_ts !== sourceThreadTs || row.fork_bot_user_id !== botUserId) return null;
  ensureSlackThreadOwnerParticipant(row);
  notifyThreadChanged({ channelId, threadTs });
  return row;
}

// Called only after the voice manager successfully creates a Slack root for its authenticated
// caller. Root text and mentions never establish caller ownership of a bot message.
export function indexSlackVoiceThread({ channelId, slug, threadTs, creatorId, botUserId, title }) {
  if (!channelId || !slug || !isSlackTs(threadTs) || !creatorId || !botUserId || creatorId === botUserId) return null;
  const at = Math.floor(Number(threadTs) * 1000);
  getDb().prepare(`INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms,last_message_ms,agent_engaged,voice_bot_user_id)
    VALUES(?,?,?,?,?,?,?,1,?) ON CONFLICT(channel_id,thread_ts) DO UPDATE SET
    starter_id=excluded.starter_id,title=excluded.title,agent_engaged=1,voice_bot_user_id=excluded.voice_bot_user_id
    WHERE slack_threads.starter_id='' AND slack_threads.fork_source_ts='' AND slack_threads.voice_bot_user_id=''`)
    .run(channelId, threadTs, slug, creatorId, String(title || "Voice conversation").replace(/\s+/g, " ").trim().slice(0, 160), at, at, botUserId);
  const row = getSlackThread(channelId, threadTs);
  if (row?.starter_id !== creatorId || row.voice_bot_user_id !== botUserId || row.fork_source_ts) return null;
  ensureSlackThreadOwnerParticipant(row);
  notifyThreadChanged({ channelId, threadTs });
  return row;
}

// All readers/actions use the same check against a freshly fetched Slack root. Ordinary bot
// messages remain excluded, even if they imitate /fork's text or mention the viewer.
// A root the gateway opened for a person may be posted under that person's name and picture, and
// Slack returns such a post with the app's bot id and NO `user`: it is still verified as this
// bot's own post (isOwnSlackPost), never accepted for being a bot message at a saved timestamp.
export function slackThreadRootOwner(channelId, root) {
  if (!root || !isSlackTs(root.ts) || root.subtype === "tombstone") return "";
  const row = getSlackThread(channelId, root.ts);
  const botRoot = Boolean(root.bot_id) || root.subtype === "bot_message";
  if (row?.fork_source_ts) {
    return botRoot && isOwnSlackPost(root, row.fork_bot_user_id) ? row.starter_id : "";
  }
  if (row?.voice_bot_user_id) {
    return botRoot && isOwnSlackPost(root, row.voice_bot_user_id) ? row.starter_id : "";
  }
  return root.user && !botRoot ? root.user : "";
}

export function indexSlackThread({ channelId, slug, root, agentEngaged = false }) {
  if (!channelId || !slug) return null;
  const owner = slackThreadRootOwner(channelId, root);
  if (!owner) return null;
  const previous = getSlackThread(channelId, root.ts);
  const title = String(root.text || "").replace(/<@[A-Z0-9]+>/g, "").replace(/\s+/g, " ").trim().slice(0, 160) || "Conversation with attachments";
  const rootDone = messageHasCompletionReaction(root) ? 1 : 0;
  const lastMessage = Math.floor(Number(root.latest_reply || root.ts) * 1000);
  getDb().prepare(`INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms,root_done,last_message_ms,agent_engaged)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(channel_id,thread_ts) DO UPDATE SET
    starter_id=excluded.starter_id,
    title=CASE WHEN session_title!='' THEN session_title WHEN fork_source_ts!='' OR voice_bot_user_id!='' THEN title ELSE excluded.title END,slug=excluded.slug,
    agent_engaged=MAX(agent_engaged,excluded.agent_engaged),
    last_message_ms=MAX(last_message_ms,excluded.last_message_ms)`)
    .run(channelId, root.ts, slug, owner, title, Math.floor(Number(root.ts) * 1000), rootDone, lastMessage, agentEngaged === true ? 1 : 0);
  const current = getSlackThread(channelId, root.ts);
  ensureSlackThreadOwnerParticipant(current);
  if (!previous || ["starter_id", "title", "slug", "agent_engaged", "last_message_ms"].some((key) => previous[key] !== current[key])) {
    notifyThreadChanged({ channelId, threadTs: root.ts });
  }
  return current;
}

// Slack already authenticated this metadata event. Only update known owned roots; an event
// never creates ownership/engagement or starts a run. Activity readers still authorize viewers.
export function renameSlackThread({ channelId, threadTs, title, eventTs } = {}) {
  if (!channelId || !isSlackTs(threadTs) || !isSlackTs(eventTs) || typeof title !== "string") return false;
  const clean = title.trim().slice(0, 200);
  const timestamp = Number(eventTs);
  if (!clean || !Number.isFinite(timestamp) || timestamp <= 0) return false;
  const previous = getSlackThread(channelId, threadTs);
  if (!previous?.starter_id) return false;
  const changed = getDb().prepare(`UPDATE slack_threads SET title=?,session_title=?,session_title_ts=?
    WHERE channel_id=? AND thread_ts=? AND starter_id!='' AND session_title_ts<?`)
    .run(clean, clean, timestamp, channelId, threadTs, timestamp).changes;
  if (changed && previous.title !== clean) notifyThreadChanged({ channelId, threadTs });
  return Boolean(changed);
}

export async function trackSlackThread(client, { channelId, slug, threadKey, messageTs, participantId = "" }) {
  const threadTs = slackThreadFor(threadKey);
  if (!threadTs) return;
  try {
    if (!getSlackThread(channelId, threadTs)) {
      const page = await client.conversations.replies({ channel: channelId, ts: threadTs, limit: 1 });
      const root = page?.ok !== false && page?.messages?.find((m) => m.ts === threadTs);
      if (!root || !indexSlackThread({ channelId, slug, root, agentEngaged: true })) return;
    }
    markSlackThreadEngaged(channelId, threadTs);
    if (participantId) recordSlackThreadParticipation(channelId, threadTs, participantId, messageTs);
    // Discovery updates activity; the raw human-message observer owns reopening.
    const at = Math.floor(Number(messageTs) * 1000);
    if (Number.isFinite(at)) getDb().prepare(`UPDATE slack_threads SET updated_ms=MAX(updated_ms,?),
      last_message_ms=MAX(last_message_ms,?),
      error_ms=CASE WHEN ? > error_ms THEN 0 ELSE error_ms END
      WHERE channel_id=? AND thread_ts=?`).run(at, at, at, channelId, threadTs);
    notifyThreadChanged({ channelId, threadTs });
  } catch { /* discovery must never break an admitted request */ }
}

export function recordSlackThreadOutcome(channelId, threadKey, { error = false, at = Date.now() } = {}) {
  const threadTs = slackThreadFor(threadKey);
  if (!threadTs) return;
  try {
    getDb().prepare("UPDATE slack_threads SET agent_engaged=1,updated_ms=MAX(updated_ms,?),error_ms=? WHERE channel_id=? AND thread_ts=?")
      .run(at, error ? at : 0, channelId, threadTs);
    notifyThreadChanged({ channelId, threadTs });
  } catch { /* best-effort status, not a run admission gate */ }
}

export function setSlackThreadDone(channelId, threadTs, userId, done, at = Date.now()) {
  if (done && slackThreadIsLive(channelId, threadTs)) return false;
  const changed = Boolean(getDb().prepare("UPDATE slack_threads SET done_ms=?,later_ms=0,updated_ms=MAX(updated_ms,?),completion_marker_retry_ms=? WHERE channel_id=? AND thread_ts=? AND starter_id=?")
    .run(done ? at : -at, at, at, channelId, threadTs, userId).changes);
  if (changed) {
    if (done) writeSlackThreadCompletionDismissed(channelId, threadTs, userId, at);
    else clearSlackThreadCompletionDismissals(channelId, threadTs, at);
    notifyThreadChanged({ channelId, threadTs });
  }
  return changed;
}

// A personal postponement is durable display state, never a cancellation or a timer.
export function setSlackThreadLater(channelId, threadTs, userId, later, at = Date.now()) {
  const changed = Boolean(getDb().prepare(`UPDATE slack_threads SET later_ms=?,
    done_ms=CASE WHEN ? THEN ? ELSE done_ms END,updated_ms=MAX(updated_ms,?),
    completion_marker_retry_ms=?
    WHERE channel_id=? AND thread_ts=? AND starter_id=?`)
    .run(later ? at : 0, later ? 1 : 0, -at, at, at, channelId, threadTs, userId).changes);
  if (changed) {
    if (later) clearSlackThreadCompletionDismissals(channelId, threadTs, at);
    notifyThreadChanged({ channelId, threadTs });
  }
  return changed;
}

export function updateSlackThreadRootCompletion(channelId, root, { reactionAt = 0, reopenedAt = 0, completed = messageHasCompletionReaction(root), lastMessageMs = 0, inspectedAt = 0, completionUserIds, completionActorMessageTs, completionParticipants, legacyBotOnlyCompletion = false, legacyCompletionMarkerUser = "" } = {}) {
  if (!root?.ts) return;
  const previous = getSlackThread(channelId, root.ts);
  const done = completed ? 1 : 0;
  const checkedAt = inspectedAt || Date.now();
  // Passive reads have no reaction timestamp and cannot outrank an explicit Reopen.
  // Keep the actual added-event watermark independently of cached evidence: a Home read may
  // observe the check before its event arrives, and accepted messages may arrive out of order.
  getDb().prepare(`UPDATE slack_threads SET root_reaction_ms=MAX(root_reaction_ms,?),
    root_done=CASE WHEN ?>=checked_ms THEN ? ELSE root_done END,checked_ms=MAX(checked_ms,?),
    last_message_ms=CASE WHEN ?>0 THEN
      CASE WHEN ?>=checked_ms AND last_message_ms<=? THEN ? ELSE last_message_ms END
      ELSE MAX(last_message_ms,?) END,
    completion_marker_retry_ms=CASE WHEN (?>=checked_ms AND root_done!=?) OR ?>root_reaction_ms
      THEN ? ELSE completion_marker_retry_ms END
    WHERE channel_id=? AND thread_ts=?`)
    .run(done ? reactionAt : 0, checkedAt, done, checkedAt, inspectedAt, checkedAt, inspectedAt, lastMessageMs, lastMessageMs, checkedAt, done, done ? reactionAt : 0, Date.now(), channelId, root.ts);
  const current = getSlackThread(channelId, root.ts);
  reconcileHistoricalCompletion(current, { completionUserIds, completionActorMessageTs, completionParticipants, inspectedAt, legacyBotOnlyCompletion, legacyCompletionMarkerUser });
  if (slackThreadIsDone(previous) && !slackThreadIsDone(current)) clearSlackThreadCompletionDismissals(channelId, root.ts, reopenedAt || reactionAt || checkedAt);
  if (current && ["root_done", "root_reaction_ms", "last_message_ms"].some((key) => previous?.[key] !== current[key])) {
    notifyThreadChanged({ channelId, threadTs: root.ts });
  }
}

export function recordSlackThreadMessage(channelId, threadKey, messageTs, { human = false } = {}) {
  const threadTs = slackThreadFor(threadKey);
  const at = Math.floor(Number(messageTs) * 1000);
  if (!threadTs || !isSlackTs(messageTs) || !Number.isFinite(at)) return false;
  // A fresh human prompt overrides completion just like explicit Reopen. Keep reaction
  // evidence, but fence it behind the prompt's timestamp so passive scans cannot re-close
  // the thread. Bot replies/outcomes, duplicates and older deliveries do not reopen it.
  const reopened = human && getDb().prepare(`UPDATE slack_threads SET done_ms=-?,
    updated_ms=MAX(updated_ms,?),completion_marker_retry_ms=?
    WHERE channel_id=? AND thread_ts=? AND
      (done_ms>0 OR (root_done=1 AND (done_ms>=0 OR root_reaction_ms>ABS(done_ms))))
      AND ?>MAX(ABS(done_ms),root_reaction_ms) AND ?>CAST(thread_ts AS REAL)*1000`)
    .run(at, at, Date.now(), channelId, threadTs, at, at).changes > 0;
  // Keep the saved clock until its durable cleanup has succeeded.
  const resumed = human && getDb().prepare(`UPDATE slack_threads SET later_ms=0,
    updated_ms=MAX(updated_ms,?),completion_marker_retry_ms=?
    WHERE channel_id=? AND thread_ts=? AND later_ms>0 AND later_ms<?`)
    .run(at, Date.now(), channelId, threadTs, at).changes > 0;
  const changed = getDb().prepare("UPDATE slack_threads SET last_message_ms=? WHERE channel_id=? AND thread_ts=? AND last_message_ms<?")
    .run(at, channelId, threadTs, at).changes;
  if (reopened) clearSlackThreadCompletionDismissals(channelId, threadTs, at);
  if (changed || resumed || reopened) notifyThreadChanged({ channelId, threadTs });
  return Boolean(resumed || reopened);
}

export function slackThreadIsDone(row) {
  return Boolean(row && (row.done_ms > 0 || (row.root_done && (row.done_ms >= 0 || row.root_reaction_ms > Math.abs(row.done_ms)))));
}

// ── Root markers (src/slack/thread-done-marker.js) ──────────────────────────────────────────
// The columns that track the bot's own Later clock and Done check mark on a thread root. They
// only record what was (or still has to be) written to Slack; the Done/Later choice itself is the
// columns above, and the marker module decides when each of these is called.

// `name` is the emoji the clock goes on with ('' = the built-in one): it comes off under that name.
export function markSlackThreadLaterMarker(channelId, threadTs, name = "") {
  getDb().prepare("UPDATE slack_threads SET later_marker=1, later_marker_name=? WHERE channel_id=? AND thread_ts=?")
    .run(name, channelId, threadTs);
}

export function clearSlackThreadLaterMarker(channelId, threadTs) {
  getDb().prepare("UPDATE slack_threads SET later_marker=0 WHERE channel_id=? AND thread_ts=?")
    .run(channelId, threadTs);
}

// The account whose check mark mirrors completion, so its reaction is never read as a person's choice.
// `name` is the emoji that mark is written with ('' = the built-in check mark); undefined keeps
// the one recorded.
export function setSlackThreadCompletionMirrorUser(channelId, threadTs, userId, name) {
  if (name === undefined) {
    getDb().prepare("UPDATE slack_threads SET completion_mirror_user=? WHERE channel_id=? AND thread_ts=?")
      .run(userId, channelId, threadTs);
    return;
  }
  getDb().prepare("UPDATE slack_threads SET completion_mirror_user=?, done_marker_name=? WHERE channel_id=? AND thread_ts=?")
    .run(userId, name, channelId, threadTs);
}

// The marker write is settled, unless the stored choice changed since `row` was read.
export function clearSlackThreadMarkerRetryIfUnchanged(channelId, threadTs, row) {
  getDb().prepare("UPDATE slack_threads SET completion_marker_retry_ms=0 WHERE channel_id=? AND thread_ts=? AND done_ms=? AND root_done=? AND root_reaction_ms=? AND later_ms=?")
    .run(channelId, threadTs, row.done_ms, row.root_done, row.root_reaction_ms, row.later_ms);
}

export function scheduleSlackThreadMarkerRetry(channelId, threadTs, retryMs) {
  getDb().prepare("UPDATE slack_threads SET completion_marker_retry_ms=? WHERE channel_id=? AND thread_ts=?")
    .run(retryMs, channelId, threadTs);
}

// Threads whose marker write is outstanding and due, the longest overdue first.
export function slackThreadsWithMarkerRetryDue(now, limit) {
  return getDb().prepare("SELECT * FROM slack_threads WHERE completion_marker_retry_ms>0 AND completion_marker_retry_ms<=? ORDER BY completion_marker_retry_ms LIMIT ?").all(now, limit);
}

// Retain a discovery tombstone so a bot-started/deleted thread cannot starve older history.
export function skipSlackThreadCandidate({ channelId, slug, threadTs }) {
  getDb().prepare(`INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms,checked_ms)
    VALUES(?,?,?,'','',?,?) ON CONFLICT(channel_id,thread_ts) DO UPDATE SET starter_id='',title='',checked_ms=excluded.checked_ms`)
    .run(channelId, threadTs, slug, Math.floor(Number(threadTs) * 1000), Date.now());
  notifyThreadChanged({ channelId, threadTs });
}

function ensureSlackThreadOwnerParticipant(row) {
  if (!row?.starter_id) return;
  getDb().prepare(`INSERT INTO slack_thread_participants(channel_id,thread_ts,user_id,last_own_message_ts)
    VALUES(?,?,?,?) ON CONFLICT DO NOTHING`).run(row.channel_id, row.thread_ts, row.starter_id, row.thread_ts);
}

export function getSlackThreadParticipant(channelId, threadTs, userId) {
  return getDb().prepare("SELECT * FROM slack_thread_participants WHERE channel_id=? AND thread_ts=? AND user_id=?")
    .get(channelId, threadTs, userId) || null;
}

export function isSlackThreadParticipant(channelId, threadTs, userId) {
  return Boolean(userId && getDb().prepare(`SELECT 1 FROM slack_thread_participants p
    JOIN slack_threads t USING(channel_id,thread_ts)
    WHERE p.channel_id=? AND p.thread_ts=? AND p.user_id=? AND t.starter_id!=''`)
    .get(channelId, threadTs, userId));
}

// Call only for an authorized, original human message. An own-message watermark and the
// hide time fence both Slack envelope duplicates and a delayed first indexing of that message.
export function recordSlackThreadParticipation(channelId, threadKey, userId, messageTs) {
  const threadTs = slackThreadFor(threadKey);
  if (!userId || !threadTs || !isSlackTs(messageTs)) return false;
  const changed = getDb().prepare(`INSERT INTO slack_thread_participants(channel_id,thread_ts,user_id,last_own_message_ts,historical_completion_checked)
    SELECT channel_id,thread_ts,?,?,1 FROM slack_threads WHERE channel_id=? AND thread_ts=? AND starter_id!=''
    ON CONFLICT(channel_id,thread_ts,user_id) DO UPDATE SET
      last_own_message_ts=excluded.last_own_message_ts,
      hidden_ms=CASE WHEN CAST(CAST(excluded.last_own_message_ts AS REAL)*1000 AS INTEGER)>hidden_ms THEN 0 ELSE hidden_ms END,
      dismissed_ms=CASE WHEN CAST(CAST(excluded.last_own_message_ts AS REAL)*1000 AS INTEGER)>dismissed_ms THEN 0 ELSE dismissed_ms END,
      historical_completion_checked=1
    WHERE CAST(excluded.last_own_message_ts AS REAL)>CAST(last_own_message_ts AS REAL)`)
    .run(userId, String(messageTs), channelId, threadTs).changes;
  if (changed) notifyThreadChanged({ channelId, threadTs });
  return Boolean(changed);
}

// Any turn that starts in a done thread reopens it, like a fresh human prompt does: a running
// thread is never done, and the person marks it done again after the work stops. The ✅ root
// marker is reconciled by the existing marker worker (completion_marker_retry_ms).
export function reopenSlackThreadForWork(channelId, threadTs, at = Date.now()) {
  if (!isSlackTs(threadTs)) return false;
  const reopened = getDb().prepare(`UPDATE slack_threads SET done_ms=-?,
    updated_ms=MAX(updated_ms,?),completion_marker_retry_ms=?
    WHERE channel_id=? AND thread_ts=? AND
      (done_ms>0 OR (root_done=1 AND (done_ms>=0 OR root_reaction_ms>ABS(done_ms))))
      AND ?>MAX(ABS(done_ms),root_reaction_ms)`)
    .run(at, at, Date.now(), channelId, threadTs, at).changes > 0;
  if (reopened) {
    clearSlackThreadCompletionDismissals(channelId, threadTs, at);
    notifyThreadChanged({ channelId, threadTs });
  }
  return reopened;
}
onVisibleTurnStarted(({ channelId, threadTs }, at) => {
  if (isSlackTs(threadTs)) reopenSlackThreadForWork(channelId, threadTs, at);
});

function clearSlackThreadCompletionDismissals(channelId, threadTs, at) {
  getDb().prepare("UPDATE slack_threads SET completion_reopened_ms=MAX(completion_reopened_ms,?) WHERE channel_id=? AND thread_ts=?")
    .run(at, channelId, threadTs);
  getDb().prepare("UPDATE slack_thread_participants SET dismissed_ms=0,historical_completion_checked=1 WHERE channel_id=? AND thread_ts=?")
    .run(channelId, threadTs);
}

// The authenticated action/reaction caller must already be a participant. Do not let a
// delayed completion event archive newer own work or an explicitly reopened work cycle.
export function markSlackThreadCompletionDismissed(channelId, threadTs, userId, at = Date.now()) {
  const changed = writeSlackThreadCompletionDismissed(channelId, threadTs, userId, at);
  if (changed) notifyThreadChanged({ channelId, threadTs });
  return changed;
}

function writeSlackThreadCompletionDismissed(channelId, threadTs, userId, at) {
  if (!Number.isSafeInteger(at) || at <= 0) return false;
  const row = getSlackThread(channelId, threadTs);
  if (!slackThreadIsDone(row) || at <= row.completion_reopened_ms || (row.done_ms < 0 && at <= Math.abs(row.done_ms))) return false;
  const changed = getDb().prepare(`UPDATE slack_thread_participants SET dismissed_ms=MAX(dismissed_ms,?),historical_completion_checked=1
    WHERE channel_id=? AND thread_ts=? AND user_id=?
      AND CAST(CAST(last_own_message_ts AS REAL)*1000 AS INTEGER)<?`)
    .run(at, channelId, threadTs, userId, at).changes;
  return Boolean(changed);
}

// Capture before the asynchronous Slack read. A newly admitted own message, Reopen or modern
// completion consumes this flag independently, so a late read cannot override that choice.
export function pendingSlackThreadCompletionParticipants(channelId, threadTs) {
  return getDb().prepare(`SELECT user_id,last_own_message_ts FROM slack_thread_participants
    WHERE channel_id=? AND thread_ts=? AND historical_completion_checked=0`).all(channelId, threadTs);
}

function reconcileHistoricalCompletion(row, { completionUserIds, completionActorMessageTs, completionParticipants, inspectedAt, legacyBotOnlyCompletion, legacyCompletionMarkerUser }) {
  if (!row || !Array.isArray(completionUserIds) || !Array.isArray(completionParticipants)
    || !Number.isSafeInteger(inspectedAt) || inspectedAt <= 0 || inspectedAt < row.checked_ms) return;
  const actors = new Set(completionUserIds);
  const mayDismiss = slackThreadIsDone(row) && !row.completion_reopened_ms && row.done_ms >= 0;
  let changed = false;
  const write = getDb().prepare(`UPDATE slack_thread_participants
    SET historical_completion_checked=1,dismissed_ms=CASE WHEN ? THEN MAX(dismissed_ms,?) ELSE dismissed_ms END
    WHERE channel_id=? AND thread_ts=? AND user_id=? AND historical_completion_checked=0 AND last_own_message_ts=?`);
  for (const participant of completionParticipants) {
    // This narrow compatibility case preserves the old owner's archive for a legacy bot-only
    // root marker. It does not attribute that bot reaction to a human or affect new rows.
    const legacyOwner = legacyBotOnlyCompletion && row.root_done && row.done_ms === 0 && !row.root_reaction_ms
      && participant.user_id === row.starter_id && participant.last_own_message_ts === row.thread_ts;
    // Slack supplies no reaction timestamp. A check on a message predates no message it
    // reacts to; newer own work after that message is ambiguous and remains visible.
    const actorAfterOwnMessage = actors.has(participant.user_id)
      && Number(completionActorMessageTs?.[participant.user_id]) >= Number(participant.last_own_message_ts);
    const dismiss = mayDismiss && (actorAfterOwnMessage || legacyOwner) && participant.user_id !== row.completion_mirror_user
      && Math.floor(Number(participant.last_own_message_ts) * 1000) < inspectedAt;
    const updated = write.run(dismiss ? 1 : 0, inspectedAt, row.channel_id, row.thread_ts,
      participant.user_id, participant.last_own_message_ts).changes > 0;
    if (updated && dismiss && legacyOwner && legacyCompletionMarkerUser) {
      getDb().prepare("UPDATE slack_threads SET historical_completion_marker_user=? WHERE channel_id=? AND thread_ts=?")
        .run(legacyCompletionMarkerUser, row.channel_id, row.thread_ts);
    }
    changed ||= updated;
  }
  if (changed) notifyThreadChanged({ channelId: row.channel_id, threadTs: row.thread_ts });
}

export function setSlackThreadHidden(channelId, threadTs, userId, hidden, at = Date.now()) {
  if (!Number.isSafeInteger(at) || at <= 0 || !isSlackThreadParticipant(channelId, threadTs, userId)) return false;
  const changed = getDb().prepare(`UPDATE slack_thread_participants SET hidden_ms=CASE WHEN ? THEN
    MAX(?,hidden_ms,CAST(CAST(last_own_message_ts AS REAL)*1000 AS INTEGER)) ELSE 0 END
    WHERE channel_id=? AND thread_ts=? AND user_id=?`)
    .run(hidden ? 1 : 0, at, channelId, threadTs, userId).changes;
  if (changed) notifyThreadChanged({ channelId, threadTs });
  return Boolean(changed);
}

export function slackThreadsForUser(userId) {
  return getDb().prepare(`SELECT t.*,p.hidden_ms,p.dismissed_ms,p.last_own_message_ts,p.historical_completion_checked FROM slack_threads t
    JOIN slack_thread_participants p USING(channel_id,thread_ts)
    WHERE p.user_id=? AND t.starter_id!='' ORDER BY t.updated_ms DESC,t.thread_ts DESC`).all(userId);
}

// Reconstruct runtime state without importing the engine/spawn graph into App Home.
export function slackThreadRuntime({ pendingApprovals = [] } = {}) {
  const db = getDb();
  const states = new Map();
  const add = (rec, state) => {
    const thread = slackThreadFor(rec?.slackThreadTs || rec?.threadKey || rec?.threadTs);
    if (!rec?.channelId || !thread) return;
    const key = `${rec.channelId}::${thread}`;
    const prev = states.get(key);
    if (!prev || state === "waiting") states.set(key, state);
  };
  for (const turn of activeNativeTurns()) add(turn, "working");
  for (const row of db.prepare("SELECT id, data FROM active_runs").all()) {
    const rec = fromJson(row.data, {}) || {};
    if (inactiveActivityRecord(row.id, rec)) continue;
    // Queued-message controls are optional: the accepted run owns the runtime state.
    // Ignore even orphaned controls so a stale card cannot manufacture a blocker or clock.
    if (rec.awaitingChoice && rec.queuedRunId) continue;
    add(rec, rec.awaitingChoice ? "waiting" : "working");
  }
  for (const row of db.prepare("SELECT data FROM bg_jobs").all()) add(fromJson(row.data, {}), "working");
  for (const row of db.prepare("SELECT data FROM question_requests WHERE status='pending'").all()) add(fromJson(row.data, {}), "waiting");
  for (const row of db.prepare("SELECT data FROM approval_requests WHERE status IN ('pending','executing')").all()) {
    const rec = fromJson(row.data, {}) || {};
    add(rec.action || rec, "waiting");
  }
  for (const rec of pendingApprovals) add(rec, "waiting");
  return states;
}

// Earliest accepted-run start per thread, for Activity's "running for" clock. Waiting turns
// (awaitingChoice) are excluded: their clock belongs to the person, not the agent.
export function slackThreadWorkingSince() {
  const db = getDb();
  const since = new Map();
  const add = (rec) => {
    const thread = slackThreadFor(rec?.slackThreadTs || rec?.threadKey || rec?.threadTs);
    const at = Number(rec?.startedAt);
    if (!rec?.channelId || !thread || rec.awaitingChoice || !Number.isSafeInteger(at) || at <= 0) return;
    const key = `${rec.channelId}::${thread}`;
    if (!since.has(key) || at < since.get(key)) since.set(key, at);
  };
  for (const turn of activeNativeTurns()) add(turn);
  for (const row of db.prepare("SELECT id, data FROM active_runs").all()) {
    const rec = fromJson(row.data, {}) || {};
    if (!inactiveActivityRecord(row.id, rec)) add(rec);
  }
  for (const row of db.prepare("SELECT data FROM bg_jobs").all()) add(fromJson(row.data, {}) || {});
  return since;
}

export function slackThreadStatus(row, runtime) {
  // A thread that is running (or waiting on a person inside a run) is not done: live work
  // outranks a completion or Later marker, which applies again only after the work ends.
  const live = runtime.get(`${row.channel_id}::${row.thread_ts}`);
  if (live) return live;
  if (slackThreadIsDone(row)) return "done";
  if (row.later_ms > 0) return "later";
  return row.error_ms ? "error" : "idle";
}

// True while a turn, queued request, background job or pending question/approval keeps this
// thread live. Marking it done is refused then: the person marks it done after it stops.
export function slackThreadIsLive(channelId, threadTs) {
  return slackThreadRuntime().has(`${channelId}::${threadTs}`);
}

// True while a background job or agent launched from this thread has not been delivered: the
// agent still works there, between turns.
export function slackThreadHasBackgroundWork(channelId, threadTs) {
  for (const row of getDb().prepare("SELECT data FROM bg_jobs").all()) {
    const rec = fromJson(row.data, {}) || {};
    if (rec.channelId === channelId && slackThreadFor(rec.slackThreadTs || rec.threadKey || rec.threadTs) === threadTs) return true;
  }
  return false;
}

// Live-only discovery: an accepted/queued turn can precede the ordinary root index write.
// Shell jobs and historical sessions must not turn unrelated conversations into agent threads.
export function liveSlackThreadCandidates() {
  const candidates = new Map();
  for (const table of ["active_runs", "bg_jobs"]) {
    for (const row of getDb().prepare(`SELECT data FROM ${table}`).all()) {
      const rec = fromJson(row.data, {}) || {};
      if (table === "bg_jobs" && rec.kind !== "agent") continue;
      const threadTs = slackThreadFor(rec.slackThreadTs || rec.threadKey || rec.threadTs);
      if (!rec.channelId || !threadTs || getSlackThread(rec.channelId, threadTs)) continue;
      candidates.set(`${rec.channelId}::${threadTs}`, { channelId: rec.channelId, threadTs });
    }
  }
  return [...candidates.values()].sort((a, b) => Number(b.threadTs) - Number(a.threadTs));
}

// Observation alone is not participation: ordinary human follow-ups and unrelated bots are
// recorded too. Only gateway sessions/runs, agent jobs, and the gateway-specific aiInvolved bit
// establish engagement. The marker survives session clearing and runtime-row cleanup.
export function markSlackThreadEngaged(channelId, threadTs) {
  const changed = getDb().prepare("UPDATE slack_threads SET agent_engaged=1 WHERE channel_id=? AND thread_ts=? AND agent_engaged=0")
    .run(channelId, threadTs).changes;
  if (changed) notifyThreadChanged({ channelId, threadTs });
}

function engagementEvidence() {
  const db = getDb();
  const bySlug = new Map();
  const byChannel = new Map();
  for (const row of db.prepare("SELECT slug,thread_key FROM sessions WHERE trim(session_id) != ''").all()) {
    const threadTs = slackThreadFor(row.thread_key);
    if (threadTs) bySlug.set(`${row.slug}::${threadTs}`, { slug: row.slug, threadTs });
  }
  for (const table of ["followup_threads", "active_runs", "bg_jobs"]) {
    for (const row of db.prepare(`SELECT data FROM ${table}`).all()) {
      const rec = fromJson(row.data, {}) || {};
      if (table === "followup_threads" && rec.aiInvolved !== true) continue;
      if (table === "bg_jobs" && rec.kind !== "agent") continue;
      const threadTs = slackThreadFor(rec.slackThreadTs || rec.threadTs || rec.threadKey);
      if (rec.channelId && threadTs) byChannel.set(`${rec.channelId}::${threadTs}`, { channelId: rec.channelId, threadTs });
    }
  }
  return { bySlug, byChannel };
}

export function isSlackThreadEligible(row, evidence = engagementEvidence()) {
  if (!row?.starter_id) return false;
  if (row.agent_engaged === 1) return true;
  const engaged = evidence.bySlug.has(`${row.slug}::${row.thread_ts}`) || evidence.byChannel.has(`${row.channel_id}::${row.thread_ts}`);
  if (engaged) markSlackThreadEngaged(row.channel_id, row.thread_ts);
  return engaged;
}

export function eligibleSlackThreadsForUser(userId) {
  const rows = slackThreadsForUser(userId);
  // Engagement evidence scans every session and run row. Rows already marked engaged (nearly
  // all of them, since eligibility marks them) never need it, so build it only when one doesn't.
  let evidence = null;
  return rows.filter((row) => row?.agent_engaged === 1 ? Boolean(row.starter_id) : isSlackThreadEligible(row, evidence ||= engagementEvidence()));
}

export function slackThreadCandidates(channels) {
  const evidence = engagementEvidence();
  const bySlug = new Map(channels.map((c) => [c.slug, c]));
  const byId = new Map(channels.map((c) => [c.channelId, c]));
  const candidates = new Map();
  const add = (entry, threadTs) => {
    if (!entry) return;
    const { channelId, slug } = entry;
    if (getSlackThread(channelId, threadTs)) {
      markSlackThreadEngaged(channelId, threadTs);
      return;
    }
    candidates.set(`${channelId}::${threadTs}`, { channelId, slug, threadTs });
  };
  for (const row of evidence.bySlug.values()) add(bySlug.get(row.slug), row.threadTs);
  for (const row of evidence.byChannel.values()) add(byId.get(row.channelId), row.threadTs);
  return [...candidates.values()].sort((a, b) => Number(b.threadTs) - Number(a.threadTs));
}

// Every thread the agent took part in within ONE channel, newest first, with its live status:
// what "search everything in this channel" reads. Who may see them is the caller's access check.
// EVERY thread, one query on the primary key's channel prefix: the caller lists a bounded number
// and counts the rest (src/gateway/conversation-counts.ts), so it is never handed a page as the
// whole. `threadKey` reads that one thread only.
export function slackThreadsInChannel(channelId, { threadKey = "" } = {}) {
  const runtime = slackThreadRuntime();
  let evidence = null;
  const rows = threadKey
    ? getDb().prepare(`SELECT * FROM slack_threads WHERE channel_id=? AND thread_ts=? AND starter_id!=''`).all(channelId, String(threadKey))
    : getDb().prepare(`SELECT * FROM slack_threads WHERE channel_id=? AND starter_id!='' ORDER BY last_message_ms DESC, updated_ms DESC, thread_ts DESC`).all(channelId);
  return rows
    .filter((row) => row.agent_engaged === 1 || isSlackThreadEligible(row, evidence ||= engagementEvidence()))
    .map((row) => ({ ...row, status: slackThreadStatus(row, runtime) }));
}
