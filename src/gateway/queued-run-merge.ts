// Merge native waiting requests without changing their author or the active turn. The queue
// owns ordering; the producer's durable payload and terminal receipts commit before it wakes
// the consumed runner. The same payload references are used by live and restart-reserved turns.
import { getDb } from "../db/index.js";
import { activeRunData, deleteActiveRun, rewriteActiveRunData } from "./active-runs-store.ts";
import { recordCompletedMessage } from "./message-receipts.ts";
import { runQueue } from "./thread-turn-owner.ts";

interface StoredInput { mergeable?: boolean; privateAccess?: boolean; authorId?: string; channelId: string; threadKey: string; request: string; text: string; attachments?: string[]; slackMessageTs?: string }

const stored = (id: string) => {
  const row = activeRunData(id);
  return row ? JSON.parse(row.data) as StoredInput : null;
};
const eligible = (previous: StoredInput | null, source: StoredInput | null) => Boolean(previous?.mergeable && source?.mergeable
  && previous.privateAccess === source.privateAccess
  && previous.authorId && previous.authorId === source.authorId
  && previous.channelId === source.channelId && previous.threadKey === source.threadKey
  && typeof previous.request === "string" && typeof source.request === "string"
  && typeof previous.text === "string" && typeof source.text === "string");

/** Only the immediately preceding waiting request can receive a merge; never a running one. */
export function canMergeQueuedRun(key: string, id: string): boolean {
  const queued = runQueue.snapshot(key).queued;
  const index = queued.findIndex(row => row.requestId === id);
  if (index < 1 || runQueue.isClearing(key)) return false;
  const previous = queued[index - 1];
  const source = queued[index];
  if (!source.authorId || previous.authorId !== source.authorId) return false;
  const handles = runQueue.handles(key);
  if (!handles.find(h => h.runId === previous.requestId)?.queuedInput || !handles.find(h => h.runId === id)?.queuedInput) return false;
  return eligible(stored(previous.requestId), stored(id));
}

export function mergeQueuedRun(key: string, id: string): boolean {
  return runQueue.mergeQueued(key, id, (previousHandle, sourceHandle, cancelReceipt) => {
    if (!previousHandle.queuedInput || !sourceHandle.queuedInput) return false;
    const db = getDb();
    db.exec("BEGIN IMMEDIATE");
    let merged;
    try {
      const previous = stored(previousHandle.runId!), source = stored(id);
      if (!previous || !source || !eligible(previous, source)) { db.exec("ROLLBACK"); return false; }
      const addition = "\n\n[Additional message merged into this queued request]\n" + source.request;
      merged = { ...previous, request: previous.request + addition, text: previous.text + addition,
        attachments: [...new Set([...(previous.attachments || []), ...(source.attachments || [])])] };
      rewriteActiveRunData(previousHandle.runId!, JSON.stringify(merged));
      recordCompletedMessage(db, source.channelId, source.slackMessageTs);
      deleteActiveRun(id);
      cancelReceipt();
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    Object.assign(previousHandle.queuedInput, merged);
    if ("stoppedPrompt" in previousHandle) previousHandle.stoppedPrompt = merged.request;
    if ("attachments" in previousHandle) previousHandle.attachments = merged.attachments;
    return true;
  });
}
