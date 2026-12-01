// Bounded, oldest-first verification shared by requested reports and scheduled digests.
export const FOLLOWUP_CHECK_LIMIT = 50;
export const FOLLOWUP_CHECK_CONCURRENCY = 3;
export const FOLLOWUP_CHECK_BUDGET_MS = 5_000;

export async function beforeDeadline<T>(read: () => Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Follow-up verification budget exceeded");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Follow-up verification budget exceeded")), remaining);
      }),
    ]);
    if (Date.now() >= deadline) throw new Error("Follow-up verification budget exceeded");
    return result;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyFollowups<T>(
  candidates: T[],
  isComplete: (candidate: T, deadline: number) => Promise<boolean>,
  { limit = 25, budgetMs = FOLLOWUP_CHECK_BUDGET_MS, startIndex = 0 } = {},
): Promise<{ pending: T[]; unverified: number; nextIndex: number | null }> {
  const pending: T[] = [];
  const deadline = Date.now() + budgetMs;
  let checked = 0;
  let cursor = 0;
  while (cursor < candidates.length && cursor < FOLLOWUP_CHECK_LIMIT && pending.length < limit && Date.now() < deadline) {
    const size = Math.min(FOLLOWUP_CHECK_CONCURRENCY, limit - pending.length, FOLLOWUP_CHECK_LIMIT - cursor);
    const batch = Array.from({ length: Math.min(size, candidates.length - cursor) },
      (_, i) => candidates[(startIndex + cursor + i) % candidates.length]!);
    cursor += batch.length;
    const results = await Promise.allSettled(batch.map((candidate) =>
      beforeDeadline(() => isComplete(candidate, deadline), deadline)));
    let timedOut = false;
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status !== "fulfilled") {
        if (result.reason instanceof Error && /budget exceeded/.test(result.reason.message)) timedOut = true;
        continue;
      }
      checked++;
      if (!result.value) pending.push(batch[i]!);
    }
    if (timedOut) break;
  }
  // Return display order to oldest-first even when continuing a previously exhausted budget.
  const order = new Map(candidates.map((candidate, i) => [candidate, i]));
  pending.sort((a, b) => order.get(a)! - order.get(b)!);
  return { pending, unverified: candidates.length - checked,
    nextIndex: pending.length < limit && cursor < candidates.length ? (startIndex + cursor) % candidates.length : null };
}

export function uncheckedFollowupsNote(count: number): string {
  return count ? `I couldn’t check ${count} thread${count === 1 ? "" : "s"} right now. Please try again shortly.` : "";
}
