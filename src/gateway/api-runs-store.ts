// Row access to `api_jobs` for src/gateway/api-runs.js: the HTTP run API's seven-day response
// store, one row per run with its whole record as JSON `data` and `status` + `created_ms`
// mirrored into columns. (The run ledger's own read of this table is in api-run-history.js.)
//
// Storage only. What a job record holds, which statuses are terminal, the in-memory jobs in front
// of these rows, the idempotency scope and which reads are best-effort are decided by the caller.
import { getDb } from "../db/index.js";

export type ApiJobData = { data: string };
export type ApiJobRow = { id: string; data: string };

/** Stores a job's record, or replaces the status and record of the row it already has (its creation time is kept). */
export function saveApiJob(id: string, status: string, createdMs: number, data: string): void {
  getDb().prepare(
    "INSERT INTO api_jobs(id, status, created_ms, data) VALUES(?, ?, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data"
  ).run(id, status, createdMs, data);
}

/**
 * Drops the rows created before a time that are settled and owe nothing: not running or queued,
 * and no delivery, webhook or interruption notice still pending in their record.
 */
export function deleteSettledApiJobsBefore(createdBeforeMs: number): void {
  getDb().prepare(`DELETE FROM api_jobs WHERE created_ms < ? AND status NOT IN ('running', 'queued')
      AND coalesce(json_extract(data, '$.deliveryPending'), 0) = 0
      AND coalesce(json_extract(data, '$.webhookPending'), 0) = 0
      AND coalesce(json_extract(data, '$.interruptionNoticePending'), 0) = 0`).run(createdBeforeMs);
}

/** The stored record of one job. */
export function apiJobData(id: string): ApiJobData | undefined {
  return getDb().prepare("SELECT data FROM api_jobs WHERE id = ?").get(id) as ApiJobData | undefined;
}

/** The records of the jobs created at or after a time, newest first. */
export function apiJobDataSince(createdFromMs: number): ApiJobData[] {
  return getDb().prepare("SELECT data FROM api_jobs WHERE created_ms >= ? ORDER BY created_ms DESC").all(createdFromMs) as ApiJobData[];
}

/** Every job's record, oldest first. */
export function apiJobDataOldestFirst(): ApiJobData[] {
  return getDb().prepare("SELECT data FROM api_jobs ORDER BY created_ms").all() as ApiJobData[];
}

/**
 * Every job row, newest first, read one row at a time: a caller that stops early (a page limit)
 * never loads the rest. A failure can surface while the rows are being read, not only here.
 */
export function apiJobRowsNewestFirst(): IterableIterator<ApiJobRow> {
  return getDb().prepare("SELECT id, data FROM api_jobs ORDER BY created_ms DESC").iterate() as unknown as IterableIterator<ApiJobRow>;
}
