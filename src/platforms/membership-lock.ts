// One conversation's membership changes, one at a time: a save of its named members or managers,
// a member leaving and the bot's own membership upkeep each run inside this lock, so a save
// validated against the current roster is never interleaved with a write that changes it. Keyed by
// the conversation id, process-local, the same for every chat system and the dashboard.
import { acquireKeyedLock } from "../util/keyed-lock.js";

const acquire = acquireKeyedLock as (namespace: string, key: string) => Promise<() => void>;

export async function withChannelMembershipLock<T>(channelId: unknown, work: () => Promise<T> | T): Promise<T> {
  const release = await acquire("channel-membership", String(channelId || ""));
  try {
    return await work();
  } finally {
    release();
  }
}
