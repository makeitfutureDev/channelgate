// Session identity is separate from a platform's native reply address. In a flat group chat,
// each new message starts a session; quoted user and bot messages point back to its root.
// Persist only IDs, scoped to the qualified conversation, so quotes still resolve after restart.
import { isStopActiveCommand } from "./stop-active-command.ts";
import { SESSION_SCOPED_CONTROL_COMMAND } from "../gateway/command-names.ts";
import { getDb } from "../db/index.js";
import { capabilitiesFor } from "./registry.js";

// Whether an un-threaded top-level session control on this chat system follows the message it
// quotes (the contract's `quotedControlTarget`). An unknown or missing platform is Slack's.
export function followsQuotedControl(platform) {
  return capabilitiesFor(platform).quotedControlTarget === true;
}

export function rememberReplySession(conversationId, messageId, threadKey) {
  if (!messageId) return;
  getDb().prepare(`INSERT INTO conversation_reply_sessions(conversation_id, message_id, thread_key)
    VALUES (?, ?, ?) ON CONFLICT(conversation_id, message_id) DO NOTHING`)
    .run(conversationId, messageId, threadKey);
}

// The session a message is already recorded under, when it is: `{ thread_key }` or nothing.
// A read only; nothing is remembered.
export function recordedReplySession(conversationId, messageId) {
  return getDb().prepare("SELECT thread_key FROM conversation_reply_sessions WHERE conversation_id = ? AND message_id = ?")
    .get(conversationId, messageId);
}

export function sessionKeyForMessage(message) {
  if (message.threadKey) {
    // Native reaction envelopes can identify a reply, rather than its channel root. Use a known
    // target mapping first; original inbound messages and every bot reply register their root.
    // Where the surface mints a new thread for every top-level message (`quotedControlTarget`:
    // Google Chat's unthreaded spaces and group chats), a typed session control can only reach a
    // running turn by quoting the request or the bot's reply. Only an un-threaded top-level control
    // follows the quote; ordinary work and in-thread replies keep their own thread.
    const quotedControl = followsQuotedControl(message.platform) && message.replyToId
      && message.raw?.message?.threadReply !== true && (isStopActiveCommand(message.text || "") || SESSION_SCOPED_CONTROL_COMMAND.test(String(message.text || "").trim()));
    const target = (message.trigger === "reaction" || quotedControl) && message.replyToId ? getDb().prepare(
      "SELECT thread_key FROM conversation_reply_sessions WHERE conversation_id = ? AND message_id = ?",
    ).get(message.conversationId, message.replyToId) : null;
    const key = target?.thread_key || message.threadKey;
    rememberReplySession(message.conversationId, message.messageId, key);
    return key;
  }
  if (message.kind !== "group") return message.conversationId;
  if (!message.messageId) throw new Error("Group chat message has no message id");
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const lookup = db.prepare(`SELECT thread_key FROM conversation_reply_sessions
      WHERE conversation_id = ? AND message_id = ?`);
    const existing = lookup.get(message.conversationId, message.messageId);
    const quoted = message.replyToId ? lookup.get(message.conversationId, message.replyToId) : null;
    const key = existing?.thread_key || quoted?.thread_key || `group:${message.replyToId || message.messageId}`;
    rememberReplySession(message.conversationId, message.messageId, key);
    db.exec("COMMIT");
    return key;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
