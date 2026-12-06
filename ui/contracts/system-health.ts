// What the admin System health page reads (type-only): the host telemetry of
// src/web/routes/system-health.js (current sample, history, storage, hardware and its refresh) and
// the parts of the signed-in GET /api/health it shows (chat system connections, engine harnesses,
// warm sessions). Every field is optional to the page: a missing measurement is shown as unknown
// ("—"), never as zero.

/** One five-second sample, or one aggregated observation of a history. */
export interface HealthPoint {
  timestamp: number;
  cpuPercent?: number | null;
  memoryPercent?: number | null;
  load1?: number | null;
  storagePercent?: number | null;
  storageUsedBytes?: number | null;
}

export interface HealthSample extends HealthPoint {
  logicalCpus?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  storageAvailableBytes?: number;
  storagePath?: string;
  load5?: number;
  load15?: number;
  swapUsedBytes?: number;
  swapTotalBytes?: number;
}

export interface HealthCollection {
  sampleIntervalMs?: number;
  aggregateIntervalMs?: number;
  resourceRetentionDays?: number;
  storageRetentionDays?: number;
  lastSampleAt?: number | null;
  lastPersistedAt?: number | null;
  error?: string | null;
}

/** GET /api/system-health/current */
export interface HealthCurrent {
  sample?: HealthSample | null;
  recent?: HealthPoint[];
  collection?: HealthCollection;
}

export interface HealthPeaks {
  cpuPercent?: number | null;
  memoryPercent?: number | null;
  load1?: number | null;
  storagePercent?: number | null;
}

/** GET /api/system-health/history?range= */
export interface HealthHistory {
  points?: HealthPoint[];
  peaks?: HealthPeaks;
  start?: number;
  end?: number;
}

export interface StorageForecast {
  status?: string;
  daysToFull?: number | null;
  bytesPerDay?: number | null;
  observedDays?: number;
}

/** GET /api/system-health/storage */
export interface HealthStorage {
  points?: HealthPoint[];
  forecast?: StorageForecast;
  start?: number;
  end?: number;
}

export interface HardwareSnapshot {
  cpuModel?: string;
  architecture?: string;
  sockets?: number;
  physicalCores?: number;
  logicalCpus?: number;
  memoryTotalBytes?: number;
  swapTotalBytes?: number;
  osName?: string;
  kernel?: string;
  filesystem?: string;
  boardName?: string;
  boardVendor?: string;
  biosVendor?: string;
  biosVersion?: string;
  disks?: { name?: string; model?: string; sizeBytes?: number; rotational?: boolean | null }[];
  network?: (string | { name?: string })[];
  gpus?: (string | { vendor?: string; device?: string; driver?: string })[];
}

/** GET /api/system-health/hardware, and POST /api/system-health/hardware/refresh */
export interface HealthHardware {
  snapshot?: HardwareSnapshot | null;
  collectedAt?: number | string | null;
  changes?: { timestamp?: number; fields?: string[] }[];
}

/** One engine harness (license) in GET /api/health `engines`. */
export interface EngineCheck {
  enabled?: boolean;
  available?: boolean;
  version?: string;
  reason?: string;
  auth?: { known?: boolean; authenticated?: boolean; detail?: string; expiring?: string };
}

/** One chat system's connection in GET /api/health `transports`, named by the server. */
export interface TransportState {
  label?: string;
  status?: string;
  connected?: boolean;
}

/**
 * The parts of GET /api/health this page reads. A chat system whose transport reports its own
 * account carries that snapshot at the top level under the chat system's id (`user`: the bot's
 * handle).
 */
export interface GatewayHealth {
  warmSessions?: number;
  engines?: Record<string, EngineCheck>;
  transports?: Record<string, TransportState>;
  [snapshot: string]: unknown;
}
