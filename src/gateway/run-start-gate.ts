// What a run does about a gateway that is shutting down.
//
// server.js releases the control socket and the egress proxy the moment the stop signal arrives,
// then drains for up to thirty seconds. A run that STARTS in that window, or FAILS in it, is
// meeting the gateway's own exit: the engine could reach neither the gateway's tools nor the
// network. Reported as an answer it read "egress proxy unavailable ... switch egress to bridge",
// after every license and harness of the selection had failed the same way, and an API job was
// stored as failed with no notice (qa073 API-007). So such a run WAITS (`waitOutShutdown`): the
// process exits when the drain ends and the run's durable record (an active-run row, a running
// API job, a schedule run, a background job) is recovered by the next start exactly like a run
// the exit interrupted mid-flight.
import { isForceStopping, waitOutShutdown } from "./shutdown.js";

export interface RunStartGateDeps {
  forceStopping(): boolean;
  holdForShutdown(): Promise<void> | null;
}

const LIVE: RunStartGateDeps = { forceStopping: isForceStopping, holdForShutdown: () => waitOutShutdown() };

/**
 * The gate every run passes before anything of it starts: at the first stage, before the run
 * environment is prepared, before each attempt and before a retry in place. In the final exit
 * phase it throws (nothing may start between the last sweep and the exit); from the moment a
 * shutdown begins it waits.
 */
export async function assertRuntimeCanStart(deps: RunStartGateDeps = LIVE): Promise<void> {
  if (deps.forceStopping()) {
    throw Object.assign(new Error("Gateway is completing a forced shutdown"), { name: "AbortError" });
  }
  const held = deps.holdForShutdown();
  if (held) await held;
}

/**
 * Called with a turn's failure before anything records it. During the drain the failure is the
 * exit's, not the engine's, so the turn waits for the restart instead of failing. A person's
 * stop is an answer and passes; so does the final exit phase, which every caller already
 * handles (`isForceStopping`).
 */
export async function holdFailureDuringShutdown(error: unknown, signal?: AbortSignal | null, deps: RunStartGateDeps = LIVE): Promise<void> {
  if (signal?.aborted || (error as { name?: string } | null)?.name === "AbortError") return;
  if (deps.forceStopping()) return;
  const held = deps.holdForShutdown();
  if (held) await held;
}
