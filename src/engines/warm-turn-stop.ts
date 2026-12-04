// A turn's AbortSignal is the ONE stop contract every engine honours: the cold Claude runner and
// Codex kill their process group when it fires, and so must a warm (persistent) Claude session.
// Before this, the warm pool only checked the signal while a turn waited for its thread's chain;
// once the turn was in flight, only Slack's stop — which also called abortPooled — ended it. An
// HTTP run API stop, the shared chat-command stop, a loop stop and a steer abort the signal alone,
// so the warm turn (and every tool process under it) kept running.

export function stoppedTurnError(cause?: unknown): Error {
  return Object.assign(new Error("Claude run was stopped before it finished."), {
    name: "AbortError",
    cause,
    details: { engine: "claude", explicitStop: true },
  });
}

// Run one in-flight warm turn so that aborting `signal` terminates the session that carries it
// (a process-group kill that takes the turn's tool processes with it; the pool evicts the dead
// session, exactly as abortPooled does). The turn then rejects as an explicit stop.
export async function runStoppableTurn<T>(session: { terminate(): void }, signal: AbortSignal | null | undefined, send: () => Promise<T>): Promise<T> {
  if (signal?.aborted) throw stoppedTurnError();
  const onAbort = () => session.terminate();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await send();
  } catch (error) {
    if (signal?.aborted) throw stoppedTurnError(error);
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}
