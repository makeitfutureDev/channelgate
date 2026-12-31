// The newest message a person sent the agent in a thread, as Activity's "Last message" column
// shows it: a one-line preview of bounded length beside the thread's row in the index that holds
// it (`slack_threads`, or `platform_threads` for the chat systems whose threads the gateway
// indexes itself), with the message it came from so an older delivery never replaces a newer one.
//
// Only a message an admitted person addressed to the agent is recorded (the callers decide that):
// a mention, a direct message, or a request the gateway posted for them from a voice call or
// their own direct message. Nothing is read back from a chat system's history, so a thread shows
// no preview until its next such message. Who may see a row is the Activity feed's own check on
// every snapshot; this module only keeps the words.
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db/index.js";
import { isSlackTs, slackThreadFor } from "../platforms/thread-keys.ts";
import { notifyThreadChanged } from "./thread-changes.js";

export const USER_MESSAGE_PREVIEW_CHARS = 200;
/** What a message with files and no words reads as. */
export const ATTACHMENTS_ONLY_PREVIEW = "Message with attachments";

/** One line of at most USER_MESSAGE_PREVIEW_CHARS characters; "" when there is nothing to show. */
export function userMessagePreview(text: unknown, { attachments = false }: { attachments?: boolean } = {}): string {
  const line = (typeof text === "string" ? text : "").replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
  if (!line) return attachments ? ATTACHMENTS_ONLY_PREVIEW : "";
  const chars = [...line];
  return chars.length > USER_MESSAGE_PREVIEW_CHARS ? `${chars.slice(0, USER_MESSAGE_PREVIEW_CHARS - 1).join("").trimEnd()}…` : line;
}

/** A person's message in a thread of the default chat system's index. True when the row changed:
 *  the thread is indexed and the message is newer than the one recorded. */
export function recordSlackThreadUserMessage(channelId: string, threadKey: string, messageTs: string, text: unknown,
  { attachments = false }: { attachments?: boolean } = {}): boolean {
  const threadTs = slackThreadFor(threadKey), preview = userMessagePreview(text, { attachments });
  if (!channelId || !threadTs || !isSlackTs(messageTs) || !preview) return false;
  const changed = getDb().prepare(`UPDATE slack_threads SET last_user_text=?,last_user_ts=?
    WHERE channel_id=? AND thread_ts=? AND starter_id!='' AND CAST(? AS REAL)>CAST(last_user_ts AS REAL)`)
    .run(preview, String(messageTs), channelId, threadTs, String(messageTs)).changes > 0;
  if (changed) notifyThreadChanged({ channelId, threadTs });
  return changed;
}

/** The recorded message was edited: its new words replace the preview. Any other message's edit
 *  changes nothing. */
export function reviseSlackThreadUserMessage(channelId: string, threadKey: string, messageTs: string, text: unknown,
  { attachments = false }: { attachments?: boolean } = {}): boolean {
  const threadTs = slackThreadFor(threadKey), preview = userMessagePreview(text, { attachments });
  if (!channelId || !threadTs || !isSlackTs(messageTs)) return false;
  const changed = getDb().prepare(`UPDATE slack_threads SET last_user_text=?
    WHERE channel_id=? AND thread_ts=? AND last_user_ts=? AND last_user_text!=?`)
    .run(preview, channelId, threadTs, String(messageTs), preview).changes > 0;
  if (changed) notifyThreadChanged({ channelId, threadTs });
  return changed;
}

/** The recorded message was deleted: its words go, and its place in time stays so that an older
 *  message is not shown as the newest. */
export function forgetSlackThreadUserMessage(channelId: string, threadKey: string, messageTs: string): boolean {
  return reviseSlackThreadUserMessage(channelId, threadKey, messageTs, "");
}

/** A person's message in a thread of the gateway's own index, at `at` (epoch ms). The caller owns
 *  the transaction, on the connection it hands over, and the change notice
 *  (src/gateway/platform-threads.js saveThreadMessage). */
export function recordPlatformThreadUserMessage(db: DatabaseSync, channelId: string, threadKey: string, at: number, text: unknown,
  { attachments = false }: { attachments?: boolean } = {}): boolean {
  const preview = userMessagePreview(text, { attachments });
  if (!channelId || !threadKey || !Number.isSafeInteger(at) || at <= 0 || !preview) return false;
  return db.prepare(`UPDATE platform_threads SET last_user_text=?,last_user_ms=?
    WHERE channel_id=? AND thread_ts=? AND ?>=last_user_ms`).run(preview, at, channelId, threadKey, at).changes > 0;
}
