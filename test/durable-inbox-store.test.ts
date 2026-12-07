// Characterization of src/platforms/durable-inbox.js at its database boundary: every statement the
// durable intake runs on `inbound_events`, pinned through an inbox's own operations (start, accept,
// the pump, a handler's outcome): the rows written, what is returned, the exact SQL text with its
// bound parameters in order, the one transaction, and what a failing statement leaves behind.
// Written against the module while it still prepared its own statements; it must keep passing
// unchanged now that the statements live in src/gateway/inbound-event-store.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { traceSql, type SqlCall } from "./fixtures/sql-trace.ts";
import { databaseOpenProbe } from "./fixtures/db-open-probe.ts";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const db = getDb();
const raw = db.prepare.bind(db);
const inboxModule = await import("../src/platforms/durable-inbox.js");
// The module's option types are inferred from its JavaScript defaults; the tests pass fuller handlers.
const createDurableInbox = inboxModule.createDurableInbox as unknown as (options: Record<string, unknown>) => {
  wake(): void; start(): void; stop(): void; accept(event: { id?: string; conversationId?: string; payload?: unknown }): unknown };
const { markInboundTurnStarted } = await import("../src/gateway/turn-answer.ts");
const sql = traceSql(db);

const CLEANUP = `DELETE FROM inbound_events WHERE rowid IN (
      SELECT rowid FROM inbound_events WHERE namespace = ? AND status = 'done' AND created_ms < ?
      ORDER BY created_ms LIMIT ?
    )`;
const READY = `WITH heads AS (
      SELECT min(rowid) AS head FROM inbound_events
      WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted') GROUP BY conversation_id
    ) SELECT event_id, conversation_id, status FROM inbound_events
      WHERE rowid IN (SELECT head FROM heads) AND status IN ('queued', 'interrupted')
      ORDER BY rowid LIMIT ?`;
const CLAIM = "UPDATE inbound_events SET status = 'running', owner = ? WHERE namespace = ? AND event_id = ? AND status = ?";
const DATA = "SELECT data FROM inbound_events WHERE namespace = ? AND event_id = ?";
const RERUN_USED = "UPDATE inbound_events SET data = json_set(data, '$.' || ?, 'used') WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'";
const DONE = "UPDATE inbound_events SET status = 'done', data = '{}' WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'";
const FAILED_NOTICE = "UPDATE inbound_events SET status = ? WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'";
const FAILED_HANDLER = "UPDATE inbound_events SET status = ?, data = json_remove(data, '$.' || ?, '$.' || ?) WHERE namespace = ? AND event_id = ? AND owner = ? AND status = 'running'";
const EXISTS = "SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?";
const PENDING_COUNT = "SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted', 'notice_failed')";
const INSERT = "INSERT OR IGNORE INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'queued', ?, '', ?)";
const PENDING_ROWS = "SELECT event_id, conversation_id, status, data FROM inbound_events WHERE namespace = ? AND status IN ('queued', 'running', 'interrupted', 'notice_failed')";
const REKEY = "UPDATE inbound_events SET conversation_id = ? WHERE namespace = ? AND event_id = ?";
const MOVE = "UPDATE OR IGNORE inbound_events SET namespace = ? WHERE namespace = ? AND event_id = ? AND status = 'queued'";
const MOVE_DUPLICATE = `DELETE FROM inbound_events WHERE namespace = ? AND event_id = ? AND status = 'queued'
                AND EXISTS (SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?)`;
const RECOVERY_ROWS = "SELECT event_id, status, data FROM inbound_events WHERE namespace = ? AND status IN ('running', 'notice_failed')";
const INTERRUPT_RERUN = "UPDATE inbound_events SET status = 'interrupted', data = json_set(data, '$.' || ?, 'pending') WHERE namespace = ? AND event_id = ?";
const INTERRUPT_REPORT = "UPDATE inbound_events SET status = 'interrupted', data = json_remove(data, '$.' || ?) WHERE namespace = ? AND event_id = ?";
const INTERRUPT_NOTICE = "UPDATE inbound_events SET status = 'interrupted' WHERE namespace = ? AND event_id = ?";
const RETENTION = 7 * 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const quiet = { error() {}, warn() {} };

type Row = { event_id: string; conversation_id: string; status: string; created_ms: number; owner: string; data: string };
const rows = (namespace: string) => (raw("SELECT event_id, conversation_id, status, created_ms, owner, data FROM inbound_events WHERE namespace = ? ORDER BY rowid").all(namespace) as Row[])
  .map((row) => ({ ...row }));
const brief = (namespace: string) => rows(namespace).map((row) => [row.event_id, row.conversation_id, row.status, row.data]);
function seed(namespace: string, id: string, status: string, data: unknown = {}, conversation = "A", created = NOW) {
  raw("INSERT INTO inbound_events(namespace,event_id,conversation_id,status,created_ms,owner,data) VALUES(?,?,?,?,?,'previous-process',?)")
    .run(namespace, id, conversation, status, created, JSON.stringify(data));
}
const inboxSql = () => sql.take(/inbound_events/);
async function until(predicate: () => boolean, what: string) {
  for (let count = 0; count < 300 && !predicate(); count++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(predicate(), `did not reach: ${what}`);
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 15));
/** An inbox of its own namespace and capacity group, on a fixed clock. */
function inbox(options: Record<string, unknown>) {
  const namespace = `store-${randomUUID()}`;
  return { namespace, inbox: createDurableInbox({ namespace, log: quiet, now: () => NOW, concurrencyGroup: randomUUID(), ...options }) };
}

test("an inbox needs a namespace and a handler; a stopped inbox and an event without identifiers are refused before any statement", () => {
  assert.throws(() => createDurableInbox({ handle: async () => {} }), TypeError);
  assert.throws(() => createDurableInbox({ namespace: "x" }), TypeError);
  const { inbox: box } = inbox({ handle: async () => {} });
  sql.take();
  assert.throws(() => box.accept({ id: "m1", conversationId: "A", payload: {} }), { message: "Inbound transport is stopped; event was not accepted" });
  box.start();
  try {
    sql.take();
    assert.throws(() => box.accept({ conversationId: "A", payload: {} }), { message: "Inbound event requires stable event and conversation identifiers" });
    assert.throws(() => box.accept({ id: "m1", payload: {} }), { message: "Inbound event requires stable event and conversation identifiers" });
    assert.deepEqual(inboxSql(), []);
  } finally { box.stop(); }
});

test("start sweeps completed history and reads the rows a previous process left; accept stores a queued row once and the pump runs it to done", async () => {
  const handled: unknown[] = [];
  let release: () => void = () => {};
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const { namespace, inbox: box } = inbox({ handle: async (payload: { n: number }) => { handled.push(payload); if (payload.n === 1) await blocked; } });
  seed(namespace, "old-done", "done", {}, "A", NOW - RETENTION - 1);
  seed(namespace, "kept-done", "done", {}, "A", NOW - RETENTION);
  sql.take();
  box.start();
  try {
    await settled();
    assert.deepEqual(inboxSql(), [
      ["run", CLEANUP, namespace, NOW - RETENTION, 500],
      ["all", RECOVERY_ROWS, namespace],
      ["all", READY, namespace, 4],
    ]);
    assert.deepEqual(brief(namespace), [["kept-done", "A", "done", "{}"]], "only history older than the retention window is swept");

    assert.deepEqual(box.accept({ id: "m1", conversationId: "A", payload: { n: 1, inboxTurn: "kept from the sender" } }), { accepted: true });
    assert.deepEqual(inboxSql(), [
      ["get", EXISTS, namespace, "m1"],
      ["get", PENDING_COUNT, namespace],
      ["run", INSERT, namespace, "m1", "A", NOW, '{"n":1,"inboxTurn":"kept from the sender"}'],
    ], "the sweep is paced: none within a minute of the last one");
    assert.deepEqual(box.accept({ id: "m1", conversationId: "A", payload: { n: 99 } }), { duplicate: true });
    assert.deepEqual(box.accept({ id: "kept-done", conversationId: "A", payload: {} }), { duplicate: true }, "a completed id is still a duplicate");
    assert.deepEqual(inboxSql(), [["get", EXISTS, namespace, "m1"], ["get", EXISTS, namespace, "kept-done"]]);

    await until(() => handled.length === 1, "the first event's handler");
    const claimed = inboxSql();
    const owner = claimed[1][2] as string;
    assert.match(owner, /^[0-9a-f-]{36}$/);
    assert.deepEqual(claimed, [
      ["all", READY, namespace, 4],
      ["run", CLAIM, owner, namespace, "m1", "queued"],
      ["get", DATA, namespace, "m1"],
    ]);
    assert.deepEqual(handled, [{ n: 1 }], "the inbox's own keys never reach a handler");
    assert.deepEqual(rows(namespace).at(-1), { event_id: "m1", conversation_id: "A", status: "running", created_ms: NOW, owner, data: '{"n":1,"inboxTurn":"kept from the sender"}' });

    // A second event of the same conversation waits behind the running one; another conversation runs.
    box.accept({ id: "m2", conversationId: "A", payload: { n: 2 } });
    box.accept({ id: "m3", conversationId: "B", payload: { n: 3 } });
    await until(() => handled.length === 2, "the other conversation's handler");
    await settled();
    assert.deepEqual(handled, [{ n: 1 }, { n: 3 }]);
    assert.deepEqual(inboxSql(), [
      ["get", EXISTS, namespace, "m2"], ["get", PENDING_COUNT, namespace], ["run", INSERT, namespace, "m2", "A", NOW, '{"n":2}'],
      ["get", EXISTS, namespace, "m3"], ["get", PENDING_COUNT, namespace], ["run", INSERT, namespace, "m3", "B", NOW, '{"n":3}'],
      ["all", READY, namespace, 3],
      ["run", CLAIM, owner, namespace, "m3", "queued"],
      ["get", DATA, namespace, "m3"],
      ["all", READY, namespace, 2],
      ["run", DONE, namespace, "m3", owner],
      ["all", READY, namespace, 3],
    ]);
    release();
    await until(() => handled.length === 3, "the queued event of the first conversation");
    await settled();
    assert.deepEqual(inboxSql(), [
      ["run", DONE, namespace, "m1", owner],
      ["all", READY, namespace, 4],
      ["run", CLAIM, owner, namespace, "m2", "queued"],
      ["get", DATA, namespace, "m2"],
      ["run", DONE, namespace, "m2", owner],
      ["all", READY, namespace, 4],
    ]);
    assert.deepEqual(brief(namespace), [["kept-done", "A", "done", "{}"], ["m1", "A", "done", "{}"], ["m2", "A", "done", "{}"], ["m3", "B", "done", "{}"]]);
  } finally { box.stop(); }
});

test("a full queue refuses the event; a failing statement in accept is thrown to the transport", () => {
  const { namespace, inbox: box } = inbox({ handle: async () => {}, isReady: () => false });
  const fill = raw("INSERT INTO inbound_events(namespace,event_id,conversation_id,status,created_ms,owner,data) VALUES(?,?,?,?,?,'','{}')");
  for (let n = 0; n < 999; n++) fill.run(namespace, `fill-${n}`, `c-${n}`, ["queued", "running", "interrupted", "notice_failed"][n % 4], NOW);
  for (let n = 0; n < 50; n++) fill.run(namespace, `done-${n}`, "c", "done", NOW);
  box.start();
  try {
    sql.take();
    assert.deepEqual(box.accept({ id: "last-slot", conversationId: "c-last", payload: {} }), { accepted: true }, "completed rows do not count");
    assert.throws(() => box.accept({ id: "one-too-many", conversationId: "c-over", payload: {} }), { message: "Inbound queue is full; the provider must redeliver later" });
    assert.deepEqual(inboxSql().slice(-2), [["get", EXISTS, namespace, "one-too-many"], ["get", PENDING_COUNT, namespace]]);
    assert.equal(raw("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND event_id = 'one-too-many'").get(namespace)?.n, 0);
    raw("DELETE FROM inbound_events WHERE namespace = ? AND event_id LIKE 'fill-%'").run(namespace);
    for (const pattern of [/SELECT 1 FROM inbound_events/, /SELECT count\(\*\) AS n FROM inbound_events/, /INSERT OR IGNORE INTO inbound_events/]) {
      sql.failNext(pattern);
      assert.throws(() => box.accept({ id: "failing", conversationId: "c", payload: {} }), { code: "ERR_INJECTED" }, String(pattern));
    }
    assert.equal(raw("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND event_id = 'failing'").get(namespace)?.n, 0);
  } finally { box.stop(); raw("DELETE FROM inbound_events WHERE namespace = ?").run(namespace); }
});

test("a handler that fails is recorded as interrupted without the inbox's marks, then reported once; a failed report waits for the next start", async () => {
  const notices: unknown[][] = [];
  let failNotice = true;
  const { namespace, inbox: box } = inbox({
    rerunInterrupted: () => true,
    handle: async () => { markInboundTurnStarted(); throw new Error("handler failed after side effects"); },
    interrupted: async (payload: unknown, context: unknown) => { notices.push([payload, context]); if (failNotice) throw new Error("could not post the notice"); },
  });
  box.start();
  try {
    await settled();
    sql.take();
    box.accept({ id: "m1", conversationId: "A", payload: { text: "deploy" } });
    await until(() => rows(namespace)[0]?.status === "notice_failed", "the failed notice");
    await settled();
    const calls = inboxSql();
    const owner = calls[4][2] as string;
    assert.deepEqual(calls, [
      ["get", EXISTS, namespace, "m1"], ["get", PENDING_COUNT, namespace], ["run", INSERT, namespace, "m1", "A", NOW, '{"text":"deploy"}'],
      ["all", READY, namespace, 4],
      ["run", CLAIM, owner, namespace, "m1", "queued"],
      ["get", DATA, namespace, "m1"],
      // The engine turn started: the scope marks the row (src/gateway/turn-answer.ts).
      ["run", "UPDATE inbound_events SET data=json_set(data,'$.inboxTurn',1) WHERE namespace=? AND event_id=? AND owner=? AND status='running'", namespace, "m1", owner],
      ["run", FAILED_HANDLER, "interrupted", "inboxTurn", "inboxRerun", namespace, "m1", owner],
      // The interrupted row is the head of its conversation again: claimed to be reported.
      ["all", READY, namespace, 4],
      ["run", CLAIM, owner, namespace, "m1", "interrupted"],
      ["get", DATA, namespace, "m1"],
      ["run", FAILED_NOTICE, "notice_failed", namespace, "m1", owner],
      ["all", READY, namespace, 4],
    ]);
    assert.deepEqual(notices, [[{ text: "deploy" }, { rerunAttempted: false }]]);
    assert.deepEqual(brief(namespace), [["m1", "A", "notice_failed", '{"text":"deploy"}']], "the turn mark is gone, the payload is kept for the report");
  } finally { box.stop(); }

  // The next start makes the failed notice due again and delivers it.
  failNotice = false;
  box.start();
  try {
    await until(() => rows(namespace)[0]?.status === "done", "the delivered notice");
    await settled();
    const calls = inboxSql();
    const owner = calls[3][2] as string;
    assert.deepEqual(calls, [
      ["all", RECOVERY_ROWS, namespace],
      ["run", INTERRUPT_NOTICE, namespace, "m1"],
      ["all", READY, namespace, 4],
      ["run", CLAIM, owner, namespace, "m1", "interrupted"],
      ["get", DATA, namespace, "m1"],
      ["run", DONE, namespace, "m1", owner],
      ["all", READY, namespace, 4],
    ], "no sweep within a minute of the first start's");
    assert.equal(notices.length, 2);
  } finally { box.stop(); }
});

test("start turns the rows a dead process left running into one re-run or a report, and the re-run is spent before its handler starts", async () => {
  const handled: unknown[] = [], notices: unknown[][] = [];
  const state = { dying: false };
  const { namespace, inbox: box } = inbox({
    rerunInterrupted: (payload: { rerun?: boolean }) => payload.rerun !== false,
    forceStopping: () => state.dying,
    handle: async (payload: { text: string }) => { handled.push(payload); if (payload.text === "dies again") { state.dying = true; throw new Error("killed by the final sweep"); } },
    interrupted: async (payload: unknown, context: unknown) => { notices.push([payload, context]); },
  });
  seed(namespace, "turn", "running", { text: "turn", inboxTurn: 1 }, "A");
  seed(namespace, "not-a-turn", "running", { text: "command" }, "B");
  seed(namespace, "spent", "running", { text: "spent", inboxTurn: 1, inboxRerun: "used" }, "C");
  seed(namespace, "opted-out", "running", { text: "opted out", inboxTurn: 1, rerun: false }, "D");
  seed(namespace, "notice", "notice_failed", { text: "notice" }, "E");
  seed(namespace, "queued-behind", "queued", { text: "behind" }, "A");
  sql.take();
  box.start();
  try {
    await until(() => rows(namespace).every((row) => row.status === "done"), "every recovered row settled");
    await settled();
    const calls = inboxSql();
    assert.deepEqual(calls.slice(0, 7), [
      ["run", CLEANUP, namespace, NOW - RETENTION, 500],
      ["all", RECOVERY_ROWS, namespace],
      ["run", INTERRUPT_NOTICE, namespace, "notice"],
      ["run", INTERRUPT_RERUN, "inboxRerun", namespace, "turn"],
      ["run", INTERRUPT_REPORT, "inboxTurn", namespace, "not-a-turn"],
      ["run", INTERRUPT_REPORT, "inboxTurn", namespace, "spent"],
      ["run", INTERRUPT_REPORT, "inboxTurn", namespace, "opted-out"],
    ], "the rows come back in the queue index's order: by status, then age");
    const owner = calls[8][2] as string;
    // One pump claims the four heads it has room for, in row order, before any handler runs.
    assert.deepEqual(calls.slice(7, 17), [
      ["all", READY, namespace, 4],
      ["run", CLAIM, owner, namespace, "turn", "interrupted"],
      ["get", DATA, namespace, "turn"],
      ["run", RERUN_USED, "inboxRerun", namespace, "turn", owner],
      ["run", CLAIM, owner, namespace, "not-a-turn", "interrupted"],
      ["get", DATA, namespace, "not-a-turn"],
      ["run", CLAIM, owner, namespace, "spent", "interrupted"],
      ["get", DATA, namespace, "spent"],
      ["run", CLAIM, owner, namespace, "opted-out", "interrupted"],
      ["get", DATA, namespace, "opted-out"],
    ]);
    // What follows interleaves with the handlers; every row is claimed once and closed once.
    const canonical = (list: SqlCall[]) => list.map((call) => JSON.stringify(call)).sort();
    assert.deepEqual(canonical(calls.slice(17).filter(([, text]) => text !== READY)), canonical([
      ["run", DONE, namespace, "turn", owner], ["run", DONE, namespace, "not-a-turn", owner], ["run", DONE, namespace, "spent", owner], ["run", DONE, namespace, "opted-out", owner],
      ["run", CLAIM, owner, namespace, "notice", "interrupted"], ["get", DATA, namespace, "notice"], ["run", DONE, namespace, "notice", owner],
      ["run", CLAIM, owner, namespace, "queued-behind", "queued"], ["get", DATA, namespace, "queued-behind"], ["run", DONE, namespace, "queued-behind", owner],
    ]));
    assert.deepEqual(handled, [{ text: "turn" }, { text: "behind" }], "only the turn is run again, then the event queued behind it");
    assert.deepEqual(notices, [
      [{ text: "command" }, { rerunAttempted: false }],
      [{ text: "spent" }, { rerunAttempted: true }],
      [{ text: "opted out", rerun: false }, { rerunAttempted: false }],
      [{ text: "notice" }, { rerunAttempted: false }],
    ]);
  } finally { box.stop(); }

  // A handler ended by the daemon's final sweep leaves its row running: nothing is written.
  box.start();
  try {
    await settled();
    sql.take();
    box.accept({ id: "dies", conversationId: "Z", payload: { text: "dies again" } });
    await until(() => handled.length === 3, "the dying handler");
    await settled();
    const calls = inboxSql();
    assert.deepEqual(calls.map(([kind, text]) => [kind, text]), [["get", EXISTS], ["get", PENDING_COUNT], ["run", INSERT], ["all", READY], ["run", CLAIM], ["get", DATA], ["all", READY]]);
    assert.equal(rows(namespace).at(-1)?.status, "running");
  } finally { box.stop(); }
});

test("start re-keys pending rows and moves queued ones to their lane in one immediate transaction each", async () => {
  const handled: string[] = [];
  const target = `lane-${randomUUID()}`;
  const { namespace, inbox: box } = inbox({
    handle: async (payload: { id: string }) => { handled.push(payload.id); },
    isReady: () => false,
    conversationKey: (payload: { key?: string }) => payload.key,
    queuedNamespace: (payload: { lane?: boolean }) => (payload.lane ? target : null),
  });
  seed(namespace, "rekeyed", "queued", { id: "rekeyed", key: "new-key" }, "old-key");
  seed(namespace, "same-key", "queued", { id: "same-key", key: "B" }, "B");
  seed(namespace, "no-key", "interrupted", { id: "no-key" }, "C");
  seed(namespace, "moved", "queued", { id: "moved", lane: true, key: "lane-key" }, "D");
  seed(namespace, "duplicate", "queued", { id: "duplicate", lane: true }, "E");
  seed(target, "duplicate", "done", {}, "E");
  seed(namespace, "running-stays", "running", { id: "running-stays", lane: true }, "F");
  seed(namespace, "done-ignored", "done", { id: "done-ignored", lane: true, key: "never" }, "G");
  sql.take();
  box.start();
  try {
    await settled();
    const calls = inboxSql();
    const moves = (id: string): SqlCall[] => [
      ["exec", "BEGIN IMMEDIATE"],
      ["run", MOVE, target, namespace, id],
      ["run", MOVE_DUPLICATE, namespace, id, target, id],
      ["exec", "COMMIT"],
    ];
    assert.deepEqual(calls, [
      ["run", CLEANUP, namespace, NOW - RETENTION, 500],
      ["all", PENDING_ROWS, namespace],
      ["run", REKEY, "new-key", namespace, "rekeyed"],
      ["run", REKEY, "lane-key", namespace, "moved"],
      ...moves("moved"),
      ...moves("duplicate"),
      ["all", RECOVERY_ROWS, namespace],
      ["run", INTERRUPT_REPORT, "inboxTurn", namespace, "running-stays"],
      ["all", READY, namespace, 1000],
    ]);
    assert.deepEqual(brief(namespace), [
      ["rekeyed", "new-key", "queued", '{"id":"rekeyed","key":"new-key"}'],
      ["same-key", "B", "queued", '{"id":"same-key","key":"B"}'],
      ["no-key", "C", "interrupted", '{"id":"no-key"}'],
      ["running-stays", "F", "interrupted", '{"id":"running-stays","lane":true}'],
      ["done-ignored", "G", "done", '{"id":"done-ignored","lane":true,"key":"never"}'],
    ]);
    assert.deepEqual(brief(target), [["moved", "lane-key", "queued", '{"id":"moved","lane":true,"key":"lane-key"}'], ["duplicate", "E", "done", "{}"]],
      "the lane's own earlier outcome wins over the duplicate; only unstarted work changes lanes");
    assert.deepEqual(handled, []);
  } finally { box.stop(); }

  // A failure inside the lane move rolls it back and stops the start.
  const other = inbox({ handle: async () => {}, queuedNamespace: () => target });
  seed(other.namespace, "stuck", "queued", { id: "stuck" }, "A");
  sql.take();
  sql.failNext(/DELETE FROM inbound_events WHERE namespace = \? AND event_id = \? AND status = 'queued'/);
  try {
    assert.throws(() => other.inbox.start(), { code: "ERR_INJECTED" });
    assert.deepEqual(inboxSql().slice(2).map(([kind, text]) => [kind, text]), [["exec", "BEGIN IMMEDIATE"], ["run", MOVE], ["run", MOVE_DUPLICATE], ["exec", "ROLLBACK"]]);
    assert.deepEqual(brief(other.namespace), [["stuck", "A", "queued", '{"id":"stuck"}']]);
  } finally { other.inbox.stop(); }
});

test("the sweep is bounded and catches up on the next accept; a failed sweep stops the start", async () => {
  // The sweep is bounded: a full batch means more is waiting, so the next accept sweeps again.
  const { namespace, inbox: box } = inbox({ handle: async () => {} });
  const fill = raw("INSERT INTO inbound_events(namespace,event_id,conversation_id,status,created_ms,owner,data) VALUES(?,?,'A','done',?,'','{}')");
  for (let n = 0; n < 501; n++) fill.run(namespace, `old-${n}`, NOW - RETENTION - 1000 + n);
  sql.take();
  box.start();
  try {
    await settled();
    sql.take();
    box.accept({ id: "m1", conversationId: "A", payload: {} });
    assert.deepEqual(inboxSql().slice(0, 2), [["run", CLEANUP, namespace, NOW - RETENTION, 500], ["get", EXISTS, namespace, "m1"]]);
    await settled();
    sql.take();
    box.accept({ id: "m2", conversationId: "B", payload: {} });
    assert.deepEqual(inboxSql()[0], ["get", EXISTS, namespace, "m2"], "the short batch ended the catch-up");
    await settled();
    assert.equal(rows(namespace).filter((row) => row.event_id.startsWith("old-")).length, 0);
  } finally { box.stop(); }
  sql.take();
  sql.failNext(/DELETE FROM inbound_events WHERE rowid IN/);
  const failing = inbox({ handle: async () => {} });
  try { assert.throws(() => failing.inbox.start(), { code: "ERR_INJECTED" }, "a failed sweep stops the start"); } finally { failing.inbox.stop(); }
});

test("importing the module does not open the database; creating an inbox does", () => {
  assert.deepEqual(databaseOpenProbe("src/platforms/durable-inbox.js", 'mod.createDurableInbox({ namespace: "probe", handle: async () => {} })'), { atImport: false, afterStatement: true });
});
