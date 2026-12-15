export { markHandoffClear, handoffAfterClear, handoffCursor, finishHandoff } from "./session-handoff-store.ts";

// An empty response can also mean the provider was temporarily unavailable. The adapter
// returns no text in either case. Preserve the earliest gap for this audience until it can
// read a nonempty excerpt, even when the other audience continues in the meantime.
export function trackHandoffRead(read: (afterMs?: number) => Promise<string>) {
  let retryFrom: number | null = null;
  return {
    async fetch(afterMs = 0): Promise<string> {
      const excerpt = await read(afterMs).catch(() => "");
      if (!excerpt) retryFrom = Math.min(retryFrom ?? afterMs, afterMs);
      else if (retryFrom != null && afterMs <= retryFrom) retryFrom = null;
      return excerpt;
    },
    retryFrom: () => retryFrom,
  };
}
