// What a conversation's Google Drive sync says about itself, in words: whether the scheduled sync
// is armed (the global switch and the service-account key are separate admin-only Settings, so a
// folder link alone does nothing until both are set), and what the daemon's last sync pass did.
// Read by the agent's Drive tools (src/mcp/tools/channel-admin.js) and by the settings layer's
// Drive folder setting (./settings/workspace.ts).
import { getDriveSyncEnabled, getDriveSyncKeyFile, getDriveSyncKeyJson } from "../config/settings.js";

/** A daemon drive-sync status ({ running, runningSince, last }), as src/gateway/drivesync.js reports it. */
export interface DriveSyncStatus {
  running?: boolean;
  runningSince?: number;
  last?: { ok?: boolean; at: number; firstRun?: boolean; unreachable?: string | null; summary?: string } | null;
}

/** What must be fixed before a linked folder can sync, when the last pass could not reach the Drive folder; else "". */
export function driveSyncBlockedBy(status: DriveSyncStatus | null | undefined): string {
  const last = status?.running ? null : status?.last;
  return last && !last.ok && last.unreachable ? "the problem the last pass reported (below) is fixed" : "";
}

// Human wording for a daemon drive-sync status ({ running, runningSince, last }).
export function describeDriveSyncStatus(status: DriveSyncStatus | null | undefined): string {
  if (!status) return "";
  const when = (ms: number | undefined) => new Date(ms as number).toISOString().replace(/\.\d+Z$/, "Z");
  if (status.running) return `⏳ A sync pass is running now (started ${when(status.runningSince)}).`;
  const last = status.last;
  if (!last) return "No sync pass has run since the gateway last started.";
  const first = last.firstRun ? " (first full resync)" : "";
  return last.ok
    ? `✔️ Last sync succeeded at ${when(last.at)}${first}.`
    : `⚠️ Last sync failed at ${when(last.at)}${first}: ${last.summary || "unknown error"}`;
}

// Advisory one-liner: is the scheduled sync actually armed right now? (folder link aside.)
// `blocked` names what must be fixed first when this folder is known not to be reachable (a failed
// connection test, a last pass that could not open it): the line then never promises a sync.
export function driveSyncStatusLine({ linked = true, blocked = "" }: { linked?: boolean; blocked?: string } = {}): string {
  const enabled = (getDriveSyncEnabled as () => boolean)();
  const hasKey = Boolean(((getDriveSyncKeyJson as () => string)() || "").trim() || ((getDriveSyncKeyFile as () => string)() || "").trim());
  if (enabled && hasKey) {
    if (linked && blocked) return `⚠️ Drive sync is enabled and a service-account key is configured, but this folder will not sync until ${blocked}. The link is stored.`;
    return linked
      ? "Drive sync is enabled and a service-account key is configured — this folder will sync on the next sweep."
      : "Drive sync is enabled and a service-account key is configured. Link a folder to this channel to enable its sync.";
  }
  const missing: string[] = [];
  if (!enabled) missing.push("the global switch is OFF");
  if (!hasKey) missing.push("no service-account key is configured");
  return `⚠️ Not syncing yet — ${missing.join(" and ")} (an admin sets these in Settings → Google Drive sync).`;
}
