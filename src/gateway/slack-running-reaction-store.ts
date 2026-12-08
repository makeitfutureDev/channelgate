// Row access to `slack_running_reactions`: one row per Slack thread root that carries, or still
// has to get or lose, the bot's status reaction. `shown` says which one may be on the root
// ("running" while the agent works, "pending" once it finished and the thread waits for a
// person, "none" when the root carries neither and is only due another look). `retry_ms` is
// NULL once Slack holds exactly that reaction, 0 when a write is due now, and otherwise the
// time of the next attempt. `name` is the emoji that reaction was written with: an administrator
// may change the emoji, and a marker comes off under the name it went on with.
// Storage only: which reaction is wanted and what an outcome means is decided by
// src/slack/thread-running-reaction.ts.
import { getDb } from "../db/index.js";

export type ShownReaction = "running" | "pending";
/** What a row says is on the root: one of the two reactions, or nothing yet. */
export type RootMarker = ShownReaction | "none";
export interface RunningReactionRow { retry_ms: number | null; shown: RootMarker; name: string }

/** The row of one thread root, when it has one. */
export function slackRunningReaction(channelId: string, threadTs: string): RunningReactionRow | undefined {
  const row = getDb().prepare("SELECT retry_ms, shown, name FROM slack_running_reactions WHERE channel_id=? AND thread_ts=?")
    .get(channelId, threadTs) as { retry_ms: number | null; shown: string; name: string } | undefined;
  return row && { retry_ms: row.retry_ms, shown: row.shown === "pending" || row.shown === "none" ? row.shown : "running", name: row.name };
}

/** Records (or replaces) the outstanding write of one thread root with the time of its next attempt. */
export function saveSlackRunningReaction(channelId: string, threadTs: string, retryMs: number, shown: RootMarker = "running", name = ""): void {
  getDb().prepare("INSERT OR REPLACE INTO slack_running_reactions(channel_id, thread_ts, retry_ms, shown, name) VALUES(?,?,?,?,?)")
    .run(channelId, threadTs, retryMs, shown, name);
}

/** The reaction is in place: nothing left to retry. */
export function settleSlackRunningReaction(channelId: string, threadTs: string): void {
  getDb().prepare("UPDATE slack_running_reactions SET retry_ms=NULL WHERE channel_id=? AND thread_ts=?").run(channelId, threadTs);
}

/** The reaction is gone: the row goes with it. */
export function deleteSlackRunningReaction(channelId: string, threadTs: string): void {
  getDb().prepare("DELETE FROM slack_running_reactions WHERE channel_id=? AND thread_ts=?").run(channelId, threadTs);
}

/** Makes every "running" row due now: a pending marker in place needs no second look. */
export function queueAllSlackRunningReactions(): void {
  getDb().prepare("UPDATE slack_running_reactions SET retry_ms=0 WHERE shown='running'").run();
}

/** The roots whose working marker is in place (up to 200): a turn holds it, or background work does. */
export function settledRunningSlackReactions(): { channel_id: string; thread_ts: string }[] {
  return getDb().prepare("SELECT channel_id, thread_ts FROM slack_running_reactions WHERE shown='running' AND retry_ms IS NULL LIMIT 200")
    .all() as { channel_id: string; thread_ts: string }[];
}

/**
 * Up to 20 thread roots to look at: those whose write is due, the longest overdue first, then
 * those whose marker is in place under another emoji than `names` says it has now.
 */
export function dueSlackRunningReactions(now: number, names: Record<ShownReaction, string>): { channel_id: string; thread_ts: string }[] {
  return getDb().prepare(`SELECT channel_id, thread_ts FROM slack_running_reactions
    WHERE retry_ms<=? OR (retry_ms IS NULL AND ((shown='running' AND name NOT IN ('', ?)) OR (shown='pending' AND name NOT IN ('', ?))))
    ORDER BY retry_ms IS NULL, retry_ms LIMIT 20`)
    .all(now, names.running, names.pending) as { channel_id: string; thread_ts: string }[];
}
