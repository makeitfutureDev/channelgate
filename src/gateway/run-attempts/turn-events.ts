// Which of a turn's engine events reach the caller: a progress report is shown only to a caller
// that asked for one and only outside Lean. The integrations stage (run-stages/environment.ts)
// reads the same rule for the MCP payload; gateway/run.js builds the turn's scoped handler with it.
import type { TurnEvent } from "../turn-request.ts";

export function progressReportIsVisible({ progressReport = false, clean = false }: { progressReport?: boolean; clean?: boolean } = {}): boolean {
  return Boolean(progressReport) && !clean;
}

export function createScopedRunEventHandler(onEvent: ((event: TurnEvent) => unknown) | undefined, options: { progressReport?: boolean; clean?: boolean } = {}) {
  const progressReportEnabled = progressReportIsVisible(options);
  return (event: TurnEvent) => {
    if (!progressReportEnabled && (event?.kind === "report_progress" || event?.kind === "reply_blocks")) return;
    return onEvent?.(event);
  };
}
