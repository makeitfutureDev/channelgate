// Records what code under test runs on the gateway's one SQLite connection: every `exec` (the
// transaction boundaries) and every statement that is actually executed, with its exact SQL text
// and its bound parameters in binding order. A statement that is prepared and never run leaves no
// entry, so WHERE a statement is prepared can move while WHAT runs, and in which order, is pinned.
// `failNext` makes one matching call throw instead of running, to pin what a failure leaves behind.
import type { DatabaseSync } from "node:sqlite";

/** `[how it ran, the SQL text, ...the bound parameters]`. */
export type SqlCall = [string, string, ...unknown[]];

const RUNNERS = ["run", "get", "all", "iterate"] as const;

export function traceSql(db: DatabaseSync) {
  const calls: SqlCall[] = [];
  let failing: RegExp | null = null;
  const fail = (sql: string) => {
    if (!failing?.test(sql)) return;
    failing = null;
    throw Object.assign(new Error("injected database failure"), { code: "ERR_INJECTED" });
  };
  const prepare = db.prepare.bind(db);
  const exec = db.exec.bind(db);
  db.exec = (sql: string) => { calls.push(["exec", sql]); fail(sql); return exec(sql); };
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    const runners = statement as unknown as Record<string, (...params: unknown[]) => unknown>;
    for (const runner of RUNNERS) {
      const original = runners[runner].bind(statement);
      runners[runner] = (...params: unknown[]) => { calls.push([runner, sql, ...params]); fail(sql); return original(...params); };
    }
    return statement;
  }) as DatabaseSync["prepare"];
  return {
    /** Runs `fn` and returns the calls it made, optionally only those whose SQL matches `only`. */
    during<T>(fn: () => T, only?: RegExp): { result: T; calls: SqlCall[] } {
      calls.length = 0;
      const result = fn();
      const made = calls.splice(0);
      return { result, calls: only ? made.filter(([kind, sql]) => kind === "exec" || only.test(sql)) : made };
    },
    /** Drops what was recorded so far and returns it. */
    take: (only?: RegExp): SqlCall[] => {
      const made = calls.splice(0);
      return only ? made.filter(([kind, sql]) => kind === "exec" || only.test(sql)) : made;
    },
    /** The next `exec` or executed statement whose SQL matches throws (code `ERR_INJECTED`) instead of running. */
    failNext(pattern: RegExp) { failing = pattern; },
    /** Puts the connection's own `prepare` and `exec` back. */
    restore() { failing = null; db.prepare = prepare; db.exec = exec; },
  };
}
