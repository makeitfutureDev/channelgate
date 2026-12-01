import { threadIsComplete } from "./thread-completion.js";
import { beforeDeadline } from "./followup-verification.ts";

type Read = (args?: Record<string, unknown>) => Promise<unknown>;
interface CompletionClient {
  conversations: { replies: Read };
  auth?: { test?: Read };
  reactions?: { get?: Read };
}
interface PartialCheck {
  at: number;
  busy: boolean;
  progress: Record<string, unknown>;
}
// Only completed inspection pages survive a bounded attempt. This is the same resumable
// inspection used by Activity repair: no partial completion result is applied to saved state.
const partialChecks = new Map<string, PartialCheck>();
const MAX_PARTIAL_CHECKS = 500;
// Match the source follow-up retention window so daily digests can resume too. The entry
// cap bounds memory; inspection watermarks retain the existing concurrent-completion fences.
const PARTIAL_TTL_MS = 14 * 24 * 60 * 60_000;

export async function verifyFollowupCompletion(client: CompletionClient, channelId: string, threadTs: string, deadline: number): Promise<boolean> {
  const key = `${channelId}::${threadTs}`;
  for (const [id, check] of partialChecks) {
    if (!check.busy && Date.now() - check.at > PARTIAL_TTL_MS) partialChecks.delete(id);
  }
  const check = partialChecks.get(key) || { at: Date.now(), busy: false, progress: {} };
  if (check.busy) throw new Error("Follow-up inspection already in progress");
  if (!partialChecks.has(key) && partialChecks.size >= MAX_PARTIAL_CHECKS) {
    const oldestIdle = [...partialChecks].find(([, entry]) => !entry.busy);
    if (!oldestIdle) throw new Error("Follow-up inspection capacity exceeded");
    partialChecks.delete(oldestIdle[0]);
  }
  partialChecks.set(key, check);
  check.busy = true;
  check.at = Date.now();
  const bounded = {
    conversations: { replies: (args: Record<string, unknown>) => beforeDeadline(() => client.conversations.replies(args), deadline) },
    auth: client.auth?.test ? { test: () => beforeDeadline(() => client.auth!.test!(), deadline) } : undefined,
    reactions: client.reactions?.get ? { get: (args: Record<string, unknown>) => beforeDeadline(() => client.reactions!.get!(args), deadline) } : undefined,
  };
  try {
    const complete = await threadIsComplete(bounded, channelId, threadTs, { maxPages: 2, deadline, progress: check.progress });
    partialChecks.delete(key);
    return complete;
  } catch (error) {
    if (!(error instanceof Error) || !/budget exceeded/.test(error.message)) partialChecks.delete(key);
    throw error;
  } finally {
    check.busy = false;
  }
}
