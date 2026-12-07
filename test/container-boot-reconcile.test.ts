// The boot reconcile sweeps the running containers SIDE BY SIDE (a bounded number at a time), so a
// restart with several busy channels no longer waits for one sweep after another, and one slow,
// failing or throwing sweep never holds up or fails the others. Every container is still
// registered with the reaper and its stale run credentials swept, in the listing's order.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createFakeCli, inspectLine } from "./container-fake-cli.js";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { createBootTimer } from "../src/gateway/boot-timing.ts";

process.env.CG_WORKSPACE_DIR ||= tempDir("cg-ws-");
ensureTestEnv();

// The container backend is JavaScript with partial JSDoc; these tests drive it loosely typed.
type Loose = Record<string, any>;
const load = (name: string): Promise<Loose> => import(name);
const { createContainerCli } = await load("../src/runtimes/container/cli.js");
const { createContainerImage } = await load("../src/runtimes/container/image.js");
const { createContainerLifecycle, BOOT_SWEEP_CONCURRENCY } = await load("../src/runtimes/container/lifecycle.js");
const { createContainerReaper } = await load("../src/runtimes/container/reaper.js");
const { currentInstallId, runtimeArtifactDir } = await load("../src/runtimes/container/names.js");

const SETTINGS = {
  enabled: true, defaultBackend: "container", cli: "auto", image: "channelgate/runtime:latest",
  idleMinutes: 10, maxRunning: 8, pidsLimit: 1024, memory: "", cpus: "", hasClaudeOauthToken: true,
};

type Sweep = { delayMs: number; result?: { code: number; stdout?: string; stderr?: string }; throws?: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(sweeps: Record<string, Sweep>) {
  const names = Object.keys(sweeps);
  const ids = names.map((_, index) => `id${index}`);
  const byId: Record<string, string> = Object.fromEntries(names.map((name, index) => [ids[index], (inspectLine as (options: Loose) => string)({ name, status: "running", install: currentInstallId(), channel: `chan-${index}` })]));
  const fake = (createFakeCli as (options: Loose) => Loose)({
    kind: "podman",
    routes: [
      { match: (a: string[]) => a[1] === "ps", result: { code: 0, stdout: `${ids.join("\n")}\n` } },
      { match: (a: string[]) => a[1] === "inspect" && a.length > 5, result: (a: string[]) => ({ code: 0, stdout: a.slice(5).map((id) => byId[id]).filter(Boolean).join("\n") }) },
    ],
  });
  const order: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const exec = async (argv: string[], opts: unknown) => {
    if (argv[1] !== "exec" || !argv.includes("cg-sweep")) return fake.exec(argv, opts);
    const name = argv[2];
    const sweep = sweeps[name];
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      await sleep(sweep.delayMs);
      order.push(name);
      if (sweep.throws) throw new Error(sweep.throws);
      return { stdout: "", stderr: "", argv, ...(sweep.result || { code: 0, stdout: `run-${name}\n` }) };
    } finally {
      inFlight -= 1;
    }
  };
  const logs: string[] = [];
  const cli = createContainerCli({ exec });
  const reaper = createContainerReaper({ log: (m: string) => logs.push(m) });
  const marked: string[] = [];
  const markRunning = reaper.markRunning.bind(reaper);
  reaper.markRunning = (name: string, ...rest: unknown[]) => {
    marked.push(name);
    return markRunning(name, ...rest);
  };
  const lifecycle = createContainerLifecycle({ cli, image: createContainerImage({ cli }), reaper, log: (m: string) => logs.push(m) });
  return { lifecycle, reaper, logs, order, marked, peak: () => peak };
}

test("boot reconcile: running containers are swept concurrently, in a time bounded by the slowest", async () => {
  const sweeps: Record<string, Sweep> = {};
  for (let i = 0; i < 6; i += 1) sweeps[`cg-c${i}`] = { delayMs: 300 };
  const h = harness(sweeps);
  const started = performance.now();
  const result = await h.lifecycle.bootReconcile(SETTINGS);
  const elapsed = performance.now() - started;
  // One after another this is 6 × 300 ms = 1.8 s; side by side it is one sweep plus overhead.
  assert.ok(elapsed < 1200, `six 300 ms sweeps took ${Math.round(elapsed)} ms — they did not overlap`);
  assert.equal(h.peak(), 6, "all six run at once (under the bound)");
  assert.deepEqual(result.running, Object.keys(sweeps));
  assert.deepEqual(result.swept.map((entry: { name: string }) => entry.name), Object.keys(sweeps), "results keep the listing's order");
  assert.deepEqual(result.swept[0].ids, ["run-cg-c0"]);
  assert.deepEqual(h.marked, Object.keys(sweeps), "every container is registered, in the listing's order");
  assert.ok(h.logs.some((m) => /6 running container\(s\) swept and registered idle in \d+\.\ds/.test(m)));
});

test("boot reconcile: the concurrency is bounded", async () => {
  const sweeps: Record<string, Sweep> = {};
  for (let i = 0; i < BOOT_SWEEP_CONCURRENCY + 4; i += 1) sweeps[`cg-b${i}`] = { delayMs: 30 };
  const h = harness(sweeps);
  const result = await h.lifecycle.bootReconcile(SETTINGS);
  assert.equal(h.peak(), BOOT_SWEEP_CONCURRENCY, "never more sweeps in flight than the bound");
  assert.equal(result.swept.length, BOOT_SWEEP_CONCURRENCY + 4);
  assert.deepEqual(h.marked, Object.keys(sweeps));
});

// A per-run credential file a crashed run left behind, old enough for the sweep to remove.
function staleCredentialFile(channel: string) {
  const dir = runtimeArtifactDir(channel, "slack", "admin");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "cg-mcp-left-behind.json");
  writeFileSync(file, "{}");
  const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
  utimesSync(file, old, old);
  return file;
}

test("boot reconcile: a failing, throwing or slow sweep neither blocks nor fails the others", async () => {
  const stale = [0, 1, 2, 3].map((index) => staleCredentialFile(`chan-${index}`));
  const h = harness({
    "cg-slow": { delayMs: 400 },
    "cg-fails": { delayMs: 10, result: { code: 1, stderr: "exec failed: container state improper" } },
    "cg-throws": { delayMs: 10, throws: "spawn podman ETIMEDOUT" },
    "cg-fast": { delayMs: 10 },
  });
  const result = await h.lifecycle.bootReconcile(SETTINGS);
  assert.equal(h.order[h.order.length - 1], "cg-slow", "the fast sweeps finished while the slow one was still running");
  assert.deepEqual(result.running, ["cg-slow", "cg-fails", "cg-throws", "cg-fast"]);
  assert.deepEqual(result.swept.map((entry: { name: string }) => entry.name), ["cg-slow", "cg-fast"], "only the successful sweeps, in the listing's order");
  assert.ok(h.logs.some((m) => m.includes("boot sweep of cg-fails failed: exec failed: container state improper")));
  assert.ok(h.logs.some((m) => m.includes("boot sweep of cg-throws failed: spawn podman ETIMEDOUT")));
  assert.deepEqual(h.marked, ["cg-slow", "cg-fails", "cg-throws", "cg-fast"], "a failed sweep's container is still registered");
  assert.deepEqual(h.reaper.snapshot().map((entry: { name: string }) => entry.name).sort(), ["cg-fails", "cg-fast", "cg-slow", "cg-throws"]);
  assert.deepEqual(stale.map((file) => existsSync(file)), [false, false, false, false], "every container's stale run credentials are swept");
});

test("boot timing: one line with the total and every phase", () => {
  const times = [2100, 2100, 2400, 3600, 3700];
  const timer = createBootTimer(() => times.shift() ?? 0);
  for (const phase of ["modules", "migrate", "database", "skills", "chat"]) timer.mark(phase);
  assert.equal(timer.line(), "[boot] ready in 3.7s (modules 2.1s, migrate 0.0s, database 0.3s, skills 1.2s, chat 0.1s)");
  assert.equal(createBootTimer(() => 0).line(), "[boot] ready in 0.0s");
});
