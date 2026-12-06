// Settings → Danger zone → Restart daemon, ported from the admin shell (public/app.js). The admin
// picks "Wait until idle" (the restart waits up to its window for ongoing work) or "Force restart"
// (interrupts active turns and jobs); cancelling sends nothing. The page then polls until the
// daemon answers with another instance id and reloads, or says why it did not.
//
// No DOM here: the caller passes the dialog, the API and the message sink, so the policy is
// testable without a browser (test/ui-settings-restart.test.ts).
import type { Api } from "../../kit/api.ts";
import type { DialogOptions } from "./context.ts";

export const RESTART_DIALOG: DialogOptions = {
  title: "Restart the daemon?",
  body: "Wait until idle allows ongoing work to finish (up to five minutes). Force restart skips the wait and interrupts active turns and jobs; an update in progress may fail.",
  confirmLabel: "Wait until idle",
  alternativeLabel: "Force restart",
  alternativeDanger: true,
};

export interface RestartDeps {
  api: Pick<Api, "get" | "post">;
  confirm(options: DialogOptions): Promise<unknown>;
  // Show a status line.
  say(text: string): void;
  reload(): void;
  every?(fn: () => void, ms: number): unknown;
  stop?(timer: unknown): void;
  now?(): number;
}

type Health = { instanceId?: string };
type Started = { id?: string; waitMs?: number };
type Status = { phase?: string; activity?: { total?: number } };

// Ask, request the chosen restart and watch it. Resolves once the request was sent (or refused, or
// cancelled); the watch keeps running on its timer. Returns the force flag sent, or null.
export async function restartDaemon(deps: RestartDeps): Promise<boolean | null> {
  const every = deps.every ?? ((fn, ms) => setInterval(fn, ms));
  const stop = deps.stop ?? (timer => clearInterval(timer as ReturnType<typeof setInterval>));
  const now = deps.now ?? Date.now;
  const choice = await deps.confirm(RESTART_DIALOG);
  if (!choice) return null;
  const force = choice === "alternative";
  let before: Health;
  let started: Started;
  try {
    before = await deps.api.get<Health>("/api/health");
    started = await deps.api.post<Started>("/api/daemon/restart", { force });
  } catch (error) {
    const body = (error as { body?: { message?: string } })?.body;
    deps.say("✗ " + (body?.message || (error as Error).message));
    return force;
  }
  deps.say(force ? "Force restart requested — active work will be interrupted…" : "Checking ongoing work…");
  const deadline = now() + (force ? 0 : Number(started.waitMs || 300_000)) + 60_000;
  const timer = every(async () => {
    try {
      const health = await deps.api.get<Health>("/api/health");
      if (health.instanceId && health.instanceId !== before.instanceId) {
        stop(timer);
        deps.say("✓ back online — reloading…");
        deps.reload();
        return;
      }
      const status = await deps.api.get<Status>(`/api/daemon/restart/status?id=${encodeURIComponent(started.id ?? "")}`);
      if (status.phase === "cancelled") {
        stop(timer);
        deps.say("Restart cancelled — ongoing work is still active.");
        return;
      }
      const total = status.activity?.total;
      if (status.phase === "waiting" && total) deps.say(`Waiting for ${total} active work signal${total === 1 ? "" : "s"}…`);
      else if (status.phase === "restarting") deps.say("Restarting…");
      else deps.say("Checking ongoing work…");
    } catch {
      deps.say("Restarting…");
    }
    if (now() >= deadline) {
      stop(timer);
      deps.say("Restart status is still unresolved — reload or check gateway activity.");
    }
  }, 2000);
  return force;
}
