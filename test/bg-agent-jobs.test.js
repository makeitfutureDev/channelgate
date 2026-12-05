// Background AGENT jobs: the daemon-owned durable subagent. These tests cover the job-record
// plumbing (validation, kind-aware persistence, status surface) without spawning an engine —
// the end-to-end run is a manual TEST-PLAN check (it needs a live Slack + `claude`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
const { useFakeRuntime: __useFakeRuntime, fakeTarget: __fakeTarget, createFakeRuntimeBackend: __createFakeBackend } = await import("./runtime-fake.js");
const __fakeBackend = await __useFakeRuntime();
// BackgroundJobs resolves its own target (not through run.js), so every instance below gets the
// same fake container backend — a runner with no container image must never reach the real one.
const __resolveTarget = (slug, meta) => __fakeTarget(__fakeBackend, slug, meta);
// The one UNISOLATED target a shell job can still land on: plain bash on the daemon account (the
// `/sudo` host lane, or an embedder's own backend). This is where the exact-command card remains.
const __hostBackend = __createFakeBackend({ isolated: false });
const __resolveHostTarget = (slug, meta) => __fakeTarget(__hostBackend, slug, meta);
// Keep default channel workspaces inside the scratch dir (never the operator's real ~/ChannelGate).
process.env.CG_WORKSPACE_DIR = path.join(scratch, "workspaces");

const [{ BackgroundJobs, backgroundCompletionNotice }, { getDb, fromJson }, { upsertChannelEntry, saveChannelMeta, setUser }] = await Promise.all([
  import("../src/gateway/background.js"),
  import("../src/db/index.js"),
  import("../src/config/store.js"),
]);
const { setThreadSudo } = await import("../src/gateway/thread-engine.js");
// Background work runs as its stored author, who must still be a user of the conversation when it
// starts (gateway/stored-author.ts): the fixtures' ordinary author is an approved member.
await setUser("U1", { name: "Background Author", approved: true, isAdmin: false });

test("completion notices explain outcomes instead of exposing process codes", () => {
  const success = backgroundCompletionNotice({
    what: "Background job",
    label: "Verify connectors and restart recovery",
    outcome: { ok: true, kind: "success", summary: "completed successfully" },
  });
  assert.equal(
    success,
    "✅ Background job *Verify connectors and restart recovery* completed successfully. Continuing…",
  );
  assert.doesNotMatch(success, /exit code|code 0/i);

  const failure = backgroundCompletionNotice({
    what: "Background job",
    label: "Verify connectors and restart recovery",
    outcome: { ok: false, kind: "failed", summary: "failed because it reported a general error" },
  });
  assert.match(failure, /failed because it reported a general error/);
  assert.match(failure, /review what happened/);
  assert.doesNotMatch(failure, /exit code|code 1/i);
});

test("agent jobs validate task/context before any spawn", async () => {
  const jobs = new BackgroundJobs({ resolveTarget: __resolveTarget });
  assert.match((await jobs.start({ kind: "agent", channelId: "C1", threadKey: "t" })).error, /No task provided/);
  assert.match((await jobs.start({ kind: "agent", task: "do X" })).error, /Missing channel\/thread context/);
  // Shell jobs keep their own validation wording.
  assert.match((await jobs.start({ channelId: "C1", threadKey: "t" })).error, /No command provided/);
  // Unknown channel is refused before anything runs (agent kind has no auto-mode gate, but the
  // channel must exist).
  assert.match((await jobs.start({ kind: "agent", task: "do X", channelId: "C-nope", threadKey: "t" })).error, /isn't registered/);
});

test("sudo background work rechecks the author and passes only the admin host posture to resolution", async () => {
  const channelId = "C-bg-sudo";
  const threadKey = "sudo-thread";
  const entry = await upsertChannelEntry(channelId, { name: "bg-sudo", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId, autoMode: false, adminMode: false });
  await setUser("U-bg-sudo-admin", { name: "Sudo Admin", approved: true, isAdmin: true });
  await setUser("U-bg-sudo-member", { name: "Sudo Member", approved: true, isAdmin: false });
  await setThreadSudo(entry.slug, threadKey, true);

  let resolvedMeta = null;
  const jobs = new BackgroundJobs({
    resolveTarget: (slug, meta) => {
      resolvedMeta = meta;
      throw new Error("intentional resolution stop");
    },
  });
  const admin = await jobs.start({ channelId, authorId: "U-bg-sudo-admin", threadKey, command: "true" });
  assert.match(admin.error, /could not resolve.*intentional resolution stop/i);
  assert.equal(resolvedMeta.sudoMode, true);
  assert.equal(resolvedMeta.adminMode, true);
  assert.equal(resolvedMeta.autoMode, true);

  resolvedMeta = null;
  const member = await jobs.start({ channelId, authorId: "U-bg-sudo-member", threadKey, command: "true" });
  assert.match(member.error, /sudo thread.*organization admins/i);
  assert.equal(resolvedMeta, null, "a non-admin sudo job is rejected before runtime resolution");
});

// Where a shell job runs decides whether it needs a second click. Inside the channel's CONTAINER,
// Auto mode starts it directly — Auto already auto-approves every foreground command there, so an
// admin-tier card on top only stalled non-admin authors (the Symphonia finding of 2026-10-06).
// On an UNISOLATED target (plain bash on the daemon account) Auto mode still needs an explicit
// admin approval of the exact command; Admin mode skips that second click only for an admin
// author, matching its explicit foreground sandbox-off tier.
test("a container shell job in Auto mode starts without an approval card, as the author's own work", async () => {
  const entry = await upsertChannelEntry("C-bgshell-ctr", { name: "bgshell-ctr", type: "channel", isDM: false });
  const asked = [];
  const record = async (req) => (asked.push(req), { allow: false, reason: "Denied by <@U9>" });

  // Mode gate first: without auto/admin mode the job is refused BEFORE any approval is requested,
  // container or not.
  await saveChannelMeta(entry.slug, { channelId: "C-bgshell-ctr", autoMode: false });
  const gated = new BackgroundJobs({ resolveTarget: __resolveTarget, requestShellApproval: record });
  assert.match((await gated.start({ channelId: "C-bgshell-ctr", authorId: "U1", threadKey: "t0", command: "echo hi" })).error, /aren't allowed in this channel/);
  assert.equal(asked.length, 0);

  // Auto mode + container: no card, no approval channel needed, and a non-admin author's job runs.
  await saveChannelMeta(entry.slug, { channelId: "C-bgshell-ctr", autoMode: true, adminMode: false });
  mkdirSync(path.join(process.env.CG_WORKSPACE_DIR, "slack", entry.slug), { recursive: true });
  const JOB_WAIT_MS = 15_000;
  const direct = new BackgroundJobs({ resolveTarget: __resolveTarget, requestShellApproval: record });
  const started = await direct.start({ channelId: "C-bgshell-ctr", authorId: "U1", threadKey: "t1", command: "true", label: "direct" });
  assert.equal(started.ok, true, started.error);
  assert.equal(started.pendingApproval, undefined, "a container job in Auto mode is never parked on a card");
  assert.equal(asked.length, 0, "no approval request was made for a container job in Auto mode");
  const deadline = Date.now() + JOB_WAIT_MS;
  while (direct.count() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(direct.count(), 0, "the unprompted container job runs to completion");
  // The audit trail names the author as the authority, exactly like an admin author in Admin mode,
  // and records that the job was isolated.
  const startEvent = getDb().prepare("SELECT data FROM events WHERE event = 'bg_start' ORDER BY rowid DESC LIMIT 1").get();
  const audit = fromJson(startEvent.data, {});
  assert.equal(audit.approvedBy, "U1");
  assert.equal(audit.isolated, true);
  assert.equal(audit.approvalId, "");

  // The same without any approval channel wired at all: still starts (the card is not the gate).
  const bare = new BackgroundJobs({ resolveTarget: __resolveTarget });
  const bareStart = await bare.start({ channelId: "C-bgshell-ctr", authorId: "U1", threadKey: "t2", command: "true" });
  assert.equal(bareStart.ok, true, bareStart.error);
  const bareDeadline = Date.now() + JOB_WAIT_MS;
  while (bare.count() > 0 && Date.now() < bareDeadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(bare.count(), 0);
});

test("an unisolated shell job requires an admin approval in Auto mode but not for an admin author in Admin mode", async () => {
  const entry = await upsertChannelEntry("C-bgshell", { name: "bgshell", type: "channel", isDM: false });
  const asked = [];
  const record = async (req) => (asked.push(req), { allow: false, reason: "Denied by <@U9>" });

  await saveChannelMeta(entry.slug, { channelId: "C-bgshell", autoMode: true });

  // Fail closed: auto mode alone is NOT enough when no approval channel exists.
  const bare = new BackgroundJobs({ resolveTarget: __resolveHostTarget });
  assert.match((await bare.start({ channelId: "C-bgshell", authorId: "U1", threadKey: "t0", command: "echo hi" })).error, /no approval channel/);

  // A denial (with its reason) refuses the job; the request carried the exact command, the
  // never-auto-approved "agent" type and the admin tier.
  const gated = new BackgroundJobs({ resolveTarget: __resolveHostTarget, requestShellApproval: record });
  const denied = await gated.start({ channelId: "C-bgshell", authorId: "U1", threadKey: "t0", command: "echo hi" });
  assert.match(denied.error, /not approved/);
  assert.match(denied.error, /Denied by <@U9>/);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].approvalType, "agent");
  assert.equal(asked[0].requiredTier, "admin");
  assert.equal(asked[0].authorId, "U1");
  assert.match(asked[0].toolInput.details, /echo hi/);
  // The card names where the job really runs: on the daemon, outside every container.
  assert.equal(asked[0].toolName, "Background shell job (unsandboxed)");
  assert.match(asked[0].toolInput.details, /OUTSIDE the engine sandbox as the daemon user/);

  // An approval-layer failure also refuses the job (never spawn on error).
  const broken = new BackgroundJobs({ resolveTarget: __resolveHostTarget, requestShellApproval: async () => { throw new Error("slack down"); } });
  assert.match((await broken.start({ channelId: "C-bgshell", authorId: "U1", threadKey: "t0", command: "echo hi" })).error, /Couldn't request approval.*slack down/);

  // Durable approval creation returns immediately without spawning. The exact serialized action
  // is later passed back through startApproved() by the Slack click handler, which rechecks mode.
  const durableRequests = [];
  const pendingJobs = new BackgroundJobs({ resolveTarget: __resolveHostTarget,
    requestShellApproval: async (request) => {
      durableRequests.push(request);
      return { allow: false, pending: true, approvalId: "approval-1" };
    },
  });
  const pending = await pendingJobs.start({ channelId: "C-bgshell", authorId: "U1", threadKey: "t-durable", command: "true", label: "durable true" });
  assert.equal(pending.ok, true);
  assert.equal(pending.pendingApproval, true);
  assert.equal(pendingJobs.count(), 0, "pending approval must not spawn early");
  assert.deepEqual(durableRequests[0].durableAction, {
    kind: "background_shell",
    channelId: "C-bgshell",
    slug: entry.slug,
    authorId: "U1",
    threadKey: "t-durable",
    command: "true",
    workDir: path.join(process.env.CG_WORKSPACE_DIR, "slack", entry.slug),
    label: "durable true",
    maxMs: 60 * 60 * 1000,
  });

  // Approved → the job actually spawns and completes.
  const JOB_WAIT_MS = 15_000;
  mkdirSync(path.join(process.env.CG_WORKSPACE_DIR, "slack", entry.slug), { recursive: true });
  const approving = new BackgroundJobs({ resolveTarget: __resolveHostTarget, requestShellApproval: async () => ({ allow: true, reason: "Approved by <@U1>" }) });
  const started = await approving.start({ channelId: "C-bgshell", authorId: "U1", threadKey: "t1", command: "true" });
  assert.equal(started.ok, true, started.error);
  const deadline = Date.now() + JOB_WAIT_MS;
  while (approving.count() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(approving.count(), 0, "approved shell job should run to completion");

  const approvedAfterRestart = new BackgroundJobs({ resolveTarget: __resolveHostTarget });
  const restarted = await approvedAfterRestart.startApproved({
    id: "approval-2",
    decidedBy: "U1",
    action: durableRequests[0].durableAction,
  });
  assert.equal(restarted.ok, true);
  const restartedDeadline = Date.now() + JOB_WAIT_MS;
  while (approvedAfterRestart.count() > 0 && Date.now() < restartedDeadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(approvedAfterRestart.count(), 0);

  await setUser("U-bg-admin", { name: "Background Admin", approved: true, isAdmin: true });
  await setUser("U-bg-member", { name: "Background Member", approved: true, isAdmin: false });
  await saveChannelMeta(entry.slug, { channelId: "C-bgshell", autoMode: false, adminMode: true });

  const adminJobs = new BackgroundJobs({ resolveTarget: __resolveTarget });
  const adminStarted = await adminJobs.start({ channelId: "C-bgshell", authorId: "U-bg-admin", threadKey: "t-admin", command: "true" });
  assert.equal(adminStarted.ok, true, "Admin mode + admin author starts without an approval channel");
  const adminDeadline = Date.now() + JOB_WAIT_MS;
  while (adminJobs.count() > 0 && Date.now() < adminDeadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(adminJobs.count(), 0);

  const memberResult = await adminJobs.start({ channelId: "C-bgshell", authorId: "U-bg-member", threadKey: "t-member", command: "true" });
  assert.match(memberResult.error, /aren't allowed in this channel/);
});

test("persistence and status surfaces carry the job kind", () => {
  const jobs = new BackgroundJobs({ resolveTarget: __resolveTarget });
  const rec = {
    id: "agent001",
    kind: "agent",
    channelId: "C1",
    slug: "chan",
    authorId: "U1",
    threadKey: "111.222",
    label: "research supplier",
    command: "",
    task: "Research the supplier and report back.",
    startedAt: Date.now() - 65_000,
    pid: null,
    maxMs: 60 * 60 * 1000,
    logFile: "",
    tail: "[WebSearch supplier]\npartial findings…",
    timedOut: false,
  };
  jobs.jobs.set(rec.id, rec);
  jobs._persist();

  const saved = getDb().prepare("SELECT data FROM bg_jobs WHERE id = ?").get(rec.id);
  const data = fromJson(saved.data, null);
  assert.equal(data.kind, "agent");
  assert.equal(data.task, rec.task);

  const st = jobs.status(rec.id);
  assert.equal(st.kind, "agent");
  assert.ok(st.runtimeMs >= 65_000);
  assert.match(st.tail, /partial findings/);
  assert.equal(jobs.status("missing-id"), null);

  const listed = jobs.listForChannel("chan");
  assert.equal(listed.length, 1);
  assert.equal(listed[0].kind, "agent");
  assert.equal(listed[0].command, rec.task); // agent jobs list their task as the display command
});

test("runtime caps: agents default to a week, shell stays short, everything clamps to the ceiling", async () => {
  const { resolveJobCap } = await import("../src/gateway/background.js");
  const WEEK = 7 * 24 * 60 * 60 * 1000;
  assert.equal(resolveJobCap("agent"), WEEK, "agent default is the one-week ceiling");
  assert.equal(resolveJobCap("shell"), 60 * 60 * 1000, "unsandboxed shell keeps the 60-minute default");
  assert.equal(resolveJobCap("shell", 4 * 60 * 60 * 1000), 4 * 60 * 60 * 1000, "an explicit request is honored");
  assert.equal(resolveJobCap("agent", 100 * WEEK), WEEK, "nothing exceeds the ceiling");
  assert.equal(resolveJobCap("shell", -5), 60 * 60 * 1000, "nonsense falls back to the default");
});

// Security review 2026-12-05: an isolated job writes its log under the channel's artifact dir,
// which the job itself can write. The daemon tailed that file by path and posted the tail into
// the thread — a job that swapped its log for a link reported a host file's content.
test("the log tail never reads through a link planted on the job log or on its folder", async () => {
  const { symlinkSync, writeFileSync, rmSync, renameSync } = await import("node:fs");
  const jobs = new BackgroundJobs({ resolveTarget: __resolveTarget });
  const artifactDir = path.join(scratch, "artifacts", "tail-links");
  const outside = path.join(scratch, "tail-links-operator");
  mkdirSync(path.join(artifactDir, "jobs"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(outside, "id_ed25519"), "HOST PRIVATE KEY\n");
  const logFile = path.join(artifactDir, "jobs", "job-1.log");

  writeFileSync(logFile, `${"x".repeat(300_000)}\nlast line\n`);
  const real = await jobs._tailFromLog(logFile, { secretValues: [] });
  assert.match(real, /last line\n$/, "a real log is tailed from its end");
  assert.ok(real.length < 300_000, "and bounded");

  // The log itself is a link to a host file.
  rmSync(logFile);
  symlinkSync(path.join(outside, "id_ed25519"), logFile);
  assert.equal(await jobs._tailFromLog(logFile, { secretValues: [] }), "");
  assert.equal(await jobs._tailFromLog(logFile), "", "the exit-marker inspection takes the same path");

  // The jobs folder is a link to a host directory holding a file of the log's name.
  rmSync(logFile);
  renameSync(path.join(artifactDir, "jobs"), path.join(artifactDir, "jobs-moved"));
  symlinkSync(outside, path.join(artifactDir, "jobs"));
  writeFileSync(path.join(outside, "job-1.log"), "HOST DIRECTORY CONTENT\n");
  assert.equal(await jobs._tailFromLog(logFile, { secretValues: [] }), "");
});
