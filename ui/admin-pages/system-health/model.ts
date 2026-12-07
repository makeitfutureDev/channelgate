// System health, as numbers and words: what each card, chart and status line of the page says,
// computed from the answers with no DOM, so it is tested in Node (test/ui-system-health.test.ts).
// The page (../system-health.ts) only turns these into elements.
//
// A measurement the server did not send is unknown ("—"), never zero, and a chart never invents
// evenly spaced history: time is the horizontal scale, and a missing metric breaks its line.
import type { EngineCheck, GatewayHealth, HealthCollection, HealthHardware, HealthPeaks, HealthPoint, HealthSample, StorageForecast, TransportState } from "../../contracts/system-health.ts";

export const RANGES = ["live", "1h", "24h", "7d", "30d"] as const;
export type Range = typeof RANGES[number];
export const isRange = (value: unknown): value is Range => (RANGES as readonly unknown[]).includes(value);

export const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export const number = (value: unknown, digits = 1) => (finite(value) ? value.toFixed(digits) : "—");
export const percent = (value: unknown) => (finite(value) ? `${number(value)}%` : "—");
export const time = (value: unknown) => {
  if (!value || (typeof value !== "number" && typeof value !== "string")) return "—";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : "—";
};

export function healthBytes(value: unknown): string {
  if (!finite(value)) return "—";
  const unit = value >= 1024 ** 4 ? 4 : value >= 1024 ** 3 ? 3 : value >= 1024 ** 2 ? 2 : value >= 1024 ? 1 : 0;
  return `${number(value / 1024 ** unit)} ${["B", "KiB", "MiB", "GiB", "TiB"][unit]}`;
}

export type Severity = "unknown" | "normal" | "warning" | "critical";
export function storageSeverity(value: unknown): Severity {
  return !finite(value) ? "unknown" : value >= 95 ? "critical" : value >= 85 ? "warning" : "normal";
}

export function forecastCopy(forecast: StorageForecast | null | undefined): { title: string; detail: string } {
  if (!forecast || ["insufficient_data", "insufficient_history"].includes(String(forecast.status))) {
    return { title: "Building the storage trend", detail: "Not enough measured history for a capacity forecast yet." };
  }
  if (forecast.status === "full") return { title: "Storage is full", detail: "Free space or increase capacity." };
  if (finite(forecast.daysToFull)) {
    return { title: `About ${Math.max(0, Math.round(forecast.daysToFull))} days to capacity`,
      detail: `${healthBytes(forecast.bytesPerDay)} growth per day over ${number(forecast.observedDays, 0)} measured days. Estimate assumes the same growth and capacity.` };
  }
  if (["stable", "declining", "no_growth"].includes(String(forecast.status))) {
    return { title: "No projected capacity limit", detail: `Measured usage is stable or declining across ${number(forecast.observedDays, 0)} days. Future growth can change this.` };
  }
  return { title: "Forecast unavailable", detail: "A reliable projection is not available for the collected history." };
}

// ---------------------------------------------------------------------------------------------
// The status line and the notice above the metrics.

// The last sample is stale when it is older than three sample intervals (15 seconds at least).
export function isStale(sample: HealthSample | null | undefined, collection: HealthCollection | undefined, now: number): boolean {
  return !!sample && finite(sample.timestamp) && now - sample.timestamp > Math.max(15_000, (collection?.sampleIntervalMs || 5_000) * 3);
}

// "<what>: <why>" for every answer that failed, then the collector's own error and staleness.
export function problems(errors: Readonly<Record<string, string>>, collection: HealthCollection | undefined, stale: boolean): string[] {
  const out = Object.entries(errors).map(([key, error]) => `${key}: ${error}`);
  if (collection?.error) out.push(`Collector: ${collection.error}`);
  if (stale) out.push("The last sample is stale. Displayed values are from the timestamp below.");
  return out;
}

export function statusText({ paused, problems: count, sample, loading }: { paused: boolean; problems: number; sample: boolean; loading: boolean }): string {
  return paused ? "Paused" : count ? "Updates interrupted" : sample ? "Live · every 5s" : loading ? "Connecting…" : "Awaiting first sample";
}

export function storageAlert(sample: HealthSample | null | undefined): { text: string; critical: boolean } | null {
  const severity = storageSeverity(sample?.storagePercent);
  if (!sample || (severity !== "warning" && severity !== "critical")) return null;
  return {
    critical: severity === "critical",
    text: `Storage ${severity === "critical" ? "critical" : "above 85%"} · ${percent(sample.storagePercent)} used on ${sample.storagePath || "the gateway filesystem"}. ${healthBytes(sample.storageAvailableBytes)} available. Review disk usage and plan capacity.`,
  };
}

// ---------------------------------------------------------------------------------------------
// The metric cards.

export interface Metric { label: string; value: string; detail: string; meter: number; tone: string; state: string }

const meterOf = (value: unknown) => (finite(value) ? Math.min(100, Math.max(0, value)) : 0);

export function metrics(sample: HealthSample | null | undefined): Metric[] {
  const severity = storageSeverity(sample?.storagePercent);
  const load = sample?.logicalCpus && finite(sample.load1) ? sample.load1 / sample.logicalCpus * 100 : null;
  return [
    { label: "CPU usage", value: percent(sample?.cpuPercent), detail: `${sample?.logicalCpus ?? "—"} logical CPUs`, meter: meterOf(sample?.cpuPercent), tone: "", state: "" },
    { label: "Memory", value: percent(sample?.memoryPercent), detail: `${healthBytes(sample?.memoryUsedBytes)} of ${healthBytes(sample?.memoryTotalBytes)}`,
      meter: meterOf(sample?.memoryPercent), tone: "sh-memory", state: "" },
    { label: "Storage", value: percent(sample?.storagePercent), detail: `${healthBytes(sample?.storageUsedBytes)} used · ${healthBytes(sample?.storageAvailableBytes)} available`,
      meter: meterOf(sample?.storagePercent), tone: `sh-${severity}`, state: severity === "unknown" ? "" : severity },
    { label: "System load", value: number(sample?.load1, 2), detail: `${number(sample?.load5, 2)} / ${number(sample?.load15, 2)} at 5 / 15 min`, meter: meterOf(load), tone: "", state: "" },
  ];
}

// The selected period's highest values: measured from the live samples, or the history's own.
export function peaksOf(range: Range, points: readonly HealthPoint[], history: { peaks?: HealthPeaks } | null | undefined): HealthPeaks | undefined {
  if (range !== "live") return history?.peaks;
  const peak = (field: keyof HealthPeaks) => {
    const values = points.map(point => point[field]).filter(finite);
    return values.length ? Math.max(...values) : null;
  };
  return { cpuPercent: peak("cpuPercent"), memoryPercent: peak("memoryPercent"), load1: peak("load1"), storagePercent: peak("storagePercent") };
}

export function peakFacts(peaks: HealthPeaks | undefined): [string, string][] {
  return [["CPU", percent(peaks?.cpuPercent)], ["RAM", percent(peaks?.memoryPercent)], ["System load (1 min)", number(peaks?.load1, 2)], ["Storage", percent(peaks?.storagePercent)]];
}

export function collectionFacts(collection: HealthCollection | undefined, sample: HealthSample | null | undefined): [string, string][] {
  return [
    ["Live sampling", collection ? `${number((collection.sampleIntervalMs ?? NaN) / 1000, 0)} seconds` : "—"],
    ["Persisted aggregates", collection ? `${number((collection.aggregateIntervalMs ?? NaN) / 1000, 0)} seconds` : "—"],
    ["Resource retention", collection ? `${collection.resourceRetentionDays} days` : "—"],
    ["Storage retention", collection ? `${collection.storageRetentionDays} days` : "—"],
    ["Last persisted", time(collection?.lastPersistedAt)],
    ["Swap in use", `${healthBytes(sample?.swapUsedBytes)} / ${healthBytes(sample?.swapTotalBytes)}`],
  ];
}

// ---------------------------------------------------------------------------------------------
// Charts.

export interface ChartLine { cls: string; d: string }
export interface ChartTarget { label: string; x: number; dots: { cx: number; cy: number; cls: string }[] }
export interface ChartModel {
  width: number; height: number; left: number; right: number; top: number; bottom: number;
  grid: { value: number; y: number }[];
  lines: ChartLine[];
  targets: ChartTarget[];
  from: number; to: number;
  storage: boolean;
}

// Null when there is nothing to draw. `start`/`end` are the period the server answered for.
export function chartModel(points: readonly HealthPoint[] = [], { storage = false, start, end }: { storage?: boolean; start?: number; end?: number } = {}): ChartModel | null {
  const usable = points.filter(point => finite(point?.timestamp)).sort((a, b) => a.timestamp - b.timestamp);
  if (!usable.length) return null;
  const from = finite(start) ? start : usable[0].timestamp;
  const to = finite(end) && end > from ? end : Math.max(from + 1, usable.at(-1)!.timestamp);
  const width = 720, height = storage ? 170 : 260, left = 38, right = 12, top = 14, bottom = 24;
  const x = (t: number) => left + (t - from) / (to - from) * (width - left - right);
  const y = (v: number) => top + (1 - Math.min(100, Math.max(0, v)) / 100) * (height - top - bottom);
  const fields: [keyof HealthPoint, string, string][] = storage ? [["storagePercent", "disk", "Storage"]] : [["cpuPercent", "cpu", "CPU"], ["memoryPercent", "memory", "RAM"]];
  const typicalGap = storage ? 3 * 86_400_000 : Math.max(finite(start) ? 120_000 : 15_000, (to - from) / 120);
  const lines = fields.map(([field, cls]) => {
    let pen = false, previous: number | null = null;
    const d = usable.map(point => {
      const value = point[field];
      if (!finite(value)) { pen = false; return ""; }
      const move = !pen || (previous !== null && point.timestamp - previous > typicalGap);
      pen = true; previous = point.timestamp;
      return `${move ? "M" : "L"}${x(point.timestamp).toFixed(2)},${y(value).toFixed(2)}`;
    }).join(" ");
    return { cls, d };
  });
  const targets = usable.map(point => ({
    label: `${time(point.timestamp)} · ${fields.map(([field, , name]) => `${name} ${percent(point[field])}`).join(" · ")}${storage ? ` · ${healthBytes(point.storageUsedBytes)} used` : ""}`,
    x: x(point.timestamp),
    dots: fields.filter(([field]) => finite(point[field])).map(([field, cls]) => ({ cx: x(point.timestamp), cy: y(point[field] as number), cls })),
  }));
  return { width, height, left, right, top, bottom, grid: [0, 25, 50, 75, 100].map(value => ({ value, y: y(value) })), lines, targets, from, to, storage };
}

// The two dates (and, for the resource chart, times) under a chart.
export function axisEnds(model: ChartModel): [string, string] {
  const end = (stamp: number) => `${new Date(stamp).toLocaleDateString()} ${model.storage ? "" : new Date(stamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  return [end(model.from), end(model.to)];
}

// ---------------------------------------------------------------------------------------------
// Gateway status: every chat system the gateway runs, by the name the server gives it, and the
// engine harnesses.

export interface Connection { id: string; text: string; ok: boolean }

// One line per chat system transport the health answer lists. A transport that reports its own
// account (a snapshot under its id at the top level of the answer) shows the account it is
// connected as, and its own status when it is not connected.
export function connections(health: GatewayHealth | null | undefined, error: string | undefined): Connection[] | { text: string } {
  if (error) return { text: "Status unavailable" };
  if (!health) return { text: "Checking…" };
  const transports = health.transports && typeof health.transports === "object" ? Object.entries(health.transports) : [];
  if (!transports.length) return { text: "Status unavailable" };
  return transports.map(([id, transport]: [string, TransportState]) => {
    const own = health[id];
    const snapshot = own && typeof own === "object" && !Array.isArray(own) ? own as { connected?: unknown; user?: unknown; status?: unknown } : null;
    const connected = (snapshot ? snapshot.connected : transport?.connected) === true;
    const user = typeof snapshot?.user === "string" && snapshot.user ? snapshot.user : "";
    const status = connected ? (user ? `Connected as @${user}` : "Connected")
      : String((snapshot && typeof snapshot.status === "string" && snapshot.status) || transport?.status || "Disconnected");
    return { id, text: `${transport?.label || id} · ${status}`, ok: connected };
  });
}

export interface HarnessRow { id: string; label: string; status: string; detail: string; ok: boolean }

// The enabled harnesses: available and signed in, signed out (with what the CLI said), or unavailable (with why).
export function harnesses(health: GatewayHealth | null | undefined, engineLabel: (id: string) => string): HarnessRow[] {
  const engines = health?.engines && typeof health.engines === "object" ? health.engines : {};
  return Object.entries(engines).filter(([, check]) => check && check.enabled !== false).map(([id, check]: [string, EngineCheck]) => {
    const signedOut = check.auth?.known === true && check.auth.authenticated === false;
    const status = !check.available ? "Unavailable" : signedOut ? "Signed out" : check.version || "Ready";
    const detail = !check.available ? check.reason : signedOut ? check.auth?.detail : check.auth?.expiring;
    return { id, label: engineLabel(id), status, detail: detail ? String(detail) : "", ok: !!check.available && !signedOut };
  });
}

// ---------------------------------------------------------------------------------------------
// Server hardware: only what Linux exposes; a missing interface is an explicit unknown.

export interface HardwareGroup { label: string; model: string; facts: [string, string][] }
export interface HardwareView {
  groups: HardwareGroup[];
  disks: { model: string; detail: string }[];
  network: string;
  graphics: string;
  scanned: string;
  changes: { when: string; fields: string }[];
}

const fact = (value: unknown) => (value === null || value === undefined ? "—" : String(value));

export function hardwareView(data: HealthHardware | null | undefined): HardwareView | null {
  const h = data?.snapshot;
  if (!h) return null;
  return {
    groups: [
      { label: "Processor", model: h.cpuModel || "", facts: [["Architecture", fact(h.architecture)], ["Sockets", fact(h.sockets)], ["Physical cores", fact(h.physicalCores)], ["Logical CPUs", fact(h.logicalCpus)]] },
      { label: "Memory", model: healthBytes(h.memoryTotalBytes), facts: [["Swap", healthBytes(h.swapTotalBytes)], ["DIMM details", "Not collected"]] },
      { label: "Operating system", model: h.osName || "", facts: [["Kernel", fact(h.kernel)], ["Filesystem", fact(h.filesystem)]] },
      { label: "Mainboard", model: h.boardName || "", facts: [["Vendor", fact(h.boardVendor)], ["BIOS", [h.biosVendor, h.biosVersion].filter(Boolean).join(" ")]] },
    ].map(group => ({ ...group, model: group.model || "Not exposed by Linux", facts: group.facts as [string, string][] })),
    disks: (Array.isArray(h.disks) ? h.disks : []).map(disk => ({
      model: String(disk?.model || disk?.name || ""),
      detail: [disk?.name, healthBytes(disk?.sizeBytes), disk?.rotational === true ? "HDD" : disk?.rotational === false ? "SSD" : null].filter(Boolean).join(" · "),
    })),
    network: (Array.isArray(h.network) ? h.network : []).map(item => (typeof item === "string" ? item : item?.name)).join(", ") || "Network inventory unavailable",
    graphics: (Array.isArray(h.gpus) ? h.gpus : []).map(item => (typeof item === "string" ? item : [item?.vendor, item?.device, item?.driver].filter(Boolean).join(" "))).join(", ") || "Graphics inventory unavailable",
    scanned: time(data?.collectedAt),
    changes: (Array.isArray(data?.changes) ? data.changes : []).map(change => ({ when: time(change?.timestamp), fields: (Array.isArray(change?.fields) ? change.fields : []).join(", ") })),
  };
}
