import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { launchUpdate } from "../scripts/update-launcher.mjs";
import path from "node:path";

import { expectedImageBuild } from "../src/runtimes/container/image.js";
import { readUpdateState, reserveUpdate } from "../src/gateway/update-state.js";
import { tempDir } from "./helpers.js";
import {
  baselineFailure,
  evaluateAudit,
  executeUpdateTransaction,
  noServiceRefusal,
  readinessFailure,
  verifyReadiness,
  DASHBOARD_FAILURE_READS,
  connectedTransports,
  healthTransports,
  requiredDiskBytes,
  runCommand,
  serviceProbes,
  validSystemdPid,
  defaultRestart,
  verifyImageExecutables,
  builtImageSpecVersion,
  containerSettings,
  defaultImageBuild,
  expectedImageSpecVersion,
  expectedAgyVersion,
  installUpdateDependencies,
  applyPendingServiceReload,
  serviceReloadMarkerFile,
  fetchUiAsset,
  defaultPreflight,
  defaultServiceNode,
  execStartBinary,
  candidateChecks,
  probeBrowserLaunch,
} from "../scripts/update-runner.mjs";

test("updates explicitly install dev tools despite production omit configuration", async () => {
  let call;
  await installUpdateDependencies({ repoRoot: "/checkout", run: async (...args) => { call = args; } });
  assert.deepEqual(call, ["npm", ["ci", "--include=dev"], { cwd: "/checkout" }]);
});

test("production-configured npm still installs a local dev dependency needed by update checks", async () => {
  const root = tempDir("cg-update-production-npm-");
  try {
    mkdirSync(path.join(root, "tool"));
    writeFileSync(path.join(root, "tool", "package.json"), JSON.stringify({ name: "update-check-fixture", version: "1.0.0", main: "index.js" }));
    writeFileSync(path.join(root, "tool", "index.js"), 'module.exports = "check-ready";');
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "update-fixture", version: "1.0.0", private: true, devDependencies: { "update-check-fixture": "file:./tool" } }));
    const env = { ...process.env, NODE_ENV: "production", npm_config_omit: "dev", npm_config_cache: path.join(root, "cache"), npm_config_audit: "false", npm_config_fund: "false" };
    await runCommand("npm", ["install", "--package-lock-only", "--ignore-scripts", "--offline"], { cwd: root, env, quiet: true });
    await installUpdateDependencies({ repoRoot: root, run: (command, args, options) => runCommand(command, [...args, "--offline"], { ...options, env, quiet: true }) });
    const check = await runCommand(process.execPath, ["-e", 'if (require("update-check-fixture") !== "check-ready") process.exit(1)'], { cwd: root, env, quiet: true });
    assert.equal(check.code, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("isolated launcher restores the exact inherited environment before starting the runner", async () => {
  const env = { HOME: "/wrong-home", MANAGER_ONLY: "should disappear" };
  const inherited = { HOME: "/operator", CHANNELGATE_DIR: "/runtime", CG_UPDATE_OWNER_TOKEN: "private-token", NODE_ENV: "production" };
  const payload = JSON.stringify(inherited);
  let called = false;
  await launchUpdate({ input: Readable.from([payload.slice(0, 20), payload.slice(20)]), env, run: async () => {
    called = true;
    assert.deepEqual(env, inherited);
  } });
  assert.equal(called, true);
  await assert.rejects(launchUpdate({ input: Readable.from(['{"CG_UPDATE_OWNER_TOKEN":false}']), env, run: () => assert.fail() }), /invalid/);
});

test("failed service reload preserves its marker for retry", async () => {
  const root = tempDir("cg-update-reload-fail-");
  try {
    const marker = serviceReloadMarkerFile(root);
    writeFileSync(marker, JSON.stringify({ files: ["channelgate.service"] }));
    await assert.rejects(applyPendingServiceReload({ root, service: { kind: "systemd", scope: "user" }, log() {}, run: async (command, args, options) => {
      assert.equal(command, "systemctl");
      assert.deepEqual(args, ["--user", "daemon-reload"]);
      assert.notEqual(options.allowFailure, true);
      throw new Error("reload denied");
    } }), /reload denied/);
    assert.equal(existsSync(marker), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("update command failures are plain-language while the raw status stays structured", async () => {
  await assert.rejects(
    runCommand(process.execPath, ["-e", "process.exit(1)"], { quiet: true, timeoutMs: 1_000 }),
    (error) => {
      assert.match(error.message, /failed because it reported a general error/i);
      assert.equal(error.exitCode, 1);
      assert.doesNotMatch(error.message, /exit code|exited 1|code 1/i);
      return true;
    },
  );
});

function tempRoot() {
  return tempDir("cg-update-runner-");
}

function reserve(root) {
  return reserveUpdate({
    root,
    source: "test",
    makeId: (() => {
      const ids = ["tx-test", "owner-test"];
      return () => ids.shift();
    })(),
    pidAlive: () => false,
  });
}

test("disk requirement includes temporary optional Whisper space", () => {
  const basic = requiredDiskBytes({ whisperEnabled: false, modelExists: false });
  const whisper = requiredDiskBytes({ whisperEnabled: true, modelExists: false });
  const existing = requiredDiskBytes({ whisperEnabled: true, modelExists: true });
  assert.equal(basic, 1024 ** 3);
  assert.equal(whisper, 3 * 1024 ** 3); // Linux only: the release asset needs no build staging
  assert.equal(existing, basic);
});

test("high or critical npm advisories fail while moderate advisories are reported", () => {
  assert.deepEqual(evaluateAudit({ metadata: { vulnerabilities: { moderate: 2, high: 0, critical: 0 } } }), {
    ok: true,
    advisories: { moderate: 2, high: 0, critical: 0 },
  });
  assert.equal(evaluateAudit({ metadata: { vulnerabilities: { moderate: 0, high: 1, critical: 0 } } }).ok, false);
  assert.equal(evaluateAudit({ metadata: { vulnerabilities: { moderate: 0, high: 0, critical: 1 } } }).ok, false);
  assert.throws(() => evaluateAudit({ malformed: true }), /audit output/i);
});

test("readiness requires a replacement instance on the expected revision with every transport connected before", () => {
  const base = {
    ok: true,
    instanceId: "new-instance",
    revision: "target",
    claude: { available: true },
    slack: { connected: true },
    transports: { slack: { label: "Slack", status: "connected", connected: true } },
  };
  const at = { previousInstanceId: "old-instance", expectedRevision: "target" };
  assert.equal(readinessFailure(base, { ...at, requireTransports: ["slack"] }), "");
  assert.match(readinessFailure({ ...base, instanceId: "old-instance" }, at), /instance/i);
  assert.match(readinessFailure({ ...base, revision: "wrong" }, at), /revision/i);
  assert.match(readinessFailure({ ...base, containerRuntime: { cli: { ok: false } } }, at), /Container/i);
  const slackDown = { ...base, slack: { connected: false }, transports: { slack: { label: "Slack", status: "connecting", connected: false } } };
  assert.equal(readinessFailure(slackDown, { ...at, requireTransports: ["slack"] }), "Slack did not reconnect after restart");
  assert.equal(readinessFailure(slackDown, { ...at, requireTransports: [] }), "");
});

// Each chat transport the update found connected must come back; one that was not is not asked for.
for (const [id, label] of [["msteams", "Microsoft Teams"], ["googlechat", "Google Chat"]]) {
  test(`readiness holds a ${label}-only install to its transport reconnecting`, () => {
    const health = (connected) => ({
      ok: true, instanceId: "new", revision: "target",
      slack: { status: "disconnected", connected: false },
      transports: {
        slack: { label: "Slack", status: "disconnected", connected: false },
        [id]: { label, status: connected ? "connected" : "error", connected },
      },
    });
    const before = health(true);
    assert.deepEqual(connectedTransports(before), [id], "preflight records only the connected transport");
    const at = { previousInstanceId: "old", expectedRevision: "target", requireTransports: connectedTransports(before) };
    assert.equal(readinessFailure(health(true), at), "");
    assert.equal(readinessFailure(health(false), at), `${label} did not reconnect after restart`);
    // Not connected before the update: not required after it.
    assert.equal(readinessFailure(health(false), { ...at, requireTransports: connectedTransports(health(false)) }), "");
  });
}

test("readiness names every transport of a mixed install that did not come back", () => {
  const states = { slack: true, msteams: false, googlechat: false };
  const health = {
    ok: true, instanceId: "new", revision: "target",
    transports: {
      slack: { label: "Slack", connected: states.slack },
      msteams: { label: "Microsoft Teams", connected: states.msteams },
      googlechat: { label: "Google Chat", connected: states.googlechat },
    },
  };
  assert.equal(
    readinessFailure(health, { previousInstanceId: "old", requireTransports: ["slack", "msteams", "googlechat"] }),
    "Microsoft Teams, Google Chat did not reconnect after restart",
  );
  // A transport that is required but no longer reported at all counts as not reconnected.
  assert.match(readinessFailure({ ...health, transports: { slack: { connected: true } } }, { previousInstanceId: "old", requireTransports: ["msteams"] }), /msteams did not reconnect/);
});

test("a daemon from before the transports map is held to its Slack state only", () => {
  // Preflight against an older serving daemon: only Slack is known.
  const legacy = { ok: true, instanceId: "old", revision: "old", slack: { status: "connected", connected: true } };
  assert.deepEqual(connectedTransports(legacy), ["slack"]);
  assert.deepEqual(connectedTransports({ ok: true, instanceId: "old", slack: { connected: false } }), []);
  assert.deepEqual(healthTransports({ ok: true }), {});
  // A rollback onto such a daemon: Slack is checked through its legacy field, the rest cannot be.
  const restored = { ok: true, instanceId: "back", revision: "old", slack: { connected: true } };
  assert.equal(readinessFailure(restored, { previousInstanceId: "new", expectedRevision: "old", requireTransports: ["slack", "msteams"] }), "");
  assert.equal(
    readinessFailure({ ...restored, slack: { connected: false } }, { previousInstanceId: "new", expectedRevision: "old", requireTransports: ["slack", "msteams"] }),
    "Slack did not reconnect after restart",
  );
});

// The dashboard surfaces a health answer reports while it serves them.
function servingDashboards(session = "s1") {
  return {
    adminView: { session, revision: "admin-1" },
    uiView: { session, revision: null, api: 1, epoch: 0 },
    activityLayout: { session, revision: "layout-1" },
    callsView: { session, revision: "calls-1" },
  };
}

test("readiness holds a restarted gateway to the dashboards it served before the update", () => {
  const at = { previousInstanceId: "old", expectedRevision: "new" };
  const ready = { ok: true, instanceId: "new-instance", revision: "new" };
  const before = { ok: true, instanceId: "old", revision: "old", ...servingDashboards("s0") };
  // Served before, served after (a new session and revisions are expected).
  assert.equal(readinessFailure({ ...ready, ...servingDashboards() }, { ...at, baselineHealth: before }), "");
  // Served before, null after: the admin files of the new revision failed verification.
  assert.equal(
    readinessFailure({ ...ready, ...servingDashboards(), adminView: null }, { ...at, baselineHealth: before }),
    "The new revision cannot serve the admin dashboard: its served files failed verification (health reports no adminView)",
  );
  // A refused release names the gateway's own error.
  assert.equal(
    readinessFailure({ ...ready, ...servingDashboards(), uiView: { session: "s1", refused: true, error: "ui/app.js is not a regular file (mode 100755)" } }, { ...at, baselineHealth: before }),
    "The new revision cannot serve the dashboard release pages: ui/app.js is not a regular file (mode 100755)",
  );
  assert.match(readinessFailure({ ...ready, ...servingDashboards(), activityLayout: null }, { ...at, baselineHealth: before }), /cannot serve the Activity dashboard/);
  assert.match(readinessFailure({ ...ready, ...servingDashboards(), callsView: null }, { ...at, baselineHealth: before }), /cannot serve the Activity calls view/);
  // A key the new revision no longer reports (a later release retired or renamed it) is not held
  // against it: only an explicit null or refused answer fails.
  const { callsView: _retired, ...withoutCalls } = servingDashboards();
  assert.equal(readinessFailure({ ...ready, ...withoutCalls }, { ...at, baselineHealth: before }), "");
  // A gateway that never served a surface (null, refused or not reported) is not held to it.
  const never = { ...before, adminView: null, uiView: { session: "s0", refused: true, error: "old" }, activityLayout: undefined, callsView: null };
  assert.equal(readinessFailure({ ...ready, adminView: null, uiView: { session: "s1", refused: true, error: "x" } }, { ...at, baselineHealth: never }), "");
  // Without a baseline (a rollback) the dashboards are not checked, and daemon failures come first.
  assert.equal(readinessFailure({ ...ready, adminView: null }, at), "");
  assert.match(readinessFailure({ ...ready, revision: "wrong", adminView: null }, { ...at, baselineHealth: before }), /revision wrong/);
});

test("a dashboard the restarted gateway keeps failing to serve fails verification early; a rollback is not held to it", async () => {
  const context = { previousInstanceId: "old", requireTransports: [], baselineHealth: { ok: true, instanceId: "old", revision: "old", ...servingDashboards("s0") } };
  const broken = { ok: true, instanceId: "new-instance", revision: "new", ...servingDashboards(), adminView: null };
  let reads = 0;
  await assert.rejects(
    verifyReadiness({ readHealth: async () => { reads += 1; return broken; }, context, expectedRevision: "new", timeoutMs: 60_000, pauseMs: 1 }),
    { message: "The new revision cannot serve the admin dashboard: its served files failed verification (health reports no adminView)" },
  );
  assert.equal(reads, DASHBOARD_FAILURE_READS);
  // A gateway still starting is waited for; the dashboard check applies once it is up.
  const answers = [{ ok: false }, { ...broken, adminView: servingDashboards().adminView }];
  assert.equal((await verifyReadiness({ readHealth: async () => answers.shift(), context, expectedRevision: "new", pauseMs: 1 })).instanceId, "new-instance");
  const restored = { ...broken, revision: "old" };
  assert.equal(await verifyReadiness({ readHealth: async () => restored, context, expectedRevision: "old", rollback: true, pauseMs: 1 }), restored);
});

// A full update whose restarted gateway answers `after`, verified by the real readiness wait.
async function updateAgainstHealth(before, after) {
  const root = tempRoot();
  const calls = [];
  try {
    const reserved = reserve(root);
    const old = { ok: true, instanceId: "instance-old", revision: "old", ...before };
    const state = await executeUpdateTransaction({
      root,
      owner: reserved.owner,
      ops: {
        preflight: async () => ({
          oldRevision: "old", targetRevision: "new", previousInstanceId: "instance-old",
          requireTransports: [], baselineHealth: old, service: { kind: "systemd" },
        }),
        snapshot: async () => {},
        checkout: async () => {},
        install: async ({ rollback }) => calls.push(rollback ? "install-old" : "install-new"),
        audit: async () => ({ moderate: 0, high: 0, critical: 0 }),
        test: async () => {},
        provision: async () => {},
        restart: async ({ rollback }) => calls.push(rollback ? "restart-old" : "restart-new"),
        verify: ({ context, expectedRevision, rollback }) => verifyReadiness({
          readHealth: async () => (rollback ? { ...old, instanceId: "instance-back" } : { ok: true, instanceId: "instance-new", revision: "new", ...after }),
          context, expectedRevision, rollback, timeoutMs: 60_000, pauseMs: 1,
        }),
        restore: async () => calls.push("restore"),
      },
    });
    return { state, calls };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("one transient dashboard failure right after the restart does not roll a good update back", async () => {
  const context = { previousInstanceId: "old", requireTransports: [], baselineHealth: { ok: true, instanceId: "old", revision: "old", ...servingDashboards("s0") } };
  const served = { ok: true, instanceId: "new-instance", revision: "new", ...servingDashboards() };
  const answers = [{ ...served, adminView: null }, { ...served, uiView: { session: "s1", refused: true, error: "busy" } }, served];
  assert.equal(await verifyReadiness({ readHealth: async () => answers.shift(), context, expectedRevision: "new", timeoutMs: 60_000, pauseMs: 1 }), served);
  // A failure interrupted by a not-ready read starts counting again.
  const broken = { ...served, adminView: null };
  const mixed = [broken, broken, { ok: false }, broken, broken, served];
  assert.equal(await verifyReadiness({ readHealth: async () => mixed.shift(), context, expectedRevision: "new", timeoutMs: 60_000, pauseMs: 1 }), served);
});

test("a full update whose new revision no longer reports a dashboard key is updated", async () => {
  const { callsView: _retired, ...withoutCalls } = servingDashboards();
  const { state } = await updateAgainstHealth(servingDashboards("s0"), withoutCalls);
  assert.equal(state.result, "updated");
  assert.equal(state.runningRevision, "new");
});

test("a full update onto a revision that cannot serve the admin dashboard rolls back and names why", async () => {
  const { state, calls } = await updateAgainstHealth(servingDashboards("s0"), { ...servingDashboards(), adminView: null });
  assert.equal(state.result, "rolled_back");
  assert.equal(state.runningRevision, "old");
  assert.equal(state.candidateError, "The new revision cannot serve the admin dashboard: its served files failed verification (health reports no adminView)");
  assert.deepEqual(calls, ["install-new", "restart-new", "restore", "install-old", "restart-old"]);
});

test("a gateway that never served a dashboard is not rolled back for not serving it after the update", async () => {
  const { state } = await updateAgainstHealth({ ...servingDashboards("s0"), adminView: null }, { ...servingDashboards(), adminView: null });
  assert.equal(state.result, "updated");
  assert.equal(state.runningRevision, "new");
});

test("a full update whose restarted gateway serves every dashboard it served before is updated", async () => {
  const { state } = await updateAgainstHealth(servingDashboards("s0"), servingDashboards());
  assert.equal(state.result, "updated");
  assert.equal(state.runningRevision, "new");
  assert.match(state.reason, /dashboard checks/);
});

test("preflight health must be the healthy daemon actually serving the checkout revision", () => {
  const base = {
    ok: true,
    instanceId: "current-instance",
    revision: "old",
    claude: { available: true },
  };
  assert.equal(baselineFailure(base, { expectedRevision: "old" }), "");
  assert.match(baselineFailure({ ...base, ok: false }, { expectedRevision: "old" }), /health/i);
  assert.match(baselineFailure({ ...base, instanceId: "" }, { expectedRevision: "old" }), /instance/i);
  assert.match(baselineFailure({ ...base, revision: "other" }, { expectedRevision: "old" }), /revision/i);
  assert.match(baselineFailure({ ...base, containerRuntime: { cli: { ok: false } } }, { expectedRevision: "old" }), /Container/i);
});

test("systemd restart accepts only a safe positive MainPID", () => {
  assert.equal(validSystemdPid("123"), 123);
  assert.equal(validSystemdPid("1"), 0);
  assert.equal(validSystemdPid("0"), 0);
  assert.equal(validSystemdPid("12x"), 0);
  assert.equal(validSystemdPid(""), 0);
});

test("candidate success follows the transaction phases and releases the lock", async () => {
  const root = tempRoot();
  const calls = [];
  try {
    const reserved = reserve(root);
    const state = await executeUpdateTransaction({
      root,
      owner: reserved.owner,
      ops: {
        claim: async () => calls.push("claim"),
        preflight: async () => {
          calls.push("preflight");
          return {
            oldRevision: "old",
            targetRevision: "new",
            previousInstanceId: "instance-old",
            requireTransports: ["slack"],
            service: { kind: "systemd", scope: "system", unit: "channelgate.service" },
            needBytes: 4 * 1024 ** 3,
            availableBytes: 16 * 1024 ** 3,
            optionalDownloadBytes: 1_621_356_544,
          };
        },
        snapshot: async () => calls.push("snapshot"),
        checkout: async () => calls.push("checkout"),
        install: async ({ rollback }) => calls.push(rollback ? "install-old" : "install-new"),
        audit: async () => {
          calls.push("audit");
          return { moderate: 1, high: 0, critical: 0 };
        },
        test: async () => calls.push("test"),
        provision: async () => calls.push("provision"),
        restart: async () => calls.push("restart"),
        verify: async ({ expectedRevision }) => {
          calls.push(`verify-${expectedRevision}`);
          return { instanceId: "instance-new", revision: expectedRevision };
        },
        restore: async () => calls.push("restore"),
      },
    });

    assert.equal(state.result, "updated");
    assert.equal(state.runningRevision, "new");
    assert.equal(state.changed, true);
    assert.equal(state.requiredDiskBytes, 4 * 1024 ** 3);
    assert.equal(state.availableDiskBytes, 16 * 1024 ** 3);
    assert.equal(state.optionalDownloadBytes, 1_621_356_544);
    assert.deepEqual(calls, [
      "claim",
      "preflight",
      "snapshot",
      "checkout",
      "install-new",
      "audit",
      "test",
      "provision",
      "restart",
      "verify-new",
    ]);
    assert.equal(readUpdateState({ root }).result, "updated");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("candidate failure after checkout restores dependencies, restarts, verifies old revision, and reports rollback", async () => {
  const root = tempRoot();
  const calls = [];
  try {
    const reserved = reserve(root);
    const state = await executeUpdateTransaction({
      root,
      owner: reserved.owner,
      ops: {
        claim: async () => calls.push("claim"),
        preflight: async () => ({
          oldRevision: "old",
          targetRevision: "new",
          previousInstanceId: "instance-old",
          requireTransports: ["slack"],
          service: { kind: "systemd" },
        }),
        snapshot: async () => calls.push("snapshot"),
        checkout: async () => calls.push("checkout"),
        install: async ({ rollback }) => calls.push(rollback ? "install-old" : "install-new"),
        audit: async () => ({ moderate: 0, high: 0, critical: 0 }),
        test: async () => calls.push("test"),
        provision: async () => {
          calls.push("provision");
          throw new Error("candidate provisioning exploded\nsecret detail");
        },
        restart: async () => calls.push("restart"),
        verify: async ({ expectedRevision }) => {
          calls.push(`verify-${expectedRevision}`);
          return { instanceId: `instance-${expectedRevision}`, revision: expectedRevision };
        },
        restore: async () => calls.push("restore"),
      },
    });

    assert.equal(state.result, "rolled_back");
    assert.equal(state.runningRevision, "old");
    assert.equal(state.candidateError, "candidate provisioning exploded");
    assert.deepEqual(calls, [
      "claim",
      "snapshot",
      "checkout",
      "install-new",
      "test",
      "provision",
      "restore",
      "install-old",
      "restart",
      "verify-old",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a full update whose candidate changes the admin dashboard and then fails its tests never serves it", async () => {
  // The daemon serves its boot commit's verified objects (src/web/dashboard-release.ts), so the
  // full path's early checkout of an untested candidate reaches no browser.
  const { execFileSync } = await import("node:child_process");
  const { readDashboardView, recentAdminSources, useDashboardSource } = await import("../src/web/dashboard-release.ts");
  const { createAdminAssets } = await import("../src/web/admin-assets.ts");
  const root = tempRoot();
  const repo = tempDir("cg-update-runner-ui-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  mkdirSync(path.join(repo, "public/activity"), { recursive: true });
  writeFileSync(path.join(repo, "public/index.html"), '<!--ASSET_IMPORTMAP--><script type="module" src="/app.js?v={{ASSET_V}}"></script>');
  writeFileSync(path.join(repo, "public/app.js"), "// boot release");
  git("add", "-A"); git("commit", "-qm", "boot");
  const boot = git("rev-parse", "HEAD");
  writeFileSync(path.join(repo, "public/app.js"), "// untested candidate");
  writeFileSync(path.join(repo, "server.js"), "// backend change");
  git("add", "-A"); git("commit", "-qm", "candidate");
  const candidate = git("rev-parse", "HEAD");
  git("reset", "-q", "--hard", boot);
  const restoreSource = useDashboardSource({ repo, boot });
  // What the old daemon's /api/health reports as adminView.revision, and the bytes it serves.
  const admin = createAdminAssets(() => readDashboardView((view) => view.admin(), root, "boot"), () => recentAdminSources(root));
  const bootRevision = admin.current().version;
  const seen = [];
  const observe = (step) => seen.push({ step, revision: admin.current().version, app: admin.asset("app.js") });
  try {
    const reserved = reserve(root);
    const state = await executeUpdateTransaction({
      root,
      owner: reserved.owner,
      ops: {
        claim: async () => {},
        preflight: async () => ({ oldRevision: boot, targetRevision: candidate, previousInstanceId: "instance-old", requireTransports: [], service: { kind: "systemd" } }),
        snapshot: async () => observe("snapshot"),
        checkout: async () => { git("merge", "-q", "--ff-only", candidate); observe("checkout"); },
        install: async ({ rollback }) => observe(rollback ? "install-old" : "install-new"),
        audit: async () => { observe("audit"); return { moderate: 0, high: 0, critical: 0 }; },
        test: async () => { observe("test"); throw new Error("npm test failed"); },
        provision: async () => observe("provision"),
        restart: async () => observe("restart"),
        verify: async ({ expectedRevision }) => { observe("verify"); return { instanceId: "instance-new", revision: expectedRevision }; },
        restore: async () => { git("reset", "-q", "--hard", boot); observe("restore"); },
      },
    });
    assert.equal(state.result, "rolled_back");
    assert.deepEqual(seen.map((entry) => entry.step), ["snapshot", "checkout", "install-new", "audit", "test", "restore", "install-old", "restart", "verify"]);
    for (const entry of seen) {
      assert.equal(entry.revision, bootRevision, entry.step);
      assert.equal(entry.app, "// boot release", entry.step);
    }
  } finally {
    restoreSource();
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a full update whose candidate changes the dashboard release and then fails its tests never serves it", async () => {
  const { execFileSync } = await import("node:child_process");
  const { useDashboardSource } = await import("../src/web/dashboard-release.ts");
  const { anchoredUiSource, createUiAssets } = await import("../src/web/ui-assets.ts");
  const { uiReleaseFiles, fixtureModules } = await import("./ui-release-fixture.ts");
  const root = tempRoot();
  const repo = tempDir("cg-update-runner-ui-release-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const release = (files) => {
    for (const [name, bytes] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repo, "public/ui", name)), { recursive: true });
      writeFileSync(path.join(repo, "public/ui", name), bytes);
    }
  };
  git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  release(uiReleaseFiles());
  git("add", "-A"); git("commit", "-qm", "boot");
  const boot = git("rev-parse", "HEAD");
  release(uiReleaseFiles({ files: { ...fixtureModules, "activity/x.css": ".x{color:red}" } }));
  writeFileSync(path.join(repo, "server.js"), "// backend change");
  git("add", "-A"); git("commit", "-qm", "candidate");
  const candidate = git("rev-parse", "HEAD");
  git("reset", "-q", "--hard", boot);
  const restoreSource = useDashboardSource({ repo, boot });
  const ui = createUiAssets({ anchorSource: anchoredUiSource(root, "boot") });
  const bootRevision = ui.current().revision;
  const seen = [];
  const observe = (step) => seen.push({ step, revision: ui.current().revision });
  try {
    const reserved = reserve(root);
    const state = await executeUpdateTransaction({ root, owner: reserved.owner, ops: {
      ...repairOps({ oldRevision: boot, targetRevision: candidate, previousInstanceId: "instance-old", requireTransports: [], service: { kind: "systemd" } }),
      claim: async () => {},
      checkout: async () => { git("merge", "-q", "--ff-only", candidate); observe("checkout"); },
      test: async () => { observe("test"); throw new Error("npm test failed"); },
      restore: async () => { git("reset", "-q", "--hard", boot); observe("restore"); },
    } });
    assert.equal(state.result, "rolled_back");
    assert.deepEqual(seen.map((entry) => entry.step), ["checkout", "test", "restore"]);
    for (const entry of seen) assert.equal(entry.revision, bootRevision, entry.step);
  } finally {
    restoreSource();
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a release file is fetched back over loopback as bytes, never through a redirect", async () => {
  const { createServer } = await import("node:http");
  const rev = "a".repeat(64);
  const server = createServer((req, res) => {
    if (req.url === `/ui/${rev}/kit/dom.js`) { res.end(Buffer.from([0xef, 0xbb, 0xbf, 0x41])); return; }
    if (req.url === `/ui/${rev}/kit/moved.js`) { res.writeHead(302, { Location: `/ui/${rev}/kit/dom.js` }).end(); return; }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const auth = { port: server.address().port, secret: "unused" };
    assert.deepEqual([...await fetchUiAsset(auth, rev, "kit/dom.js")], [0xef, 0xbb, 0xbf, 0x41]);
    await assert.rejects(fetchUiAsset(auth, rev, "kit/moved.js"), /HTTP 302/);
    await assert.rejects(fetchUiAsset(auth, rev, "kit/none.js"), /HTTP 404/);
    await assert.rejects(fetchUiAsset(auth, rev, "../config/settings.json"), /not a release file/);
    await assert.rejects(fetchUiAsset(auth, "HEAD", "kit/dom.js"), /not a release file/);
  } finally {
    server.close();
  }
});

test("preflight refusal does not mutate Git or attempt rollback", async () => {
  const root = tempRoot();
  const calls = [];
  try {
    const reserved = reserve(root);
    const error = new Error("tracked worktree is dirty");
    error.code = "EUPDATE_REFUSED";
    const state = await executeUpdateTransaction({
      root,
      owner: reserved.owner,
      ops: {
        claim: async () => calls.push("claim"),
        preflight: async () => {
          calls.push("preflight");
          throw error;
        },
        snapshot: async () => calls.push("snapshot"),
        checkout: async () => calls.push("checkout"),
        restore: async () => calls.push("restore"),
      },
    });
    assert.equal(state.result, "refused");
    assert.equal(state.reason, "tracked worktree is dirty");
    assert.deepEqual(calls, ["claim", "preflight"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollback failure reports both candidate and rollback errors", async () => {
  const root = tempRoot();
  try {
    const reserved = reserve(root);
    const state = await executeUpdateTransaction({
      root,
      owner: reserved.owner,
      ops: {
        claim: async () => {},
        preflight: async () => ({
          oldRevision: "old",
          targetRevision: "new",
          previousInstanceId: "instance-old",
          requireTransports: [],
          service: { kind: "systemd", scope: "user", unit: "channelgate.service" },
        }),
        snapshot: async () => {},
        checkout: async () => {},
        install: async ({ rollback }) => {
          if (!rollback) throw new Error("candidate install failed");
        },
        audit: async () => ({ moderate: 0, high: 0, critical: 0 }),
        test: async () => {},
        provision: async () => {},
        restart: async () => {},
        verify: async () => ({}),
        restore: async () => {
          throw new Error("git restore failed");
        },
      },
    });
    assert.equal(state.result, "failed");
    assert.equal(state.candidateError, "candidate install failed");
    assert.equal(state.rollbackError, "git restore failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("service detection probes systemd only, both scopes, system first", () => {
  // Linux only: systemd is the one service manager, so the probe list has no platform-derived
  // variant left and the refusal never names a manager that cannot exist here. The system scope
  // goes first because the documented install is the hardened system unit.
  assert.deepEqual(serviceProbes(), [
    { kind: "systemd", scope: "system", args: [] },
    { kind: "systemd", scope: "user", args: ["--user"] },
  ]);
  assert.deepEqual(serviceProbes("darwin"), serviceProbes()); // whatever the caller passes
  assert.match(noServiceRefusal("linux"), /^no active systemd gateway service was detected on linux$/);
  assert.doesNotMatch(noServiceRefusal("linux"), /launchd/);
});

test("Linux systemd detection covers the user scope, not just the system unit", () => {
  // The documented install is a hardened system unit, but plenty of single-user boxes run
  // ~/.config/systemd/user/channelgate.service, which system-scope `is-active` reports as
  // inactive (exit 4). Those boxes were told no gateway service existed at all.
  const probes = serviceProbes();
  assert.deepEqual(probes.map((p) => p.scope), ["system", "user"]);
  assert.deepEqual(probes.map((p) => p.args), [[], ["--user"]]);
});

// ── The channel image is rebuilt as part of the update ────────────────────────────────────────
// A container channel runs the IMAGE, not the checkout. Before this, an update that pulled a new
// `containers/` or bumped the image spec left every container channel on the old toolchain until
// an operator happened to read the boot warning and run `npm run build:image` by hand.

function containerRoot({ image = "channelgate/runtime:latest" } = {}) {
  const root = tempDir("cg-update-image-");
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "settings.json"), JSON.stringify({ containerImage: image, containerCli: "podman" }));
  return root;
}

// A repoRoot whose containers/versions.json declares `spec`.
function candidateCheckout(spec) {
  const repoRoot = tempDir("cg-update-checkout-");
  mkdirSync(path.join(repoRoot, "containers"), { recursive: true });
  writeFileSync(path.join(repoRoot, "containers", "versions.json"), JSON.stringify({ imageSpecVersion: spec }));
  return repoRoot;
}

// A `run` stand-in: answers `git diff` and the image-label inspect, records the build invocation.
function fakeRun({ changed = [], builtVersion = "1.1.1", buildFails = false, desired = expectedImageBuild(candidateCheckout("1.1.1")), builtDigest = desired.digest, builtBundleDigest = desired.bundleDigest, staleAfterBuild = false } = {}) {
  let rebuilt = false;
  const calls = [];
  const run = async (command, args = []) => {
    calls.push([command, ...args].join(" "));
    if (command === "git") return { code: 0, stdout: `${changed.join("\n")}\n`, stderr: "" };
    if (args[0] === "image" && args[1] === "inspect") {
      const format = String(args[3] || "");
      if (format.includes("cg.image.version")) return { code: builtVersion === null && !rebuilt ? 1 : 0, stdout: `sha256:deadbeef|${rebuilt ? desired.version : builtVersion}|${rebuilt && !staleAfterBuild ? desired.digest : builtDigest}|{}|${rebuilt && !staleAfterBuild ? desired.bundleDigest : builtBundleDigest}\n`, stderr: "" };
      return { code: 0, stdout: "sha256:deadbeef\n", stderr: "" };
    }
    if (String(args[0] || "").endsWith("build-image.mjs")) {
      if (buildFails) throw new Error("podman build exploded");
      rebuilt = true;
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls, built: () => calls.some((c) => c.includes("build-image.mjs")) };
}

test("the update rebuilds the channel image when this revision's image spec moved", async () => {
  const root = containerRoot();
  const repoRoot = candidateCheckout("1.2.0");
  const logs = [];
  const fake = fakeRun({ builtVersion: "1.1.1", changed: ["src/gateway/run.js"], desired: expectedImageBuild(repoRoot) });

  const result = await defaultImageBuild({
    root, repoRoot, context: { oldRevision: "old", targetRevision: "new" }, run: fake.run, log: (m) => logs.push(m),
  });

  assert.equal(result.built, true);
  assert.equal(result.imageId, "sha256:deadbeef");
  assert.equal(fake.built(), true, "scripts/build-image.mjs must run");
  // The operator is warned it takes minutes BEFORE it starts, and told the resulting image id.
  assert.match(logs.join("\n"), /takes several minutes/i);
  assert.match(logs.join("\n"), /sha256:deadbeef/);
  // The decision is made from the CANDIDATE checkout's versions.json, never the constant this
  // process imported before `git merge` moved the tree underneath it.
  assert.equal(expectedImageSpecVersion(repoRoot), "1.2.0");
});

test("a change under containers/ rebuilds and an unrelated change does not", async () => {
  const root = containerRoot();
  const repoRoot = candidateCheckout("1.1.1");
  const context = { oldRevision: "old", targetRevision: "new" };

  const unrelated = fakeRun({ changed: ["src/gateway/run.js", "docs/OPERATIONS.md"] });
  const skipped = await defaultImageBuild({ root, repoRoot, context, run: unrelated.run, log: () => {} });
  assert.equal(skipped.needed, false);
  assert.equal(unrelated.built(), false, "an update that cannot have changed the image must not spend minutes rebuilding it");

  const sources = fakeRun({ changed: ["containers/Containerfile"] });
  assert.equal((await defaultImageBuild({ root, repoRoot, context, run: sources.run, log: () => {} })).built, true);
});

test("a staged helper change rebuilds the image automatically, without a spec bump", async () => {
  // src/mcp/egress-connect.js and friends are copied into the image; the candidate's bundle digest
  // no longer matches the built image's cg.image.bundle label, so the updater rebuilds by itself.
  const root = containerRoot();
  const repoRoot = candidateCheckout("1.1.1");
  const desired = expectedImageBuild(repoRoot);
  const logs = [];
  const fake = fakeRun({ changed: ["src/mcp/egress-connect.js"], desired, builtBundleDigest: "helpers-before" });
  const result = await defaultImageBuild({ root, repoRoot, context: { oldRevision: "old", targetRevision: "new" }, run: fake.run, log: (m) => logs.push(m) });
  assert.equal(result.built, true);
  assert.equal(fake.built(), true);
  assert.match(logs.join("\n"), new RegExp(`bundle helpers-before → ${desired.bundleDigest}`));

  // An image built before the label existed has none: it is rebuilt once, then left alone.
  const legacy = fakeRun({ desired, builtBundleDigest: "" });
  assert.equal((await defaultImageBuild({ root, repoRoot, context: { oldRevision: "a", targetRevision: "b" }, run: legacy.run, log: () => {} })).built, true);
  const current = fakeRun({ changed: ["src/gateway/run.js"], desired });
  const currentLogs = [];
  assert.equal((await defaultImageBuild({ root, repoRoot, context: { oldRevision: "a", targetRevision: "b" }, run: current.run, log: (m) => currentLogs.push(m) })).needed, false);
  // The following no-change update builds nothing and says the image is current, naming its bundle.
  assert.equal(current.built(), false);
  assert.match(currentLogs.join("\n"), new RegExp(`Channel image \\S+ is current \\(spec ${desired.version.replaceAll(".", "\\.")}, digest ${desired.digest}, bundle ${desired.bundleDigest}\\) — no rebuild needed\\.`));

  // A builder that exits 0 but leaves the old bundle label is not a rebuild.
  const stale = fakeRun({ desired, builtBundleDigest: "helpers-before", staleAfterBuild: true });
  const failed = await defaultImageBuild({ root, repoRoot, context: { oldRevision: "a", targetRevision: "b" }, run: stale.run, log: () => {} });
  assert.equal(failed.failed, true);
  assert.match(failed.reason, /bundle digest/);
});

test("a failed image build reports the remedy and never blocks the update", async () => {
  const root = containerRoot();
  const repoRoot = candidateCheckout("1.2.0");
  const logs = [];
  const fake = fakeRun({ builtVersion: "1.1.1", buildFails: true });

  const result = await defaultImageBuild({
    root, repoRoot, context: { oldRevision: "old", targetRevision: "new" }, run: fake.run, log: (m) => logs.push(m),
  });

  assert.equal(result.failed, true);
  assert.equal(result.built, false);
  assert.match(logs.join("\n"), /npm run build:image/);
  assert.match(logs.join("\n"), /Continuing with the daemon update/i);
});

test("the image step runs after provisioning and before the restart, and a throwing one still restarts", async () => {
  for (const failing of [false, true]) {
    const root = tempDir("cg-update-image-tx-");
    const calls = [];
    const reserved = reserveUpdate({ root, source: "test", makeId: (() => { const ids = ["tx-img", "owner-img"]; return () => ids.shift(); })(), pidAlive: () => false });
    const state = await executeUpdateTransaction({
      root,
      owner: reserved.owner,
      ops: {
        preflight: async () => ({ oldRevision: "old", targetRevision: "new", previousInstanceId: "instance-old", service: { kind: "systemd" } }),
        snapshot: async () => {},
        checkout: async () => {},
        install: async () => {},
        audit: async () => ({ moderate: 0, high: 0, critical: 0 }),
        test: async () => {},
        provision: async () => calls.push("provision"),
        image: async () => {
          calls.push("image");
          if (failing) throw new Error("podman build exploded");
        },
        restart: async () => calls.push("restart"),
        verify: async ({ expectedRevision }) => {
          calls.push(`verify-${expectedRevision}`);
          return { instanceId: "instance-new", revision: expectedRevision };
        },
        restore: async () => calls.push("restore"),
      },
    });

    assert.deepEqual(calls, ["provision", "image", "restart", "verify-new"], failing ? "a failed build must not stop the restart" : "the build sits between provisioning and the restart");
    assert.equal(state.result, "updated", "a container image build must never roll the daemon back");
    assert.equal(state.runningRevision, "new");
  }
});

test("container settings and the built image label come from the running install, not the checkout", async () => {
  const root = containerRoot({ image: "registry.example/cg:pinned" });
  assert.deepEqual(containerSettings(root), { image: "registry.example/cg:pinned", cli: "podman" });
  // No settings file at all (a first install) is the defaults, not a crash — and every install
  // runs containers, so there is no "off" reading of a missing file.
  assert.deepEqual(containerSettings(tempDir("cg-no-settings-")), { image: "channelgate/runtime:latest", cli: "auto" });

  const labelled = fakeRun({ builtVersion: "1.1.0" });
  assert.equal(await builtImageSpecVersion({ cli: "podman", image: "cg:1", run: labelled.run }), "1.1.0");
  // No image, no label, or no usable CLI all read as "nothing built" — which needsImageBuild()
  // turns into a build rather than a silent skip.
  const absent = fakeRun({ builtVersion: null });
  assert.equal(await builtImageSpecVersion({ cli: "podman", image: "cg:1", run: absent.run }), "");
  assert.equal(await builtImageSpecVersion({ cli: "auto", image: "", run: absent.run }), "");
  // `auto` tries podman before docker, exactly like the daemon's own probe.
  const autoRun = fakeRun({ builtVersion: null });
  await builtImageSpecVersion({ cli: "auto", image: "cg:1", run: autoRun.run });
  assert.deepEqual(autoRun.calls.map((c) => c.split(" ")[0]), ["podman", "docker"]);
});

test("a failed pin rebuild is retried on the next update even with an unchanged checkout", async () => {
  const root = containerRoot();
  const repoRoot = candidateCheckout("1.1.1");
  const desired = expectedImageBuild(repoRoot);
  const context = { oldRevision: "same", targetRevision: "same", smokeEngines: ["claude", "codex"] };
  let verified = false;
  const failed = fakeRun({ desired, builtDigest: "old-pins", buildFails: true });
  assert.equal((await defaultImageBuild({ root, repoRoot, context, run: failed.run, log: () => {} })).failed, true);
  const retry = fakeRun({ desired, builtDigest: "old-pins" });
  const reserved = reserveUpdate({ root, source: "test", pidAlive: () => false });
  const state = await executeUpdateTransaction({ root, owner: reserved.owner, ops: {
    ...repairOps(context),
    preflight: async () => context,
    provision: async () => {},
    image: () => defaultImageBuild({ root, repoRoot, context, run: retry.run, log: () => {} }),
    verify: async ({ expectedRevision }) => { verified = true; return { revision: expectedRevision }; },
    checkout: () => assert.fail("must not change an up-to-date checkout"),
    restart: async () => {},
  } });
  assert.equal(retry.built(), true);
  assert.equal(verified, true);
  assert.match(state.reason, /runtime image checked; restart verified/);
});

test("an up-to-date update still runs provisioning so optional host tools can be repaired", async () => {
  const root = tempDir("cg-update-provision-repair-");
  const calls = [];
  const reserved = reserveUpdate({ root, source: "test", pidAlive: () => false });
  const state = await executeUpdateTransaction({ root, owner: reserved.owner, ops: {
    ...repairOps({ oldRevision: "same", targetRevision: "same" }),
    preflight: async () => ({ oldRevision: "same", targetRevision: "same" }),
    provision: async () => calls.push("provision"),
    image: async () => { calls.push("image"); return { built: false }; },
    checkout: () => assert.fail("must not change an up-to-date checkout"),
    restart: async () => calls.push("restart"),
  } });
  assert.deepEqual(calls, ["provision", "image", "restart"]);
  assert.equal(state.changed, false);
  assert.match(state.reason, /code is current; dependencies/);
});

test("a successful builder exit cannot claim a still-stale image was rebuilt", async () => {
  const root = containerRoot();
  const repoRoot = candidateCheckout("1.1.1");
  const fake = fakeRun({ desired: expectedImageBuild(repoRoot), builtDigest: "old-pins", staleAfterBuild: true });
  const result = await defaultImageBuild({ root, repoRoot, context: { oldRevision: "a", targetRevision: "b" }, run: fake.run, log: () => {} });
  assert.equal(result.failed, true);
  assert.match(result.reason, /does not match/);
});

test("custom image refs require explicit operator replacement and never rebuild the default tag", async () => {
  const root = containerRoot({ image: "registry.example:5000/custom@sha256:abc" });
  const repoRoot = candidateCheckout("1.1.1");
  const fake = fakeRun({ desired: expectedImageBuild(repoRoot), builtDigest: "old-pins" });
  const result = await defaultImageBuild({ root, repoRoot, context: { oldRevision: "a", targetRevision: "b" }, run: fake.run, log: () => {} });
  assert.equal(result.manual, true);
  assert.equal(result.built, false);
  assert.equal(fake.built(), false);
});

test("image digest detects pin and helper changes without a spec bump", () => {
  const repoRoot = candidateCheckout("1.1.1");
  const original = expectedImageBuild(repoRoot);
  writeFileSync(path.join(repoRoot, "containers", "versions.json"), JSON.stringify({ imageSpecVersion: "1.1.1", npm: { "@openai/codex": "1.2.3" } }));
  const pinned = expectedImageBuild(repoRoot);
  assert.equal(original.version, pinned.version);
  assert.notEqual(original.digest, pinned.digest);
  assert.equal(pinned.toolchain["@openai/codex"], "1.2.3");
  writeFileSync(path.join(repoRoot, "containers", "Containerfile"), "FROM node:22\n");
  assert.notEqual(expectedImageBuild(repoRoot).digest, pinned.digest);
  assert.equal(expectedImageBuild(repoRoot).digest, expectedImageBuild(repoRoot).digest);
});

test("same-revision repair preserves a local image check failure as a visible warning", async () => {
  const root = containerRoot();
  const reserved = reserveUpdate({ root, source: "test", pidAlive: () => false });
  const state = await executeUpdateTransaction({ root, owner: reserved.owner, ops: {
    ...repairOps({ oldRevision: "same", targetRevision: "same" }),
    image: async () => { throw new Error("Codex executable failed in rebuilt image"); },
  } });
  assert.match(state.imageWarning, /Codex executable failed/);
  assert.match(state.reason, /needs attention/);
});

test("the update state records why the dashboard-only path was skipped, and only when it was", async () => {
  const skippedRoot = tempRoot();
  const takenRoot = tempRoot();
  try {
    const skipped = await executeUpdateTransaction({ root: skippedRoot, owner: reserve(skippedRoot).owner, ops: {
      ...repairOps({ oldRevision: "same", targetRevision: "same", uiRelease: null, dashboardSkipReason: "The update changes more than the served dashboards." }),
    } });
    assert.equal(skipped.dashboardSkipReason, "The update changes more than the served dashboards.");
    assert.equal(readUpdateState({ root: skippedRoot }).dashboardSkipReason, "The update changes more than the served dashboards.");
    // A taken dashboard path records no skip reason, even one a callback left behind.
    const anchor = "a".repeat(40);
    const uiRelease = { previous: { anchor }, candidate: { anchor: "b".repeat(40) }, session: "s", modules: [] };
    await executeUpdateTransaction({ root: takenRoot, owner: reserve(takenRoot).owner, ops: {
      ...repairOps({ oldRevision: "old", targetRevision: "new", uiRelease, dashboardSkipReason: "stale" }),
      checkoutUi: async () => { throw new Error("merge refused"); },
    } });
    const taken = readUpdateState({ root: takenRoot });
    assert.equal(taken.targetRevision, "new", "the preflight patch was written");
    assert.equal(taken.dashboardSkipReason, undefined);
  } finally {
    rmSync(skippedRoot, { recursive: true, force: true });
    rmSync(takenRoot, { recursive: true, force: true });
  }
});

test("the real preflight turns a refused dashboard release into a full update, never a refusal", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = tempRoot();
  const repo = tempDir("cg-update-runner-refused-ui-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    // A deployment branch one commit behind its upstream (the checkout is its own remote).
    git("init", "-q", "-b", "deployment"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
    writeFileSync(path.join(repo, "package-lock.json"), "{}\n");
    git("add", "-A"); git("commit", "-qm", "boot");
    const boot = git("rev-parse", "HEAD");
    git("checkout", "-q", "-b", "upstream");
    writeFileSync(path.join(repo, "server.js"), "// next\n");
    git("add", "-A"); git("commit", "-qm", "next");
    const next = git("rev-parse", "HEAD");
    git("checkout", "-q", "deployment");
    git("remote", "add", "origin", repo);
    git("config", "branch.deployment.remote", "origin"); git("config", "branch.deployment.merge", "refs/heads/upstream");
    git("fetch", "-q", "origin");
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(path.join(root, "config", "settings.json"), JSON.stringify({ whisperEnabled: false }));
    writeFileSync(path.join(root, "config", "internal-auth.json"), JSON.stringify({ port: 1, secret: "unused" }));
    const uiView = { session: "boot", refused: true, error: "release.json has the wrong hash for kit/dom.js" };
    const baseline = { ok: true, instanceId: "instance", revision: boot, dashboard: { session: "boot", anchor: boot },
      callsView: { session: "boot", revision: "calls" }, uiView };
    const context = await defaultPreflight({ root, repoRoot: repo }, {
      detect: async () => ({ kind: "systemd", scope: "user", unit: "channelgate.service" }),
      health: async () => baseline,
      free: () => 1e15,
      nodeVersion: () => ({ version: "24.22.3", binary: "/opt/node/bin/node" }),
      serviceNode: async () => ({ version: "24.22.3", binary: "/opt/node/bin/node" }),
    });
    assert.equal(context.oldRevision, boot);
    assert.equal(context.targetRevision, next);
    assert.equal(context.uiRelease, null);
    assert.equal(context.dashboardSkipReason, "The gateway refused its dashboard release: release.json has the wrong hash for kit/dom.js");
    // The full path then runs and records why the dashboard path was not taken.
    const state = await executeUpdateTransaction({ root, owner: reserve(root).owner, ops: { ...repairOps(context), claim: async () => {},
      checkout: async () => {}, restore: async () => {} } });
    assert.equal(state.result, "updated");
    assert.match(state.dashboardSkipReason, /refused its dashboard release/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── The new version's Node.js floor ──────────────────────────────────────────────────────────
// The preflight reads the candidate's package.json engines.node and refuses, before anything is
// installed, when this runner's Node or the service's Node is below it. Both probes are injected,
// so these tests never depend on the Node this host runs.

// A deployment branch one commit behind its upstream; the upstream commit writes `candidatePackage`
// as package.json when one is given.
async function nodeFloorFixture(candidatePackage) {
  const { execFileSync } = await import("node:child_process");
  const root = tempRoot();
  const repo = tempDir("cg-update-runner-node-floor-");
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "deployment"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  writeFileSync(path.join(repo, "package-lock.json"), "{}\n");
  git("add", "-A"); git("commit", "-qm", "boot");
  const boot = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "upstream");
  writeFileSync(path.join(repo, "server.js"), "// next\n");
  if (candidatePackage) writeFileSync(path.join(repo, "package.json"), `${JSON.stringify(candidatePackage)}\n`);
  git("add", "-A"); git("commit", "-qm", "next");
  git("checkout", "-q", "deployment");
  git("remote", "add", "origin", repo);
  git("config", "branch.deployment.remote", "origin"); git("config", "branch.deployment.merge", "refs/heads/upstream");
  git("fetch", "-q", "origin");
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "settings.json"), JSON.stringify({ whisperEnabled: false }));
  writeFileSync(path.join(root, "config", "internal-auth.json"), JSON.stringify({ port: 1, secret: "unused" }));
  const deps = {
    detect: async () => ({ kind: "systemd", scope: "user", unit: "channelgate.service" }),
    health: async () => ({ ok: true, instanceId: "instance", revision: boot }),
    free: () => 1e15,
  };
  const gitState = () => ({ head: git("rev-parse", "HEAD"), branch: git("symbolic-ref", "--short", "HEAD"), status: git("status", "--porcelain") });
  const cleanup = () => { rmSync(root, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); };
  return { root, repo, boot, deps, gitState, cleanup };
}

// Runs the preflight with the fixture's deps and collects its Node.js floor log lines.
async function preflightWith(fx, deps) {
  const lines = [];
  try {
    return { result: await defaultPreflight({ root: fx.root, repoRoot: fx.repo }, { ...fx.deps, log: (line) => lines.push(line), ...deps }), output: lines.join("\n") };
  } catch (error) {
    return { error, output: lines.join("\n") };
  }
}

test("the preflight refuses a new version that needs a newer Node.js than the updater runs, before anything changes", async () => {
  const fx = await nodeFloorFixture({ name: "candidate", engines: { node: ">=99.0.0" } });
  try {
    const before = fx.gitState();
    let detected = false;
    const { error } = await preflightWith(fx, {
      detect: async () => { detected = true; return fx.deps.detect(); },
      nodeVersion: () => ({ version: "24.22.3", binary: "/opt/node/bin/node" }),
      serviceNode: async () => assert.fail("the service is not probed once the updater's own Node is refused"),
    });
    assert.equal(error?.code, "EUPDATE_REFUSED");
    assert.equal(error.message, "the new version requires Node.js >= 99.0.0, but this gateway runs Node.js 24.22.3 (/opt/node/bin/node). Install Node.js 99.0.0 or newer, point the service at it, restart the gateway, then run the update again.");
    assert.equal(detected, false, "refused before the service is looked at");
    assert.deepEqual(fx.gitState(), before, "Git untouched: same revision, branch and clean tree");
    assert.equal(fx.gitState().head, fx.boot);
  } finally { fx.cleanup(); }
});

test("a new version without an engines floor is held to the legacy Node.js 24 rule", async () => {
  const fx = await nodeFloorFixture(null);
  try {
    const accepted = await preflightWith(fx, {
      nodeVersion: () => ({ version: "24.0.0", binary: "/opt/node/bin/node" }),
      serviceNode: async () => ({ version: "24.0.0", binary: "/opt/node/bin/node" }),
    });
    assert.equal(accepted.error, undefined);
    assert.equal(accepted.result.oldRevision, fx.boot);
    assert.match(accepted.output, /engines\.node is absent\); checking the legacy >=24\.0\.0/);
    const refused = await preflightWith(fx, {
      nodeVersion: () => ({ version: "23.11.0", binary: "/opt/old/bin/node" }),
      serviceNode: async () => assert.fail("not reached"),
    });
    assert.equal(refused.error?.code, "EUPDATE_REFUSED");
    assert.match(refused.error.message, /^the new version requires Node\.js >= 24\.0\.0, but this gateway runs Node\.js 23\.11\.0 \(\/opt\/old\/bin\/node\)\./);
  } finally { fx.cleanup(); }
});

test("the preflight refuses a new version whose floor the service's own Node.js is below", async () => {
  const fx = await nodeFloorFixture({ name: "candidate", engines: { node: ">=24.22.3" } });
  try {
    const before = fx.gitState();
    let asked;
    const { error } = await preflightWith(fx, {
      nodeVersion: () => ({ version: "24.22.3", binary: "/opt/new/bin/node" }),
      serviceNode: async (service) => { asked = service; return { version: "24.22.2", binary: "/home/op/.local/node/bin/node" }; },
    });
    assert.deepEqual(asked, { kind: "systemd", scope: "user", unit: "channelgate.service" }, "the service detectService found");
    assert.equal(error?.code, "EUPDATE_REFUSED");
    assert.equal(error.message, "the new version requires Node.js >= 24.22.3, but this gateway runs Node.js 24.22.2 (/home/op/.local/node/bin/node). Install Node.js 24.22.3 or newer, point the service at it, restart the gateway, then run the update again.");
    assert.deepEqual(fx.gitState(), before);
  } finally { fx.cleanup(); }
});

// The real preflight's own refusals, run through the transaction as `update.sh` runs it: nothing
// after the preflight (snapshot, checkout, install, restart, restore) is reached and Git is untouched.
async function transactionWithRealPreflight(fx, deps = {}) {
  const calls = [];
  const reserved = reserve(fx.root);
  const record = (name) => async () => { calls.push(name); };
  const state = await executeUpdateTransaction({
    root: fx.root,
    owner: reserved.owner,
    ops: {
      claim: record("claim"),
      preflight: () => defaultPreflight({ root: fx.root, repoRoot: fx.repo }, {
        ...fx.deps, nodeVersion: () => ({ version: "24.22.3", binary: "/opt/node/bin/node" }),
        serviceNode: async () => ({ version: "24.22.3", binary: "/opt/node/bin/node" }), log: () => {}, ...deps,
      }),
      snapshot: record("snapshot"), checkout: record("checkout"), install: record("install"),
      restart: record("restart"), restore: record("restore"),
    },
  });
  return { state, calls };
}

test("the real preflight refuses a dirty tracked tree before any change", async () => {
  const fx = await nodeFloorFixture(null);
  try {
    writeFileSync(path.join(fx.repo, "package-lock.json"), "{\"edited\":true}\n");
    const before = fx.gitState();
    assert.match(before.status, /^M package-lock\.json$/m, "a tracked file is modified (git status, trimmed)");
    const { state, calls } = await transactionWithRealPreflight(fx);
    assert.equal(state.result, "refused");
    assert.equal(state.reason, "tracked worktree is dirty; commit or revert tracked changes before updating");
    assert.deepEqual(calls, ["claim"]);
    assert.deepEqual(fx.gitState(), before, "the edit, the revision and the branch are left as they were");
    assert.equal(fx.gitState().head, fx.boot);
  } finally { fx.cleanup(); }
});

test("the real preflight refuses when the disk has less free space than the update needs", async () => {
  const fx = await nodeFloorFixture(null);
  try {
    const before = fx.gitState();
    const { state, calls } = await transactionWithRealPreflight(fx, { free: () => 512 * 1024 ** 2 });
    assert.equal(state.result, "refused");
    assert.match(state.reason, /^insufficient disk space: need \d+\.\d GiB, have 0\.5 GiB$/);
    assert.deepEqual(calls, ["claim"], "no snapshot or checkout");
    assert.deepEqual(fx.gitState(), before);
    const enough = await preflightWith(fx, { free: () => 1e15, nodeVersion: () => ({ version: "24.22.3", binary: "/opt/node/bin/node" }), serviceNode: async () => ({ version: "24.22.3", binary: "/opt/node/bin/node" }) });
    assert.equal(enough.error, undefined, "the same checkout with room passes");
  } finally { fx.cleanup(); }
});

test("the real preflight stops before any change when npm is not installed, naming it", async () => {
  const fx = await nodeFloorFixture(null);
  const { execFileSync } = await import("node:child_process");
  const bin = tempDir("cg-update-runner-path-");
  const savedPath = process.env.PATH;
  try {
    // A PATH that has git and nothing else the preflight runs.
    const git = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    symlinkSync(git, path.join(bin, "git"));
    process.env.PATH = bin;
    const before = fx.gitState();
    const { state, calls } = await transactionWithRealPreflight(fx);
    process.env.PATH = savedPath;
    assert.notEqual(state.result, "updated");
    assert.equal(state.reason, "the update needs npm, which is not installed or not on this gateway's PATH; nothing was changed. Install npm and run the update again.", "the missing tool is named");
    assert.deepEqual(calls, ["claim"], "nothing after the preflight ran");
    assert.deepEqual(fx.gitState(), before);
  } finally {
    process.env.PATH = savedPath;
    rmSync(bin, { recursive: true, force: true });
    fx.cleanup();
  }
});

// CAP-UPDATE-PREFLIGHT-01: a tool the update needs that is not installed is a refusal; a tool that
// starts and then fails stays a failure.
test("a missing npm or git is recorded as a refusal; an npm that starts and fails stays a failure", async () => {
  const fx = await nodeFloorFixture(null);
  const { execFileSync } = await import("node:child_process");
  const bin = tempDir("cg-update-runner-path-");
  const savedPath = process.env.PATH;
  try {
    const before = fx.gitState();
    process.env.PATH = bin; // nothing at all: git is the first tool asked for
    const noGit = await transactionWithRealPreflight(fx);
    process.env.PATH = savedPath;
    assert.equal(noGit.state.result, "refused");
    assert.equal(noGit.state.phase, "refused");
    assert.equal(noGit.state.reason, "the update needs git, which is not installed or not on this gateway's PATH; nothing was changed. Install git and run the update again.");
    assert.deepEqual(fx.gitState(), before);

    symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), path.join(bin, "git"));
    process.env.PATH = bin;
    const noNpm = await transactionWithRealPreflight(fx);
    process.env.PATH = savedPath;
    assert.equal(noNpm.state.result, "refused");
    assert.equal(noNpm.state.phase, "refused");
    assert.match(noNpm.state.reason, /^the update needs npm, /);
    assert.deepEqual(noNpm.calls, ["claim"]);
    assert.deepEqual(fx.gitState(), before);

    writeFileSync(path.join(bin, "npm"), "#!/bin/sh\necho broken >&2\nexit 3\n", { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
    const broken = await transactionWithRealPreflight(fx);
    process.env.PATH = savedPath;
    assert.equal(broken.state.result, "failed", "a tool that ran and failed is not a missing tool");
    assert.doesNotMatch(broken.state.reason, /not installed/);
    assert.match(broken.state.reason, /npm/);
    assert.deepEqual(fx.gitState(), before);
  } finally {
    process.env.PATH = savedPath;
    rmSync(bin, { recursive: true, force: true });
    fx.cleanup();
  }
});

test("a high advisory at the audit phase rolls the installed candidate back", async () => {
  const root = tempRoot();
  const calls = [];
  try {
    const reserved = reserve(root);
    let phaseAtAudit = "";
    const state = await executeUpdateTransaction({
      root,
      owner: reserved.owner,
      ops: {
        claim: async () => calls.push("claim"),
        preflight: async () => ({ oldRevision: "old", targetRevision: "new", previousInstanceId: "instance-old", requireTransports: ["slack"], service: { kind: "systemd" } }),
        snapshot: async () => calls.push("snapshot"),
        checkout: async () => calls.push("checkout"),
        install: async ({ rollback }) => calls.push(rollback ? "install-old" : "install-new"),
        audit: async () => { calls.push("audit"); phaseAtAudit = readUpdateState({ root }).phase; return { moderate: 3, high: 1, critical: 0 }; },
        test: async () => calls.push("test"),
        provision: async () => calls.push("provision"),
        restart: async ({ rollback }) => calls.push(rollback ? "restart-old" : "restart-new"),
        verify: async ({ expectedRevision }) => { calls.push(`verify-${expectedRevision}`); return { instanceId: `instance-${expectedRevision}`, revision: expectedRevision }; },
        restore: async () => calls.push("restore"),
      },
    });
    assert.equal(phaseAtAudit, "auditing");
    assert.equal(state.result, "rolled_back", "rolled back, not refused: the candidate was already installed");
    assert.equal(state.candidateError, "npm audit blocks candidate: 1 high, 0 critical");
    assert.equal(state.runningRevision, "old");
    assert.deepEqual(calls, ["claim", "snapshot", "checkout", "install-new", "audit", "restore", "install-old", "restart-old", "verify-old"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a service whose ExecStart is not a direct node binary is not probed; the preflight continues and says so", async () => {
  const fx = await nodeFloorFixture({ name: "candidate", engines: { node: ">=24.22.3" } });
  try {
    const calls = [];
    const run = async (command, args) => {
      calls.push([command, ...args].join(" "));
      return { code: 0, stdout: "{ path=/usr/bin/env ; argv[]=/usr/bin/env node src/start.js ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\n", stderr: "" };
    };
    const { result, error, output } = await preflightWith(fx, {
      nodeVersion: () => ({ version: "24.22.3", binary: "/opt/new/bin/node" }),
      serviceNode: (service) => defaultServiceNode(service, { run }),
    });
    assert.equal(error, undefined);
    assert.equal(result.oldRevision, fx.boot);
    assert.deepEqual(calls, ["systemctl --user show channelgate.service -p ExecStart --value"]);
    assert.match(output, /Only the updater's own Node\.js was checked against the new version's floor \(ExecStart of channelgate\.service is not a direct node binary\)/);
  } finally { fx.cleanup(); }
});

test("the service's Node.js is read from its ExecStart binary in the scope the service was found in", async () => {
  assert.equal(execStartBinary("{ path=/home/op/.local/node/bin/node ; argv[]=/home/op/.local/node/bin/node src/start.js ; ignore_errors=no }"), "/home/op/.local/node/bin/node");
  assert.equal(execStartBinary(""), "");
  assert.equal(execStartBinary("garbage"), "");
  const calls = [];
  const answers = {
    systemctl: { code: 0, stdout: "{ path=/usr/local/bin/node ; argv[]=/usr/local/bin/node src/start.js ; ignore_errors=no }\n" },
    "/usr/local/bin/node": { code: 0, stdout: "v24.22.2\n" },
  };
  const run = async (command, args, options) => {
    calls.push({ command, args, timeoutMs: options.timeoutMs, allowFailure: options.allowFailure });
    return { stderr: "", ...answers[command] };
  };
  assert.deepEqual(await defaultServiceNode({ kind: "systemd", scope: "system", unit: "channelgate.service" }, { run }),
    { version: "24.22.2", binary: "/usr/local/bin/node" });
  assert.deepEqual(calls, [
    { command: "systemctl", args: ["show", "channelgate.service", "-p", "ExecStart", "--value"], timeoutMs: 10_000, allowFailure: true },
    { command: "/usr/local/bin/node", args: ["--version"], timeoutMs: 10_000, allowFailure: true },
  ]);
  // A failed probe answers a reason, never a version.
  answers["/usr/local/bin/node"] = { code: 127, stdout: "" };
  assert.match((await defaultServiceNode({ kind: "systemd", scope: "user", unit: "channelgate.service" }, { run })).reason, /--version gave no Node\.js version/);
  assert.deepEqual(calls.at(-2).args.slice(0, 1), ["--user"]);
  answers.systemctl = { code: 1, stdout: "" };
  assert.match((await defaultServiceNode({ kind: "systemd", scope: "user", unit: "channelgate.service" }, { run })).reason, /systemctl show channelgate\.service failed/);
});

function repairOps(context) {
  return { preflight: async () => context, snapshot: async () => "backup", install: async () => {},
    audit: async () => ({ high: 0, critical: 0 }), test: async () => {}, provision: async () => {},
    restart: async () => {}, verify: async ({expectedRevision}) => ({revision: expectedRevision}) };
}

// ── The real-browser suite is part of the candidate's checks ─────────────────────────────────
// A dashboard change is proven in a real Chromium, so an update runs `npm run test:browser` when
// the host has Playwright and a Chromium, and says so plainly when it has not.

// A `run` stand-in for the candidate checks: records each command with the environment it got.
// The browser launch probe is a `node --input-type=module -e <script>` call, recorded by name.
const PROBE_FAILURE = "Chromium at /opt/chromium/chrome does not start: browserType.launch: error while loading shared libraries: libnss3.so";
function checkRun({ browserFails = false, probeFails = false } = {}) {
  const calls = [];
  const run = async (command, args = [], { env = {} } = {}) => {
    const probe = args[0] === "--input-type=module";
    const line = probe ? "browser launch probe" : [command, ...args].join(" ");
    calls.push({ line, home: env.HOME, module: env.CG_BROWSER_MODULE, executable: env.CG_BROWSER_EXECUTABLE, root: env.CHANNELGATE_DIR,
      browsers: env.PLAYWRIGHT_BROWSERS_PATH });
    if (probe && probeFails) return { code: 1, stdout: "", stderr: `${PROBE_FAILURE}\n` };
    if (browserFails && args.includes("test:browser")) throw new Error("Update command npm run test:browser failed: 1 page test failed");
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}
const foundBrowser = async () => ({ module: "/opt/pw/index.mjs", executable: "/opt/chromium/chrome" });
const noBrowser = async () => { throw new Error("No Chromium found: run `npx playwright install chromium` for the installed Playwright or set CG_BROWSER_EXECUTABLE to a Chromium binary."); };

test("the browser step runs after the unit suite, in the same throwaway home, when a browser resolves", async () => {
  const { run, calls } = checkRun();
  let resolvedWith;
  const result = await candidateChecks({
    repoRoot: "/repo",
    env: { HOME: "/home/service", PATH: "/usr/bin", CHANNELGATE_DIR: "/home/service/.channelgate", CG_BROWSER_MODULE: "/stale/index.mjs" },
    run,
    resolveBrowser: async (env) => { resolvedWith = env; return foundBrowser(); },
    log: () => {},
  });
  assert.deepEqual(result, { browserChecks: "passed" });
  assert.deepEqual(calls.map((call) => call.line.replace(/=\d+$/, "=N")), [
    "npm run check:static",
    "npm test -- --test-concurrency=N",
    "browser launch probe",
    "npm run test:browser -- --test-concurrency=N",
  ]);
  // Resolved from the service account's own home, where a downloaded Chromium lives.
  assert.equal(resolvedWith.HOME, "/home/service");
  const home = calls[0].home;
  assert.notEqual(home, "/home/service");
  for (const call of calls) {
    assert.equal(call.home, home, call.line);
    assert.equal(call.root, undefined, call.line);
  }
  // The unit suite never runs the browser files; the probe and the browser step get the resolved
  // paths, and Playwright's own downloads stay where the service account keeps them.
  assert.equal(calls[1].module, undefined);
  for (const call of calls.slice(2)) {
    assert.deepEqual([call.module, call.executable], ["/opt/pw/index.mjs", "/opt/chromium/chrome"], call.line);
    assert.equal(call.browsers, "/home/service/.cache/ms-playwright", call.line);
  }
  assert.equal(existsSync(home), false, "the throwaway home is removed");
});

test("a host without a browser records the browser checks as unavailable, never as passed", async () => {
  const { run, calls } = checkRun();
  const result = await candidateChecks({ repoRoot: "/repo", env: { HOME: "/home/service" }, run, resolveBrowser: noBrowser, log: () => {} });
  assert.equal(result.browserChecks, "unavailable");
  assert.match(result.browserChecksReason, /No Chromium found/);
  assert.equal(calls.some((call) => call.line.includes("test:browser")), false);

  for (const [label, resolveBrowser, expected] of [["unavailable", noBrowser, "unavailable"], ["available", foundBrowser, "passed"]]) {
    const root = tempRoot();
    try {
      const state = await executeUpdateTransaction({ root, owner: reserve(root).owner, ops: {
        ...repairOps({ oldRevision: "old", targetRevision: "new" }),
        checkout: async () => {},
        restore: async () => {},
        test: () => candidateChecks({ repoRoot: "/repo", env: { HOME: "/home/service" }, run: checkRun().run, resolveBrowser, log: () => {} }),
      } });
      assert.equal(state.result, "updated", label);
      assert.equal(state.browserChecks, expected, label);
      assert.equal(readUpdateState({ root }).browserChecks, expected, label);
      if (expected === "unavailable") {
        assert.match(state.browserChecksReason, /No Chromium found/);
        assert.match(state.reason, /Real-browser checks could not run on this host/);
      } else {
        assert.equal(state.browserChecksReason, undefined);
        assert.doesNotMatch(state.reason, /Real-browser/);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("the browser step keeps a set PLAYWRIGHT_BROWSERS_PATH and follows XDG_CACHE_HOME", async () => {
  for (const [env, expected] of [
    [{ HOME: "/home/service", PLAYWRIGHT_BROWSERS_PATH: "/srv/pw" }, "/srv/pw"],
    [{ HOME: "/home/service", XDG_CACHE_HOME: "/var/cache/service" }, "/var/cache/service/ms-playwright"],
  ]) {
    const { run, calls } = checkRun();
    await candidateChecks({ repoRoot: "/repo", env, run, resolveBrowser: foundBrowser, log: () => {} });
    assert.deepEqual(calls.slice(2).map((call) => call.browsers), [expected, expected]);
  }
});

test("a browser that is found but does not start is unavailable on this host, and the update goes ahead", async () => {
  const { run, calls } = checkRun({ probeFails: true });
  const result = await candidateChecks({ repoRoot: "/repo", env: { HOME: "/home/service" }, run, resolveBrowser: foundBrowser, log: () => {} });
  assert.deepEqual(result, { browserChecks: "unavailable", browserChecksReason: PROBE_FAILURE });
  assert.equal(calls.some((call) => call.line.includes("test:browser")), false);

  const root = tempRoot();
  try {
    const state = await executeUpdateTransaction({ root, owner: reserve(root).owner, ops: {
      ...repairOps({ oldRevision: "old", targetRevision: "new" }),
      checkout: async () => {},
      restore: async () => assert.fail("a host whose browser does not start must not roll the candidate back"),
      test: () => candidateChecks({ repoRoot: "/repo", env: { HOME: "/home/service" }, run: checkRun({ probeFails: true }).run, resolveBrowser: foundBrowser, log: () => {} }),
    } });
    assert.equal(state.result, "updated");
    assert.equal(state.browserChecks, "unavailable");
    assert.equal(state.browserChecksReason, PROBE_FAILURE);
    assert.match(state.reason, /Real-browser checks could not run on this host/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The real probe against a stand-in Playwright module: it launches the resolved executable, then
// Playwright's default build, and names the one that did not start.
test("the launch probe starts both builds and names the one that does not start", async () => {
  const dir = tempDir("cg-browser-probe-");
  const fake = (name, body) => {
    const file = path.join(dir, `${name}.mjs`);
    writeFileSync(file, `export const chromium = { async launch(options) { ${body} return { async close() {} }; } };\n`);
    return file;
  };
  const env = { ...process.env, HOME: dir };
  const executable = "/opt/chromium/chrome";
  const starts = fake("starts", `if (options.executablePath !== undefined && options.executablePath !== "${executable}") throw new Error("wrong executable");`);
  await probeBrowserLaunch({ module: starts, executable }, { env, repoRoot: dir });

  const resolvedFails = fake("resolved-fails", "if (options.executablePath) throw new Error(\"browserType.launch: Target page, context or browser has been closed\\nCall log: ...\");");
  await assert.rejects(probeBrowserLaunch({ module: resolvedFails, executable }, { env, repoRoot: dir }),
    (error) => error.message === "Chromium at /opt/chromium/chrome does not start: browserType.launch: Target page, context or browser has been closed");

  const ownFails = fake("own-fails", "if (!options.executablePath) throw new Error(\"browserType.launch: Executable doesn't exist at /x/chrome-headless-shell\");");
  await assert.rejects(probeBrowserLaunch({ module: ownFails, executable }, { env, repoRoot: dir }),
    /^Error: Playwright's own headless Chromium, which some page tests launch, does not start: browserType\.launch: Executable doesn't exist/);
});

test("a failing browser run rolls a full release back", async () => {
  const root = tempRoot();
  const steps = [];
  try {
    const state = await executeUpdateTransaction({ root, owner: reserve(root).owner, ops: {
      ...repairOps({ oldRevision: "old", targetRevision: "new" }),
      checkout: async () => steps.push("checkout"),
      install: async ({ rollback }) => steps.push(rollback ? "install-old" : "install-new"),
      test: () => candidateChecks({ repoRoot: "/repo", env: { HOME: "/home/service" }, run: checkRun({ browserFails: true }).run, resolveBrowser: foundBrowser, log: () => {} }),
      provision: async () => steps.push("provision"),
      restart: async ({ rollback }) => steps.push(rollback ? "restart-old" : "restart-new"),
      restore: async () => steps.push("restore"),
    } });
    assert.equal(state.result, "rolled_back");
    assert.equal(state.runningRevision, "old");
    assert.equal(state.browserChecks, "failed");
    assert.match(state.candidateError, /^Real-browser checks failed: .*test:browser/);
    assert.deepEqual(steps, ["checkout", "install-new", "restore", "install-old", "restart-old"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing browser run rolls a dashboard release back, and a host without one says so", async () => {
  const snapshot = (anchor) => ({ anchor, revisions: { callsView: "calls", adminView: "admin", activityLayout: "layout", uiView: null }, source: { admin: {}, ui: null } });
  const previous = snapshot("a".repeat(40));
  const candidate = snapshot("b".repeat(40));
  const health = (anchor) => ({ ok: true, instanceId: "instance", revision: "boot", dashboard: { session: "s", anchor },
    callsView: { session: "s", revision: "calls" }, adminView: { session: "s", revision: "admin" },
    activityLayout: { session: "s", revision: "layout" }, uiView: { session: "s", revision: null } });
  for (const [label, browserFails, resolveBrowser, result, checks] of [
    ["failing", true, foundBrowser, "rolled_back", "failed"],
    ["unavailable", false, noBrowser, "updated", "unavailable"],
  ]) {
    const root = tempRoot();
    const steps = [];
    let served = previous.anchor;
    try {
      const context = { oldRevision: "old", targetRevision: "new", branch: "deployment", baselineHealth: health(previous.anchor),
        uiRelease: { previous, candidate, session: "s", modules: [], changes: {} } };
      const state = await executeUpdateTransaction({ root, owner: reserve(root).owner, ops: {
        ...repairOps(context),
        snapshot: () => assert.fail("the dashboard path takes no snapshot"),
        restart: () => assert.fail("the dashboard path never restarts the gateway"),
        checkoutUi: async () => steps.push("checkout"),
        typecheck: async () => steps.push("typecheck"),
        test: async () => { steps.push("test"); return candidateChecks({ repoRoot: "/repo", env: { HOME: "/home/service" }, run: checkRun({ browserFails }).run, resolveBrowser, log: () => {} }); },
        restoreUi: async () => steps.push("restore"),
        publishUiAt: async (_args, revision, publish) => { served = revision === "new" ? candidate.anchor : previous.anchor; await publish(); },
        health: async () => health(served),
      } });
      assert.equal(state.result, result, label);
      assert.equal(state.browserChecks, checks, label);
      assert.equal(state.runningRevision, "boot", label);
      if (browserFails) {
        assert.match(state.candidateError, /Real-browser checks failed/);
        assert.deepEqual(steps, ["checkout", "typecheck", "test", "restore"]);
        assert.equal(served, previous.anchor);
      } else {
        assert.match(state.reason, /Dashboard assets updated.*Real-browser checks could not run on this host/);
        assert.deepEqual(steps, ["checkout", "typecheck", "test"]);
        assert.equal(served, candidate.anchor);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("same-revision updates repair exact dependencies and use rollback on install failure", async () => {
  const root = tempRoot();
  const reserved = reserve(root);
  const calls = [];
  const state = await executeUpdateTransaction({root, owner: reserved.owner, ops: {
    ...repairOps({oldRevision:"same",targetRevision:"same"}),
    snapshot: async () => calls.push("snapshot"),
    checkout: () => assert.fail("same revision must not checkout"),
    install: async ({rollback}) => { calls.push(rollback ? "restore-deps" : "install"); if(!rollback)throw new Error("damaged install"); },
    restore: async () => calls.push("restore-code"),
    restart: async () => calls.push("restart"),
    verify: async () => {calls.push("verify");return {revision:"same"};},
  }});
  assert.equal(state.result,"rolled_back");
  assert.deepEqual(calls,["snapshot","install","restore-code","restore-deps","restart","verify"]);
});

test("restart drains the exact service process in its detected scope", async () => {
  const root = tempRoot();
  const calls = [];
  await defaultRestart({root,service:{kind:"systemd",scope:"user",unit:"fixture.service"},
    run:async (command,args)=>{calls.push([command,args]);return {stdout:args.includes("MainPID") ? "123" : "always"};},
    signal:(pid,sig)=>calls.push([pid,sig]),
  });
  assert.deepEqual(calls.at(-1),[123,"SIGTERM"]);
  assert.equal(calls[0][1][0],"--user");
});

test("unsafe service restart policies do not signal the daemon", async () => {
  await assert.rejects(defaultRestart({root:tempRoot(),service:{kind:"systemd",unit:"fixture.service"},
    run:async (_command,args)=>({stdout:args.includes("MainPID")?"123":"no"}),
    signal:()=>assert.fail("must not stop a service that will remain stopped"),
  }),/must support restart exits/);
});

test("image executable validation has no host mounts, network or provider login", async () => {
  let invocation;
  const agy = expectedAgyVersion(path.resolve(import.meta.dirname, ".."));
  await verifyImageExecutables({cli:"podman",image:"fixture:image",run:async(...args)=>{invocation=args;return {code:0,stdout:`v24.22.3\n2.1.337 (Claude Code)\ncodex-cli 0.174.0\n${agy}\n`,stderr:""};}});
  const [command,args]=invocation;
  assert.equal(command,"podman");
  assert.ok(args.includes("none"));
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("--rm"));
  assert.doesNotMatch(args.join(" "),/login|auth.json|--volume|--env/);
});

test("image executable validation runs the image's pinned Antigravity CLI by its absolute path", async () => {
  const repoRoot = tempDir("cg-update-agy-pin-");
  mkdirSync(path.join(repoRoot, "containers"), { recursive: true });
  writeFileSync(path.join(repoRoot, "containers", "versions.json"), JSON.stringify({ imageSpecVersion: "1.7.0", binaries: { agy: { version: "1.5.25" } } }));
  assert.equal(expectedAgyVersion(repoRoot), "1.5.25");
  let script = "";
  const answering = (last) => async (_command, args) => { script = args.at(-1); return { code: 0, stdout: `v24.22.3\n2.1.337 (Claude Code)\ncodex-cli 0.174.0\n${last}\n`, stderr: "" }; };
  await verifyImageExecutables({ cli: "podman", image: "fixture:image", repoRoot, run: answering("1.5.25") });
  assert.match(script, /node --version && claude --version && codex --version && \/opt\/channelgate\/bin\/agy --version$/);
  // A self-updated or wrongly built image reports another version: the smoke fails it.
  await assert.rejects(verifyImageExecutables({ cli: "podman", image: "fixture:image", repoRoot, run: answering("1.5.26") }), /reports "1\.5\.26", not the pinned 1\.5\.25/);
  // A candidate that pins no agy (an older checkout) keeps the three-engine check only.
  const older = candidateCheckout("1.6.4");
  assert.equal(expectedAgyVersion(older), "");
  await verifyImageExecutables({ cli: "podman", image: "fixture:image", repoRoot: older, run: answering("") });
  assert.doesNotMatch(script, /agy/);
});

 test("standard on-failure installations receive a restart signal", async () => {
  let received;
  await defaultRestart({root:tempRoot(),service:{kind:"systemd",scope:"user",unit:"fixture.service"},
    run:async (_command,args)=>({stdout:args.includes("MainPID")?"123":"on-failure"}),
    signal:(pid,sig)=>{received=[pid,sig];},
  });
  assert.deepEqual(received,[123,"SIGUSR2"]);
});
