// A bounded "seen this id already?" set for at-least-once transports.
//
// Google Chat's Pub/Sub delivers at-least-once, so the same Chat message can arrive twice (a
// redelivery after a slow ack, a retried publish), and Azure Bot Service retries a Teams activity it
// did not see acknowledged. Running the same turn twice is the worst possible failure here — the
// user sees two answers and pays twice — so ids are remembered for a bounded window: past `limit`
// ids the oldest is forgotten first.
export type Dedupe = {
  /** True when `id` was seen before; otherwise remembers it and answers false. An empty id is never a duplicate. */
  isDuplicate(id: string | null | undefined): boolean;
  readonly size: number;
};

export function createDedupe(limit = 500): Dedupe {
  const seen = new Set<string>();
  return {
    isDuplicate(id) {
      if (!id) return false;
      if (seen.has(id)) return true;
      seen.add(id);
      if (seen.size > limit) seen.delete(seen.values().next().value as string);
      return false;
    },
    get size() { return seen.size; },
  };
}
