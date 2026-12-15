// Characterization of src/gateway/active-runs.js at its database boundary: for every exported
// function that touches the database, the rows it writes, what it returns, the statements it runs
// (exact SQL text, bound parameters in order, transaction boundaries) and what a failing statement
// leaves behind. Written against the module while it still prepared its own statements; it must
// keep passing unchanged now that the statements live in src/gateway/active-runs-store.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { traceSql } from "./fixtures/sql-trace.ts";
import { databaseOpenProbe } from "./fixtures/db-open-probe.ts";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const db = getDb();
const raw = db.prepare.bind(db);
// The module's parameter types are inferred from its JavaScript defaults; the cases here pass fuller and deliberately odd arguments.
type Loose = Record<string, (...args: any[]) => any>;
const runs = (await import("../src/gateway/active-runs.js")) as unknown as Loose;
const { setUser } = await import("../src/config/store.js");
const { runQueue } = await import("../src/gateway/thread-turn-owner.ts");
const sql = traceSql(db);

const UPSERT = "INSERT INTO active_runs(id, data) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data";
const UPSERT_TIGHT = "INSERT INTO active_runs(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data";
const SELECT_ONE = "SELECT data FROM active_runs WHERE id = ?";
const SELECT_DATA = "SELECT data FROM active_runs ORDER BY rowid";
const SELECT_ROWS = "SELECT id, data FROM active_runs ORDER BY rowid";
const DELETE_ONE = "DELETE FROM active_runs WHERE id = ?";
const DELETE_RETURNING = "DELETE FROM active_runs WHERE id = ? RETURNING data";
const STAMP = "UPDATE active_runs SET data = ? WHERE id = ?";
const QUESTION_SELECT = "SELECT data FROM question_requests WHERE id = ?";
const QUESTION_UPDATE = "UPDATE question_requests SET status=?,revision=?,updated_ms=?,data=? WHERE id=?";
const OWN = /active_runs|question_requests|FROM sessions/;
const NOW = 1_800_000_000_000;

/** Every stored row, oldest first: `[id, parsed data]` (the raw text when it is not JSON). */
function stored(): [string, unknown][] {
  return (raw("SELECT id, data FROM active_runs ORDER BY rowid").all() as { id: string; data: string }[])
    .map((row) => { try { return [row.id, JSON.parse(row.data)]; } catch { return [row.id, row.data]; } });
}
const put = (id: string, data: unknown) => raw("INSERT INTO active_runs(id, data) VALUES(?, ?)").run(id, typeof data === "string" ? data : JSON.stringify(data));
function reset() {
  raw("DELETE FROM active_runs").run();
  raw("DELETE FROM question_requests").run();
  sql.take();
}
/** Runs `fn` counting the change signals it emits. */
function counting<T>(fn: () => T): { result: T; changes: number } {
  let changes = 0;
  const off = runs.onActiveRunsChanged(() => { changes += 1; });
  try { return { result: fn(), changes }; } finally { off(); }
}

test("recordActiveRun upserts one row with the id folded into the record, signals a change, and swallows a failure", () => {
  reset();
  const first = counting(() => runs.recordActiveRun("run-1", { channelId: "C1", threadKey: "1.1", text: "hello" }));
  assert.deepEqual([first.result, first.changes], [undefined, 1]);
  assert.deepEqual(sql.take(), [["run", UPSERT, "run-1", '{"id":"run-1","channelId":"C1","threadKey":"1.1","text":"hello"}']]);
  runs.recordActiveRun("run-1", { id: "other", channelId: "C2" });
  assert.deepEqual(stored(), [["run-1", { id: "other", channelId: "C2" }]], "the same id replaces the row; a record's own id wins inside the data");
  sql.take();

  sql.failNext(/INSERT INTO active_runs/);
  const failed = counting(() => runs.recordActiveRun("run-2", { channelId: "C3" }));
  assert.deepEqual([failed.result, failed.changes], [undefined, 0], "a failed write is swallowed and signals nothing");
  const unserializable = counting(() => runs.recordActiveRun("run-3", { big: 1n }));
  assert.deepEqual([unserializable.result, unserializable.changes], [undefined, 0]);
  assert.deepEqual(stored().map(([id]) => id), ["run-1"]);
});

test("updateActiveRunRuntime merges engine and model into the stored record; prioritizeActiveRun stamps the steering time", (t) => {
  reset();
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  put("run-1", { id: "run-1", channelId: "C1", text: "prompt", engine: "claude" });
  sql.take();
  assert.equal(runs.updateActiveRunRuntime("run-1", { engine: "codex", model: "gpt" }), true);
  assert.deepEqual(sql.take(), [
    ["get", SELECT_ONE, "run-1"],
    ["run", UPSERT, "run-1", '{"id":"run-1","channelId":"C1","text":"prompt","engine":"codex","model":"gpt"}'],
  ]);
  assert.equal(runs.updateActiveRunRuntime("run-1"), true);
  assert.deepEqual(stored(), [["run-1", { id: "run-1", channelId: "C1", text: "prompt", engine: "", model: "" }]], "omitted runtime facts are written empty");
  assert.equal(runs.updateActiveRunRuntime("missing", { engine: "codex" }), false);
  put("corrupt", "not json");
  assert.equal(runs.updateActiveRunRuntime("corrupt", { engine: "codex" }), false);
  sql.failNext(/SELECT data FROM active_runs WHERE id/);
  assert.equal(runs.updateActiveRunRuntime("run-1", { engine: "codex" }), false, "an unreadable row answers false");
  sql.take();

  assert.equal(runs.prioritizeActiveRun("run-1"), undefined);
  assert.deepEqual(sql.take(), [
    ["get", SELECT_ONE, "run-1"],
    ["run", UPSERT, "run-1", `{"id":"run-1","channelId":"C1","text":"prompt","engine":"","model":"","queuePriorityAt":${NOW}}`],
  ]);
  assert.equal(runs.prioritizeActiveRun("missing"), undefined);
  assert.deepEqual(sql.take(), [["get", SELECT_ONE, "missing"]], "nothing is written for a row that is not there");
  sql.failNext(/SELECT data FROM active_runs WHERE id/);
  assert.throws(() => runs.prioritizeActiveRun("run-1"), { code: "ERR_INJECTED" }, "the read is not best-effort here");
});

test("clearActiveRun deletes one row and signals only when a row went", () => {
  reset();
  put("run-1", { id: "run-1" });
  put("run-2", { id: "run-2" });
  sql.take();
  const cleared = counting(() => runs.clearActiveRun("run-1"));
  assert.deepEqual([cleared.result, cleared.changes], [undefined, 1]);
  assert.deepEqual(sql.take(), [["run", DELETE_ONE, "run-1"]]);
  assert.equal(counting(() => runs.clearActiveRun("run-1")).changes, 0, "nothing to delete, nothing to signal");
  sql.failNext(/DELETE FROM active_runs/);
  const failed = counting(() => runs.clearActiveRun("run-2"));
  assert.deepEqual([failed.result, failed.changes], [undefined, 0]);
  assert.deepEqual(stored().map(([id]) => id), ["run-2"], "a failed delete is swallowed and the row stays");
});

test("finishActiveRun retires the row and records the Slack message receipt in one immediate transaction", (t) => {
  reset();
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  const receipt = () => raw("SELECT event_id, conversation_id, status, created_ms, data FROM inbound_events WHERE namespace = 'slack-terminal-message' ORDER BY rowid").all().map((row: object) => ({ ...row }));
  put("run-1", { id: "run-1", channelId: "C1", slackMessageTs: "10.1" });
  put("run-2", { id: "run-2", channelId: "C1" });
  put("run-3", { id: "run-3", channelId: "C9", slackMessageTs: "30.3" });
  put("corrupt", "not json");
  sql.take();

  const done = counting(() => runs.finishActiveRun("run-1"));
  assert.deepEqual([done.result, done.changes], [true, 1]);
  assert.deepEqual(sql.take(), [
    ["exec", "BEGIN IMMEDIATE"],
    ["get", DELETE_RETURNING, "run-1"],
    ["run", `INSERT INTO inbound_events
    (namespace, event_id, conversation_id, status, created_ms, data) VALUES (?, ?, ?, 'done', ?, '{}')
    ON CONFLICT(namespace, event_id) DO UPDATE SET created_ms = excluded.created_ms`, "slack-terminal-message", "C1:10.1", "C1", NOW],
    ["run", "DELETE FROM inbound_events WHERE namespace = ? AND status = 'done' AND created_ms <= ?", "slack-terminal-message", NOW - 7 * 24 * 60 * 60 * 1000],
    ["run", `DELETE FROM inbound_events WHERE rowid IN (
    SELECT rowid FROM inbound_events WHERE namespace = ? AND status = 'done'
    ORDER BY created_ms DESC, rowid DESC LIMIT -1 OFFSET ?)`, "slack-terminal-message", 10_000],
    ["exec", "COMMIT"],
  ]);
  assert.deepEqual(receipt(), [{ event_id: "C1:10.1", conversation_id: "C1", status: "done", created_ms: NOW, data: "{}" }]);

  // A row without a Slack message, a row that is not JSON and a row that is not there all commit.
  for (const [id, changes] of [["run-2", 1], ["corrupt", 1], ["missing", 0]] as const) {
    const result = counting(() => runs.finishActiveRun(id));
    assert.deepEqual([result.result, result.changes], [true, changes], id);
    assert.deepEqual(sql.take(), [["exec", "BEGIN IMMEDIATE"], ["get", DELETE_RETURNING, id], ["exec", "COMMIT"]], id);
  }
  assert.equal(receipt().length, 1);

  // A failure inside the transaction rolls the delete back, warns and answers false.
  sql.failNext(/INSERT INTO inbound_events/);
  const failed = counting(() => runs.finishActiveRun("run-3"));
  assert.deepEqual([failed.result, failed.changes], [false, 0]);
  assert.deepEqual(sql.take().map(([kind, text]) => [kind, text.slice(0, 26)]), [
    ["exec", "BEGIN IMMEDIATE"], ["get", "DELETE FROM active_runs WH"], ["run", "INSERT INTO inbound_events"], ["exec", "ROLLBACK"],
  ]);
  assert.deepEqual(stored().map(([id]) => id), ["run-3"], "the row is still recoverable");
  assert.deepEqual(warnings, [["[slack] could not retire the terminal run:", "ERR_INJECTED"]]);
  // A transaction that cannot open is reported the same way, with nothing to roll back.
  sql.failNext(/BEGIN IMMEDIATE/);
  assert.equal(runs.finishActiveRun("run-3"), false);
  assert.deepEqual(sql.take(), [["exec", "BEGIN IMMEDIATE"]]);
  assert.equal(warnings.length, 2);

  put("run-4", { id: "run-4" });
  sql.take();
  assert.equal(runs.clearActiveRunHandles([{ runId: "run-3" }, null, {}, { runId: "run-4" }, { runId: "missing" }]), 3, "every handle with a run id counts, found or not");
  assert.deepEqual(sql.take(/active_runs/).map(([kind, text, ...params]) => [kind, text, ...params]), [
    ["exec", "BEGIN IMMEDIATE"], ["get", DELETE_RETURNING, "run-3"], ["exec", "COMMIT"],
    ["exec", "BEGIN IMMEDIATE"], ["get", DELETE_RETURNING, "run-4"], ["exec", "COMMIT"],
    ["exec", "BEGIN IMMEDIATE"], ["get", DELETE_RETURNING, "missing"], ["exec", "COMMIT"],
  ]);
  assert.equal(runs.clearActiveRunHandles(), 0);
  assert.deepEqual(stored(), []);
});

test("a pending busy-thread choice is a row marked awaitingChoice: recorded, read, listed and cleared", () => {
  reset();
  const recorded = counting(() => runs.recordPendingRunChoice("choice-1", { channelId: "C1", threadKey: "1.1", text: "queued" }));
  assert.deepEqual([recorded.result, recorded.changes], [true, 1]);
  assert.deepEqual(sql.take(), [["run", UPSERT, "choice-1", '{"id":"choice-1","channelId":"C1","threadKey":"1.1","text":"queued","awaitingChoice":true}']]);
  sql.failNext(/INSERT INTO active_runs/);
  const failed = counting(() => runs.recordPendingRunChoice("choice-x", { channelId: "C1" }));
  assert.deepEqual([failed.result, failed.changes], [false, 0]);
  runs.recordPendingRunChoice("choice-2", { channelId: "C1", threadKey: "2.2" });
  runs.recordPendingRunChoice("choice-3", { channelId: "C2", threadKey: "1.1" });
  put("run-1", { id: "run-1", channelId: "C1", threadKey: "1.1" });
  put("corrupt", "not json");
  sql.take();

  assert.deepEqual(runs.getPendingRunChoice("choice-1"), { id: "choice-1", channelId: "C1", threadKey: "1.1", text: "queued", awaitingChoice: true });
  assert.deepEqual(sql.take(), [["get", SELECT_ONE, "choice-1"]]);
  assert.equal(runs.getPendingRunChoice("run-1"), null, "a running turn is not a pending choice");
  assert.equal(runs.getPendingRunChoice("corrupt"), null);
  assert.equal(runs.getPendingRunChoice("missing"), null);
  sql.failNext(/SELECT data FROM active_runs WHERE id/);
  assert.equal(runs.getPendingRunChoice("choice-1"), null, "an unreadable row answers null");
  sql.take();

  assert.deepEqual(runs.listPendingRunChoices().map((rec: { id: string }) => rec.id), ["choice-1", "choice-2", "choice-3"]);
  assert.deepEqual(sql.take(), [["all", SELECT_DATA]]);
  sql.failNext(/SELECT data FROM active_runs ORDER BY rowid/);
  assert.deepEqual(runs.listPendingRunChoices(), []);
  sql.take();

  assert.equal(runs.clearPendingRunChoice("run-1"), false, "only a pending choice is cleared this way");
  assert.equal(runs.clearPendingRunChoice("missing"), false);
  sql.take();
  const cleared = counting(() => runs.clearPendingRunChoice("choice-3"));
  assert.deepEqual([cleared.result, cleared.changes], [true, 1]);
  assert.deepEqual(sql.take(), [["get", SELECT_ONE, "choice-3"], ["run", DELETE_ONE, "choice-3"]]);

  runs.recordPendingRunChoice("choice-3", { channelId: "C2", threadKey: "1.1" });
  sql.take();
  assert.deepEqual(runs.clearPendingRunChoices({ channelId: "C1", threadKey: "2.2" }).map((rec: { id: string }) => rec.id), ["choice-2"]);
  assert.deepEqual(sql.take(), [["all", SELECT_DATA], ["run", DELETE_ONE, "choice-2"]]);
  assert.deepEqual(runs.clearPendingRunChoices({ threadKey: "1.1" }).map((rec: { id: string }) => rec.id), ["choice-1", "choice-3"]);
  assert.deepEqual(stored().map(([id]) => id), ["run-1", "corrupt"], "running turns are never cleared as choices");
  runs.recordPendingRunChoice("choice-4", { channelId: "C4", threadKey: "4.4" });
  assert.deepEqual(runs.clearPendingRunChoices().map((rec: { id: string }) => rec.id), ["choice-4"], "no filter clears every pending choice");
});

test("acceptPendingRunChoice swaps the pending row for the accepted run in one immediate transaction", () => {
  reset();
  runs.recordPendingRunChoice("choice-1", { channelId: "C1", threadKey: "1.1" });
  put("run-0", { id: "run-0", channelId: "C1" });
  sql.take();
  const accepted = counting(() => runs.acceptPendingRunChoice("choice-1", "run-1", { channelId: "C1", threadKey: "1.1", text: "go", id: "ignored-by-spread" }));
  assert.deepEqual([accepted.result, accepted.changes], [true, 1]);
  assert.deepEqual(sql.take(), [
    ["exec", "BEGIN IMMEDIATE"],
    ["get", SELECT_ONE, "choice-1"],
    ["run", DELETE_ONE, "choice-1"],
    ["run", UPSERT, "run-1", '{"id":"ignored-by-spread","channelId":"C1","threadKey":"1.1","text":"go"}'],
    ["exec", "COMMIT"],
  ]);
  assert.deepEqual(stored().map(([id]) => id), ["run-0", "run-1"]);

  // Not a pending choice (a running turn, or nothing): rolled back, nothing signalled.
  for (const id of ["run-0", "choice-1"]) {
    const refused = counting(() => runs.acceptPendingRunChoice(id, "run-2", { channelId: "C1" }));
    assert.deepEqual([refused.result, refused.changes], [false, 0], id);
    assert.deepEqual(sql.take(), [["exec", "BEGIN IMMEDIATE"], ["get", SELECT_ONE, id], ["exec", "ROLLBACK"]], id);
  }

  // A failure after the pending row was deleted rolls the delete back and answers false.
  runs.recordPendingRunChoice("choice-2", { channelId: "C1", threadKey: "2.2" });
  sql.take();
  sql.failNext(/INSERT INTO active_runs/);
  const failed = counting(() => runs.acceptPendingRunChoice("choice-2", "run-2", { channelId: "C1" }));
  assert.deepEqual([failed.result, failed.changes], [false, 0]);
  assert.deepEqual(sql.take().map(([kind, text]) => [kind, text]), [
    ["exec", "BEGIN IMMEDIATE"], ["get", SELECT_ONE], ["run", DELETE_ONE], ["run", UPSERT], ["exec", "ROLLBACK"],
  ]);
  assert.deepEqual(stored().map(([id]) => id), ["run-0", "run-1", "choice-2"]);
  assert.equal(runs.acceptPendingRunChoice("choice-2", "run-2", { big: 1n }), false, "a record that cannot be stored is refused the same way");
  assert.deepEqual(sql.take(), [["exec", "BEGIN IMMEDIATE"], ["get", SELECT_ONE, "choice-2"], ["run", DELETE_ONE, "choice-2"], ["exec", "ROLLBACK"]]);
  sql.failNext(/BEGIN IMMEDIATE/);
  assert.equal(runs.acceptPendingRunChoice("choice-2", "run-2", { channelId: "C1" }), false);
  assert.deepEqual(sql.take(), [["exec", "BEGIN IMMEDIATE"], ["exec", "ROLLBACK"]], "a transaction that never opened still attempts the rollback, and that failure is swallowed");
  assert.deepEqual(stored().map(([id]) => id), ["run-0", "run-1", "choice-2"]);
});

test("acceptQuestionReply retires the pending forms and stores the continuation in one immediate transaction, or changes nothing", (t) => {
  reset();
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const question = (id: string, patch: Record<string, unknown> = {}) => {
    const rec = { id, status: "pending", revision: 3, authorId: "U1", channelId: "C1", slug: "chan", threadKey: `t-${id}`, questions: [{ id: "q" }], ...patch };
    raw("INSERT INTO question_requests(id, channel_id, thread_key, author_id, status, revision, updated_ms, data) VALUES(?,?,?,?,?,?,?,?)")
      .run(id, rec.channelId, `column-${id}`, rec.authorId, rec.status, rec.revision, 1, JSON.stringify(rec));
    return rec;
  };
  const questions = () => raw("SELECT id, status, revision, updated_ms, data FROM question_requests ORDER BY rowid").all()
    .map((row: { data: string }) => ({ ...row, data: JSON.parse(row.data) }));
  const a = question("qa", { threadKey: "1.1" });
  const b = question("qb", { threadKey: "1.1", revision: 7 });
  // One person has one pending form per thread (a unique index over the row's columns). The identity
  // check reads the stored record, so the fixture rows differ in their thread column only.
  const rec = { authorId: "U1", channelId: "C1", slug: "chan", threadKey: "1.1", text: "typed reply", id: "replaced" };
  sql.take();

  const accepted = counting(() => runs.acceptQuestionReply([a, b], "run-q", rec));
  const retiredA = { ...a, status: "cancelled", answeredInThread: true, runId: "run-q", revision: 4, updatedAt: NOW };
  const retiredB = { ...b, status: "cancelled", answeredInThread: true, runId: "run-q", revision: 8, updatedAt: NOW };
  assert.deepEqual([accepted.result, accepted.changes], [[retiredA, retiredB], 1]);
  assert.deepEqual(sql.take(), [
    ["exec", "BEGIN IMMEDIATE"],
    ["get", QUESTION_SELECT, "qa"],
    ["run", QUESTION_UPDATE, "cancelled", 4, NOW, JSON.stringify(retiredA), "qa"],
    ["get", QUESTION_SELECT, "qb"],
    ["run", QUESTION_UPDATE, "cancelled", 8, NOW, JSON.stringify(retiredB), "qb"],
    ["run", UPSERT_TIGHT, "run-q", '{"authorId":"U1","channelId":"C1","slug":"chan","threadKey":"1.1","text":"typed reply","id":"run-q"}'],
    ["exec", "COMMIT"],
  ]);
  assert.deepEqual(questions(), [
    { id: "qa", status: "cancelled", revision: 4, updated_ms: NOW, data: retiredA },
    { id: "qb", status: "cancelled", revision: 8, updated_ms: NOW, data: retiredB },
  ]);
  assert.deepEqual(stored(), [["run-q", { authorId: "U1", channelId: "C1", slug: "chan", threadKey: "1.1", text: "typed reply", id: "run-q" }]]);
  assert.deepEqual(runs.acceptQuestionReply([], "run-empty", rec), [], "no forms: only the continuation is stored");
  assert.deepEqual(sql.take().map(([kind, text]) => [kind, text]), [["exec", "BEGIN IMMEDIATE"], ["run", UPSERT_TIGHT], ["exec", "COMMIT"]]);

  // Every refusal rolls back the forms already retired in the same call and stores no continuation.
  reset();
  const c = question("qc", { threadKey: "1.1" });
  const stale = question("qd", { threadKey: "1.1", revision: 5 });
  const untouched = questions();
  const changed = "The pending questions changed before your reply was accepted. Please reply again.";
  const cases: [string, unknown[], Record<string, unknown>, RegExp | { message: string }][] = [
    ["a form whose revision moved on", [c, { ...stale, revision: 4 }], rec, { message: changed }],
    ["a form that is no longer there", [c, { id: "gone", revision: 1 }], rec, { message: changed }],
    ["a reply from another author", [c], { ...rec, authorId: "U2" }, { message: "Question reply identity mismatch." }],
    ["a reply in another channel", [c], { ...rec, channelId: "C2" }, { message: "Question reply identity mismatch." }],
    ["a reply under another folder", [c], { ...rec, slug: "other" }, { message: "Question reply identity mismatch." }],
    ["a reply in another thread", [c], { ...rec, threadKey: "9.9" }, { message: "Question reply identity mismatch." }],
    ["a snapshot that is not a record", [c, null], rec, /Cannot read properties of null/],
  ];
  for (const [name, records, reply, expected] of cases) {
    const refused = counting(() => assert.throws(() => runs.acceptQuestionReply(records, "run-refused", reply), expected, name));
    assert.equal(refused.changes, 0, name);
    const calls = sql.take();
    assert.deepEqual([calls[0], calls.at(-1)], [["exec", "BEGIN IMMEDIATE"], ["exec", "ROLLBACK"]], name);
    assert.deepEqual(questions(), untouched, name);
    assert.deepEqual(stored(), [], name);
  }
  raw("UPDATE question_requests SET status = 'answered', data = json_set(data, '$.status', 'answered') WHERE id = 'qd'").run();
  assert.throws(() => runs.acceptQuestionReply([stale], "run-refused", rec), { message: changed }, "a form that is no longer pending");
  sql.take();
  sql.failNext(/INSERT INTO active_runs/);
  assert.throws(() => runs.acceptQuestionReply([c], "run-refused", rec), { code: "ERR_INJECTED" });
  assert.deepEqual(sql.take().map(([kind, text]) => [kind, text]), [
    ["exec", "BEGIN IMMEDIATE"], ["get", QUESTION_SELECT], ["run", QUESTION_UPDATE], ["run", UPSERT_TIGHT], ["exec", "ROLLBACK"],
  ]);
  assert.equal(questions()[0].status, "pending", "the retired form is pending again");
  sql.failNext(/BEGIN IMMEDIATE/);
  assert.throws(() => runs.acceptQuestionReply([c], "run-refused", rec), { code: "ERR_INJECTED" });
  assert.deepEqual(sql.take(), [["exec", "BEGIN IMMEDIATE"]], "a transaction that never opened is not rolled back");
  // The continuation is serialized after the forms were retired: one that cannot be stored undoes them.
  assert.throws(() => runs.acceptQuestionReply([c], "run-refused", { ...rec, big: 1n }), TypeError);
  assert.deepEqual(sql.take().map(([kind, text]) => [kind, text]), [["exec", "BEGIN IMMEDIATE"], ["get", QUESTION_SELECT], ["run", QUESTION_UPDATE], ["exec", "ROLLBACK"]]);
  assert.throws(() => runs.acceptQuestionReply(null, "run-refused", rec), TypeError);
  assert.deepEqual(sql.take(), [["exec", "BEGIN IMMEDIATE"], ["exec", "ROLLBACK"]], "the forms are read inside the transaction");
  assert.equal(questions()[0].status, "pending");
  assert.deepEqual(stored(), []);
});

test("listActiveRuns and pendingRecoveryRuns read every row in insertion order and filter in memory", () => {
  reset();
  put("run-1", { id: "run-1", channelId: "C1" });
  put("choice-1", { id: "choice-1", awaitingChoice: true });
  put("waiting-1", { id: "waiting-1", recoveryPending: true });
  put("corrupt", "not json");
  put("both", { id: "both", recoveryPending: true, awaitingChoice: true });
  put("run-2", { id: "run-2", channelId: "C2" });
  sql.take();
  assert.deepEqual(runs.listActiveRuns().map((rec: { id: string }) => rec.id), ["run-1", "run-2"]);
  assert.deepEqual(sql.take(), [["all", SELECT_DATA]]);
  assert.deepEqual(runs.pendingRecoveryRuns().map((rec: { id: string }) => rec.id), ["waiting-1"]);
  assert.deepEqual(sql.take(), [["all", SELECT_DATA]]);
  sql.failNext(/SELECT data FROM active_runs ORDER BY rowid/);
  assert.deepEqual(runs.listActiveRuns(), [], "the dashboard read is best-effort");
  sql.failNext(/SELECT data FROM active_runs ORDER BY rowid/);
  assert.throws(() => runs.pendingRecoveryRuns(), { code: "ERR_INJECTED" }, "the recovery read is not");
  reset();
  assert.deepEqual(runs.listActiveRuns(), []);
  assert.deepEqual(runs.pendingRecoveryRuns(), []);
});

test("takeStaleRuns snapshots the interrupted turns: saved answers retire, cards and other chat systems stay, unreplayable rows go, the rest are stamped", () => {
  reset();
  put("answered", { id: "answered", channelId: "C1", threadKey: "1.1", replySaved: true, slackMessageTs: "1.2" });
  put("choice", { id: "choice", channelId: "C1", threadKey: "1.1", awaitingChoice: true });
  put("elsewhere", { id: "elsewhere", channelId: "teams:19:abc", threadKey: "t", origin: "dm_request" });
  put("corrupt", "not json");
  put("no-thread", { id: "no-thread", channelId: "C1" });
  put("no-channel", { id: "no-channel", threadKey: "1.1" });
  put("row-id", { channelId: "C2", threadKey: "2.2", text: "prompt", slug: "two" });
  put("delegated-here", { id: "delegated-here", channelId: "C3", threadKey: "3.3", origin: "dm_request" });
  sql.take();

  const taken = counting(() => runs.takeStaleRuns());
  assert.deepEqual(taken.result, [
    { channelId: "C2", threadKey: "2.2", text: "prompt", slug: "two", id: "row-id" },
    { id: "delegated-here", channelId: "C3", threadKey: "3.3", origin: "dm_request" },
  ]);
  assert.equal(taken.changes, 2, "one signal for the retired answer, one for the sweep");
  assert.deepEqual(sql.take(/active_runs/), [
    ["all", SELECT_ROWS],
    ["exec", "BEGIN IMMEDIATE"], ["get", DELETE_RETURNING, "answered"], ["exec", "COMMIT"],
    ["run", DELETE_ONE, "corrupt"],
    ["run", DELETE_ONE, "no-thread"],
    ["run", DELETE_ONE, "no-channel"],
    ["run", STAMP, '{"channelId":"C2","threadKey":"2.2","text":"prompt","slug":"two","id":"row-id","recoveryPending":true}', "row-id"],
    ["run", STAMP, '{"id":"delegated-here","channelId":"C3","threadKey":"3.3","origin":"dm_request","recoveryPending":true}', "delegated-here"],
  ]);
  assert.deepEqual(stored(), [
    ["choice", { id: "choice", channelId: "C1", threadKey: "1.1", awaitingChoice: true }],
    ["elsewhere", { id: "elsewhere", channelId: "teams:19:abc", threadKey: "t", origin: "dm_request" }],
    ["row-id", { channelId: "C2", threadKey: "2.2", text: "prompt", slug: "two", id: "row-id", recoveryPending: true }],
    ["delegated-here", { id: "delegated-here", channelId: "C3", threadKey: "3.3", origin: "dm_request", recoveryPending: true }],
  ]);
  assert.equal(raw("SELECT count(*) AS n FROM inbound_events WHERE namespace = 'slack-terminal-message' AND event_id = 'C1:1.2'").get()?.n, 1, "the saved answer's message is receipted");

  // A stamp that fails still returns the turn; a delete that fails ends the sweep with nothing.
  sql.failNext(/UPDATE active_runs SET data/);
  const second = counting(() => runs.takeStaleRuns());
  assert.deepEqual(second.result.map((rec: { id: string }) => rec.id), ["row-id", "delegated-here"]);
  assert.equal(second.changes, 1);
  put("unreplayable", { id: "unreplayable" });
  sql.failNext(/DELETE FROM active_runs WHERE id = \?$/);
  const failed = counting(() => runs.takeStaleRuns());
  assert.deepEqual([failed.result, failed.changes], [[], 0]);
  sql.failNext(/SELECT id, data FROM active_runs/);
  assert.deepEqual(runs.takeStaleRuns(), [], "an unreadable table recovers nothing");
  reset();
  const empty = counting(() => runs.takeStaleRuns());
  assert.deepEqual([empty.result, empty.changes], [[], 0]);
});

test("reserveRecoveryRuns stamps each survivor it reserves and retires the ones already answered or cancelled", async () => {
  reset();
  const survivor = { id: "reserve-1", slug: "reserve", channelId: "C1", threadKey: "1.1", authorId: "U1", text: "prompt" };
  const answered = { id: "reserve-2", slug: "reserve", channelId: "C1", threadKey: "2.2", authorId: "U1", replySaved: true };
  put("reserve-2", answered);
  sql.take();
  const reserved = counting(() => runs.reserveRecoveryRuns([survivor, answered, { id: "card", awaitingChoice: true, channelId: "C1", threadKey: "3.3" }, { id: "no-thread", channelId: "C1" }]));
  const batch = reserved.result;
  try {
    assert.deepEqual(batch.map((item: { id: string; runKey: string }) => [item.id, item.runKey]), [["reserve-1", "reserve::1.1"]]);
    assert.equal(reserved.changes, 2, "one retired, one stamped");
    assert.deepEqual(sql.take(/active_runs/), [
      ["run", UPSERT, "reserve-1", '{"id":"reserve-1","slug":"reserve","channelId":"C1","threadKey":"1.1","authorId":"U1","text":"prompt","recoveryPending":true}'],
      ["exec", "BEGIN IMMEDIATE"], ["get", DELETE_RETURNING, "reserve-2"], ["exec", "COMMIT"],
    ]);
    assert.equal(await batch[0].acquired, null);
    assert.deepEqual(stored(), [["reserve-1", { ...survivor, recoveryPending: true }]]);
    assert.deepEqual(runs.reserveRecoveryRuns([survivor]), [], "a turn the queue already holds is not reserved twice");
    assert.deepEqual(runs.reserveRecoveryRuns(), []);
  } finally {
    for (const item of batch) { runQueue.release(item.runKey, item.handle); runs.finishActiveRun(item.id); }
  }
});

test("recoveryForkSessionId checks the source audience for every author, including admins", async () => {
  reset();
  const SESSIONS = "SELECT runtime FROM sessions WHERE slug = ? AND session_id = ? UNION ALL SELECT runtime FROM private_sessions WHERE slug = ? AND session_id = ?";
  const session = (threadKey: string, sessionId: string, runtime: string) =>
    raw("INSERT INTO sessions(slug, thread_key, session_id, runtime) VALUES(?, ?, ?, ?)").run("fork-store", threadKey, sessionId, runtime);
  session("t1", "project", JSON.stringify({ backend: "container", scope: "project" }));
  session("t2", "shared", JSON.stringify({ backend: "container", scope: "admin", history: "channel-v1" }));
  session("t3", "admin", JSON.stringify({ backend: "container", scope: "admin" }));
  session("t4", "host", JSON.stringify({ backend: "host", scope: "project" }));
  session("t5", "corrupt", "not json");
  session("t6", "mixed", "not json");
  session("t7", "mixed", JSON.stringify({ backend: "container", scope: "project" }));
  await setUser("U_FORK_ADMIN", { approved: true, isAdmin: true });
  await setUser("U_FORK_MEMBER", { approved: true, isAdmin: false });
  const member = (forkSourceSessionId: string) => ({ slug: "fork-store", authorId: "U_FORK_MEMBER", forkSourceSessionId });
  sql.take();

  assert.equal(await runs.recoveryForkSessionId(), "");
  assert.equal(await runs.recoveryForkSessionId({ slug: "fork-store", authorId: "U_FORK_MEMBER" }), "");
  assert.deepEqual(sql.take(), [], "no source session, no read at all");
  assert.equal(await runs.recoveryForkSessionId({ slug: "fork-store", authorId: "U_FORK_ADMIN", forkSourceSessionId: "admin" }), "admin");
  assert.deepEqual(sql.take(OWN), [["all", SESSIONS, "fork-store", "admin", "fork-store", "admin"]]);
  assert.equal(await runs.recoveryForkSessionId(member("project")), "project");
  assert.deepEqual(sql.take(OWN), [["all", SESSIONS, "fork-store", "project", "fork-store", "project"]]);
  for (const [source, expected] of [["shared", "shared"], ["admin", ""], ["host", ""], ["corrupt", ""], ["mixed", "mixed"], ["missing", ""]]) {
    assert.equal(await runs.recoveryForkSessionId(member(source)), expected, source);
  }
  raw("INSERT INTO private_sessions(slug, thread_key, base_thread, audience, session_id, engine, runtime) VALUES(?, ?, ?, ?, ?, ?, ?)").run("fork-store", "private", "private", "original-owner", "private-id", "claude", JSON.stringify({ backend: "container", scope: "project", audience: "owner-container", container: "owner-container" }));
  for (const authorId of ["U_FORK_MEMBER", "U_FORK_ADMIN"]) {
    assert.equal(await runs.recoveryForkSessionId({ ...member("private-id"), authorId, channelId: "C_FORK" }), "", "nobody may import another owner's native transcript");
  }
  assert.equal(await runs.recoveryForkSessionId({ ...member("project"), slug: "another-folder" }), "", "the session must belong to the turn's folder");
  sql.failNext(/FROM sessions WHERE slug/);
  await assert.rejects(runs.recoveryForkSessionId(member("project")), { code: "ERR_INJECTED" });
});

test("importing the module does not open the database", () => {
  assert.deepEqual(databaseOpenProbe("src/gateway/active-runs.js"), { atImport: false, afterStatement: null });
});
