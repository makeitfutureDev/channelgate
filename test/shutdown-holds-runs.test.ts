// qa073 API-007: a run that starts or fails after the stop signal meets the gateway's own exit
// (the control socket and the egress proxy are already released). It waits for the restart and
// is recovered like an interrupted run; it is never reported or stored as the engine's failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { waitOutShutdown, heldRunCount, isShuttingDown } = await import("../src/gateway/shutdown.js");
const { assertRuntimeCanStart, holdFailureDuringShutdown } = await import("../src/gateway/run-start-gate.ts");

const quiet = { log() {} } as unknown as Console;
// Settled within one macrotask, or still pending?
const settles = (promise: Promise<unknown>) => Promise.race([
  promise.then(() => "settled", () => "rejected"),
  new Promise((resolve) => setImmediate(() => resolve("pending"))),
]);
const running = { forceStopping: () => false, holdForShutdown: () => null };
const draining = { forceStopping: () => false, holdForShutdown: () => new Promise<void>(() => {}) };
const exiting = { forceStopping: () => true, holdForShutdown: () => new Promise<void>(() => {}) };

test("no shutdown: nothing is held", async () => {
  assert.equal(isShuttingDown(), false);
  assert.equal(waitOutShutdown(), null);
  assert.equal(heldRunCount(), 0);
  assert.equal(await settles(assertRuntimeCanStart(null)), "settled");
  assert.equal(await settles(holdFailureDuringShutdown(new Error("engine failed"))), "settled");
});

test("once shutdown began a run is held until the process exits, and counted", async () => {
  const lines: string[] = [];
  const before = heldRunCount();
  const first = waitOutShutdown({ shutting: true, logger: { log: (line: string) => { lines.push(line); } } as unknown as Console });
  const second = waitOutShutdown({ shutting: true, logger: quiet });
  assert.ok(first instanceof Promise && second instanceof Promise);
  assert.equal(await settles(first!), "pending");
  assert.equal(heldRunCount(), before + 2);
  assert.equal(lines.length, 1, "announced once, not per run");
  assert.match(lines[0], /held, and recovered after the restart/);
});

test("the start gate: passes while running, waits during the drain, throws in the exit phase", async () => {
  assert.equal(await settles(assertRuntimeCanStart(null, running)), "settled");
  assert.equal(await settles(assertRuntimeCanStart(null, draining)), "pending");
  await assert.rejects(assertRuntimeCanStart(null, exiting), (error: Error) => error.name === "AbortError" && /forced shutdown/.test(error.message));
});

test("a stop ends the wait: at the gate the run ends as a stop, before and during the hold", async () => {
  const stopped = new AbortController();
  const waiting = assertRuntimeCanStart(stopped.signal, draining);
  assert.equal(await settles(waiting), "pending");
  stopped.abort();
  await assert.rejects(waiting, (error: Error) => error.name === "AbortError" && /stopped while the gateway was shutting down/.test(error.message));
  await assert.rejects(assertRuntimeCanStart(stopped.signal, draining), (error: Error) => error.name === "AbortError");
  // A held failure is released by the stop, so the caller settles the turn as stopped.
  const late = new AbortController();
  const held = holdFailureDuringShutdown(new Error("engine failed"), late.signal, draining);
  assert.equal(await settles(held), "pending");
  late.abort();
  assert.equal(await settles(held), "settled");
});

test("only a shutdown that released the runtime services holds runs", async () => {
  // An admin's stop and the safe restart begin a shutdown with the control socket and the egress
  // proxy still up: nothing is held there. Neither flag is set in this process, so nothing is.
  assert.equal(waitOutShutdown(), null);
  const shutdown = fs.readFileSync(new URL("../src/gateway/shutdown.js", import.meta.url), "utf8");
  assert.match(shutdown, /export function waitOutShutdown\(\{ shutting = shuttingDown && servicesReleased,/);
  const server = fs.readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  const body = server.slice(server.indexOf("async function stopRuntimeServices(reason) {"));
  assert.ok(body.indexOf("noteRuntimeServicesReleased();") > 0 && body.indexOf("noteRuntimeServicesReleased();") < body.indexOf("await stopMcpSocketServer();"), "said before the first service is released");
});

test("a failure during the drain is held; a person's stop and the exit phase pass through", async () => {
  const failure = new Error("egress proxy unavailable: the egress service is not running");
  assert.equal(await settles(holdFailureDuringShutdown(failure, null, running)), "settled");
  assert.equal(await settles(holdFailureDuringShutdown(failure, null, draining)), "pending");
  // A stop is the person's answer: never held, never replayed.
  const stopped = new AbortController();
  stopped.abort();
  assert.equal(await settles(holdFailureDuringShutdown(failure, stopped.signal, draining)), "settled");
  assert.equal(await settles(holdFailureDuringShutdown(Object.assign(new Error("stopped"), { name: "AbortError" }), null, draining)), "settled");
  // The exit phase keeps the handling every caller already has for it.
  assert.equal(await settles(holdFailureDuringShutdown(failure, null, exiting)), "settled");
});

test("every start of a run awaits the gate, and a turn's failure is held before it is recorded", () => {
  const read = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  for (const file of ["src/gateway/run-stages/origin.ts", "src/gateway/run-attempts/prepare.ts", "src/gateway/run-attempts/attempt.ts", "src/gateway/run-attempts/transient-retry.ts"]) {
    const source = read(file);
    const calls = source.match(/^.*seams\.assertRuntimeCanStart\(\).*$/gm) || [];
    assert.ok(calls.length >= 1, `${file} passes the gate`);
    for (const call of calls) assert.match(call, /await seams\.assertRuntimeCanStart\(\)/, `${file}: ${call.trim()}`);
  }
  const run = read("src/gateway/run.ts");
  const held = run.indexOf("await holdFailureDuringShutdown(error, signal);");
  const recorded = run.indexOf("await failTurn(turn, error);");
  assert.ok(held > 0 && recorded > held, "held before the failed turn is recorded");
  assert.match(run, /import \{ assertRuntimeCanStart, holdFailureDuringShutdown \} from "\.\/run-start-gate\.ts";/);
});
