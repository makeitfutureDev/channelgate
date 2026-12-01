import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";

type AccessToken = { token?: string; expiresAt?: number } | null;
type Outcome = "renewed" | "unchanged" | "unreadable" | "nonzero-exit" | "spawn-error" | "timeout";
type Logger = { info?: (message: string) => void; warn?: (message: string) => void } | null;

// Only an allowlisted record reaches the daemon log. Child output, exception messages, paths,
// account claims and token material never do. Both harnesses share the same attempt lifecycle.
export async function runRelayRefreshTurn({ harness, spawn, read, timeoutMs, log }: {
  harness: "claude" | "codex";
  spawn: () => ChildProcess;
  read: () => AccessToken;
  timeoutMs: number;
  log: Logger;
}): Promise<void> {
  const attempt = randomUUID();
  const before = read();
  const expiry = (entry: AccessToken) => Number.isFinite(entry?.expiresAt) && Number(entry?.expiresAt) > 0
    ? Number(entry?.expiresAt) : null;
  const prefix = `[${harness}-relay] host refresh turn `;
  log?.info?.(prefix + JSON.stringify({ attempt, phase: "start", expiresBefore: expiry(before) }));
  await new Promise<void>((resolve) => {
    let finished = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (failure?: Outcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const after = read();
      const outcome = failure ?? (!after?.token ? "unreadable" : after.token !== before?.token
        || Number(after.expiresAt) > Number(before?.expiresAt) ? "renewed" : "unchanged");
      const record = prefix + JSON.stringify({ attempt, phase: "terminal", outcome,
        expiresBefore: expiry(before), expiresAfter: expiry(after) });
      if (outcome === "renewed" || outcome === "unchanged") log?.info?.(record);
      else log?.warn?.(record);
      resolve();
    };
    let child: ChildProcess;
    try { child = spawn(); }
    catch { finish("spawn-error"); return; }
    // Drain without retaining or logging potentially credential-bearing CLI diagnostics.
    child.stderr?.resume?.();
    child.on("close", (code) => {
      if (finished) return;
      if (timedOut) { finish("timeout"); return; }
      if (code !== 0) { finish("nonzero-exit"); return; }
      finish();
    });
    child.on("error", () => finish(timedOut ? "timeout" : "spawn-error"));
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); }
      catch { finish("timeout"); }
    }, timeoutMs);
    timer.unref?.();
  });
}
