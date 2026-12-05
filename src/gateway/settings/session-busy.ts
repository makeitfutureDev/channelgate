// Whether a session has work. A settings change is never refused for it, on any door: the
// settings service asks only to SAY that the request that is running finishes on what it started
// with (./wording.ts WHILE_WORKING).
import { runQueue, sessionOwnerKey } from "../thread-turn-owner.ts";
import type { SettingLane } from "./types.ts";

/**
 * With the session's lane: something is running, the session is being cleared, or a request
 * accepted for it waits outside the lane.
 *
 * Without a lane only the run queue can be read. That cannot see requests waiting outside the
 * lane (a durable inbox row, a message parked on a card), which is why the answer only ever
 * words what a door says and never decides a change.
 */
export async function sessionBusy(channelId: string, sessionKey: string, lane?: SettingLane | null): Promise<boolean> {
  if (lane) {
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
