// The gateway already remembers the ids of addressed messages and its replies for quote routing.
// These ids identify candidates only. Google decides what this app may still see on each read.
import { getDb } from "../../db/index.js";
import { isMessageName, isSpaceName, isThreadName } from "./api.js";

type Message = {
  name?: string; thread?: { name?: string }; createTime?: string;
  privateMessageViewer?: unknown; deleteTime?: unknown; text?: string; argumentText?: string;
};
type ReadOptions = {
  space: string; thread: string; triggerIds: string[]; triggerTime: string; signal?: AbortSignal;
  read: (name: string) => Promise<Message>;
};
const LIMIT = 12;

export async function readRecordedThreadMessages({ space, thread, triggerIds, triggerTime, signal, read }: ReadOptions) {
  if (!isSpaceName(space) || !isThreadName(thread) || !thread.startsWith(space + "/threads/")) return [];
  const conversation = "gchat:" + space;
  const db = getDb();
  // Cut at the incoming receipt when present, including when a later turn is already queued.
  // Never look up a reaction's synthetic id or any other space's message.
  const current = db.prepare("SELECT rowid FROM conversation_reply_sessions WHERE conversation_id=? AND thread_key=? AND message_id=?");
  const cuts = triggerIds.map(id => current.get(conversation, thread, id)?.rowid).filter((v): v is number => typeof v === "number");
  if (!cuts.length && !Number.isFinite(Date.parse(triggerTime))) return [];
  const records = db.prepare(`SELECT message_id FROM conversation_reply_sessions
    WHERE conversation_id=? AND thread_key=? AND rowid < ? AND message_id GLOB 'spaces/*/messages/*'
    ORDER BY rowid DESC LIMIT ?`).all(conversation, thread, cuts.length ? Math.min(...cuts) : Number.MAX_SAFE_INTEGER, LIMIT) as {message_id: string}[];
  const names = records.map(row => row.message_id).filter(id => isMessageName(id) && id.startsWith(space + "/messages/") && !triggerIds.includes(id));
  const visible: Message[] = [];
  for (let i = 0; i < names.length && !signal?.aborted; i += 3) {
    const rows = await Promise.all(names.slice(i, i + 3).map(async name => {
      try {
        const message = await read(name);
        if (message?.name === name && message.thread?.name === thread && !message.privateMessageViewer &&
            !message.deleteTime && Number.isFinite(Date.parse(message.createTime || ""))) return message;
      } catch { /* Missing, deleted or unreadable receipts cannot contribute any text. */ }
      return null;
    }));
    for (const row of rows) if (row) visible.push(row);
  }
  return visible.sort((a, b) => Date.parse(a.createTime!) - Date.parse(b.createTime!));
}
