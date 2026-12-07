// Row access to `slack_running_reactions`: one row per Slack thread root whose "running" reaction
// is, or still has to be, written. `retry_ms` is NULL once Slack has accepted the reaction, 0 when
// the write is due now, and otherwise the time of the next attempt.
// Storage only: when a reaction is wanted and what an outcome means is decided by
// src/slack/thread-running-reaction.ts.
import { getDb } from "../db/index.js";

/** The row of one thread root, when it has one. */
export function slackRunningReaction(channelId: string, threadTs: string): { retry_ms: number | null } | undefined {
  return getDb().prepare("SELECT retry_ms FROM slack_running_reactions WHERE channel_id=? AND thread_ts=?")
    .get(channelId, threadTs) as { retry_ms: number | null } | undefined;
}

/** Records (or replaces) the pending write of one thread root with the time of its next attempt. */
export function saveSlackRunningReaction(channelId: string, threadTs: string, retryMs: number): void {
  getDb().prepare("INSERT OR REPLACE INTO slack_running_reactions(channel_id, thread_ts, retry_ms) VALUES(?,?,?)")
    .run(channelId, threadTs, retryMs);
}

/** The reaction is in place: nothing left to retry. */
export function settleSlackRunningReaction(channelId: string, threadTs: string): void {
  getDb().prepare("UPDATE slack_running_reactions SET retry_ms=NULL WHERE channel_id=? AND thread_ts=?").run(channelId, threadTs);
}

/** The reaction is gone: the row goes with it. */
export function deleteSlackRunningReaction(channelId: string, threadTs: string): void {
  getDb().prepare("DELETE FROM slack_running_reactions WHERE channel_id=? AND thread_ts=?").run(channelId, threadTs);
}

/** Makes every row due now. */
export function queueAllSlackRunningReactions(): void {
  getDb().prepare("UPDATE slack_running_reactions SET retry_ms=0").run();
}

/** Up to 20 thread roots whose write is due, the longest overdue first. */
export function dueSlackRunningReactions(now: number): { channel_id: string; thread_ts: string }[] {
  return getDb().prepare("SELECT channel_id, thread_ts FROM slack_running_reactions WHERE retry_ms<=? ORDER BY retry_ms LIMIT 20")
    .all(now) as { channel_id: string; thread_ts: string }[];
}
