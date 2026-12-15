// Chat's receipt table maps addressed messages and delivered replies to their original thread.
// A later queued trigger must never extend how far back its predecessor's handoff can read.
import { getDb } from "../db/index.js";

export function recordedGoogleMessageIds(conversation: string, thread: string, triggerIds: string[], triggerTime: string): string[] {
  const db = getDb();
  // Cut at the incoming receipt when present, including when a later turn is already queued.
  const current = db.prepare("SELECT rowid FROM conversation_reply_sessions WHERE conversation_id=? AND thread_key=? AND message_id=?");
  const cuts = triggerIds.map(id => current.get(conversation, thread, id)?.rowid).filter((v): v is number => typeof v === "number");
  if (!cuts.length && !Number.isFinite(Date.parse(triggerTime))) return [];
  const records = db.prepare(`SELECT message_id FROM conversation_reply_sessions
    WHERE conversation_id=? AND thread_key=? AND rowid < ? AND message_id GLOB 'spaces/*/messages/*'
    ORDER BY rowid DESC LIMIT ?`).all(conversation, thread, cuts.length ? Math.min(...cuts) : Number.MAX_SAFE_INTEGER, 12) as {message_id: string}[];
  return records.map(row => row.message_id);
}
