// A fork may wait in a queue or survive a restart with an excerpt already captured.
// Compare the source thread's clear marker again immediately before using that excerpt.
import { handoffAfterClear } from "./session-handoff.ts";

export type ForkBoundary = { threadKey: string; afterMs: number };

export function checkForkReplay(slug: string, boundary: ForkBoundary | undefined): void {
  if (boundary && handoffAfterClear(slug, boundary.threadKey) !== boundary.afterMs) {
    throw new Error("The source thread was cleared after this fork was requested. Start a new fork to use its current history.");
  }
}

export function checkRecoveredReplay(rec: {
  slug: string; threadKey: string; startedAt?: string | number; forkBoundary?: ForkBoundary; text?: string;
}): void {
  checkForkReplay(rec.slug, rec.forkBoundary);
  const cutoff = handoffAfterClear(rec.slug, rec.threadKey);
  const started = typeof rec.startedAt === "string" ? Date.parse(rec.startedAt) : rec.startedAt;
  if (cutoff && !(Number(started) > cutoff)) throw new Error("This queued request predates the thread's clear. Send it again to continue.");
  // Older queued Slack forks embedded a preassembled source excerpt without its source key
  // or clear marker. Its boundary cannot be verified after a restart.
  if (!rec.forkBoundary && rec.text?.includes("The quoted history below comes from that source thread; continue with the user's new request after it.\n\n[Thread context —")) {
    throw new Error("This older queued fork has no verifiable source history boundary. Start a new fork to continue.");
  }
}
