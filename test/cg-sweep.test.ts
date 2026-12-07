// The real `cg-sweep` against the kernel's own /proc (pidfiles in a temp dir, no container, no
// root): after TERM it stops waiting as soon as nothing a swept run started is alive, and only
// then KILLs and removes the pidfiles; a process that ignores TERM still gets the full 5 s grace
// and is killed after it — an escapee that left the run's session and group included, after its
// leader died and it left the leader's tree; and a detached background job is never touched when
// the sweep is limited to the foreground and warm prefixes.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const bin = (name: string) => path.join(repoRoot, "containers", "bin", name);
const skip = process.platform === "linux" ? false : "the container-side helpers are Linux-only";

function alive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(") ") + 2).split(" ")[0] !== "Z";
  } catch {
    return false;
  }
}

function readPid(file: string): number | null {
  try {
    const value = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

async function waitFor<T>(fn: () => T | null, ms = 5000): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function fixture() {
  const runDir = tempDir("cg-sweep-");
  const env = { ...process.env, CG_RUN_DIR: runDir };
  const clients: ChildProcess[] = [];
  const pids: number[] = [];
  // Start `script` as run `id` through the real cg-exec; resolves with the run leader's pid.
  const start = async (id: string, script: string, ...args: string[]) => {
    clients.push(spawn(bin("cg-exec"), [id, "/bin/sh", "-c", script, "cg-test", ...args], { env, stdio: "ignore" }));
    const pid = await waitFor(() => readPid(path.join(runDir, `${id}.pid`)));
    assert.ok(pid, `cg-exec never recorded ${id}'s leader`);
    pids.push(pid);
    return pid;
  };
  const sweep = (...prefixes: string[]) => {
    const started = performance.now();
    const result = spawnSync(bin("cg-sweep"), prefixes, { env, encoding: "utf8" });
    return { ...result, ms: performance.now() - started };
  };
  const cleanup = () => {
    for (const pid of pids) {
      if (!alive(pid)) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    for (const client of clients) client.kill("SIGKILL");
  };
  return { runDir, start, sweep, cleanup, track: (pid: number) => pids.push(pid) };
}

test("cg-sweep returns as soon as the runs die on TERM, and leaves a background job alone", { skip }, async () => {
  const f = fixture();
  try {
    const run = await f.start("run-quick", "exec sleep 300");
    const warm = await f.start("warm-quick", "exec sleep 300");
    const job = await f.start("bg-job", "exec sleep 300");
    // Inside a container /proc holds a handful of processes; on a test host every cg-signal call
    // walks hundreds, so the budget is one second plus the sweep's own walks (2 TERM, 1-2 probes,
    // 2 KILL) at this host's speed — still well under the 5 s grace the old sweep always waited.
    const walkStarted = performance.now();
    spawnSync(bin("cg-signal"), ["bg-job", "ALIVE"], { env: { ...process.env, CG_RUN_DIR: f.runDir } });
    const walkBefore = performance.now() - walkStarted;
    const result = f.sweep("run", "warm");
    // The host's speed can change while the sweep runs (other suites start), so the walk is
    // measured again afterwards and the slower of the two is the yardstick.
    const walkAgain = performance.now();
    spawnSync(bin("cg-signal"), ["bg-job", "ALIVE"], { env: { ...process.env, CG_RUN_DIR: f.runDir } });
    const walkMs = Math.max(walkBefore, performance.now() - walkAgain);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split("\n").sort(), ["run-quick", "warm-quick"]);
    assert.ok(result.ms < 1000 + 8 * walkMs, `the sweep waited ${Math.round(result.ms)} ms for runs that died at once (one /proc walk: ${Math.round(walkMs)} ms)`);
    if (1000 + 8 * walkMs < 5000) assert.ok(result.ms < 5000, "the sweep did not wait out the grace");
    assert.equal(alive(run), false);
    assert.equal(alive(warm), false);
    assert.equal(existsSync(path.join(f.runDir, "run-quick.pid")), false, "the swept pidfile is removed");
    assert.equal(existsSync(path.join(f.runDir, "warm-quick.pid")), false);
    assert.equal(existsSync(path.join(f.runDir, "run-quick.swept")), false, "the sweep's memo is removed with it");
    assert.equal(alive(job), true, "a background job outlives the sweep");
    assert.equal(existsSync(path.join(f.runDir, "bg-job.pid")), true, "its pidfile stays");
  } finally {
    f.cleanup();
  }
});

test("cg-sweep keeps the full grace for a process that ignores TERM, then kills it — an escapee too", { skip }, async () => {
  const f = fixture();
  try {
    const stubborn = await f.start("run-stubborn", "trap '' TERM; while :; do sleep 0.1; done");
    // The leader dies on TERM; its child left the run's session and group (Claude Code's Bash
    // tool shell does this) and ignores TERM, so once the leader is gone it is no longer in the
    // leader's tree. Only the TERM pass's memo still names it.
    const escapedFile = path.join(f.runDir, "escaped.pid");
    await f.start("warm-escape", "setsid /bin/sh -c 'trap \"\" TERM; echo $$ > \"$1\"; while :; do sleep 0.1; done' cg-escaped \"$1\" & wait", escapedFile);
    const escaped = await waitFor(() => readPid(escapedFile));
    assert.ok(escaped, "the run never started its escaping child");
    f.track(escaped);
    const result = f.sweep("run", "warm");
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.ms >= 5000, `the sweep gave a live process only ${Math.round(result.ms)} ms`);
    // The grace ends after 6 whole-clock seconds at most; the rest is this host's /proc walks.
    assert.ok(result.ms < 20000, `the sweep took ${Math.round(result.ms)} ms`);
    assert.ok(await waitFor(() => (!alive(stubborn) ? true : null), 2000), "the TERM-ignoring run was killed after the grace");
    assert.ok(await waitFor(() => (!alive(escaped) ? true : null), 2000), "the escapee was killed after the grace");
    assert.equal(existsSync(path.join(f.runDir, "run-stubborn.pid")), false);
    assert.equal(existsSync(path.join(f.runDir, "warm-escape.pid")), false);
  } finally {
    f.cleanup();
  }
});

test("cg-signal ALIVE probes without signalling", { skip }, async () => {
  const f = fixture();
  try {
    const pid = await f.start("run-probe", "exec sleep 300");
    const env = { ...process.env, CG_RUN_DIR: f.runDir };
    assert.equal(spawnSync(bin("cg-signal"), ["run-probe", "ALIVE"], { env }).status, 0, "a live run probes alive");
    assert.equal(alive(pid), true, "the probe delivered nothing");
    process.kill(pid, "SIGKILL");
    assert.ok(await waitFor(() => (spawnSync(bin("cg-signal"), ["run-probe", "ALIVE"], { env }).status === 1 ? true : null)), "a dead run probes gone");
    assert.equal(spawnSync(bin("cg-signal"), ["run-missing", "ALIVE"], { env }).status, 1, "no pidfile: nothing alive");
  } finally {
    f.cleanup();
  }
});
