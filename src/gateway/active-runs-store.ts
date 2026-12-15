// Row access for src/gateway/active-runs.js: the `active_runs` table (one row per interactive
// turn in flight, per accepted turn queued behind it and per pending busy-thread choice; the
// whole record is the JSON `data` text), the two statements that retire pending question forms
// (`question_requests`) in the same transaction as the continuation that answers them, and the
// one read of a source session's stored runtimes (`sessions`).
//
// Storage only. What a record holds, which rows are a pending choice or a recovery survivor, when
// a change is announced and which failures are best-effort are decided by the caller. A function
// that takes a callback runs it INSIDE its transaction, between the statements, exactly where the
// caller's logic always ran: a throw from it rolls the transaction back and is rethrown.
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db/index.js";

type Changes = number | bigint;
export type ActiveRunData = { data: string };
export type ActiveRunRow = { id: string; data: string };
/** What retiring one pending question form writes: its row's columns and its whole record. */
export type QuestionRetirement = { id: string; status: string; revision: number; updatedMs: number; data: string };

const SAVE_RUN = "INSERT INTO active_runs(id, data) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data";

// ── One row ───────────────────────────────────────────────────────────────────────────────────

/** Stores (or replaces) the record of one run id. */
export function saveActiveRun(id: string, data: string): void {
  getDb().prepare(SAVE_RUN).run(id, data);
}

/** The stored record of one run id. */
export function activeRunData(id: string): ActiveRunData | undefined {
  return getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id) as ActiveRunData | undefined;
}

/** Replaces the record of a row that exists; a missing row is not created. */
export function rewriteActiveRunData(id: string, data: string): void {
  getDb().prepare("UPDATE active_runs SET data = ? WHERE id = ?").run(data, id);
}

/** Removes one row. The number of rows changed is 1 only when it was there. */
export function deleteActiveRun(id: string): Changes {
  return getDb().prepare("DELETE FROM active_runs WHERE id = ?").run(id).changes;
}

// ── Every row, in insertion order ─────────────────────────────────────────────────────────────

/** Every stored record, oldest row first. */
export function activeRunDataInOrder(): ActiveRunData[] {
  return getDb().prepare("SELECT data FROM active_runs ORDER BY rowid").all() as ActiveRunData[];
}

/** Every row with its id, oldest first. */
export function activeRunRowsInOrder(): ActiveRunRow[] {
  return getDb().prepare("SELECT id, data FROM active_runs ORDER BY rowid").all() as ActiveRunRow[];
}

// ── Transactions ──────────────────────────────────────────────────────────────────────────────

/**
 * Removes one row in an immediate transaction and returns it. `retired` runs inside the
 * transaction with the removed record, before the commit (the caller records the terminal
 * message's receipt there). A failure rolls the removal back and is thrown; a transaction that
 * cannot open throws without a rollback.
 */
export function retireActiveRun(id: string, retired: (data: string) => void): ActiveRunData | undefined {
  const db: DatabaseSync = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("DELETE FROM active_runs WHERE id = ? RETURNING data").get(id) as ActiveRunData | undefined;
    if (row) retired(row.data);
    db.exec("COMMIT");
    return row;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Replaces a pending-choice row with the accepted run's row in one immediate transaction.
 * `isPending` sees the stored row of `choiceId`; when it answers false the transaction is rolled
 * back and nothing changes (false). `runData` is asked for after the choice row is deleted, where
 * the record was always serialized. Any failure rolls back (a rollback that fails too is ignored)
 * and is thrown.
 */
export function replacePendingRunChoice(choiceId: string, isPending: (row: ActiveRunData | undefined) => boolean, runId: string, runData: () => string): boolean {
  const db: DatabaseSync = getDb();
  try {
    db.exec("BEGIN IMMEDIATE");
    const row = db.prepare("SELECT data FROM active_runs WHERE id = ?").get(choiceId) as ActiveRunData | undefined;
    if (!isPending(row)) {
      db.exec("ROLLBACK");
      return false;
    }
    db.prepare("DELETE FROM active_runs WHERE id = ?").run(choiceId);
    db.prepare(SAVE_RUN).run(runId, runData());
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction never opened or already ended */ }
    throw error;
  }
}

/**
 * Retires pending question forms and stores the run that continues from their answer, in one
 * immediate transaction. For each snapshot in order, `retire` sees the form's stored row and
 * answers what to write; then the run's record (`runData`, asked for last) is stored. Returns what
 * `retire` answered, in order. A throw from `retire`, or any failing statement, rolls every form
 * back (a rollback that fails too is ignored) and is thrown; a transaction that cannot open throws
 * without a rollback.
 */
export function retireQuestionsIntoActiveRun<Snapshot extends { id: string }, Retired extends QuestionRetirement>(
  snapshots: Snapshot[], retire: (row: ActiveRunData | undefined, snapshot: Snapshot) => Retired, runId: string, runData: () => string,
): Retired[] {
  const db: DatabaseSync = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const retired = snapshots.map((snapshot) => {
      const row = db.prepare("SELECT data FROM question_requests WHERE id = ?").get(snapshot.id) as ActiveRunData | undefined;
      const next = retire(row, snapshot);
      db.prepare("UPDATE question_requests SET status=?,revision=?,updated_ms=?,data=? WHERE id=?")
        .run(next.status, next.revision, next.updatedMs, next.data, next.id);
      return next;
    });
    db.prepare("INSERT INTO active_runs(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(runId, runData());
    db.exec("COMMIT");
    return retired;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
    throw error;
  }
}

// ── A fork's source session ───────────────────────────────────────────────────────────────────

/** The stored runtime of every thread of a folder that holds this engine session. */
export function sessionRuntimes(slug: string, sessionId: string): { runtime: string | null }[] {
  return getDb().prepare("SELECT runtime FROM sessions WHERE slug = ? AND session_id = ? UNION ALL SELECT runtime FROM private_sessions WHERE slug = ? AND session_id = ?").all(slug, sessionId, slug, sessionId) as { runtime: string | null }[];
}
