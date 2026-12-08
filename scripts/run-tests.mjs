#!/usr/bin/env node
// Deterministic test discovery for `npm test` / `npm run test:coverage`.
//
// Why not a glob in package.json: `node --test "test/*.test.js"` depends on version-specific glob
// handling (Node 20 treated the quoted pattern as a literal path; a bare `test/` directory argument
// stopped working in later Node versions). Enumerating the files with fs behaves identically on
// every supported Node version and OS, with no shell expansion involved.
//
// Usage: node scripts/run-tests.mjs [--coverage] [extra node flags...] [test files...]
// Given test files, only those run (all of them); otherwise every test/*.test.{js,ts} runs.
// `--coverage` expands to the coverage flags with the enforced floors below; any other flags are
// passed to the spawned `node` in front of `--test`.
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { testEnvironment } from "./test-env.mjs";
import { containerCli, findTestContainers, removeTestContainers } from "./test-containers.mjs";

// Enforced coverage floors. Baseline measured 2026-08-04: lines 69.13 / branches 68.98 /
// functions 68.61 — floors sit 1-2 points under so real regressions fail CI without flaking on
// small refactors. Ratchet these upward as coverage improves; never lower them to make CI pass.
const COVERAGE_FLOORS = { lines: 67, branches: 67, functions: 66 };

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const testDir = path.join(repoRoot, "test");

// The branch-threshold flag was renamed between Node versions (`--test-coverage-branch` on 22.x,
// `--test-coverage-branches` on newer lines), so detect the spelling this binary supports.
function coverageFlags() {
  const help = spawnSync(process.execPath, ["--help"], { encoding: "utf8" }).stdout || "";
  const branchFlag = help.includes("--test-coverage-branches")
    ? "--test-coverage-branches"
    : "--test-coverage-branch";
  return [
    "--experimental-test-coverage",
    `--test-coverage-lines=${COVERAGE_FLOORS.lines}`,
    `${branchFlag}=${COVERAGE_FLOORS.branches}`,
    `--test-coverage-functions=${COVERAGE_FLOORS.functions}`,
  ];
}

// Arguments that name test files select those files instead of the whole suite; every other
// argument is a node flag (or a flag's value, e.g. `--test-name-pattern foo`). Before this split a
// file argument was handed to node in front of `--test`, so node ran the FIRST file as a plain
// script with the rest as its argv: only that one file ever ran.
const isTestPath = (arg) => !arg.startsWith("-") && /\.test\.(?:js|ts|mjs)$/.test(arg);
const args = process.argv.slice(2);
const selected = [];
for (const arg of args.filter(isTestPath)) {
  const absolute = path.resolve(arg);
  if (!existsSync(absolute)) {
    console.error(`Test file not found: ${arg}`);
    process.exit(1);
  }
  selected.push(path.relative(repoRoot, absolute) || arg);
}

const files = selected.length
  ? selected
  : readdirSync(testDir)
    .filter((name) => /\.test\.(?:js|ts)$/.test(name))
    .sort()
    .map((name) => path.join("test", name));

if (files.length === 0) {
  console.error(`No test files found in ${testDir}`);
  process.exit(1);
}

const nodeFlags = args
  .filter((arg) => !isTestPath(arg))
  .flatMap((flag) => (flag === "--coverage" ? coverageFlags() : [flag]));

// ── Real-home leak guard ──────────────────────────────────────────────────────────────────────
// Tests use temp directories, except the one dedicated home folder for custom workdir fixtures.
// Runtime paths are pinned through CHANNELGATE_DIR / CHANNELGATE_DB / CG_WORKSPACE_DIR
// (see test/helpers.js). A file that forgets to call ensureTestEnv() silently
// falls back to the DEFAULTS and provisions folders in the operator's real home — which on this
// project is a machine running the daemon in production. That is invisible in a green run, so the
// runner snapshots the runtime roots (current and pre-rename) and the fixture parent plus one level beneath each,
// before and after, and fails the run on anything new. It is a diff, so directories that leaked in
// an earlier run do not fail every run forever — only a NEW entry does.
const HOME_ROOTS = [".channelgate", "ChannelGate", ".claude-gateway", "Slack Agent", "ChannelGate Testing"];

function homeSnapshot() {
  const home = os.homedir();
  const seen = new Set();
  for (const name of HOME_ROOTS) {
    const root = path.join(home, name);
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue; // absent — nothing to record, and we must never create it
    }
    seen.add(name);
    for (const entry of entries) seen.add(`${name}/${entry.name}`);
  }
  return seen;
}

// ── Host SSH key list guard ───────────────────────────────────────────────────────────────────
// The serving gateway's exported authorized_keys lives outside the home, under the daemon's SSH
// access directory. Its content before and after the run must be the same.
const HOST_SSH_KEYS = "/var/lib/channelgate-ssh/authorized_keys";
// The key lines of the list, or null where there is nothing to guard (not set up on this host,
// or not readable by this account).
function hostSshKeys() {
  try {
    return new Set(readFileSync(HOST_SSH_KEYS, "utf8").split("\n").filter((line) => line.startsWith("restrict,")));
  } catch {
    return null;
  }
}
// A test that reaches the directory writes the key list of its SCRATCH database: none of the
// serving gateway's keys is in it. A person who adds or removes a key on the running gateway
// during the run changes one line and keeps the others, which is not a failure.
function hostSshKeysLost(before, after) {
  if (!before || !before.size) return false;
  if (!after) return true;
  return ![...before].some((line) => after.has(line));
}

// npm test may be invoked by the live updater, whose environment points at the serving DB.
// Do not let those production selectors override fixtures that exercise legacy aliases. Each
// test supplies its own runtime through helpers or explicit subprocess env; direct `node --test`
// invocations remain available for tests intentionally given a particular environment.
// The live updater also passes the daemon's whole configuration (Slack tokens, public URL,
// license payloads, secrets); scripts/test-env.mjs strips every deployment setting.
const testEnv = testEnvironment(process.env);
const runStartedAt = Date.now() - 1000; // container clocks report whole-second precision on some CLIs

// ── Container leak guard ──────────────────────────────────────────────────────────────────────
// A test that reaches the REAL container backend starts a rootless container for its scratch root
// that nothing stops once the test process exits. Each one holds a kernel session keyring of the
// sub-uid every container's root maps to (200 per uid, host-wide), so leaks accumulated across runs
// stop the production daemon from starting channel containers ("unable to create session key: disk
// quota exceeded"). After the run, a gateway container created during it whose suite scratch roots
// are all gone (scripts/test-containers.mjs) is a leak: it is removed and the run fails. Live
// container tests stop their own; a production container never mounts the system temp dir.
const leakCli = containerCli();

// The folder-generator test deliberately uses this one named home folder. Include its children
// in the before/after leak guard so a missed cleanup fails the suite.
mkdirSync(path.join(os.homedir(), "ChannelGate Testing"), { recursive: true, mode: 0o700 });
const before = homeSnapshot();
const hostSshKeysBefore = hostSshKeys();
const result = spawnSync(process.execPath, [...nodeFlags, "--test", ...files], {
  cwd: repoRoot,
  stdio: "inherit",
  env: testEnv,
});
const leaked = [...homeSnapshot()].filter((entry) => !before.has(entry)).sort();

const leakedContainers = leakCli ? findTestContainers({ cli: leakCli, orphansOnly: true, createdAfter: runStartedAt }) : [];
removeTestContainers(leakedContainers, { cli: leakCli });

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
if (hostSshKeysLost(hostSshKeysBefore, hostSshKeys())) {
  console.error(`\n✖ The host's SSH key list lost every key it held during the test run: ${HOST_SSH_KEYS}`);
  console.error("  A test must never reach the serving gateway's SSH access directory. Tests run with");
  console.error("  CHANNELGATE_SSH_DIR pointing at a missing path (scripts/test-env.mjs); one about SSH");
  console.error("  access sets its own scratch directory, and a test that starts a gateway process with");
  console.error("  a hand-built environment passes CHANNELGATE_SSH_DIR on.");
  console.error("  Restart the gateway, or add or remove a key, to write the list again.");
  process.exit(1);
}
if (leaked.length) {
  console.error(`\n✖ Tests wrote into the real home directory (${os.homedir()}):`);
  for (const entry of leaked) console.error(`    ${path.join(os.homedir(), entry)}`);
  console.error("  Use ensureTestEnv() for runtime paths. Register custom workdir fixtures with");
  console.error("  trackTempDir() so ChannelGate Testing is empty after the test process exits.");
  process.exit(1);
}
if (leakedContainers.length) {
  console.error(`\n✖ Tests started real runtime containers and left them behind (removed now):`);
  for (const c of leakedContainers) console.error(`    ${c.name}`);
  console.error("  A test reached the real container backend. Install the fake runtime (test/runtime-fake.js)");
  console.error("  and make sure every spawn site on that path uses the injected resolver, or stop the");
  console.error("  container in the test's own cleanup (live container tests).");
  process.exit(1);
}
process.exit(result.status ?? 1);
