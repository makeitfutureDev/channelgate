// Find and remove runtime containers that the regression suite started and left behind.
//
// Why this exists: a test that reaches the REAL container backend (instead of test/runtime-fake.js)
// starts a rootless Podman container for its scratch gateway root, and nothing ever stops it — the
// test process exits, its scratch root is removed, and the container keeps running with a mount
// into a directory that no longer exists. Every running container also holds one kernel session
// keyring for the sub-uid the container's root maps to, and that quota is 200 keys per uid shared by
// EVERY container on the host. One leaking test, run a couple of hundred times across worktrees,
// filled it, and the production daemon's next channel container failed to start with "unable to
// create session key: disk quota exceeded".
//
// A suite container is recognised by its mounts, not its name: the gateway mounts its runtime root
// and work folders at identical paths, so a test's container has a mount source under a scratch
// directory in the system temp dir (`cg-test-*`, `cg-tmp-*`, `cg-ws-*`, see test-scratch-sweep.mjs).
// A production root never lives there.
//
// Dependency-free and never a failure path on its own: no container CLI, or one that errors, means
// nothing is found.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRATCH_PREFIXES = ["cg-test-", "cg-tmp-", "cg-ws-"];

// test/helpers.js creates scratch roots under the CANONICAL temp dir, and the gateway mounts real
// paths, so compare against the same form.
function canonicalTmp() {
  try { return realpathSync(os.tmpdir()); } catch { return os.tmpdir(); }
}

function run(cli, args, timeout = 120_000) {
  const result = spawnSync(cli, args, { encoding: "utf8", timeout, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

// The container CLI the daemon would use (src/runtimes/container/cli.js probes in this order).
export function containerCli(candidates = ["podman", "docker"]) {
  for (const cli of candidates) {
    if (run(cli, ["--version"], 10_000) !== null) return cli;
  }
  return null;
}

// The scratch directory directly under `tmp` that a mount source sits in, or "" when it is not one
// of the suite's. `/tmp/cg-test-AbC123/run` → `/tmp/cg-test-AbC123`.
export function scratchRootOf(source, { tmp = canonicalTmp(), prefixes = SCRATCH_PREFIXES } = {}) {
  const rel = path.relative(tmp, String(source || ""));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
  const top = rel.split(path.sep)[0];
  return prefixes.some((prefix) => top.startsWith(prefix)) ? path.join(tmp, top) : "";
}

// Pure selection over `inspect` records: the gateway containers with a mount under a suite scratch
// root. `orphansOnly` keeps only those whose every scratch root is gone (the owning test process has
// exited, so nothing can still be using it — safe to remove even while other suites run).
// `createdAfter` (epoch ms) keeps only containers created since then.
export function selectTestContainers(records, { tmp = canonicalTmp(), prefixes = SCRATCH_PREFIXES, orphansOnly = false, exists = existsSync, createdAfter = 0 } = {}) {
  const found = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (createdAfter && !(Date.parse(String(record?.Created || "")) >= createdAfter)) continue;
    const mounts = Array.isArray(record?.Mounts) ? record.Mounts : [];
    const roots = [...new Set(mounts.map((mount) => scratchRootOf(mount?.Source, { tmp, prefixes })).filter(Boolean))];
    if (!roots.length) continue;
    if (orphansOnly && roots.some((root) => exists(root))) continue;
    const name = String(record?.Name || "").replace(/^\//, "");
    const volumes = mounts.filter((mount) => mount?.Type === "volume" && mount?.Name).map((mount) => String(mount.Name));
    found.push({ id: String(record?.Id || ""), name, roots, volumes });
  }
  return found;
}

export function findTestContainers({ cli = containerCli(), ...options } = {}) {
  if (!cli) return [];
  const ids = run(cli, ["ps", "-a", "-q", "--filter", "label=channelgate=1"]);
  const list = String(ids || "").split(/\s+/).filter(Boolean);
  if (!list.length) return [];
  let records;
  try {
    records = JSON.parse(run(cli, ["inspect", "--type", "container", ...list]) || "[]");
  } catch {
    return [];
  }
  return selectTestContainers(records, options);
}

// Remove the containers and their own named volumes (HOME, /tmp, /var/tmp). Returns how many
// containers are gone.
export function removeTestContainers(found, { cli = containerCli() } = {}) {
  if (!cli || !found.length) return 0;
  run(cli, [...(path.basename(cli) === "podman" ? ["rm", "-f", "-t", "0"] : ["rm", "-f"]), ...found.map((c) => c.id || c.name)]);
  const volumes = [...new Set(found.flatMap((c) => c.volumes))];
  if (volumes.length) run(cli, ["volume", "rm", "-f", ...volumes]);
  return found.length;
}
