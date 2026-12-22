import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const update = readFileSync(new URL("../scripts/update.sh", import.meta.url), "utf8");
const provision = readFileSync(new URL("../scripts/update-provision.sh", import.meta.url), "utf8");
const install = readFileSync(new URL("../scripts/install.sh", import.meta.url), "utf8");
const installSystemd = readFileSync(new URL("../scripts/install-systemd.sh", import.meta.url), "utf8");
const installRclone = readFileSync(new URL("../scripts/install-rclone.sh", import.meta.url), "utf8");
const runner = readFileSync(new URL("../scripts/update-runner.mjs", import.meta.url), "utf8");

test("update shell is a strict compatibility wrapper around the Node transaction runner", () => {
  assert.match(update, /set -euo pipefail/);
  assert.match(update, /exec node "\$APP_DIR\/scripts\/update-runner\.mjs" "\$@"/);
  assert.doesNotMatch(update, /git pull|npm ci|systemctl/);
});

test("manual update refuses a wrong runtime directory before creating transaction files", (t) => {
  const parent = mkdtempSync(path.join(tmpdir(), "cg-update-wrong-root-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, "wrong-runtime");
  const script = fileURLToPath(new URL("../scripts/update.sh", import.meta.url));
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: { ...process.env, CHANNELGATE_DIR: root },
    timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.ok(result.stderr.includes(root));
  assert.match(result.stderr, /as its OS account with CHANNELGATE_DIR/);
  assert.equal(existsSync(root), false);
});

test("runner retains targeted systemd service support", () => {
  assert.match(runner, /systemctl/);
  assert.match(runner, /MainPID/);
  assert.match(runner, /signal\(pid, policy === "on-failure" \? "SIGUSR2" : "SIGTERM"\)/);
  assert.doesNotMatch(runner, /process\.kill\(pid, "SIGUSR2"\)/);
});

test("runner preflight enforces the real runtime floor and gates candidates on the full check set", () => {
  // The runner's own baseline stays the Node 24 major; the NEW version's floor (its package.json
  // engines.node, 24.22.3 since 0.7.3) is checked against this runner's Node and the service's
  // before anything is installed, so an update never lands on a runtime the daemon then refuses
  // to boot on.
  assert.match(runner, /nodeMajor < 24/);
  assert.match(runner, /Node\.js >=24\.0\.0 is required/);
  assert.doesNotMatch(runner, /nodeMajor < 20/);
  assert.match(runner, /candidateNodeFloor\(\{ repoRoot, revision: targetRevision, log \}\)/);
  assert.match(runner, /git", \["show", `\$\{revision\}:package\.json`\]/);
  assert.match(runner, /the new version requires Node\.js >= \$\{floor\}/);
  // A candidate is only accepted after the same verification set CI runs, not `npm test` alone.
  assert.match(runner, /"run", "check:static"/);
  assert.match(runner, /run\("npm", \["test", "--", `--test-concurrency=\$\{concurrency\}`\]/);
  // Then the real-browser suite, when the host has Playwright and a Chromium.
  assert.match(runner, /run\("npm", \["run", "test:browser", "--"/);
  assert.match(runner, /HOME: testHome/);
});

test("optional provisioning retains Whisper, workspace migration, and gated rclone behavior", () => {
  assert.match(provision, /migrate-workspace\.mjs/);
  assert.match(provision, /driveSyncEnabled/);
  assert.match(provision, /install_rclone/);
});

test("fresh deployments and updates share a checksum-verified host rclone installer", () => {
  assert.match(install, /scripts\/install-rclone\.sh/);
  assert.match(installSystemd, /scripts\/install-rclone\.sh/);
  assert.match(provision, /scripts\/install-rclone\.sh/);
  assert.match(installSystemd, /SERVICE_HOME\/\.local\/bin/);
  assert.match(installRclone, /SHA256SUMS/);
  assert.match(installRclone, /sha256sum -c/);
  assert.match(installRclone, /\.local\/bin/);
});

// A broken provider/login must not prevent installing the version that repairs it.
test("updates use local host checks without calling the daemon engine smoke endpoint", () => {
  assert.doesNotMatch(runner, /internal\/update-smoke|smokeAt/);
  assert.match(runner, /node --version && claude --version && codex --version/);
});

 test("daemon restart signals use its bounded shutdown and systemd restart exit code", () => {
  const server = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  assert.match(server, /for \(const sig of \["SIGINT", "SIGTERM", "SIGUSR2"\]\)/);
  assert.match(server, /requestShutdown\(\{ slack, code: sig === "SIGUSR2" \? restartExitCode\(\) : 0, reason: sig \}\)/);
});
