// The gateway already remembers the ids of addressed messages and its replies for quote routing.
// These ids identify candidates only. Google decides what this app may still see on each read.
import { recordedGoogleMessageIds } from "../../gateway/thread-receipts-store.ts";
import { isMessageName, isSpaceName, isThreadName } from "./api.js";

type Message = {
  name?: string; thread?: { name?: string }; createTime?: string;
  privateMessageViewer?: unknown; deleteTime?: unknown; text?: string; argumentText?: string;
};
type ReadOptions = {
  space: string; thread: string; triggerIds: string[]; triggerTime: string; signal?: AbortSignal;
  read: (name: string) => Promise<Message>;
};

export async function readRecordedThreadMessages({ space, thread, triggerIds, triggerTime, signal, read }: ReadOptions) {
  if (!isSpaceName(space) || !isThreadName(thread) || !thread.startsWith(space + "/threads/")) return [];
  const conversation = "gchat:" + space;
  const names = recordedGoogleMessageIds(conversation, thread, triggerIds, triggerTime)
    .filter(id => isMessageName(id) && id.startsWith(space + "/messages/") && !triggerIds.includes(id));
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
