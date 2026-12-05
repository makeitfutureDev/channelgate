// Characterization of src/gateway/api-runs.js at its database boundary: the six statements it
// runs on `api_jobs`, pinned through the exported functions that reach them (a start, a read, the
// listing, a stop and restart recovery): the rows written, what is returned, the exact SQL text
// with its bound parameters in order, and what a failing statement leaves behind. Written against
// the module while it still prepared its own statements; it must keep passing unchanged now that
// the statements live in src/gateway/api-runs-store.ts.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { traceSql } from "./fixtures/sql-trace.ts";
import { databaseOpenProbe } from "./fixtures/db-open-probe.ts";

const scratch = ensureTestEnv() as string;
// A start provisions the synthetic `api` folder for real; keep it inside the scratch root.
process.env.CG_WORKSPACE_DIR = path.join(scratch, "api-runs-store-workspaces");
const { getDb } = await import("../src/db/index.js");
const db = getDb();
const raw = db.prepare.bind(db);
// The module's parameter types are inferred from its JavaScript defaults; the cases here pass fuller and deliberately odd arguments.
type Loose = Record<string, (...args: any[]) => any>;
const api = (await import("../src/gateway/api-runs.js")) as unknown as Loose;
const sql = traceSql(db);

const UPSERT = "INSERT INTO api_jobs(id, status, created_ms, data) VALUES(?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data";
const HOUSEKEEP = `DELETE FROM api_jobs WHERE created_ms < ? AND status NOT IN ('running', 'queued')
      AND coalesce(json_extract(data, '$.deliveryPending'), 0) = 0
      AND coalesce(json_extract(data, '$.webhookPending'), 0) = 0
      AND coalesce(json_extract(data, '$.interruptionNoticePending'), 0) = 0`;
const SINCE = "SELECT data FROM api_jobs WHERE created_ms >= ? ORDER BY created_ms DESC";
const ONE = "SELECT data FROM api_jobs WHERE id = ?";
const NEWEST_FIRST = "SELECT id, data FROM api_jobs ORDER BY created_ms DESC";
const OLDEST_FIRST = "SELECT data FROM api_jobs ORDER BY created_ms";
/** The module's own statements (the run ledger in api-run-history.js reads the table with its own). */
const OWN = /^(?:INSERT INTO api_jobs|DELETE FROM api_jobs|SELECT data FROM api_jobs WHERE (?:created_ms|id = )|SELECT id, data FROM api_jobs|SELECT data FROM api_jobs ORDER BY created_ms$)/;
const own = () => sql.take(OWN).filter(([kind]) => kind !== "exec");
const DAY = 24 * 60 * 60 * 1000;

type Row = { id: string; status: string; created_ms: number; data: string };
const rows = () => raw("SELECT id, status, created_ms, data FROM api_jobs ORDER BY created_ms, id").all() as Row[];
const ids = () => rows().map((row) => row.id);
function insert(job: Record<string, unknown> & { id: string; status: string; createdMs: number }, data: string = JSON.stringify(job)) {
  raw("INSERT INTO api_jobs(id, status, created_ms, data) VALUES(?, ?, ?, ?)").run(job.id, job.status, job.createdMs, data);
  return job;
}
function reset() {
  raw("DELETE FROM api_jobs").run();
  sql.take();
}
const near = (value: unknown, expected: number) => typeof value === "number" && Math.abs(value - expected) < 60_000;

test("a start looks its idempotency key up in the recent rows, stores the job and prunes old settled rows", async () => {
  reset();
  const now = Date.now();
  insert({ id: "old-completed", status: "completed", createdMs: now - 8 * DAY });
  insert({ id: "old-running", status: "running", createdMs: now - 8 * DAY });
  insert({ id: "old-queued", status: "queued", createdMs: now - 8 * DAY });
  insert({ id: "old-delivery", status: "completed", createdMs: now - 8 * DAY, deliveryPending: true });
  insert({ id: "old-webhook", status: "failed", createdMs: now - 8 * DAY, webhookPending: true });
  insert({ id: "old-notice", status: "interrupted", createdMs: now - 8 * DAY, interruptionNoticePending: true });
  insert({ id: "recent-completed", status: "completed", createdMs: now - 6 * DAY });
  sql.take();
  const driven: string[] = [];
  const driver = (job: { id: string }) => { driven.push(job.id); };

  const started = await api.startApiRun({ message: "reconcile invoices", idempotencyKey: "store-key-1", driver });
  assert.equal(started.ok, true);
  assert.equal(started.reused, false);
  const calls = own();
  assert.deepEqual(calls.map(([kind, text]) => [kind, text]), [["all", SINCE], ["run", UPSERT], ["run", HOUSEKEEP]]);
  assert.ok(near(calls[0][2], Date.now() - 15 * 60 * 1000), "the key is looked up within its 15-minute window");
  const [, , id, status, createdMs, data] = calls[1];
  assert.deepEqual([id, status], [started.jobId, "running"]);
  assert.ok(near(createdMs, Date.now()));
  assert.ok(near(calls[2][2], Date.now() - 7 * DAY), "rows older than seven days are pruned");
  const row = rows().find((r) => r.id === started.jobId) as Row;
  assert.deepEqual([row.status, row.created_ms, row.data], ["running", createdMs, data]);
  const job = JSON.parse(row.data);
  assert.deepEqual([job.id, job.status, job.createdMs, job.idempotencyKey, job.idempotencyScope, job.message], [started.jobId, "running", createdMs, "store-key-1", "", "reconcile invoices"]);
  assert.deepEqual(driven, [started.jobId]);
  assert.deepEqual(ids().filter((x) => x !== started.jobId).sort(), ["old-delivery", "old-notice", "old-queued", "old-running", "old-webhook", "recent-completed"],
    "only the old row that is settled and owes nothing is pruned");

  // The same key again: answered from memory, no statement of this module runs.
  const again = await api.startApiRun({ message: "reconcile invoices", idempotencyKey: "store-key-1", driver });
  assert.deepEqual([again.jobId, again.reused], [started.jobId, true]);
  assert.deepEqual(own(), []);

  // A key only the durable rows know (a start before a restart) is found there, newest first.
  insert({ id: "persisted-older", status: "completed", createdMs: now - 60_000, idempotencyKey: "store-key-2", engine: "claude", slug: "api" });
  insert({ id: "persisted-newer", status: "completed", createdMs: now - 30_000, idempotencyKey: "store-key-2", engine: "claude", slug: "api" });
  insert({ id: "persisted-scoped", status: "completed", createdMs: now - 10_000, idempotencyKey: "store-key-2", idempotencyScope: "channel:C9" });
  insert({ id: "persisted-expired", status: "completed", createdMs: now - 16 * 60 * 1000, idempotencyKey: "store-key-3" });
  raw("INSERT INTO api_jobs(id, status, created_ms, data) VALUES('persisted-corrupt', 'completed', ?, 'not json')").run(now - 5_000);
  sql.take();
  const persisted = await api.startApiRun({ message: "x", idempotencyKey: "store-key-2", driver });
  assert.deepEqual([persisted.jobId, persisted.reused, persisted.status], ["persisted-newer", true, "completed"]);
  assert.deepEqual(own().map(([kind, text]) => [kind, text]), [["all", SINCE]]);
  const expired = await api.startApiRun({ message: "x", idempotencyKey: "store-key-3", driver });
  assert.equal(expired.reused, false, "a key older than its window starts a new run");
  sql.take();

  // The lookup and the prune are best-effort; the job row is not.
  sql.failNext(/SELECT data FROM api_jobs WHERE created_ms/);
  const unreadable = await api.startApiRun({ message: "x", idempotencyKey: "store-key-2", driver });
  assert.equal(unreadable.reused, false, "an unreadable table is treated as no earlier job");
  sql.failNext(/DELETE FROM api_jobs WHERE created_ms/);
  assert.equal((await api.startApiRun({ message: "x", driver })).ok, true);
  const before = driven.length;
  sql.failNext(/INSERT INTO api_jobs/);
  await assert.rejects(api.startApiRun({ message: "x", driver }), { code: "ERR_INJECTED" });
  assert.equal(driven.length, before, "a run whose row could not be stored is never driven");
});

test("getApiJob answers from the durable row when the job is not live; stopApiRun names a persisted run's status", async () => {
  reset();
  const stored = insert({ id: "stored-1", status: "completed", createdMs: 1000, message: "done" });
  raw("INSERT INTO api_jobs(id, status, created_ms, data) VALUES('stored-corrupt', 'completed', 2000, 'not json')").run();
  raw("INSERT INTO api_jobs(id, status, created_ms, data) VALUES('stored-null', 'completed', 3000, 'null')").run();
  sql.take();
  assert.deepEqual(api.getApiJob("stored-1"), stored);
  assert.deepEqual(own(), [["get", ONE, "stored-1"]]);
  assert.equal(api.getApiJob("missing"), null);
  assert.equal(api.getApiJob("stored-corrupt"), null);
  assert.equal(api.getApiJob("stored-null"), null);
  sql.failNext(/SELECT data FROM api_jobs WHERE id = /);
  assert.equal(api.getApiJob("stored-1"), null, "an unreadable row answers null");
  sql.take();

  const live = await api.startApiRun({ message: "live", driver: () => {} });
  sql.take();
  assert.equal(api.getApiJob(live.jobId).id, live.jobId);
  assert.deepEqual(own(), [], "a live job is answered from memory");

  assert.deepEqual(api.stopApiRun("stored-1"), { ok: false, code: 409, error: "Run is already completed." });
  assert.deepEqual(own(), [["get", ONE, "stored-1"]]);
  assert.deepEqual(api.stopApiRun("missing"), { ok: false, code: 404, error: "No such run." });
  assert.deepEqual(api.stopApiRun(live.jobId), { ok: true, jobId: live.jobId, status: "stopping" });
});

test("listApiJobs walks the rows newest first, filters before the limit and stops reading at the limit", async () => {
  reset();
  for (let n = 1; n <= 6; n++) insert({ id: `list-${n}`, status: n % 2 ? "completed" : "failed", createdMs: n * 1000, channelId: n <= 3 ? "C1" : "C2" });
  raw("INSERT INTO api_jobs(id, status, created_ms, data) VALUES('list-corrupt', 'completed', 6500, 'not json')").run();
  sql.take();
  assert.deepEqual(api.listApiJobs().map((job: { id: string }) => job.id), ["list-6", "list-5", "list-4", "list-3", "list-2", "list-1"]);
  assert.deepEqual(own(), [["iterate", NEWEST_FIRST]]);
  assert.deepEqual(api.listApiJobs({ limit: 2 }).map((job: { id: string }) => job.id), ["list-6", "list-5"]);
  assert.deepEqual(api.listApiJobs({ status: "completed", limit: 2 }).map((job: { id: string }) => job.id), ["list-5", "list-3"]);
  assert.deepEqual(api.listApiJobs({ channelId: "C1", limit: 2 }).map((job: { id: string }) => job.id), ["list-3", "list-2"]);
  assert.deepEqual(api.listApiJobs({ status: "failed", channelId: "C1" }).map((job: { id: string }) => job.id), ["list-2"]);
  assert.deepEqual(api.listApiJobs({ status: "running" }), []);
  assert.equal(api.listApiJobs({ limit: 0 }).length, 6, "an unusable limit means the default page");
  assert.equal(api.listApiJobs({ limit: -3 }).length, 1);
  // The live record wins over the stored one for the same id.
  const live = await api.startApiRun({ message: "live", driver: () => {} });
  raw("UPDATE api_jobs SET data = json_set(data, '$.status', 'completed') WHERE id = ?").run(live.jobId);
  assert.deepEqual(api.listApiJobs({ limit: 1 }).map((job: { id: string; status: string }) => [job.id, job.status]), [[live.jobId, "running"]]);
  sql.take();
  sql.failNext(/SELECT id, data FROM api_jobs/);
  assert.deepEqual(api.listApiJobs(), [], "an unreadable table lists nothing");
  // A failure while the rows are being read drops what was already collected.
  const prepare = db.prepare;
  db.prepare = ((text: string) => {
    const statement = prepare(text);
    if (text !== NEWEST_FIRST) return statement;
    return { iterate: () => (function* () { yield { id: "list-6", data: '{"id":"list-6"}' }; throw new Error("read failed mid-way"); })() };
  }) as typeof db.prepare;
  try { assert.deepEqual(api.listApiJobs(), []); } finally { db.prepare = prepare; }
});

test("recoverApiRuns reads every row oldest first and stores each unfinished run as interrupted", async () => {
  reset();
  const base = { slug: "api", channelId: "cg-api", slackThread: false, webhook: "", engine: "claude", visibility: "visible" };
  insert({ ...base, id: "recover-done", status: "completed", createdMs: 1000 });
  insert({ ...base, id: "recover-queued", status: "queued", createdMs: 3000 });
  insert({ ...base, id: "recover-running", status: "running", createdMs: 2000 });
  insert({ ...base, id: "recover-webhook", status: "completed", createdMs: 4000, webhook: "https://example.invalid/hook", webhookPending: true });
  raw("INSERT INTO api_jobs(id, status, created_ms, data) VALUES('recover-corrupt', 'running', 5000, 'not json')").run();
  sql.take();
  const hooks: string[] = [];
  await api.recoverApiRuns({ slack: null, webhook: async (job: { id: string }) => { hooks.push(job.id); } });
  const calls = own();
  assert.deepEqual(calls.map(([kind, text, id, status, createdMs]) => [kind, text, id, status, createdMs]), [
    ["all", OLDEST_FIRST, undefined, undefined, undefined],
    ["run", UPSERT, "recover-running", "interrupted", 2000],
    ["run", UPSERT, "recover-queued", "interrupted", 3000],
    ["run", UPSERT, "recover-webhook", "completed", 4000],
  ]);
  assert.deepEqual(hooks, ["recover-webhook"]);
  const after = Object.fromEntries(rows().map((row) => [row.id, row]));
  assert.deepEqual(Object.values(after).map((row) => [row.id, row.status]), [
    ["recover-done", "completed"], ["recover-running", "interrupted"], ["recover-queued", "interrupted"], ["recover-webhook", "completed"], ["recover-corrupt", "running"],
  ]);
  const interrupted = JSON.parse(after["recover-running"].data);
  assert.equal(calls[1][5], after["recover-running"].data, "the stored text is the bound parameter");
  assert.deepEqual([interrupted.status, interrupted.taskStatus, interrupted.interruptionNoticePending, interrupted.webhookPending], ["interrupted", "interrupted", false, false]);
  assert.match(interrupted.error, /The gateway restarted before saving this run's result/);
  assert.ok(near(interrupted.completedMs, Date.now()));
  assert.equal(api.getApiJob("recover-running").status, "interrupted");
  sql.take();

  // The read is not best-effort, and neither is the write of an interrupted run.
  sql.failNext(/SELECT data FROM api_jobs ORDER BY created_ms$/);
  await assert.rejects(api.recoverApiRuns({ slack: null }), { code: "ERR_INJECTED" });
  insert({ ...base, id: "recover-late", status: "running", createdMs: 9000 });
  sql.failNext(/INSERT INTO api_jobs/);
  await assert.rejects(api.recoverApiRuns({ slack: null, webhook: async () => {} }), { code: "ERR_INJECTED" });
  assert.equal(rows().find((row) => row.id === "recover-late")?.status, "running");
});

test("importing the module does not open the database", () => {
  assert.deepEqual(databaseOpenProbe("src/gateway/api-runs.js"), { atImport: false, afterStatement: null });
});
