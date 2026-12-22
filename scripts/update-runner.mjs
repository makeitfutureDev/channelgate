#!/usr/bin/env node
// Transactional gateway self-updater. Uses Node built-ins only so the already-running updater
// survives candidate `npm ci`, daemon restarts, and a checkout rollback without depending on the
// candidate's node_modules. All shell/UI/MCP/Slack entry points converge here. Its static import
// closure holds no npm package (test/update-runner-builtins.test.ts keeps it so); the read-only
// dashboard-only diff check is built-ins only (src/gateway/dashboard-diff.ts), and the building
// half of that path, which does need packages, is loaded on demand (loadDashboardUpdate).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  claimUpdate,
  finishUpdate,
  releaseUpdate,
  reserveUpdate,
  updateUpdateState,
} from "../src/gateway/update-state.js";
import { gatewayRoot, whisperModelPath } from "../src/config/runtime-root.ts";
import { isDashboardOnlyUpdate } from "../src/gateway/dashboard-diff.ts";
import { checkoutFetchArgs, hostGitEnv, hostGitPrefix } from "../src/gateway/safe-git.ts";
import { floorFromEnginesRange, nodeAtLeast, parseNodeVersion } from "../src/config/node-floor.ts";
import { CONTAINER_DEFAULT_IMAGE, needsImageBuild, expectedImageBuild, IMAGE_INSPECT_FORMAT, parseImageBuild } from "../src/runtimes/container/image.js";
import { processFailureMessage } from "../src/util/process-outcome.js";
import { resolveBrowserEnvironment } from "./run-browser-tests.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
// Service identities, current first. The pre-rename unit stays in the probe list for one major so
// self-update still finds (and restarts) a machine that has not re-run the installer.
const DEFAULT_SYSTEMD_UNIT = "channelgate.service";
const LEGACY_SYSTEMD_UNIT = "claude-gateway.service";
const GIB = 1024 ** 3;
const COMMAND_TIMEOUT_MS = 10 * 60_000;
const HEALTH_TIMEOUT_MS = 10 * 60_000;
// A cold channel-image build compiles nothing but installs a Debian toolchain and five pinned npm
// CLIs; 45 minutes is a runaway backstop, not an expectation.
const IMAGE_BUILD_TIMEOUT_MS = 45 * 60_000;
const MAX_OUTPUT = 2_000_000;
const CONTAINER_CLI_CANDIDATES = Object.freeze(["podman", "docker"]);

export function requiredDiskBytes({ whisperEnabled = false, modelExists = false } = {}) {
  let bytes = GIB; // npm staging, logs, and the local recovery snapshot.
  if (whisperEnabled && !modelExists) bytes += 2 * GIB; // 1.51 GiB model plus its verified temporary download.
  return bytes;
}

export function evaluateAudit(report) {
  const values = report?.metadata?.vulnerabilities;
  if (!values || typeof values !== "object") throw new Error("npm audit output is missing vulnerability metadata");
  const advisories = {
    moderate: Number(values.moderate) || 0,
    high: Number(values.high) || 0,
    critical: Number(values.critical) || 0,
  };
  return { ok: advisories.high === 0 && advisories.critical === 0, advisories };
}

// Each chat transport's connection state as a health response reports it: the `transports` map
// (id → { label, status, connected }) since 0.7.3. A daemon from before that reports only its
// Slack state, under `slack`, so that is the one transport it can be held to (a rollback can land
// on such a revision).
export function healthTransports(health) {
  if (health?.transports && typeof health.transports === "object") return health.transports;
  return health?.slack ? { slack: { label: "Slack", ...health.slack } } : {};
}

// The transports that were connected before the update: each must be connected again afterwards.
export function connectedTransports(health) {
  return Object.entries(healthTransports(health)).filter(([, state]) => state?.connected === true).map(([id]) => id);
}

// The dashboards /api/health reports, in the order a failure names them. A surface the gateway
// cannot build answers null (or, for the release, `refused` with the error); `uiView.revision`
// null only means the commit ships no release, which is served as such.
const DASHBOARD_SURFACES = [
  ["adminView", "admin dashboard"],
  ["uiView", "dashboard release pages"],
  ["activityLayout", "Activity dashboard"],
  ["callsView", "Activity calls view"],
];
const servable = (surface) => Boolean(surface && typeof surface === "object" && !surface.refused);

// A dashboard the gateway served before the update and the restarted one cannot. A surface the
// old gateway did not serve (or did not report) is not held against the new one, and neither is
// one the new revision no longer reports at all: this runner is the OLD revision's, so a later
// release that retires or renames a health key must not be rolled back for it. Only an explicit
// null or `refused` answer fails.
export function dashboardReadinessFailure(before, after) {
  for (const [key, label] of DASHBOARD_SURFACES) {
    if (!servable(before?.[key]) || !Object.hasOwn(after ?? {}, key) || servable(after[key])) continue;
    const surface = after?.[key];
    const error = surface?.refused
      ? surface.error || "the gateway refused it without a reason"
      : `its served files failed verification (health reports no ${key})`;
    return `The new revision cannot serve the ${label}: ${error}`;
  }
  return "";
}

export function readinessFailure(health, {
  previousInstanceId = "",
  expectedRevision = "",
  requireTransports = [],
  baselineHealth = null,
} = {}) {
  if (!health || health.ok !== true) return "gateway health endpoint is not ready";
  if (!health.instanceId) return "gateway health response has no instance id";
  if (previousInstanceId && health.instanceId === previousInstanceId) return "gateway instance has not restarted";
  if (expectedRevision && health.revision !== expectedRevision) return `gateway is running revision ${health.revision || "(unknown)"} instead of ${expectedRevision}`;
  if (health.containerRuntime?.cli?.ok === false) return "Container runtime is unavailable after restart";
  const states = healthTransports(health);
  // An older daemon (no `transports` map) can only be held to the transport it reports.
  const checkable = health.transports ? requireTransports : requireTransports.filter((id) => id in states);
  const down = checkable.filter((id) => states[id]?.connected !== true);
  if (down.length) {
    const names = down.map((id) => states[id]?.label || id).join(", ");
    return `${names} did not reconnect after restart`;
  }
  return baselineHealth ? dashboardReadinessFailure(baselineHealth, health) : "";
}

export function baselineFailure(health, { expectedRevision = "" } = {}) {
  if (!health || health.ok !== true) return "gateway health endpoint is not ready";
  if (!health.instanceId) return "gateway health response has no instance id";
  if (expectedRevision && health.revision !== expectedRevision) {
    return `serving daemon revision ${health.revision || "(unknown)"} does not match checkout ${expectedRevision}`;
  }
  if (health.containerRuntime?.cli?.ok === false) return "Container runtime is unavailable before update";
  return "";
}

export function validSystemdPid(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return 0;
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : 0;
}

function safeMessage(error) {
  return String(error?.message || error || "unknown update error").split(/\r?\n/, 1)[0].trim().slice(0, 300);
}

function refusal(message) {
  const error = new Error(message);
  error.code = "EUPDATE_REFUSED";
  return error;
}

function logStep(message) {
  process.stdout.write(`${message}\n`);
}

// A command that could not be started. `commandMissing` marks the one case the caller may treat as
// "this tool is not installed": the executable was not found (ENOENT).
function spawnFailure(command, spawnError) {
  const error = new Error(processFailureMessage(`Update command ${command}`, { spawnError }));
  error.commandMissing = spawnError?.code === "ENOENT";
  return error;
}

// The tools the update itself runs. One that is not installed refuses the update before anything
// changes; one that starts and then fails is reported as it is.
function missingToolRefusal(tool) {
  return refusal(`the update needs ${tool}, which is not installed or not on this gateway's PATH; nothing was changed. Install ${tool} and run the update again.`);
}

async function probeTool(tool, repoRoot) {
  try {
    await runCommand(tool, ["--version"], { cwd: repoRoot, quiet: true });
  } catch (error) {
    if (error?.commandMissing) throw missingToolRefusal(tool);
    throw error;
  }
}

export async function runCommand(command, args, {
  cwd = REPO_ROOT,
  env = process.env,
  timeoutMs = COMMAND_TIMEOUT_MS,
  allowFailure = false,
  quiet = false,
} = {}) {
  // The checkout being updated may have been written by an Admin channel: every git goes through
  // safe-git.ts (its hooks, fsmonitor, pager and signature programs do not run).
  if (command === "git") {
    args = [...hostGitPrefix("checkout"), ...args];
    env = hostGitEnv("checkout", {}, env);
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false });
    } catch (error) {
      if (allowFailure) return resolve({ code: 127, stdout: "", stderr: safeMessage(error) });
      return reject(spawnFailure(command, error));
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const append = (current, chunk) => `${current}${chunk}`.slice(-MAX_OUTPUT);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk);
      if (!quiet) process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk);
      if (!quiet) process.stderr.write(chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (error) => {
      clearTimeout(timer);
      if (allowFailure) resolve({ code: 127, stdout, stderr: append(stderr, safeMessage(error)) });
      else reject(spawnFailure(command, error));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        const error = new Error(`${command} timed out`);
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else if ((code !== 0 || signal) && !allowFailure) {
        const error = new Error(processFailureMessage(`Update command ${command} ${args.join(" ")}`.trim(), {
          code,
          signal,
          diagnostic: stderr || stdout,
          maxDiagnosticChars: 1_000,
        }));
        error.exitCode = code;
        error.signal = signal || null;
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function internalAuth(root) {
  const unavailable = () => refusal(
    `cannot read valid daemon health credentials from runtime directory ${JSON.stringify(root)}. Check that the service is running, then run the update as its OS account with CHANNELGATE_DIR set to the service's runtime directory.`,
  );
  let value;
  try {
    value = readJson(path.join(root, "config", "internal-auth.json"));
  } catch {
    throw unavailable();
  }
  const port = Number(value?.port);
  const secret = String(value?.secret || "");
  if (!Number.isInteger(port) || port <= 0 || !secret) throw unavailable();
  return { port, secret };
}

async function fetchJson(url, options = {}, timeoutMs = 20_000) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

// /api/health only volunteers revision/claude/transports to a caller it can identify, and the detached
// updater has no browser session — so it authenticates with the same-machine internal secret.
// Without the header the readiness predicates would see a bare
// {ok,instanceId} and could never clear (see baselineFailure/readinessFailure above).
export async function healthAt(auth) {
  return fetchJson(
    `http://127.0.0.1:${auth.port}/api/health`,
    { headers: { "x-cg-secret": auth.secret } },
    10_000,
  );
}

// One admin module as the daemon serves it at a stamped version. The dashboard-only path compares
// these bytes with the release it pinned; the internal secret stands in for an admin session.
export async function fetchAdminAsset(auth, name, version) {
  const response = await fetch(`http://127.0.0.1:${auth.port}/${encodeURIComponent(name)}?v=${encodeURIComponent(version)}`, {
    headers: { "x-cg-secret": auth.secret }, redirect: "manual", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`the gateway answered HTTP ${response.status} for ${name}`);
  return response.text();
}

// One file of a versioned dashboard release as the daemon serves it at /ui/<revision>/<path>. The
// route needs no session (it serves committed public files only), so no secret is sent; the
// dashboard-only path recomputes the release revision from these bytes.
export async function fetchUiAsset(auth, revision, file) {
  if (!/^[0-9a-f]{64}$/.test(revision) || !/^[a-z0-9][a-z0-9/.-]*$/.test(file) || file.includes("..")) throw new Error(`not a release file: ${file}`);
  const response = await fetch(`http://127.0.0.1:${auth.port}/ui/${revision}/${file}`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`the gateway answered HTTP ${response.status} for ${file}`);
  return Buffer.from(await response.arrayBuffer());
}

// Which probes to run, and in what order. systemd is the only service manager ChannelGate runs
// under (Linux only), and BOTH scopes count: the documented install (scripts/install-systemd.sh)
// is a hardened system unit, but a plain single-user box commonly runs
// `~/.config/systemd/user/channelgate.service`, which system-scope `systemctl is-active` reports
// as inactive (exit 4) — that box used to be told no service existed at all.
export function serviceProbes() {
  return [
    { kind: "systemd", scope: "system", args: [] },
    { kind: "systemd", scope: "user", args: ["--user"] },
  ];
}

export function noServiceRefusal(platform = process.platform) {
  const managers = serviceProbes().map((probe) => probe.kind);
  const names = [...new Set(managers)].join(" or ");
  return `no active ${names} gateway service was detected on ${platform}`;
}

// The unit names to probe, in order. An explicit override wins outright; otherwise the current
// name is tried before the pre-rename one. CHANNELGATE_SYSTEMD_UNIT is the current env name and
// CLAUDE_GATEWAY_SYSTEMD_UNIT is still honoured.
export function systemdUnitCandidates(env = process.env) {
  const override = env.CHANNELGATE_SYSTEMD_UNIT || env.CLAUDE_GATEWAY_SYSTEMD_UNIT;
  if (override) return [override];
  return [DEFAULT_SYSTEMD_UNIT, LEGACY_SYSTEMD_UNIT];
}

async function detectService(platform = process.platform) {
  for (const probe of serviceProbes()) {
    for (const unit of systemdUnitCandidates()) {
      const result = await runCommand("systemctl", [...probe.args, "is-active", "--quiet", unit], { allowFailure: true, quiet: true, timeoutMs: 10_000 });
      if (result.code === 0) return { kind: "systemd", scope: probe.scope, unit };
    }
  }
  throw refusal(noServiceRefusal(platform));
}

function freeBytes(folder) {
  const stats = statfsSync(folder);
  return Number(stats.bavail) * Number(stats.bsize);
}

// The floor a candidate revision's package.json declares in engines.node. A candidate without a
// package.json or without a simple `>=X.Y.Z` range is held to the legacy ">=24.0.0", which is what
// every gateway before 0.7.3 required, so old candidates and fixtures behave as they always did.
export const LEGACY_NODE_FLOOR = "24.0.0";

export async function candidateNodeFloor({ repoRoot, revision, run = runCommand, log = logStep }) {
  const shown = await run("git", ["show", `${revision}:package.json`], { cwd: repoRoot, allowFailure: true, quiet: true });
  let range;
  if (shown.code === 0) {
    try {
      range = JSON.parse(shown.stdout)?.engines?.node;
    } catch {
      range = undefined;
    }
  }
  const floor = floorFromEnginesRange(range);
  if (floor) return floor;
  log(`→ The new version declares no simple Node.js floor (engines.node ${range === undefined ? "is absent" : `is ${JSON.stringify(range)}`}); checking the legacy >=${LEGACY_NODE_FLOOR}.`);
  return LEGACY_NODE_FLOOR;
}

export function nodeFloorRefusal({ floor, version, binary }) {
  return `the new version requires Node.js >= ${floor}, but this gateway runs Node.js ${version} (${binary}). Install Node.js ${floor} or newer, point the service at it, restart the gateway, then run the update again.`;
}

// The Node.js this updater runs on. The daemon launches the runner with its own process.execPath,
// so on an update started from the gateway this is the daemon's Node too.
function runnerNode() {
  return { version: process.versions.node, binary: process.execPath };
}

// The node binary a systemd ExecStart= names, from `systemctl show -p ExecStart --value`
// (`{ path=/usr/bin/node ; argv[]=/usr/bin/node …/src/start.js ; … }`), or "".
export function execStartBinary(text) {
  const match = /(?:^|[\s{;])path=([^\s;]+)/.exec(String(text || ""));
  return match ? match[1] : "";
}

// The Node.js the detected service starts with: asked in the SAME systemd scope detectService
// found the unit in, and only when ExecStart runs a node binary directly. Anything else (a wrapper
// script, `env node`, a failed probe) answers { reason } and the caller checks only its own Node.
export async function defaultServiceNode(service, { run = runCommand } = {}) {
  if (service?.kind !== "systemd") return { reason: `the service manager ${service?.kind || "(unknown)"} is not systemd` };
  const scope = service.scope === "user" ? ["--user"] : [];
  const shown = await run("systemctl", [...scope, "show", service.unit, "-p", "ExecStart", "--value"], { allowFailure: true, quiet: true, timeoutMs: 10_000 });
  if (shown.code !== 0) return { reason: `systemctl show ${service.unit} failed` };
  const binary = execStartBinary(shown.stdout);
  if (!binary || path.basename(binary) !== "node") return { reason: `ExecStart of ${service.unit} is not a direct node binary` };
  const probe = await run(binary, ["--version"], { allowFailure: true, quiet: true, timeoutMs: 10_000 });
  const version = probe.stdout.trim().replace(/^v/, "");
  if (probe.code !== 0 || !parseNodeVersion(version)) return { reason: `${binary} --version gave no Node.js version` };
  return { version, binary };
}

// The dashboard-only update path (src/gateway/dashboard-update.ts) builds the served web assets,
// so its imports reach the web layer and npm packages. It is loaded on demand: when the install
// is missing or partial (a failed `npm ci`, a rollback's included), the runner still starts and
// runs the ordinary full update, whose own `npm ci` is what repairs the install.
export async function loadDashboardUpdate({ load = () => import("../src/gateway/dashboard-update.ts"), log = logStep } = {}) {
  try {
    return await load();
  } catch (error) {
    log(`⚠ Dashboard-only update is unavailable (${safeMessage(error)}); running a full update, which reinstalls dependencies.`);
    return null;
  }
}

// `deps` replaces the service probe, the health fetch, the free-space reading, the two Node.js
// probes (this runner's own and the service's) and the Node.js floor's log lines in tests; every
// Git, configuration and dashboard check runs as in production.
export async function defaultPreflight({ root, repoRoot }, {
  detect = detectService,
  health = healthAt,
  free = freeBytes,
  nodeVersion = runnerNode,
  serviceNode = defaultServiceNode,
  log = logStep,
} = {}) {
  logStep("→ Preflight: Git, runtime, configuration, service, disk, and daemon health…");
  await probeTool("git", repoRoot);
  await probeTool("npm", repoRoot);
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 24) {
    throw refusal(`Node.js >=24.0.0 is required (found ${process.version})`); // this runner's own baseline; the candidate's floor is checked below
  }
  if (!existsSync(path.join(repoRoot, "package-lock.json"))) throw refusal("package-lock.json is required for an exact update");

  const branch = (await runCommand("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repoRoot, quiet: true })).stdout.trim();
  if (!branch) throw refusal("the gateway checkout is detached; attach it to its deployment branch before updating");
  const dirty = (await runCommand("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: repoRoot, quiet: true })).stdout.trim();
  if (dirty) throw refusal("tracked worktree is dirty; commit or revert tracked changes before updating");
  const upstream = (await runCommand("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { cwd: repoRoot, quiet: true })).stdout.trim();
  if (!upstream) throw refusal(`branch ${branch} has no upstream`);
  const remote = upstream.includes("/") ? upstream.split("/", 1)[0] : "origin";
  await runCommand("git", checkoutFetchArgs(["--quiet", remote]), { cwd: repoRoot, quiet: true, timeoutMs: 60_000 });
  const oldRevision = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: repoRoot, quiet: true })).stdout.trim();
  const targetRevision = (await runCommand("git", ["rev-parse", upstream], { cwd: repoRoot, quiet: true })).stdout.trim();
  const ancestor = await runCommand("git", ["merge-base", "--is-ancestor", oldRevision, targetRevision], { cwd: repoRoot, allowFailure: true, quiet: true });
  if (ancestor.code !== 0) throw refusal(`local ${branch} has diverged from ${upstream}; automatic fast-forward is unsafe`);
  const targetLock = await runCommand("git", ["cat-file", "-e", `${targetRevision}:package-lock.json`], { cwd: repoRoot, allowFailure: true, quiet: true });
  if (targetLock.code !== 0) throw refusal("candidate revision has no package-lock.json");
  // The new version's Node.js floor, checked before anything is installed: an update onto a
  // version the daemon then refuses to start on would restart into that refusal and roll back.
  const nodeFloor = await candidateNodeFloor({ repoRoot, revision: targetRevision, log });
  const ownNode = nodeVersion();
  if (!nodeAtLeast(ownNode.version, nodeFloor)) throw refusal(nodeFloorRefusal({ floor: nodeFloor, ...ownNode }));

  const settingsFile = path.join(root, "config", "settings.json");
  let settings = {};
  if (existsSync(settingsFile)) {
    try {
      settings = readJson(settingsFile);
    } catch {
      throw refusal("gateway settings.json is not valid JSON");
    }
  }
  const service = await detect();
  const serviceRuntime = await serviceNode(service).catch((error) => ({ reason: safeMessage(error) }));
  if (serviceRuntime?.binary && parseNodeVersion(serviceRuntime.version)) {
    if (!nodeAtLeast(serviceRuntime.version, nodeFloor)) throw refusal(nodeFloorRefusal({ floor: nodeFloor, ...serviceRuntime }));
  } else {
    log(`→ Only the updater's own Node.js was checked against the new version's floor (${serviceRuntime?.reason || "the service's Node.js is unknown"}).`);
  }
  const auth = internalAuth(root);
  const baselineHealth = await health(auth).catch((error) => {
    throw refusal(`gateway health preflight failed: ${safeMessage(error)}`);
  });
  // The daemon keeps its boot revision after an asset-only update. Only this proven,
  // backwards-compatible diff may account for a different checkout. The diff check needs no
  // packages, so it still holds when the dashboard-only update itself cannot load.
  const dashboard = await loadDashboardUpdate();
  let dashboardSkipReason = dashboard ? "" : "The dashboard-only update could not load.";
  const compatibleUi = Boolean((baselineHealth.uiView?.session ?? baselineHealth.callsView?.session) && isDashboardOnlyUpdate(repoRoot, baselineHealth.revision, oldRevision, true));
  const baselineProblem = baselineFailure(baselineHealth, { expectedRevision: compatibleUi ? baselineHealth.revision : oldRevision });
  if (baselineProblem) throw refusal(baselineProblem);
  const whisperDownloadRequired = settings.whisperEnabled !== false && !existsSync(whisperModelPath());
  const needBytes = requiredDiskBytes({
    whisperEnabled: settings.whisperEnabled !== false,
    modelExists: !whisperDownloadRequired,
  });
  const availableBytes = free(repoRoot);
  if (availableBytes < needBytes) {
    throw refusal(`insufficient disk space: need ${(needBytes / GIB).toFixed(1)} GiB, have ${(availableBytes / GIB).toFixed(1)} GiB`);
  }

  const uiRelease = dashboard
    ? dashboard.prepareDashboardUpdate(repoRoot, oldRevision, targetRevision, baselineHealth, root, (reason) => { dashboardSkipReason = reason; })
    : null;
  return {
    branch,
    upstream,
    remote,
    oldRevision,
    targetRevision,
    previousInstanceId: baselineHealth.instanceId || "",
    requireTransports: connectedTransports(baselineHealth),
    baselineHealth,
    uiRelease,
    dashboardSkipReason,
    service,
    needBytes,
    availableBytes,
    optionalDownloadBytes: whisperDownloadRequired ? Math.ceil(1.51 * GIB) : 0,
  };
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function defaultSnapshot({ root, repoRoot, context, owner }) {
  const backup = path.join(root, "update-backups", owner.transactionId);
  mkdirSync(backup, { recursive: true, mode: 0o700 });
  chmodSync(backup, 0o700);
  const manifest = {
    transactionId: owner.transactionId,
    createdAt: new Date().toISOString(),
    oldRevision: context.oldRevision,
    targetRevision: context.targetRevision,
    note: "Operator recovery snapshot. Transactional Git rollback does not auto-restore runtime data.",
  };
  writeFileSync(path.join(backup, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  copyFileSync(path.join(repoRoot, "package-lock.json"), path.join(backup, "package-lock.json"));
  chmodSync(path.join(backup, "package-lock.json"), 0o600);
  const envFile = path.join(repoRoot, ".env");
  if (existsSync(envFile)) {
    copyFileSync(envFile, path.join(backup, ".env"));
    chmodSync(path.join(backup, ".env"), 0o600);
  }
  const config = path.join(root, "config");
  if (existsSync(config)) cpSync(config, path.join(backup, "config"), { recursive: true, preserveTimestamps: true });
  const dbFile = process.env.CHANNELGATE_DB || process.env.CLAUDE_GATEWAY_DB || path.join(root, "gateway.db");
  if (existsSync(dbFile)) {
    const db = new DatabaseSync(dbFile);
    try {
      db.exec(`VACUUM INTO ${sqlString(path.join(backup, "gateway.db"))}`);
      chmodSync(path.join(backup, "gateway.db"), 0o600);
    } finally {
      db.close();
    }
  }
  return backup;
}

// The rename migration edits the installed service definition (its log paths name the runtime
// root), but it runs INSIDE the service and cannot tear that service down, so it leaves a marker.
// systemd caches the definition: it needs `daemon-reload` before the next start reads the new
// paths. Consuming the marker here is what makes `update_gateway` / `restart_gateway` after a
// migration come back on the definition that is actually on disk.
export function serviceReloadMarkerFile(root) {
  return path.join(root, "service-reload-required.json");
}

export async function applyPendingServiceReload({ root, service, run = runCommand, log = logStep } = {}) {
  const marker = serviceReloadMarkerFile(root);
  if (!existsSync(marker)) return { reloaded: false };
  let pending;
  try {
    pending = JSON.parse(readFileSync(marker, "utf8"));
  } catch {
    rmSync(marker, { force: true });
    return { reloaded: false };
  }
  log(`→ Service definition changed by the ChannelGate migration (${(pending.files || []).join(", ")}) — reloading before restart…`);
  if (service?.kind === "systemd") {
    // daemon-reload alone: the restart signal that follows is what re-execs onto the new unit.
    const scope = service.scope === "user" ? ["--user"] : [];
    await run("systemctl", [...scope, "daemon-reload"], { quiet: true, timeoutMs: 30_000 });
  }
  rmSync(marker, { force: true });
  return { reloaded: true };
}

// ── Channel image ─────────────────────────────────────────────────────────────────────────────
// A container channel runs the image, not the checkout, so an update that pulls a new
// `containers/` or bumps the image spec leaves every container channel on yesterday's toolchain
// until an operator happens to read the boot warning and runs `npm run build:image`. This makes
// that part of the update — and, because a build failure must never strand the DAEMON on an old
// revision, it is the one step in the transaction that reports and continues.

// The container-runtime settings the update needs, read straight from the JSON the daemon manages.
// Not through src/config/settings.js: that pulls in the database layer, and the updater must stay
// on built-ins (it has to survive the candidate's `npm ci`).
export function containerSettings(root) {
  let settings = {};
  try {
    settings = readJson(path.join(root, "config", "settings.json"));
  } catch {
    settings = {}; // no settings file, or unreadable — treat the runtime as off (preflight already refused a malformed one)
  }
  const image = typeof settings.containerImage === "string" && settings.containerImage.trim() ? settings.containerImage.trim() : CONTAINER_DEFAULT_IMAGE;
  const cli = settings.containerCli === "podman" || settings.containerCli === "docker" ? settings.containerCli : "auto";
  return { image, cli };
}

// The spec version of the image the daemon would actually run, from the image's own
// `cg.image.version` label (src/runtimes/container/image.js). "" means no image, no readable label,
// or no usable CLI — all of which needsImageBuild() treats as "build it".
export async function builtImageInfo({ cli = "auto", image = "", run = runCommand } = {}) {
  if (!image) return parseImageBuild("");
  const candidates = cli === "auto" ? CONTAINER_CLI_CANDIDATES : [cli];
  for (const bin of candidates) {
    const result = await run(bin, ["image", "inspect", "--format", IMAGE_INSPECT_FORMAT, image], {
      allowFailure: true, quiet: true, timeoutMs: 30_000,
    });
    if (result.code !== 0) continue;
    return { ...parseImageBuild(result.stdout), cli: bin };
  }
  return parseImageBuild("");
}

export async function builtImageSpecVersion(options = {}) {
  return (await builtImageInfo(options)).version;
}

// The spec version the CANDIDATE expects, read from disk rather than from the IMAGE_SPEC_VERSION
// this process imported at start: the runner is launched by the OLD checkout and its imports were
// resolved before `git merge --ff-only` moved the tree, so the in-memory constant is the old value.
// containers/versions.json is what the build itself reads, and a test pins the two together.
export function expectedImageSpecVersion(repoRoot) {
  try {
    return String(readJson(path.join(repoRoot, "containers", "versions.json")).imageSpecVersion || "").trim();
  } catch {
    return "";
  }
}

// The Antigravity CLI version the CANDIDATE pins (`binaries.agy` in containers/versions.json), read
// from disk for the same reason as expectedImageSpecVersion. "" when the candidate pins none.
export function expectedAgyVersion(repoRoot) {
  try {
    return String(readJson(path.join(repoRoot, "containers", "versions.json")).binaries?.agy?.version || "").trim();
  } catch {
    return "";
  }
}

// Local executable checks only: no login, token relay, MCP or provider request. The image's
// Antigravity CLI runs last, by its absolute path, and must print exactly the pinned version.
export async function verifyImageExecutables({ cli, image, repoRoot = REPO_ROOT, run = runCommand }) {
  const agyVersion = expectedAgyVersion(repoRoot);
  const checks = "node --version && claude --version && codex --version";
  const result = await run(cli, ["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
    "--entrypoint", "/bin/sh", image, "-c", agyVersion ? `${checks} && /opt/channelgate/bin/agy --version` : checks],
  { cwd: repoRoot, timeoutMs: 60_000, quiet: true });
  if (!agyVersion) return;
  const printed = String(result?.stdout || "").trim().split("\n").pop()?.trim() || "";
  if (printed !== agyVersion) {
    throw new Error(`the channel image's Antigravity CLI reports "${printed}", not the pinned ${agyVersion}`);
  }
}

export async function defaultImageBuild({
  root = gatewayRoot(),
  repoRoot = REPO_ROOT,
  context = {},
  owner = null,
  run = runCommand,
  log = logStep,
} = {}) {
  const settings = containerSettings(root);
  const changedPaths = (await run("git", ["diff", "--name-only", `${context.oldRevision}..${context.targetRevision}`], {
    cwd: repoRoot,
    allowFailure: true,
    quiet: true,
    timeoutMs: 60_000,
  })).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const before = await builtImageInfo({ cli: settings.cli, image: settings.image, run });
  const desired = expectedImageBuild(repoRoot);
  const drift = (built, extra = {}) => needsImageBuild({
    ...extra,
    builtSpecVersion: built.version, expectedSpecVersion: desired.version,
    builtDigest: built.digest, expectedDigest: desired.digest,
    builtBundleDigest: built.bundleDigest, expectedBundleDigest: desired.bundleDigest,
  });
  if (!drift(before, { changedPaths })) {
    await verifyImageExecutables({ cli: before.cli || settings.cli, image: settings.image, repoRoot, run });
    log(`→ Channel image ${settings.image} is current (spec ${before.version}, digest ${before.digest}, bundle ${before.bundleDigest}) — no rebuild needed.`);
    return { built: false, needed: false, reason: "the built image already matches this revision" };
  }
  if (settings.image !== CONTAINER_DEFAULT_IMAGE) {
    const reason = `custom image ${settings.image} needs an operator rebuild or replacement; the automatic builder only owns ${CONTAINER_DEFAULT_IMAGE}`;
    log(`⚠ ${reason}. Continuing with the configured image.`);
    return { built: false, needed: true, manual: true, reason };
  }

  if (owner) updateUpdateState({ root, owner, patch: { phase: "image" } });
  log(`→ Rebuilding the channel image ${settings.image} (spec ${before.version || "none built"} → ${desired.version}, digest ${before.digest || "unknown"} → ${desired.digest}, bundle ${before.bundleDigest || "unknown"} → ${desired.bundleDigest}). This takes several minutes; the restart waits for it…`);
  try {
    const result = await run(process.execPath, [path.join(repoRoot, "scripts", "build-image.mjs"), "--cli", before.cli || settings.cli], { cwd: repoRoot, timeoutMs: IMAGE_BUILD_TIMEOUT_MS });
    if (result.code !== 0) throw new Error(`image builder exited ${result.code}`);
    const after = await builtImageInfo({ cli: before.cli || settings.cli, image: settings.image, run });
    if (!after.id || drift(after)) throw new Error(`built image ${settings.image} does not match the requested toolchain digest ${desired.digest} / bundle digest ${desired.bundleDigest}`);
    await verifyImageExecutables({ cli: before.cli || settings.cli, image: settings.image, repoRoot, run });
    log(`→ Channel image rebuilt: ${settings.image} → ${after.id}. Idle channels pick it up on their next turn.`);
    return { built: true, needed: true, imageId: after.id, digest: after.digest };
  } catch (error) {
    const reason = safeMessage(error);
    log(`⚠ channel image build failed — run \`npm run build:image\` (${reason}). Continuing with the daemon update; new container runs may be blocked until the image is repaired. The next update will retry while the image digest differs.`);
    return { built: false, needed: true, failed: true, reason };
  }
}

export async function defaultRestart({ service, root = gatewayRoot(), run = runCommand, signal = process.kill.bind(process) }) {
  // Never restart onto a stale cached definition.
  await applyPendingServiceReload({ root, service, run });
  if (service.kind === "systemd") {
    // Ask the SAME scope detectService found the unit in — a user unit is invisible to system-scope
    // `systemctl show`, which answers MainPID=0 and would fail the restart on a healthy box.
    const scope = service.scope === "user" ? ["--user"] : [];
    const result = await run("systemctl", [...scope, "show", "--property", "MainPID", "--value", service.unit], { quiet: true, timeoutMs: 10_000 });
    const pid = validSystemdPid(result.stdout);
    if (!pid) throw new Error(`could not resolve a safe MainPID for ${service.unit}`);
    logStep(`→ Restarting systemd service ${service.unit} (${service.scope || "system"} scope, pid ${pid})…`);
    const restart = await run("systemctl", [...scope, "show", "--property", "Restart", "--value", service.unit], { quiet: true, timeoutMs: 10_000 });
    const policy = restart.stdout.trim();
    if (!["always", "on-success", "on-failure"].includes(policy)) {
      throw new Error(`service ${service.unit} must support restart exits (Restart=always, on-success or on-failure)`);
    }
    // The shipped unit restarts on failure: SIGUSR2 drains and exits with restartExitCode().
    // Clean-exit units instead use SIGTERM. Older daemons also restart on an unhandled SIGUSR2.
    signal(pid, policy === "on-failure" ? "SIGUSR2" : "SIGTERM");
    return;
  }
  throw new Error(`unsupported service manager: ${service.kind || "unknown"}`);
}

// Waits for the restarted gateway to be ready. A candidate is also held to the dashboards the
// gateway served before the update (preflight's health answer); a rollback restores that very
// revision, so it is held to the daemon checks only. A dashboard failure on an otherwise ready
// gateway ends the wait early once DASHBOARD_FAILURE_READS consecutive reads agree: the surfaces
// are built from the commit's own files, so a lasting failure will not clear, while one read can
// be a transient failure of the daemon's object reads on a host still busy starting up.
export const DASHBOARD_FAILURE_READS = 3;

export async function verifyReadiness({
  readHealth,
  context,
  expectedRevision,
  rollback = false,
  timeoutMs = HEALTH_TIMEOUT_MS,
  pauseMs = 2_000,
}) {
  const deadline = Date.now() + timeoutMs;
  const baselineHealth = rollback ? null : context.baselineHealth || null;
  let lastReason = "gateway did not answer";
  let dashboardFailures = 0;
  while (Date.now() < deadline) {
    let health;
    try {
      health = await readHealth();
      lastReason = readinessFailure(health, {
        previousInstanceId: context.previousInstanceId,
        expectedRevision,
        requireTransports: context.requireTransports || [],
        baselineHealth,
      });
      if (!lastReason) {
        return health;
      }
    } catch (error) {
      lastReason = safeMessage(error);
    }
    const dashboardOnly = Boolean(baselineHealth && health && lastReason === dashboardReadinessFailure(baselineHealth, health));
    dashboardFailures = dashboardOnly ? dashboardFailures + 1 : 0;
    if (dashboardFailures >= DASHBOARD_FAILURE_READS) throw new Error(lastReason);
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  throw new Error(`replacement readiness timed out: ${lastReason}`);
}

function defaultVerify({ root, context, expectedRevision, rollback = false }) {
  return verifyReadiness({ readHealth: () => healthAt(internalAuth(root)), context, expectedRevision, rollback });
}

export function installUpdateDependencies({ repoRoot = REPO_ROOT, run = runCommand } = {}) {
  return run("npm", ["ci", "--include=dev"], { cwd: repoRoot });
}

// The candidate's verification set: the static checks and the regression suite CI runs, then the
// real-browser suite when this host can run it. It all runs in its own throwaway HOME: the live
// daemon keeps serving turns in the service user's real home meanwhile, and the runner's home-leak
// guard would otherwise count the daemon's own new folders as test leaks and roll a good candidate
// back. Playwright and Chromium are not daemon dependencies (the channel image pins both), so they
// are resolved first, from the service account's own environment and home, where a downloaded
// Chromium lives, and handed to the browser run by path. Without them the result says
// "unavailable", never "passed"; a failing browser run fails the candidate like any other test.
// Finding the two files does not prove the browser starts (missing system libraries, a stale
// download beside an upgraded Playwright, a PATH shim), so a launch probe runs first: a browser
// that does not start is this host's problem, "unavailable" again, never the candidate's failure.

// Launches the resolved Chromium once and closes it, then Playwright's default headless build:
// several page tests launch without an executable path, and Playwright then starts the headless
// shell it downloaded beside its Chromium, a different file from either.
const BROWSER_LAUNCH_PROBE = `
const { pathToFileURL } = await import("node:url");
const { chromium } = await import(pathToFileURL(process.env.CG_BROWSER_MODULE).href);
for (const executablePath of [process.env.CG_BROWSER_EXECUTABLE, undefined]) {
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath, timeout: 30_000 });
  } catch (error) {
    const what = executablePath ? "Chromium at " + executablePath : "Playwright's own headless Chromium, which some page tests launch,";
    console.error(what + " does not start: " + String(error?.message || error).split("\\n").find((line) => line.trim()));
    process.exit(1);
  }
  await browser.close();
}
`;

export async function probeBrowserLaunch(browser, { repoRoot = REPO_ROOT, env = process.env, run = runCommand } = {}) {
  const result = await run(process.execPath, ["--input-type=module", "-e", BROWSER_LAUNCH_PROBE], {
    cwd: repoRoot,
    env: { ...env, CG_BROWSER_MODULE: browser.module, CG_BROWSER_EXECUTABLE: browser.executable },
    allowFailure: true,
    quiet: true,
    timeoutMs: 90_000,
  }).catch((error) => ({ code: 1, stderr: safeMessage(error) }));
  if (result.code === 0) return;
  const line = String(result.stderr || result.stdout || "").split("\n").map((text) => text.trim()).find(Boolean);
  throw new Error(line || `Chromium at ${browser.executable} does not start (the launch probe exited ${result.code})`);
}

export async function candidateChecks({
  repoRoot = REPO_ROOT,
  env: baseEnv = process.env,
  run = runCommand,
  resolveBrowser = resolveBrowserEnvironment,
  probeBrowser = probeBrowserLaunch,
  log = logStep,
} = {}) {
  const testHome = mkdtempSync(path.join(os.tmpdir(), "cg-update-test-home-"));
  try {
    const env = { ...baseEnv, HOME: testHome };
    for (const name of ["CHANNELGATE_DIR", "CHANNELGATE_DB", "CG_WORKSPACE_DIR", "CLAUDE_GATEWAY_DIR", "CLAUDE_GATEWAY_DB"]) delete env[name];
    // The browser files run once, in their own step below, against the browser resolved for it.
    delete env.CG_BROWSER_MODULE;
    delete env.CG_BROWSER_EXECUTABLE;
    await run("npm", ["run", "check:static"], { cwd: repoRoot, env });
    // Half the default file concurrency, with room for the slower run: the live daemon shares
    // this host, and on small VPSs a full-width suite starves the timing-sensitive tests
    // into spurious failures that roll a good candidate back.
    const concurrency = Math.max(1, Math.floor(os.availableParallelism() / 2));
    await run("npm", ["test", "--", `--test-concurrency=${concurrency}`], { cwd: repoRoot, env, timeoutMs: 60 * 60_000 });
    // Playwright finds its own downloaded Chromium under $XDG_CACHE_HOME or $HOME/.cache, which the
    // throwaway home would hide from the page tests that launch without an executable path: point
    // it at the service account's download directory instead (read only; a set value is kept).
    const browserEnv = { ...env };
    if (!browserEnv.PLAYWRIGHT_BROWSERS_PATH) {
      browserEnv.PLAYWRIGHT_BROWSERS_PATH = path.join(baseEnv.XDG_CACHE_HOME || path.join(baseEnv.HOME || os.homedir(), ".cache"), "ms-playwright");
    }
    let browser;
    try {
      browser = await resolveBrowser(baseEnv);
      await probeBrowser(browser, { repoRoot, env: browserEnv, run });
    } catch (error) {
      const reason = safeMessage(error);
      log(`⚠ Real-browser checks cannot run on this host (${reason}); only the unit-level suite ran.`);
      return { browserChecks: "unavailable", browserChecksReason: reason };
    }
    log(`→ Real-browser checks: Playwright ${browser.module}, Chromium ${browser.executable}…`);
    try {
      // Each browser file starts its own Chromium: no wider than the suite's own default of four.
      await run("npm", ["run", "test:browser", "--", `--test-concurrency=${Math.min(4, concurrency)}`], {
        cwd: repoRoot,
        env: { ...browserEnv, CG_BROWSER_MODULE: browser.module, CG_BROWSER_EXECUTABLE: browser.executable },
        timeoutMs: 60 * 60_000,
      });
    } catch (error) {
      throw Object.assign(new Error(`Real-browser checks failed: ${safeMessage(error)}`), { browserChecks: "failed" });
    }
    return { browserChecks: "passed" };
  } finally {
    rmSync(testHome, { recursive: true, force: true });
  }
}

// ── Check level ───────────────────────────────────────────────────────────────────────────────
// `full` is the verification set above. `quick` replaces the regression and real-browser suites
// with a boot smoke (below), and is chosen only for a candidate whose EXACT commit already passed
// the repository's CI on GitHub: anything short of an unambiguous all-success — no check runs, one
// still running, one that failed or was cancelled, a CI job missing, a network error, a rate limit,
// an origin that is not a GitHub repository — runs the full set, as every update did before.
// The proof is two unauthenticated GETs to GitHub's public API: no credential is ever sent.

// The CI jobs (.github/workflows/ci.yml) whose success stands in for the skipped suites: the
// regression suite, the real-browser suite and the hygiene checks. A matrix job's check run is
// named "<job> (<values>)". A candidate whose CI renamed one simply is not proven.
export const REQUIRED_CI_JOBS = Object.freeze(["test", "browser", "hygiene"]);
const CI_PROOF_TIMEOUT_MS = 10_000;
const CHECK_LEVEL_SETTINGS = Object.freeze(["auto", "full"]);

// { owner, repo } of a GitHub remote URL (https, ssh or scp-like), or null for any other host.
export function githubRepository(url) {
  const text = String(url || "").trim();
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(text);
  if (!match || match[1].startsWith(".") || match[2].startsWith(".")) return null;
  return { owner: match[1], repo: match[2] };
}

const jobRuns = (runs, job) => runs.filter((run) => run.name === job || String(run.name || "").startsWith(`${job} (`));

// The verdict on what GitHub answered for one commit: its latest check runs and its combined
// commit status. Only "success" proves; "skipped" is accepted for a job outside REQUIRED_CI_JOBS
// (CI skips the sign-off job on a push), never for one of them.
export function evaluateCiProof({ checkRuns, status, revision = "" }) {
  const short = String(revision).slice(0, 12);
  const runs = Array.isArray(checkRuns?.check_runs) ? checkRuns.check_runs : null;
  if (!runs || !Number.isInteger(checkRuns.total_count)) return { proven: false, reason: "GitHub's check-run answer has no check_runs list" };
  if (checkRuns.total_count > runs.length) return { proven: false, reason: `GitHub lists ${checkRuns.total_count} check runs, more than one page` };
  if (!runs.length) return { proven: false, reason: `no CI check runs exist for ${short}` };
  const pending = runs.filter((run) => run.status !== "completed");
  if (pending.length) return { proven: false, reason: `CI is still running for ${short} (${pending.map((run) => run.name).join(", ")})` };
  const failed = runs.filter((run) => run.conclusion !== "success" && run.conclusion !== "skipped");
  if (failed.length) return { proven: false, reason: `CI did not pass for ${short}: ${failed.map((run) => `${run.name} ${run.conclusion || "(no conclusion)"}`).join(", ")}` };
  for (const job of REQUIRED_CI_JOBS) {
    const matching = jobRuns(runs, job);
    if (!matching.length || matching.some((run) => run.conclusion !== "success")) return { proven: false, reason: `the CI job "${job}" has no successful run for ${short}` };
  }
  if (!status || typeof status !== "object" || !Number.isInteger(status.total_count)) return { proven: false, reason: "GitHub's commit-status answer is unreadable" };
  if (status.total_count > 0 && status.state !== "success") return { proven: false, reason: `the commit status of ${short} is ${status.state || "unknown"}` };
  return { proven: true, reason: `CI passed for ${short} (${runs.length} check runs)` };
}

// Asks GitHub about the candidate commit. Never throws: every failure is an unproven answer.
export async function candidateCiProof({ remoteUrl, revision, fetchImpl = fetch, timeoutMs = CI_PROOF_TIMEOUT_MS }) {
  const repository = githubRepository(remoteUrl);
  if (!repository) return { proven: false, reason: "the update remote is not a GitHub repository" };
  if (!/^[0-9a-f]{40}$/.test(String(revision || ""))) return { proven: false, reason: "the candidate revision is not a full commit id" };
  const base = `https://api.github.com/repos/${repository.owner}/${repository.repo}/commits/${revision}`;
  // Only these headers: GitHub requires a User-Agent, and no Authorization is ever added.
  const headers = { accept: "application/vnd.github+json", "user-agent": "channelgate-updater", "x-github-api-version": "2022-11-28" };
  const get = async (url) => {
    let response;
    try {
      response = await fetchImpl(url, { headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new Error(`GitHub did not answer (${safeMessage(error)})`);
    }
    if (response.status === 403 || response.status === 429) throw new Error(`GitHub refused the request (HTTP ${response.status}, rate limit or access)`);
    if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}`);
    try {
      return await response.json();
    } catch {
      throw new Error("GitHub's answer is not JSON");
    }
  };
  try {
    const [checkRuns, status] = await Promise.all([get(`${base}/check-runs?filter=latest&per_page=100`), get(`${base}/status`)]);
    const verdict = evaluateCiProof({ checkRuns, status, revision });
    return verdict.proven ? { ...verdict, reason: `${verdict.reason} on github.com/${repository.owner}/${repository.repo}` } : verdict;
  } catch (error) {
    return { proven: false, reason: safeMessage(error) };
  }
}

// The operator's choice on the command line: `--full-checks`, `--quick-checks` and
// `--trust-candidate` (quick without the CI proof; only together with --quick-checks).
export function checkLevelFlags(argv = process.argv.slice(2)) {
  return { full: argv.includes("--full-checks"), quick: argv.includes("--quick-checks"), trust: argv.includes("--trust-candidate") };
}

// Which check level this update runs, and why, in one line. `setting` is settings.json's
// `updateChecks` ("auto", the default, or "full"); a flag on the command line wins over it, and
// --full-checks wins over everything. An unreadable setting value runs the full set.
export async function chooseCheckLevel({ flags = {}, setting, prove, log = logStep }) {
  if (flags.full) return { level: "full", reason: "--full-checks was given" };
  if (flags.trust && !flags.quick) log("→ --trust-candidate is ignored without --quick-checks.");
  if (!flags.quick) {
    if (setting !== undefined && !CHECK_LEVEL_SETTINGS.includes(setting)) {
      return { level: "full", reason: `the updateChecks setting ${JSON.stringify(setting).slice(0, 40)} is not "auto" or "full"` };
    }
    if (setting === "full") return { level: "full", reason: "the updateChecks setting is \"full\"" };
  }
  let proof;
  try {
    proof = await prove();
  } catch (error) {
    proof = { proven: false, reason: safeMessage(error) };
  }
  if (proof?.proven === true) return { level: "quick", reason: proof.reason };
  const why = proof?.reason || "no CI proof";
  if (flags.quick && flags.trust) {
    log(`⚠⚠ QUICK CHECKS WITHOUT CI PROOF: --trust-candidate was given, so the regression and real-browser suites are skipped for a candidate whose CI is not proven (${why}).`);
    return { level: "quick", reason: `trusted by the operator without CI proof (--trust-candidate): ${why}`, trusted: true };
  }
  return { level: "full", reason: `the candidate's CI is not proven: ${why}` };
}

function updateChecksSetting(root) {
  try {
    return readJson(path.join(root, "config", "settings.json")).updateChecks;
  } catch {
    return undefined; // no settings file, or unreadable (preflight already refused a malformed one)
  }
}

export async function defaultCheckLevel({ root, repoRoot, context, argv = process.argv.slice(2), run = runCommand, fetchImpl = fetch, log = logStep }) {
  return chooseCheckLevel({
    flags: checkLevelFlags(argv),
    setting: updateChecksSetting(root),
    log,
    prove: async () => {
      const remote = await run("git", ["remote", "get-url", context.remote || "origin"], { cwd: repoRoot, allowFailure: true, quiet: true, timeoutMs: 10_000 });
      if (remote.code !== 0) return { proven: false, reason: "the update remote has no URL" };
      return candidateCiProof({ remoteUrl: remote.stdout.trim(), revision: context.targetRevision, fetchImpl });
    },
  });
}

// ── Boot smoke ────────────────────────────────────────────────────────────────────────────────
// The quick level's stand-in for the suites: the candidate's own entry point (src/start.js) boots
// in a throwaway HOME and runtime root, on a free loopback port that is none of the gateways', with
// a minimal environment (no chat token, no license key, no admin password, nothing from .env: its
// working directory is the throwaway home) and with no chat transport configured, until
// /api/health answers with the candidate's revision; then it is stopped and the folder removed.
// What it proves: the new code imports, migrates an empty database, starts every boot service and
// serves. The container CLI it sees is a stub that reports an empty rootless runtime and refuses
// every container command: booting against the host's real runtime would have the boot reconcile
// sweep the LIVE gateway's channel containers. src/gateway/update-smoke.js is the other smoke, an
// engine turn in a channel container, run by the admin API; it needs the daemon's modules and so
// cannot run in this built-ins-only runner.
const BOOT_SMOKE_TIMEOUT_MS = 3 * 60_000;
const BOOT_SMOKE_STOP_MS = 15_000;
// Gateway ports a smoke never takes, whatever the kernel hands out.
const RESERVED_GATEWAY_PORTS = Object.freeze([4747, 4748, 4749]);
const BOOT_SMOKE_ENV = Object.freeze(["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ"]);

export function bootSmokeContainerStub(graphRoot) {
  const info = JSON.stringify({ host: { security: { rootless: true }, cgroupManager: "cgroupfs" }, version: { Version: "0.0.0-update-smoke" }, store: { graphRoot } });
  return `#!/bin/sh
# Update boot smoke: a container runtime with nothing in it. Never runs a container.
case "$*" in *--help*) printf -- '--init\\n--env-file\\n'; exit 0;; esac
case "$1" in
  info) printf '%s\\n' '${info.replaceAll("'", "")}'; exit 0;;
  ps|volume|images) printf '[]\\n'; exit 0;;
esac
echo "the update boot smoke has no container runtime" >&2
exit 125
`;
}

export async function freeLoopbackPort({ avoid = [] } = {}) {
  const blocked = new Set([...RESERVED_GATEWAY_PORTS, ...avoid.map(Number)]);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const { port: chosen } = server.address();
        server.close(() => resolve(chosen));
      });
    });
    if (!blocked.has(port)) return port;
  }
  throw new Error("no free loopback port for the boot smoke");
}

// The environment the smoke boots with: the allow-listed basics, then its own folders and port.
export function bootSmokeEnv({ baseEnv = process.env, dir, port }) {
  const env = {};
  for (const name of BOOT_SMOKE_ENV) if (typeof baseEnv[name] === "string") env[name] = baseEnv[name];
  const home = path.join(dir, "home");
  return Object.assign(env, {
    PATH: `${path.join(dir, "bin")}:${env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
    HOME: home,
    TMPDIR: path.join(dir, "tmp"),
    XDG_RUNTIME_DIR: path.join(dir, "run"),
    CHANNELGATE_DIR: path.join(home, ".channelgate"),
    CG_WORKSPACE_DIR: path.join(home, "ChannelGate"),
    CHANNELGATE_SSH_DIR: path.join(dir, "ssh"),
    PORT: String(port),
  });
}

// The ports the live gateway on this host listens on, read from its runtime root, so the smoke
// can avoid them even outside the usual three.
function liveGatewayPorts(root) {
  try {
    return [internalAuth(root).port];
  } catch {
    return [];
  }
}

export async function bootSmoke({
  repoRoot = REPO_ROOT,
  expectedRevision,
  baseEnv = process.env,
  avoidPorts = [],
  spawnImpl = spawn,
  readHealth = healthAt,
  killGroup = (pid, sig) => process.kill(-pid, sig),
  nodeBinary = process.execPath,
  timeoutMs = BOOT_SMOKE_TIMEOUT_MS,
  stopMs = BOOT_SMOKE_STOP_MS,
  pauseMs = 1_000,
  log = logStep,
} = {}) {
  const startedAt = Date.now();
  const dir = mkdtempSync(path.join(os.tmpdir(), "cg-update-boot-"));
  let child;
  let exited = null;
  let output = "";
  try {
    for (const sub of ["bin", "home", "tmp", "run"]) mkdirSync(path.join(dir, sub), { recursive: true, mode: 0o700 });
    for (const name of CONTAINER_CLI_CANDIDATES) writeFileSync(path.join(dir, "bin", name), bootSmokeContainerStub(path.join(dir, "containers")), { mode: 0o700 });
    const port = await freeLoopbackPort({ avoid: avoidPorts });
    const env = bootSmokeEnv({ baseEnv, dir, port });
    log(`→ Boot smoke: starting the new version in a throwaway runtime root on 127.0.0.1:${port}…`);
    child = spawnImpl(nodeBinary, [path.join(repoRoot, "src", "start.js")], { cwd: env.HOME, env, detached: true, stdio: ["ignore", "pipe", "pipe"], shell: false });
    const exitedPromise = new Promise((resolve) => {
      child.once("error", (error) => { exited = { error: safeMessage(error) }; resolve(); });
      child.once("exit", (code, signal) => { exited = { code, signal }; resolve(); });
    });
    child.exitedPromise = exitedPromise;
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding?.("utf8");
      stream?.on?.("data", (chunk) => { output = `${output}${chunk}`.slice(-8_000); });
    }
    const authFile = path.join(env.CHANNELGATE_DIR, "config", "internal-auth.json");
    const deadline = startedAt + timeoutMs;
    let lastReason = "the new version did not answer";
    while (Date.now() < deadline) {
      if (exited) {
        const line = output.split(/\r?\n/).map((text) => text.trim()).filter(Boolean).reverse().find((text) => /fatal|error|requires|refus/i.test(text))
          || output.split(/\r?\n/).map((text) => text.trim()).filter(Boolean).pop() || "";
        const how = exited.error || (exited.signal ? `signal ${exited.signal}` : `exit ${exited.code}`);
        throw new Error(`Boot smoke: the new version stopped during startup (${how})${line ? `: ${line.slice(0, 240)}` : ""}`);
      }
      if (existsSync(authFile)) {
        try {
          const auth = JSON.parse(readFileSync(authFile, "utf8"));
          if (Number(auth.port) !== port) throw new Error(`the new version wrote port ${auth.port}, not ${port}`);
          const health = await readHealth({ port, secret: String(auth.secret || "") });
          if (health?.ok === true && health.revision === expectedRevision) {
            const durationMs = Date.now() - startedAt;
            log(`→ Boot smoke passed: revision ${expectedRevision.slice(0, 12)} answered /api/health after ${Math.round(durationMs / 1000)} s.`);
            return { ok: true, port, durationMs };
          }
          if (health?.ok === true && health.revision) {
            throw Object.assign(new Error(`Boot smoke: the new version reports revision ${health.revision} instead of ${expectedRevision}`), { final: true });
          }
          lastReason = "the health answer is not ready yet";
        } catch (error) {
          if (error.final) throw error;
          lastReason = safeMessage(error);
        }
      }
      await Promise.race([new Promise((resolve) => setTimeout(resolve, pauseMs)), exitedPromise]);
    }
    throw new Error(`Boot smoke: the new version did not answer /api/health within ${Math.round(timeoutMs / 1000)} s (${lastReason})`);
  } finally {
    if (child?.pid && !exited) {
      try { killGroup(child.pid, "SIGTERM"); } catch { /* already gone */ }
      await Promise.race([child.exitedPromise, new Promise((resolve) => setTimeout(resolve, stopMs).unref?.())]);
      if (!exited) {
        try { killGroup(child.pid, "SIGKILL"); } catch { /* already gone */ }
        await Promise.race([child.exitedPromise, new Promise((resolve) => setTimeout(resolve, 2_000).unref?.())]);
      }
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      log(`⚠ Boot smoke folder ${dir} could not be removed: ${safeMessage(error)}`);
    }
  }
}

// The quick level's verification set: the static checks, then the boot smoke. No regression or
// real-browser suite: the candidate's CI ran both on this exact commit.
export async function quickCandidateChecks({
  repoRoot = REPO_ROOT,
  root = gatewayRoot(),
  expectedRevision,
  env: baseEnv = process.env,
  run = runCommand,
  smoke = bootSmoke,
} = {}) {
  const testHome = mkdtempSync(path.join(os.tmpdir(), "cg-update-test-home-"));
  try {
    const env = { ...baseEnv, HOME: testHome };
    for (const name of ["CHANNELGATE_DIR", "CHANNELGATE_DB", "CG_WORKSPACE_DIR", "CLAUDE_GATEWAY_DIR", "CLAUDE_GATEWAY_DB"]) delete env[name];
    await run("npm", ["run", "check:static"], { cwd: repoRoot, env });
  } finally {
    rmSync(testHome, { recursive: true, force: true });
  }
  await smoke({ repoRoot, expectedRevision, baseEnv, avoidPorts: liveGatewayPorts(root) });
  return {};
}

function defaultOps({ root, repoRoot }) {
  return {
    claim: async ({ owner }) => {
      if (!claimUpdate({ root, owner, pid: process.pid })) throw new Error("could not claim reserved update transaction");
    },
    preflight: () => defaultPreflight({ root, repoRoot }),
    // Reached only with a uiRelease, which preflight builds from the loaded module.
    checkoutUi: async ({ context }) => (await loadDashboardUpdate()).moveDashboardCheckout(repoRoot, context.oldRevision, context.targetRevision, context.branch),
    publishUiAt: async ({ context }, revision, publish) => (await loadDashboardUpdate()).withDashboardCheckout(repoRoot, revision, context.branch, publish),
    restoreUi: async ({ context }) => (await loadDashboardUpdate()).moveDashboardCheckout(repoRoot, context.targetRevision, context.oldRevision, context.branch, true),
    health: () => healthAt(internalAuth(root)),
    fetchAdmin: (_args, name, version) => fetchAdminAsset(internalAuth(root), name, version),
    fetchUi: (_args, revision, file) => fetchUiAsset(internalAuth(root), revision, file),
    typecheck: () => runCommand("npm", ["run", "check:types"], { cwd: repoRoot }),
    snapshot: ({ context, owner }) => defaultSnapshot({ root, repoRoot, context, owner }),
    checkout: ({ context }) => runCommand("git", ["merge", "--ff-only", context.targetRevision], { cwd: repoRoot, quiet: true, timeoutMs: 60_000 }),
    // Static checks and the shipped regression suite require devDependencies even on hosts
    // configured with NODE_ENV=production or npm omit=dev. Rollback uses the same exact install.
    install: () => installUpdateDependencies({ repoRoot }),
    audit: async () => {
      const result = await runCommand("npm", ["audit", "--omit=dev", "--json"], { cwd: repoRoot, allowFailure: true, quiet: true, timeoutMs: 120_000 });
      const evaluated = evaluateAudit(JSON.parse(result.stdout || "{}"));
      if (!evaluated.ok) throw new Error(`npm audit blocks candidate: ${evaluated.advisories.high} high, ${evaluated.advisories.critical} critical`);
      return evaluated.advisories;
    },
    // The same verification set CI runs, not just the unit suite: static analysis catches a
    // candidate whose tests pass but whose source violates the repo's structural invariants.
    test: () => candidateChecks({ repoRoot }),
    // Which of the two sets runs (chooseCheckLevel), and the quick one: static checks + boot smoke.
    checkLevel: ({ context }) => defaultCheckLevel({ root, repoRoot, context }),
    quickTest: ({ context }) => quickCandidateChecks({ repoRoot, root, expectedRevision: context.targetRevision }),
    provision: () => runCommand("bash", [path.join(repoRoot, "scripts", "update-provision.sh")], { cwd: repoRoot, timeoutMs: 90 * 60_000 }),
    image: ({ context, owner }) => defaultImageBuild({ root, repoRoot, context, owner }),
    restart: ({ context }) => defaultRestart({ service: context.service, root }),
    verify: ({ context, expectedRevision, rollback }) => defaultVerify({ root, context, expectedRevision, rollback }),
    restore: ({ context }) => runCommand("git", ["reset", "--hard", context.oldRevision], { cwd: repoRoot, quiet: true, timeoutMs: 60_000 }),
  };
}

function phase(root, owner, name, patch = {}) {
  logStep(`→ ${name.replaceAll("_", " ")}…`);
  return updateUpdateState({ root, owner, patch: { phase: name, ...patch } });
}

export async function executeUpdateTransaction({
  root = gatewayRoot(),
  repoRoot = REPO_ROOT,
  owner,
  ops = defaultOps({ root, repoRoot }),
} = {}) {
  if (!owner?.transactionId || !owner?.token) throw new Error("update owner is required");
  let context = null;
  let changed = false;
  let candidateError = "";
  // What the candidate's real-browser suite showed, written to the update state as soon as it is
  // known: "passed", "failed", or "unavailable" with the reason (never reported as a pass).
  let browser = null;
  const noteBrowser = (result) => {
    if (!result?.browserChecks) return;
    browser = { browserChecks: String(result.browserChecks) };
    if (result.browserChecksReason) browser.browserChecksReason = String(result.browserChecksReason).slice(0, 300);
    updateUpdateState({ root, owner, patch: browser });
  };
  // The check level (chooseCheckLevel): "full" unless the candidate's CI is proven, decided after
  // preflight and before anything changes. Ops without a chooser (tests, older callers) run full.
  let checks = { level: "full", reason: "" };
  const runTests = async (args) => {
    try {
      noteBrowser(await (checks.level === "quick" ? ops.quickTest(args) : ops.test(args)));
    } catch (error) {
      noteBrowser(error);
      throw error;
    }
  };
  const browserNote = () => checks.level === "quick"
    ? ` Quick checks ran (static checks and a boot smoke instead of the test suites): ${checks.reason}.`
    : browser?.browserChecks === "unavailable"
      ? " Real-browser checks could not run on this host, so only the unit-level suite ran."
      : "";
  try {
    await ops.claim?.({ owner });
    phase(root, owner, "preflight");
    context = await ops.preflight({ owner });
    updateUpdateState({
      root,
      owner,
      patch: {
        phase: "preflight",
        oldRevision: context.oldRevision,
        targetRevision: context.targetRevision,
        runningRevision: context.oldRevision,
        requiredDiskBytes: Number(context.needBytes) || 0,
        availableDiskBytes: Number(context.availableBytes) || 0,
        optionalDownloadBytes: Number(context.optionalDownloadBytes) || 0,
        // Why the dashboard-only path was not taken, when it was not.
        ...(context.uiRelease || !context.dashboardSkipReason ? {} : { dashboardSkipReason: String(context.dashboardSkipReason).slice(0, 300) }),
      },
    });
    if (ops.checkLevel) {
      try {
        const chosen = await ops.checkLevel({ context, owner });
        checks = { level: chosen?.level === "quick" && ops.quickTest ? "quick" : "full", reason: safeMessage(chosen?.reason || "no reason given") };
      } catch (error) {
        checks = { level: "full", reason: `the check level could not be chosen: ${safeMessage(error)}` };
      }
      logStep(`→ Checks: ${checks.level} — ${checks.reason}`);
      updateUpdateState({ root, owner, patch: { checkLevel: checks.level, checkLevelReason: checks.reason } });
    }
    if (context.uiRelease) {
      const args = { context, owner };
      const { applyDashboardUpdate } = await loadDashboardUpdate();
      const outcome = await applyDashboardUpdate(root, context, {
        checkout: () => ops.checkoutUi(args),
        test: async () => { await ops.typecheck(args); await runTests(args); },
        restore: () => ops.restoreUi(args),
        publishAt: (revision, publish) => ops.publishUiAt(args, revision, publish),
        health: () => ops.health(args),
        fetchAdmin: (name, version) => ops.fetchAdmin(args, name, version),
        fetchUi: (revision, file) => ops.fetchUi(args, revision, file),
        phase: name => phase(root, owner, name),
      });
      if (outcome.result === "updated" && outcome.patch) outcome.patch.reason = `${outcome.patch.reason || ""}${browserNote()}`;
      return finishUpdate({ root, owner, ...outcome });
    }
    phase(root, owner, "snapshotting");
    const backupPath = await ops.snapshot({ context, owner });
    updateUpdateState({ root, owner, patch: { backupPath: backupPath || "" } });
    if (context.oldRevision !== context.targetRevision) {
      phase(root, owner, "checkout");
      await ops.checkout({ context, owner });
    }
    // Reinstalling dependencies mutates the install even when Git is already current.
    // It gets the same snapshot, audit, tests, restart and rollback as a code update.
    changed = true;
    updateUpdateState({ root, owner, patch: { phase: "installing", changed: true } });
    await ops.install({ context, owner, rollback: false });
    phase(root, owner, "auditing");
    const audit = await ops.audit({ context, owner });
    const advisories = audit?.advisories || audit || { moderate: 0, high: 0, critical: 0 };
    if ((Number(advisories.high) || 0) > 0 || (Number(advisories.critical) || 0) > 0) {
      throw new Error(`npm audit blocks candidate: ${advisories.high || 0} high, ${advisories.critical || 0} critical`);
    }
    updateUpdateState({ root, owner, patch: { phase: "testing", advisories } });
    await runTests({ context, owner });
    phase(root, owner, "provisioning");
    await ops.provision({ context, owner });
    // The channel image, after dependencies and BEFORE the restart, so a container channel's next
    // turn already runs this revision's toolchain. Optional and non-blocking on purpose: a build
    // that fails must not prevent repairing the host daemon. Report the image warning explicitly:
    // missing/stale images can block new container runs until the operator repairs them. The
    // step reports its own phase only when it actually builds.
    let imageResult;
    try {
      imageResult = await ops.image?.({ context, owner });
    } catch (error) {
      imageResult = { needed: true, failed: true, reason: safeMessage(error) };
      logStep(`⚠ channel image build failed — run \`npm run build:image\` (${safeMessage(error)}). Continuing with the update.`);
    }
    phase(root, owner, "restarting");
    await ops.restart({ context, owner });
    phase(root, owner, "verifying");
    const health = await ops.verify({ context, owner, expectedRevision: context.targetRevision });
    return finishUpdate({
      root,
      owner,
      result: "updated",
      patch: {
        phase: "complete",
        changed: context.oldRevision !== context.targetRevision,
        runningRevision: health?.revision || context.targetRevision,
        imageWarning: imageResult?.failed || imageResult?.manual ? imageResult.reason : "",
        reason: `${imageResult?.failed || imageResult?.manual
          ? `Daemon updated; container image needs attention: ${imageResult.reason}`
          : context.oldRevision === context.targetRevision
            ? "Gateway code is current; dependencies, provisioning and runtime image checked; restart verified."
            : "Candidate passed daemon revision, runtime, chat reconnect and dashboard checks."}${browserNote()}`,
      },
    });
  } catch (error) {
    candidateError = safeMessage(error);
    if (!changed) {
      return finishUpdate({
        root,
        owner,
        result: error?.code === "EUPDATE_REFUSED" ? "refused" : "failed",
        patch: { phase: error?.code === "EUPDATE_REFUSED" ? "refused" : "failed", reason: candidateError, candidateError },
      });
    }
    try {
      phase(root, owner, "rolling_back", { candidateError, reason: "Candidate failed; restoring previous revision." });
      await ops.restore({ context, owner });
      await ops.install({ context, owner, rollback: true });
      await ops.restart({ context, owner, rollback: true });
      const health = await ops.verify({ context, owner, expectedRevision: context.oldRevision, rollback: true });
      return finishUpdate({
        root,
        owner,
        result: "rolled_back",
        patch: {
          phase: "complete",
          changed: true,
          runningRevision: health?.revision || context.oldRevision,
          reason: "Candidate failed and the previous revision was restored.",
          candidateError,
        },
      });
    } catch (rollbackError) {
      return finishUpdate({
        root,
        owner,
        result: "failed",
        patch: {
          phase: "failed",
          changed: true,
          runningRevision: "",
          reason: "Candidate and automatic rollback both failed.",
          candidateError,
          rollbackError: safeMessage(rollbackError),
        },
      });
    }
  } finally {
    releaseUpdate({ root, owner });
  }
}

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? String(process.argv[index + 1] || "") : "";
}

export async function main() {
  const root = gatewayRoot();
  const transactionId = argValue("--transaction");
  let owner;
  if (transactionId) {
    const token = String(process.env.CG_UPDATE_OWNER_TOKEN || "");
    if (!token) throw new Error("reserved update transaction is missing its owner token");
    owner = { transactionId, token };
  } else {
    // A shell may default to the operator's home. Verify the daemon's runtime directory
    // before reserving an update there or creating any files in it.
    internalAuth(root);
    const reserved = reserveUpdate({ root, source: "cli" });
    if (!reserved.ok) {
      logStep(`Update already running: ${reserved.transaction?.id || "unknown transaction"}`);
      process.exitCode = 2;
      return;
    }
    owner = reserved.owner;
  }
  const result = await executeUpdateTransaction({ root, owner });
  logStep(`→ Update result: ${result.result}${result.reason ? ` — ${result.reason}` : ""}`);
  if (result.result !== "updated") process.exitCode = 2;
}

// Real paths on both sides: Node loads the main module through its real path, so a checkout
// reached through a symlink would otherwise never run main() and exit 0 having done nothing.
const invoked = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (invoked) {
  main().catch((error) => {
    console.error(`❌ Update runner failed: ${safeMessage(error)}`);
    process.exitCode = error?.code === "EUPDATE_REFUSED" ? 2 : 1;
  });
}
