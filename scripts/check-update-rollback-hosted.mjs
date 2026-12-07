#!/usr/bin/env node
// Real CLI updater + Git + systemd in the lifecycle VM, five transactions: rollback on a failed
// candidate test and on a wrong live revision, a successful full update, the dashboard-only update
// on the same process, and a dashboard commit the dashboard path refuses, which the full path
// rolls back because the restarted gateway cannot serve its admin dashboard. Engine smoke and npm
// test commands are controlled in LOCAL fixture commits; this is not authenticated engine acceptance.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = "/var/lib/channelgate-lifecycle";
assert.equal(repo, "/opt/channelgate-lifecycle", "only the disposable lifecycle checkout is permitted");
assert.equal(process.env.CHANNELGATE_DIR, root);
assert.equal(process.env.CG_DISPOSABLE_LIFECYCLE, "1");
assert.notEqual(process.getuid(), 0);
assert.equal(statSync(root).uid, process.getuid());
assert.equal(JSON.parse(readFileSync(`${root}/config/lifecycle-proof.json`)).value, "before-backup");
const run = (command, args) => execFileSync(command, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const git = (...args) => run("git", args);
const original = git("rev-parse", "HEAD");
const upstream = `${root}/update-fixture.git`;
assert.equal(existsSync(upstream), false);
git("config", "user.name", "Lifecycle Fixture");
git("config", "user.email", "fixture@example.invalid");
const appFile = `${repo}/src/web/app.js`;
const packageFile = `${repo}/package.json`;
const settingsFile = `${root}/config/settings.json`;
const settings = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile)) : {};
writeFileSync(settingsFile, `${JSON.stringify({ ...settings, whisperEnabled: false, driveSyncEnabled: false }, null, 2)}\n`);
const appSource = readFileSync(appFile, "utf8");
assert.equal(appSource.split("updateSmoke = runUpdateSmoke,").length, 2);
writeFileSync(appFile, appSource.replace("updateSmoke = runUpdateSmoke,",
  'updateSmoke = async () => ({ ok: true, engines: [{ engine: "fixture-only", ok: true }] }),'));
const manifest = JSON.parse(readFileSync(packageFile));
manifest.scripts.test = 'node -e "console.log(\'controlled fixture suite passed\')"';
delete manifest.scripts.pretest;
writeFileSync(packageFile, `${JSON.stringify(manifest, null, 2)}\n`);
git("switch", "-c", "lifecycle-update-fixture");
git("add", "src/web/app.js", "package.json");
git("commit", "-m", "fixture: deterministic unauthenticated smoke for updater operations");
const baseline = git("rev-parse", "HEAD");
git("clone", "--bare", repo, upstream);
git("remote", "set-url", "origin", upstream);
git("fetch", "origin");
git("branch", "--set-upstream-to=origin/lifecycle-update-fixture");

// Authenticated health (the updater's own same-machine secret), one request.
async function readHealth(timeoutMs = 2000) {
  const auth = JSON.parse(readFileSync(`${root}/config/internal-auth.json`));
  const response = await fetch(`http://127.0.0.1:${auth.port}/api/health`, {
    headers: { "x-cg-secret": auth.secret }, signal: AbortSignal.timeout(timeoutMs),
  });
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.ok, true);
  return value;
}
async function health(expectedRevision, previous = "") {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const value = await readHealth();
      assert.equal(value.revision, expectedRevision);
      assert.ok(value.instanceId && value.instanceId !== previous);
      return value;
    } catch { await new Promise((resolve) => setTimeout(resolve, 1000)); }
  }
  throw new Error(`Expected a new healthy instance on ${expectedRevision}`);
}
function mainPid() {
  const pid = Number(run("systemctl", ["show", "--property", "MainPID", "--value", "channelgate.service"]));
  assert.ok(Number.isInteger(pid) && pid > 1);
  return pid;
}
function restart() {
  process.kill(mainPid(), "SIGUSR2");
}

restart();
let before = await health(baseline);
for (const failure of ["test", "readiness"]) {
  if (failure === "test") {
    const candidateManifest = { ...manifest, scripts: { ...manifest.scripts, test: 'node -e "process.exit(42)"' } };
    writeFileSync(packageFile, `${JSON.stringify(candidateManifest, null, 2)}\n`);
    git("add", "package.json");
  } else {
    const source = readFileSync(appFile, "utf8");
    assert.equal(source.split("revision: runningRevision,").length, 2);
    writeFileSync(appFile, source.replace("revision: runningRevision,", 'revision: "lifecycle-intentionally-unready",'));
    git("add", "src/web/app.js");
  }
  git("commit", "-m", `fixture: intentional ${failure} failure`);
  const candidate = git("rev-parse", "HEAD");
  // Only a new local fixture bare repository is written; no public remote is ever pushed.
  git("push", "--force", "origin", "HEAD:lifecycle-update-fixture");
  git("reset", "--hard", baseline);
  const result = spawnSync(process.execPath, ["scripts/update-runner.mjs"], {
    cwd: repo, env: process.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    timeout: 12 * 60_000, maxBuffer: 4_000_000,
  });
  const state = JSON.parse(readFileSync(`${root}/update-state.json`));
  // Only the fixed fixture/status fields are evidence; full authenticated health and runtime
  // snapshots remain private inside the disposable VM.
  console.log(JSON.stringify({ failure, updaterExit: result.status, result: state.result,
    phase: state.phase, oldRevision: state.oldRevision, targetRevision: state.targetRevision,
    runningRevision: state.runningRevision, candidateError: state.candidateError, rollbackError: state.rollbackError }));
  assert.equal(result.error, undefined);
  assert.equal(result.status, 2);
  assert.equal(state.result, "rolled_back");
  assert.equal(state.oldRevision, baseline);
  assert.equal(state.targetRevision, candidate);
  assert.equal(state.runningRevision, baseline);
  assert.equal(git("rev-parse", "HEAD"), baseline);
  if (failure === "test") assert.match(state.candidateError, /npm test.*42/);
  else assert.ok(state.candidateError.includes(
    `gateway is running revision lifecycle-intentionally-unready instead of ${candidate}`),
  "readiness failure must prove the candidate actually answered with the intended wrong revision");
  assert.equal(existsSync(`${root}/update-backups/${state.id}/gateway.db`), true);
  assert.equal(JSON.parse(readFileSync(`${root}/update-backups/${state.id}/config/lifecycle-proof.json`)).value, "before-backup");
  const snapshot = new DatabaseSync(`${root}/update-backups/${state.id}/gateway.db`, { readOnly: true });
  assert.equal(snapshot.prepare("SELECT value FROM lifecycle_proof").get().value, "before-backup");
  assert.equal(snapshot.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  snapshot.close();
  assert.equal(existsSync(`${root}/update.lock`), false);
  const db = new DatabaseSync(`${root}/gateway.db`, { readOnly: true });
  assert.equal(db.prepare("SELECT value FROM lifecycle_proof").get().value, "before-backup");
  db.close();
  before = await health(baseline, before.instanceId);
  console.log(`PASS real ${failure} failure rolls back Git and restarts systemd; engine smoke is a controlled fixture`);
}

// The successful paths. Each case starts from the commit the previous one left running, commits
// one fixture change on top of it and updates through the operator entry point, scripts/update.sh.
const stylesFile = `${repo}/public/styles.css`;
function commitFixture(message) {
  git("commit", "-m", message);
  return git("rev-parse", "HEAD");
}
function publishFixture(base) {
  // Only the new local fixture bare repository is written; no public remote is ever pushed.
  assert.equal(git("remote", "get-url", "origin"), upstream);
  git("push", "--force", "origin", "HEAD:lifecycle-update-fixture");
  git("reset", "--hard", base);
}
function runUpdate(label) {
  const result = spawnSync("bash", ["scripts/update.sh"], {
    cwd: repo, env: process.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    timeout: 12 * 60_000, maxBuffer: 4_000_000,
  });
  const state = JSON.parse(readFileSync(`${root}/update-state.json`));
  // The same fixed status fields as above; nothing else from the VM is printed.
  console.log(JSON.stringify({ case: label, updaterExit: result.status, result: state.result, phase: state.phase,
    oldRevision: state.oldRevision, targetRevision: state.targetRevision, runningRevision: state.runningRevision,
    dashboardAnchor: state.dashboardAnchor, dashboardSkipReason: state.dashboardSkipReason, browserChecks: state.browserChecks,
    candidateError: state.candidateError, rollbackError: state.rollbackError }));
  assert.equal(result.error, undefined);
  assert.equal(existsSync(`${root}/update.lock`), false);
  return { status: result.status, state };
}
async function servedAdminAsset(name, version = "") {
  const auth = JSON.parse(readFileSync(`${root}/config/internal-auth.json`));
  const response = await fetch(`http://127.0.0.1:${auth.port}/${name}${version ? `?v=${version}` : ""}`, {
    headers: { "x-cg-secret": auth.secret }, redirect: "manual", signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  return response.text();
}
// The pin file and shape pinDashboardAnchor (src/web/dashboard-release.ts) writes, replaced by
// rename as it is, so the daemon re-reads it on the next health request.
const pinFile = `${root}/activity-calls-release.json`;
function writeDashboardPin(session, anchor) {
  const temp = `${pinFile}.lifecycle-${process.pid}`;
  writeFileSync(temp, JSON.stringify({ session, anchor }), { flag: "wx", mode: 0o600 });
  renameSync(temp, pinFile);
}
const MORE_THAN_DASHBOARDS = "The update changes more than the served dashboards.";

// (1) A successful full update: a server file changes, so the updater restarts onto the target.
assert.equal(git("rev-parse", "HEAD"), baseline);
writeFileSync(appFile, `${readFileSync(appFile, "utf8")}// lifecycle fixture: a server change for a successful full update\n`);
git("add", "src/web/app.js");
const fullCandidate = commitFixture("fixture: server change for a successful full update");
publishFixture(baseline);
let pid = mainPid();
{
  const { status, state } = runUpdate("full-update");
  assert.equal(status, 0);
  assert.equal(state.result, "updated");
  assert.equal(state.phase, "complete");
  assert.equal(state.changed, true);
  assert.equal(state.oldRevision, baseline);
  assert.equal(state.targetRevision, fullCandidate);
  assert.equal(state.runningRevision, fullCandidate);
  assert.equal(state.dashboardSkipReason, MORE_THAN_DASHBOARDS);
  assert.equal(state.dashboardAnchor, undefined);
  assert.equal(git("rev-parse", "HEAD"), fullCandidate);
  assert.equal(existsSync(`${root}/update-backups/${state.id}/gateway.db`), true);
}
before = await health(fullCandidate, before.instanceId);
assert.notEqual(mainPid(), pid);
assert.equal(before.dashboard?.anchor, fullCandidate);
console.log("PASS real successful full update fast-forwards Git, restarts systemd onto the target and records updated");

// (2) A dashboard-only update: one allow-listed admin asset (no build step) changes, so the same
// process pins the new commit's dashboards without a restart.
const styles = `${readFileSync(stylesFile, "utf8")}/* lifecycle fixture: dashboard-only update */\n`;
writeFileSync(stylesFile, styles);
git("add", "public/styles.css");
const uiCandidate = commitFixture("fixture: dashboard-only stylesheet change");
assert.equal(run(process.execPath, ["scripts/check-ui-only.mjs", fullCandidate]), "ui-only: yes (admin)");
publishFixture(fullCandidate);
pid = mainPid();
const servedBefore = await readHealth(10_000);
assert.equal(servedBefore.revision, fullCandidate);
assert.equal(servedBefore.dashboard?.anchor, fullCandidate);
assert.notEqual(await servedAdminAsset("styles.css"), styles);
{
  const { status, state } = runUpdate("dashboard-only");
  assert.equal(status, 0);
  assert.equal(state.result, "updated");
  assert.equal(state.phase, "complete");
  assert.equal(state.oldRevision, fullCandidate);
  assert.equal(state.targetRevision, uiCandidate);
  assert.equal(state.runningRevision, fullCandidate);
  assert.equal(state.dashboardAnchor, uiCandidate);
  assert.equal(state.dashboardSkipReason, undefined);
  assert.equal(git("rev-parse", "HEAD"), uiCandidate);
}
{
  assert.equal(mainPid(), pid);
  const served = await readHealth(10_000);
  assert.equal(served.instanceId, servedBefore.instanceId);
  assert.equal(served.revision, fullCandidate);
  assert.equal(served.dashboard?.anchor, uiCandidate);
  assert.equal(served.dashboard?.session, servedBefore.dashboard.session);
  assert.equal(served.dashboard?.refused, undefined);
  assert.ok(served.adminView?.revision && served.adminView.revision !== servedBefore.adminView?.revision);
  assert.deepEqual(JSON.parse(readFileSync(pinFile)), { session: served.dashboard.session, anchor: uiCandidate });
  assert.equal(await servedAdminAsset("styles.css"), styles);
  assert.equal(await servedAdminAsset("styles.css", served.adminView.revision), styles);
}
console.log("PASS real dashboard-only update pins the new commit's assets on the same systemd process and instance");

// (3) A dashboard commit that only looks dashboard-only: the stylesheet gains an executable bit.
// Served files must be regular 100644 blobs, so the daemon's store refuses it as a pin, the
// updater's dashboard path declines it (prepareDashboardUpdate) and takes the full path, and the
// restarted gateway cannot serve its admin dashboard: readiness fails and the update rolls back.
chmodSync(stylesFile, 0o755);
git("add", "public/styles.css");
git("update-index", "--chmod=+x", "public/styles.css");
const refusedCandidate = commitFixture("fixture: executable stylesheet the dashboard path must refuse");
assert.match(git("ls-tree", refusedCandidate, "--", "public/styles.css"), /^100755 blob /);
{
  const check = spawnSync(process.execPath, ["scripts/check-ui-only.mjs", uiCandidate], { cwd: repo, encoding: "utf8" });
  assert.equal(check.status, 1);
  assert.equal(check.stdout.trim(), "ui-only: no (public/styles.css)");
}
{
  const served = await readHealth(10_000);
  const session = served.dashboard.session;
  writeDashboardPin(session, refusedCandidate);
  const refused = await readHealth(10_000);
  assert.equal(refused.instanceId, served.instanceId);
  assert.equal(refused.dashboard?.refused, true);
  assert.equal(refused.dashboard?.anchor, fullCandidate);
  assert.equal(refused.dashboard?.error, "The pinned dashboard commit is not a dashboard-only change of the running revision.");
  writeDashboardPin(session, uiCandidate);
  const restored = await readHealth(10_000);
  assert.equal(restored.dashboard?.anchor, uiCandidate);
  assert.equal(restored.dashboard?.refused, undefined);
}
console.log("PASS the gateway refuses an executable-asset commit as a dashboard pin and keeps serving its boot commit until a valid pin");
publishFixture(uiCandidate);
pid = mainPid();
const DASHBOARD_UNSERVABLE = "The new revision cannot serve the admin dashboard: ";
{
  const { status, state } = runUpdate("refused-dashboard-pin");
  assert.equal(state.result, "rolled_back");
  assert.equal(status, 2);
  assert.equal(state.oldRevision, uiCandidate);
  assert.equal(state.targetRevision, refusedCandidate);
  assert.equal(state.dashboardSkipReason, MORE_THAN_DASHBOARDS);
  assert.equal(state.dashboardAnchor, undefined);
  assert.ok(state.candidateError?.startsWith(DASHBOARD_UNSERVABLE),
    "the rollback must be caused by the restarted gateway's unservable admin dashboard, not another check");
  assert.equal(state.runningRevision, uiCandidate);
  assert.equal(git("rev-parse", "HEAD"), uiCandidate);
  assert.equal(existsSync(`${root}/update-backups/${state.id}/gateway.db`), true);
}
before = await health(uiCandidate, before.instanceId);
assert.notEqual(mainPid(), pid);
// The restored revision serves its admin dashboard again, from its own boot commit.
assert.ok(before.adminView?.revision);
assert.equal(before.dashboard?.anchor, uiCandidate);
assert.equal(before.dashboard?.refused, undefined);
console.log("PASS real updater declines the dashboard path for an executable asset, and the full path rolls back the revision that cannot serve its admin dashboard");

git("checkout", "--detach", original);
restart();
await health(original, before.instanceId);
console.log("PASS original candidate restored after isolated updater fixture checks");
