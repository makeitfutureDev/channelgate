// Row access for `platform_own_messages`: the messages the gateway posted itself in one session of
// a Microsoft Teams or Google Chat conversation, recorded as they are posted (the shared intake's
// replies, question cards, delegated answers). `/delete` removes these where the chat system lets
// an app remove only its own messages (src/gateway/delete-command.ts). Ids only, never text.
import { getDb } from "../db/index.js";

/** Record one message the gateway posted in `sessionKey` of `conversationId` (the namespaced id). */
export function recordOwnMessage(conversationId: string, messageId: string, sessionKey: string, postedMs = Date.now()): void {
  if (!conversationId || !messageId || !sessionKey) return;
  getDb().prepare(`INSERT INTO platform_own_messages(conversation_id, message_id, session_key, posted_ms)
    VALUES (?, ?, ?, ?) ON CONFLICT(conversation_id, message_id) DO NOTHING`).run(conversationId, messageId, sessionKey, postedMs);
}

/** The gateway's own messages of one session, newest first. */
export function ownMessagesOf(conversationId: string, sessionKey: string): string[] {
  if (!conversationId || !sessionKey) return [];
  return (getDb().prepare(`SELECT message_id FROM platform_own_messages WHERE conversation_id = ? AND session_key = ?
    ORDER BY posted_ms DESC, rowid DESC`).all(conversationId, sessionKey) as { message_id: string }[]).map((row) => row.message_id);
}

/** Forget one recorded message: it was removed, or it is gone already. */
export function forgetOwnMessage(conversationId: string, messageId: string): void {
  getDb().prepare("DELETE FROM platform_own_messages WHERE conversation_id = ? AND message_id = ?").run(conversationId, messageId);
}
