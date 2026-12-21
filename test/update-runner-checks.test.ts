// The updater's two check levels (scripts/update-runner.mjs): the quick level (static checks and a
// boot smoke) runs only for a candidate whose exact commit passed CI on GitHub, every doubt runs
// the full suites, the operator can force either level, and a failing quick check rolls back like
// a failing suite. The boot smoke is exercised against a small fake candidate entry point, so the
// test boots a real child process in a real throwaway folder without the gateway's own boot.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();

// Both modules are plain JavaScript whose inferred parameter types are narrower than the fakes.
const { readUpdateState, reserveUpdate } = await import("../src/gateway/update-state.js") as unknown as Record<string, any>;
const runner = await import("../scripts/update-runner.mjs") as unknown as Record<string, any>;
const {
  REQUIRED_CI_JOBS, bootSmoke, bootSmokeEnv, candidateCiProof, checkLevelFlags, chooseCheckLevel,
  evaluateCiProof, executeUpdateTransaction, freeLoopbackPort, githubRepository, quickCandidateChecks,
} = runner;

const SHA = "0123456789abcdef0123456789abcdef01234567";
const REMOTE = "https://github.com/example-org/example-repo.git";

type Run = { name: string; status: string; conclusion: string | null };
const ok = (name: string): Run => ({ name, status: "completed", conclusion: "success" });
const passingRuns = (): Run[] => [
  ok("test (ubuntu-latest, 24)"), ok("test (ubuntu-latest, 24.0.0)"), ok("browser"), ok("hygiene"), ok("build"),
  { name: "dco", status: "completed", conclusion: "skipped" },
];
const runsBody = (runs: Run[], total = runs.length) => ({ total_count: total, check_runs: runs });
const noStatuses = { state: "pending", total_count: 0, statuses: [] };

type Answer = { status?: number; body?: unknown; throws?: Error; notJson?: boolean };
function fakeGitHub(answers: { runs: Answer; status: Answer }) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const answer = url.includes("/check-runs") ? answers.runs : answers.status;
    if (answer.throws) throw answer.throws;
    const status = answer.status ?? 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => {
        if (answer.notJson) throw new SyntaxError("Unexpected token <");
        return answer.body;
      },
    };
  };
  return { requests, fetchImpl };
}

test("the GitHub repository is read from https, ssh and scp-like remotes only", () => {
  for (const url of [REMOTE, "https://github.com/example-org/example-repo", "git@github.com:example-org/example-repo.git", "ssh://git@github.com/example-org/example-repo.git", "https://token@github.com/example-org/example-repo.git"]) {
    assert.deepEqual(githubRepository(url), { owner: "example-org", repo: "example-repo" }, url);
  }
  for (const url of ["", "https://gitlab.com/example-org/example-repo.git", "https://github.com.evil.test/a/b", "/srv/git/repo.git", "https://github.com/a/b/c", "http://github.com/a/b"]) {
    assert.equal(githubRepository(url), null, url);
  }
});

test("a commit whose CI passed is proven, asked without any credential and with bounded requests", async () => {
  const { requests, fetchImpl } = fakeGitHub({ runs: { body: runsBody(passingRuns()) }, status: { body: noStatuses } });
  const proof = await candidateCiProof({ remoteUrl: "https://ghp_secret@github.com/example-org/example-repo.git", revision: SHA, fetchImpl });
  assert.equal(proof.proven, true, proof.reason);
  assert.match(proof.reason, /CI passed for 0123456789ab \(6 check runs\) on github\.com\/example-org\/example-repo/);
  assert.deepEqual(requests.map((r) => r.url).sort(), [
    `https://api.github.com/repos/example-org/example-repo/commits/${SHA}/check-runs?filter=latest&per_page=100`,
    `https://api.github.com/repos/example-org/example-repo/commits/${SHA}/status`,
  ]);
  for (const { init } of requests) {
    const names = Object.keys(init.headers as Record<string, string>).map((name) => name.toLowerCase());
    assert.ok(!names.includes("authorization") && !names.includes("cookie"), `no credential header: ${names}`);
    assert.deepEqual(names.sort(), ["accept", "user-agent", "x-github-api-version"]);
    assert.ok(init.signal instanceof AbortSignal, "every request carries a timeout signal");
    assert.equal(init.redirect, "error");
    assert.ok(!JSON.stringify(init).includes("ghp_secret"));
  }
});

test("every doubt about the CI leaves the candidate unproven, with the reason", async () => {
  const replace = (name: string, run: Partial<Run>) => passingRuns().map((r) => (r.name === name ? { ...r, ...run } : r));
  const cases: [string, { runs: Answer; status: Answer }, RegExp][] = [
    ["no check runs", { runs: { body: runsBody([]) }, status: { body: noStatuses } }, /no CI check runs exist/],
    ["a run in progress", { runs: { body: runsBody(replace("browser", { status: "in_progress", conclusion: null })) }, status: { body: noStatuses } }, /CI is still running .*browser/],
    ["a failed run", { runs: { body: runsBody(replace("hygiene", { conclusion: "failure" })) }, status: { body: noStatuses } }, /CI did not pass .*hygiene failure/],
    ["a cancelled run", { runs: { body: runsBody(replace("build", { conclusion: "cancelled" })) }, status: { body: noStatuses } }, /build cancelled/],
    ["a neutral run", { runs: { body: runsBody(replace("build", { conclusion: "neutral" })) }, status: { body: noStatuses } }, /build neutral/],
    ["a required job skipped", { runs: { body: runsBody(replace("browser", { conclusion: "skipped" })) }, status: { body: noStatuses } }, /"browser" has no successful run/],
    ["a required job missing", { runs: { body: runsBody(passingRuns().filter((r) => r.name !== "browser")) }, status: { body: noStatuses } }, /"browser" has no successful run/],
    ["more runs than one page", { runs: { body: runsBody(passingRuns(), 140) }, status: { body: noStatuses } }, /more than one page/],
    ["a failing commit status", { runs: { body: runsBody(passingRuns()) }, status: { body: { state: "failure", total_count: 1 } } }, /commit status .* is failure/],
    ["a pending commit status", { runs: { body: runsBody(passingRuns()) }, status: { body: { state: "pending", total_count: 2 } } }, /is pending/],
    ["an unreadable commit status", { runs: { body: runsBody(passingRuns()) }, status: { body: {} } }, /commit-status answer is unreadable/],
    ["a rate limit", { runs: { status: 403, body: { message: "API rate limit exceeded" } }, status: { body: noStatuses } }, /HTTP 403, rate limit/],
    ["a secondary rate limit", { runs: { body: runsBody(passingRuns()) }, status: { status: 429, body: {} } }, /HTTP 429/],
    ["an unknown commit", { runs: { status: 404, body: {} }, status: { status: 404, body: {} } }, /HTTP 404/],
    ["a network error", { runs: { throws: new Error("getaddrinfo ENOTFOUND api.github.com") }, status: { body: noStatuses } }, /GitHub did not answer \(getaddrinfo ENOTFOUND/],
    ["an answer that is not JSON", { runs: { notJson: true }, status: { body: noStatuses } }, /not JSON/],
    ["a malformed answer", { runs: { body: { message: "odd" } }, status: { body: noStatuses } }, /no check_runs list/],
  ];
  for (const [label, answers, reason] of cases) {
    const { fetchImpl } = fakeGitHub(answers);
    const proof = await candidateCiProof({ remoteUrl: REMOTE, revision: SHA, fetchImpl });
    assert.equal(proof.proven, false, label);
    assert.match(proof.reason, reason, label);
  }
  // No request at all for a remote that is not GitHub, or a revision that is not a full commit id.
  const { requests, fetchImpl } = fakeGitHub({ runs: { body: runsBody(passingRuns()) }, status: { body: noStatuses } });
  assert.match((await candidateCiProof({ remoteUrl: "https://git.example.test/a/b.git", revision: SHA, fetchImpl })).reason, /not a GitHub repository/);
  assert.match((await candidateCiProof({ remoteUrl: REMOTE, revision: "HEAD", fetchImpl })).reason, /not a full commit id/);
  assert.equal(requests.length, 0);
  assert.deepEqual([...REQUIRED_CI_JOBS], ["test", "browser", "hygiene"]);
  assert.equal(evaluateCiProof({ checkRuns: null, status: noStatuses }).proven, false);
});

test("a GitHub that does not answer is given up on within the timeout", async () => {
  const hanging = (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
  });
  const startedAt = Date.now();
  const proof = await candidateCiProof({ remoteUrl: REMOTE, revision: SHA, fetchImpl: hanging, timeoutMs: 100 });
  assert.equal(proof.proven, false);
  assert.match(proof.reason, /GitHub did not answer/);
  assert.ok(Date.now() - startedAt < 5_000, "bounded by the timeout");
});

test("the check level: quick only with proof, the reason always, and the operator's flags", async () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  let asked = 0;
  const proven = async () => { asked += 1; return { proven: true, reason: "CI passed for abc" }; };
  const unproven = async () => { asked += 1; return { proven: false, reason: "CI is still running for abc (browser)" }; };

  assert.deepEqual(await chooseCheckLevel({ setting: undefined, prove: proven, log }), { level: "quick", reason: "CI passed for abc" });
  assert.deepEqual(await chooseCheckLevel({ setting: "auto", prove: unproven, log }), { level: "full", reason: "the candidate's CI is not proven: CI is still running for abc (browser)" });
  assert.deepEqual(await chooseCheckLevel({ prove: async () => { throw new Error("boom"); }, log }), { level: "full", reason: "the candidate's CI is not proven: boom" });

  asked = 0;
  assert.deepEqual(await chooseCheckLevel({ flags: { full: true, quick: true, trust: true }, prove: proven, log }), { level: "full", reason: "--full-checks was given" });
  assert.deepEqual(await chooseCheckLevel({ setting: "full", prove: proven, log }), { level: "full", reason: "the updateChecks setting is \"full\"" });
  assert.match((await chooseCheckLevel({ setting: "quick", prove: proven, log })).reason, /updateChecks setting "quick" is not "auto" or "full"/);
  assert.equal(asked, 0, "a forced full level never asks GitHub");

  // --quick-checks overrides the setting but still needs the proof, unless --trust-candidate.
  assert.equal((await chooseCheckLevel({ flags: { quick: true }, setting: "full", prove: proven, log })).level, "quick");
  assert.equal((await chooseCheckLevel({ flags: { quick: true }, prove: unproven, log })).level, "full");
  lines.length = 0;
  const trusted = await chooseCheckLevel({ flags: { quick: true, trust: true }, prove: unproven, log });
  assert.equal(trusted.level, "quick");
  assert.equal(trusted.trusted, true);
  assert.match(trusted.reason, /^trusted by the operator without CI proof \(--trust-candidate\): CI is still running/);
  assert.ok(lines.some((line) => line.startsWith("⚠⚠ QUICK CHECKS WITHOUT CI PROOF")), "logged loudly");
  lines.length = 0;
  assert.equal((await chooseCheckLevel({ flags: { trust: true }, prove: unproven, log })).level, "full");
  assert.ok(lines.some((line) => line.includes("--trust-candidate is ignored without --quick-checks")));

  assert.deepEqual(checkLevelFlags(["--transaction", "tx", "--quick-checks", "--trust-candidate"]), { full: false, quick: true, trust: true });
  assert.deepEqual(checkLevelFlags([]), { full: false, quick: false, trust: false });
});

function reserve(root: string) {
  const ids = ["tx-checks", "owner-checks"];
  const reserved = reserveUpdate({ root, source: "test", makeId: () => ids.shift() });
  assert.equal(reserved.ok, true);
  return reserved;
}

async function update({ level, quickFails = false, chooserThrows = false }: { level: string; quickFails?: boolean; chooserThrows?: boolean }) {
  const root = tempDir("cg-update-checks-");
  const calls: string[] = [];
  const reserved = reserve(root);
  const result = await executeUpdateTransaction({
    root,
    owner: reserved.owner,
    ops: {
      preflight: async () => ({ oldRevision: "old", targetRevision: "new", previousInstanceId: "i-old", requireTransports: [], service: { kind: "systemd" } }),
      checkLevel: async () => {
        calls.push("check-level");
        if (chooserThrows) throw new Error("settings unreadable");
        return { level, reason: level === "quick" ? "CI passed for new" : "the candidate's CI is not proven: no CI check runs exist for new" };
      },
      snapshot: async () => "",
      checkout: async () => { calls.push("checkout"); },
      install: async ({ rollback }: { rollback: boolean }) => { calls.push(rollback ? "install-old" : "install-new"); },
      audit: async () => ({ moderate: 0, high: 0, critical: 0 }),
      test: async () => { calls.push("full-tests"); return { browserChecks: "passed" }; },
      quickTest: async () => {
        calls.push("quick-tests");
        if (quickFails) throw new Error("Boot smoke: the new version stopped during startup (exit 1): FATAL: boom");
        return {};
      },
      provision: async () => {},
      restart: async ({ rollback }: { rollback?: boolean }) => { calls.push(rollback ? "restart-old" : "restart-new"); },
      verify: async ({ rollback }: { rollback?: boolean }) => ({ revision: rollback ? "old" : "new" }),
      restore: async () => { calls.push("restore"); },
    },
  });
  return { result, calls, state: readUpdateState({ root }) };
}

test("a proven candidate gets the quick checks only, and the result says so", async () => {
  const { result, calls, state } = await update({ level: "quick" });
  assert.equal(result.result, "updated");
  assert.deepEqual(calls, ["check-level", "checkout", "install-new", "quick-tests", "restart-new"]);
  assert.equal(state.checkLevel, "quick");
  assert.equal(state.checkLevelReason, "CI passed for new");
  assert.match(state.reason, /Quick checks ran \(static checks and a boot smoke instead of the test suites\): CI passed for new\.$/);
  assert.equal(state.browserChecks, undefined);
});

test("an unproven candidate gets today's full checks, with the reason recorded", async () => {
  const { result, calls, state } = await update({ level: "full" });
  assert.equal(result.result, "updated");
  assert.deepEqual(calls, ["check-level", "checkout", "install-new", "full-tests", "restart-new"]);
  assert.equal(state.checkLevel, "full");
  assert.equal(state.checkLevelReason, "the candidate's CI is not proven: no CI check runs exist for new");
  assert.doesNotMatch(state.reason, /Quick checks/);
  const broken = await update({ level: "quick", chooserThrows: true });
  assert.deepEqual(broken.calls, ["check-level", "checkout", "install-new", "full-tests", "restart-new"]);
  assert.equal(broken.state.checkLevelReason, "the check level could not be chosen: settings unreadable");
});

test("a failing boot smoke rolls back before the running gateway is restarted onto the candidate", async () => {
  const { result, calls, state } = await update({ level: "quick", quickFails: true });
  assert.equal(result.result, "rolled_back");
  assert.deepEqual(calls, ["check-level", "checkout", "install-new", "quick-tests", "restore", "install-old", "restart-old"]);
  assert.equal(state.candidateError, "Boot smoke: the new version stopped during startup (exit 1): FATAL: boom");
  assert.equal(state.checkLevel, "quick");
});

// UPDATE-QUICK-03: the running gateway is a fake service whose health answers its revision
// unless a restart has it down. Every step of a quick update whose boot smoke fails asks it: the
// old revision answers through the checkout, the install, the smoke, the restore and the old
// dependencies' install. The rollback then restarts that same old revision ONCE (its
// node_modules were replaced under it by the candidate's install and put back), which is the only
// moment it does not answer, and it answers the old revision again before the result is written.
test("a failing boot smoke: the old revision answers its health at every step until the rollback's one restart of itself", async () => {
  const root = tempDir("cg-update-checks-health-");
  const reserved = reserve(root);
  const gateway = { revision: "old", up: true, restarts: [] as string[] };
  const answered: Array<[string, string | null]> = [];
  const ask = (step: string) => answered.push([step, gateway.up ? gateway.revision : null]);
  const result = await executeUpdateTransaction({
    root,
    owner: reserved.owner,
    ops: {
      preflight: async () => { ask("preflight"); return { oldRevision: "old", targetRevision: "new", previousInstanceId: "i-old", requireTransports: [], service: { kind: "systemd" } }; },
      checkLevel: async () => ({ level: "quick", reason: "CI passed for new" }),
      snapshot: async () => { ask("snapshot"); return ""; },
      checkout: async () => { ask("checkout"); },
      install: async ({ rollback }: { rollback: boolean }) => { ask(rollback ? "install-old" : "install-new"); },
      audit: async () => ({ moderate: 0, high: 0, critical: 0 }),
      test: async () => assert.fail("a proven candidate runs the quick checks only"),
      quickTest: async () => { ask("boot-smoke"); throw new Error("Boot smoke: the new version stopped during startup (exit 1): FATAL: boom"); },
      provision: async () => { ask("provision"); },
      restart: async ({ rollback }: { rollback?: boolean }) => {
        gateway.restarts.push(rollback ? "old" : "new");
        gateway.up = false;
        ask("during-restart");
        gateway.revision = rollback ? "old" : "new";
        gateway.up = true;
      },
      verify: async () => { ask("verify"); return { revision: gateway.revision }; },
      restore: async () => { ask("restore"); },
    },
  });
  assert.equal(result.result, "rolled_back");
  assert.deepEqual(gateway.restarts, ["old"], "only the rollback restarts it, onto the old revision");
  assert.deepEqual(answered, [
    ["preflight", "old"], ["snapshot", "old"], ["checkout", "old"], ["install-new", "old"], ["boot-smoke", "old"],
    ["restore", "old"], ["install-old", "old"], ["during-restart", null], ["verify", "old"],
  ]);
  assert.equal(readUpdateState({ root }).runningRevision, "old");
});

test("the quick verification set is the static checks and the boot smoke, never the test suites", async () => {
  const commands: string[] = [];
  const smokes: unknown[] = [];
  const root = tempDir("cg-update-quick-root-");
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "internal-auth.json"), JSON.stringify({ port: 5123, secret: "s" }));
  const out = await quickCandidateChecks({
    repoRoot: "/repo", root, expectedRevision: SHA, env: { PATH: "/usr/bin", HOME: "/home/live", CHANNELGATE_DIR: "/home/live/.channelgate" },
    run: async (command: string, args: string[], options: { env: Record<string, string> }) => {
      commands.push([command, ...args].join(" "));
      assert.notEqual(options.env.HOME, "/home/live");
      assert.equal(options.env.CHANNELGATE_DIR, undefined);
      return { code: 0, stdout: "", stderr: "" };
    },
    smoke: async (args: unknown) => { smokes.push(args); return { ok: true }; },
  });
  assert.deepEqual(out, {});
  assert.deepEqual(commands, ["npm run check:static"]);
  assert.equal(smokes.length, 1);
  const smoke = smokes[0] as { repoRoot: string; expectedRevision: string; avoidPorts: number[] };
  assert.equal(smoke.repoRoot, "/repo");
  assert.equal(smoke.expectedRevision, SHA);
  assert.deepEqual(smoke.avoidPorts, [5123], "the live gateway's port is avoided");
});

test("the boot smoke's environment carries no secret and points every root into its own folder", () => {
  const env = bootSmokeEnv({
    baseEnv: { PATH: "/usr/bin", LANG: "C.UTF-8", HOME: "/home/live", SLACK_BOT_TOKEN: "xoxb-live", ADMIN_PASSWORD: "pw", CHANNELGATE_DIR: "/home/live/.channelgate", NODE_OPTIONS: "--require /x", CG_LICENSE_KEY: "k" },
    dir: "/tmp/smoke", port: 41234,
  });
  assert.deepEqual(env, {
    PATH: "/tmp/smoke/bin:/usr/bin",
    LANG: "C.UTF-8",
    HOME: "/tmp/smoke/home",
    TMPDIR: "/tmp/smoke/tmp",
    XDG_RUNTIME_DIR: "/tmp/smoke/run",
    CHANNELGATE_DIR: "/tmp/smoke/home/.channelgate",
    CG_WORKSPACE_DIR: "/tmp/smoke/home/ChannelGate",
    CHANNELGATE_SSH_DIR: "/tmp/smoke/ssh",
    PORT: "41234",
  });
});

test("the boot smoke never takes a gateway port", async () => {
  for (let i = 0; i < 5; i += 1) {
    const port = await freeLoopbackPort({ avoid: [4750] });
    assert.ok(![4747, 4748, 4749, 4750].includes(port));
  }
});

// A stand-in candidate: its src/start.js checks what the smoke promises (its own folders, no
// secret, the stub container CLI) and then serves /api/health like the gateway does.
function fakeCandidate(script: string) {
  const repo = tempDir("cg-update-boot-repo-");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, "src", "start.js"), script);
  return repo;
}

const SERVING = `
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
const env = process.env;
const problems = [];
if (env.SLACK_BOT_TOKEN || env.ADMIN_PASSWORD) problems.push("a secret was passed on");
if (process.cwd() !== env.HOME) problems.push("cwd is not the throwaway home");
if (!env.CHANNELGATE_DIR.startsWith(path.dirname(env.HOME))) problems.push("runtime root outside the folder");
const info = JSON.parse(execFileSync("podman", ["info", "--format", "json"], { encoding: "utf8" }));
if (info.host.security.rootless !== true) problems.push("stub info");
let refused = false;
try { execFileSync("podman", ["exec", "cg-live", "cg-sweep"], { stdio: "ignore" }); } catch { refused = true; }
if (!refused) problems.push("the stub ran a container command");
if (JSON.parse(execFileSync("podman", ["ps", "-a", "--format", "json"], { encoding: "utf8" })).length) problems.push("stub ps");
const REVISION = process.argv[2] || "${SHA}";
mkdirSync(path.join(env.CHANNELGATE_DIR, "config"), { recursive: true });
writeFileSync(path.join(env.CHANNELGATE_DIR, "config", "internal-auth.json"), JSON.stringify({ port: Number(env.PORT), secret: "boot-secret" }));
writeFileSync(path.join(env.HOME, "home-marker"), "x");
http.createServer((req, res) => {
  const known = req.headers["x-cg-secret"] === "boot-secret";
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(problems.length ? { ok: false, problems } : { ok: true, instanceId: "i", home: env.HOME, ...(known ? { revision: REVISION } : {}) }));
}).listen(Number(env.PORT), "127.0.0.1");
`;

test("the boot smoke starts the candidate in a throwaway root, waits for its revision, then stops and removes it", async () => {
  const repo = fakeCandidate(SERVING);
  const lines: string[] = [];
  let home = "";
  const result = await bootSmoke({
    repoRoot: repo, expectedRevision: SHA, baseEnv: { PATH: process.env.PATH, SLACK_BOT_TOKEN: "xoxb-live", ADMIN_PASSWORD: "pw" },
    log: (line: string) => lines.push(line), pauseMs: 50, timeoutMs: 30_000,
    readHealth: async (auth: { port: number; secret: string }) => {
      const response = await fetch(`http://127.0.0.1:${auth.port}/api/health`, { headers: { "x-cg-secret": auth.secret } });
      const body = await response.json();
      if (body.problems) throw Object.assign(new Error(body.problems.join("; ")), { final: true });
      home = body.home;
      return body;
    },
  });
  assert.equal(result.ok, true);
  assert.ok(lines.some((line) => /Boot smoke passed: revision 0123456789ab/.test(line)), lines.join("\n"));
  const started = lines.find((line) => line.startsWith("→ Boot smoke: starting"));
  const port = Number(/127\.0\.0\.1:(\d+)/.exec(started || "")?.[1]);
  assert.equal(port, result.port);
  // Stopped: the port no longer answers. Removed: the folder is gone.
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) }));
  assert.match(home, /cg-update-boot-/);
  assert.equal(existsSync(path.dirname(home)), false, "the throwaway folder is removed");
});

test("a candidate that stops during startup fails the boot smoke with its own last words", async () => {
  const repo = fakeCandidate(`console.log("starting"); console.error("[gateway] FATAL: no usable container CLI — boom"); process.exit(1);`);
  await assert.rejects(
    bootSmoke({ repoRoot: repo, expectedRevision: SHA, baseEnv: { PATH: process.env.PATH }, log: () => {}, pauseMs: 50, timeoutMs: 30_000 }),
    /Boot smoke: the new version stopped during startup \(exit 1\): \[gateway\] FATAL: no usable container CLI — boom/,
  );
});

test("a candidate answering another revision, or not answering, fails the boot smoke", async () => {
  const repo = fakeCandidate(SERVING.replace(`process.argv[2] || "${SHA}"`, `"ffffffffffffffffffffffffffffffffffffffff"`));
  await assert.rejects(
    bootSmoke({ repoRoot: repo, expectedRevision: SHA, baseEnv: { PATH: process.env.PATH }, log: () => {}, pauseMs: 50, timeoutMs: 30_000 }),
    /reports revision ffffffffffffffffffffffffffffffffffffffff instead of 0123456789abcdef/,
  );
  const silent = fakeCandidate(`setInterval(() => {}, 1000);`);
  const startedAt = Date.now();
  await assert.rejects(
    bootSmoke({ repoRoot: silent, expectedRevision: SHA, baseEnv: { PATH: process.env.PATH }, log: () => {}, pauseMs: 50, timeoutMs: 1_000, stopMs: 2_000 }),
    /did not answer \/api\/health within 1 s/,
  );
  assert.ok(Date.now() - startedAt < 10_000);
});
