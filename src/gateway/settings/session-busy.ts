// Whether a session has work: the question a door asks before it changes what the session runs
// on, and the one the settings service asks first (and again directly before the write) on a
// door that refuses a change while the session works.
import { runQueue, sessionOwnerKey } from "../thread-turn-owner.ts";
import type { SettingLane } from "./types.ts";

/**
 * With the session's lane this is the rule the typed commands always had: something is running,
 * the session is being cleared, or a request accepted for it waits outside the lane.
 *
 * Without a lane only the run queue can be read. That cannot see requests waiting outside the
 * lane (a durable inbox row, a message parked on a card), so a door without a lane never refuses
 * a change on this answer (DoorPreserve.whenBusy "refuse" needs the lane): it uses it only to
 * word what it says.
 */
export async function sessionBusy(channelId: string, sessionKey: string, lane?: SettingLane | null): Promise<boolean> {
  if (lane) {
    // The work is read at once after the wait, so a caller that then saves with no await in
    // between cannot race a request that is just starting.
    const waiting = await lane.waiting();
    return laneHasWork(lane) || waiting.count > 0;
  }
  const key = sessionOwnerKey(channelId, sessionKey);
  return runQueue.count(key) > 0 || runQueue.isClearing(key);
}

/** What holds the lane right now, read synchronously. */
export function laneHasWork(lane: SettingLane): boolean {
  const work = lane.work();
  return Boolean(work.active.length || work.clearing);
}
