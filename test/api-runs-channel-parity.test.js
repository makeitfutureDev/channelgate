// An HTTP run API turn is one more turn in its channel: the SAME per-thread queue a Slack message
// joins (so a Slack stop or steer reaches it and a follow-up never races it onto the same session),
// the same container resume command, and the same post-reply memory review. Driven through the
// REAL driver (runInBackground → runMessage) with the stub engine and a fake container backend, so
// no container CLI or real engine is needed.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = ensureTestEnv();
// A container turn authenticates with a relay of the operator's Claude login (claude-login.js).
{
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { operatorClaudeConfigDir } = await import("../src/gateway/claude-login.js");
  const file = path.join(operatorClaudeConfigDir(), ".credentials.json");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-api-parity", expiresAt: Date.now() + 4 * 3600_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3600_000 } }), { mode: 0o600 });
}
process.env.CG_WORKSPACE_DIR = path.join(scratch, "api-parity-workspaces");

const { upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { setRuntimeResolver } = await import("../src/gateway/run.js");
const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { startApiRun, getApiJob, stopApiRun } = await import("../src/gateway/api-runs.js");
const { stopActiveTurn } = await import("../src/gateway/stop-active-turn.ts");
const { ALREADY_FINISHED } = await import("../src/gateway/thread-turn-queue.ts");
const { runQueue } = await import("../src/slack/message-lifecycle.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");

async function channel(id, name, meta = {}) {
  const entry = await upsertChannelEntry(id, { name, type: "channel" });
  const full = { channelId: id, name, type: "channel", template: "custom", engine: "claude", allowedMcps: [], platform: "slack", ...meta };
  await saveChannelMeta(entry.slug, full);
  await mkdir(resolveRuntime(entry.slug, full).cwd, { recursive: true });
  return entry;
}

async function settled(jobId, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const job = getApiJob(jobId);
    if (job && !["running", "queued"].includes(job.status)) return job;
    if (Date.now() > until) throw new Error(`job ${jobId} never settled (status ${job?.status})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test.afterEach(() => setRuntimeResolver(null));

test("an API run holds its thread's run slot, so a Slack stop in that thread stops it", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const entry = await channel("C_API_PAR_STOP", "api-par-stop");
  // A slow container start keeps the turn in flight long enough to observe and stop it.
  const backend = createFakeRuntimeBackend({ ensureUpDelayMs: 3_000 });
  setRuntimeResolver((slug, meta) => fakeTarget(backend, slug, meta));

  const started = await startApiRun({ message: "summarize the backlog", channel: "C_API_PAR_STOP" });
  assert.equal(started.ok, true);
  const key = `${entry.slug}::api:${started.jobId}`;
  const until = Date.now() + 5_000;
  while (!runQueue.activeHandle(key) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  const active = runQueue.activeHandle(key);
  assert.ok(active?.api, "the API run is the active turn on its thread key — a Slack message there sees it busy");

  // Exactly what the Slack stop path does with the active handle (message-pipeline.js).
  const res = runQueue.abort(key);
  res.active.controller?.abort();

  const job = await settled(started.jobId);
  assert.equal(job.status, "stopped");
  assert.equal(backend.calls.spawn.length, 0, "a stopped API run never reaches the engine");
  assert.equal(runQueue.activeHandle(key), null, "the slot is released for the next turn");
});

test("a stop that arrives after an API run finished stops nothing and is not reported as a stopped run", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 1, composioMode: "personal" });
  const entry = await channel("C_API_PAR_LATE", "api-par-late");
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug, meta) => fakeTarget(backend, slug, meta));
  const { abortRunsInChannel } = await import("../src/slack/message-pipeline.js");
  let late = null;

  // The memory review is queued after the answer is delivered and before the run gives its
  // thread back: the window a person's stop can still find the run in.
  const started = await startApiRun({
    message: "say done",
    channel: "C_API_PAR_LATE",
    queueMemoryReview: (args) => {
      const key = `${entry.slug}::${args.threadKey}`;
      const handle = runQueue.activeHandle(key);
      late = { handle, status: getApiJob(started.jobId)?.status, stop: abortRunsInChannel("C_API_PAR_LATE", entry.slug, "U_LATE_STOP", args.threadKey),
        active: runQueue.stopActive(key, handle?.runId || ""),
        typed: stopActiveTurn({ slug: entry.slug, channelId: "C_API_PAR_LATE", threadKey: args.threadKey, actor: "U_LATE_STOP", admin: true, eventId: "late-stop-active" }),
        http: stopApiRun(started.jobId) };
      return null;
    },
  });
  const job = await settled(started.jobId);
  assert.equal(job.status, "completed", job.error || "");
  for (let i = 0; i < 200 && !late; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(late?.handle, "the finished run still held its thread when the stop arrived");
  assert.equal(late.status, "completed");
  assert.equal(late.handle.finished, true);
  assert.deepEqual(late.stop.stoppedRuns, [], "no thread is told Stopped");
  assert.deepEqual(late.stop.stoppedTurns, [], "no run is recorded as stopped");
  assert.deepEqual(late.stop.finishedRuns, [`api:${started.jobId}`], "the thread is told the run had already finished");
  // Every other stop door, at the same moment, is told the same.
  assert.equal(late.active, "finished", "`stop active` is told the run finished");
  assert.equal(late.typed, ALREADY_FINISHED);
  assert.equal(late.http.ok, false, "the HTTP stop does not answer stopping");
  assert.equal(late.http.code, 409);
  assert.notEqual(late.handle.aborted, true, "the finished run is left alone");
  assert.equal(getApiJob(started.jobId).status, "completed");
  for (let i = 0; i < 200 && runQueue.activeHandle(`${entry.slug}::api:${started.jobId}`); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(runQueue.activeHandle(`${entry.slug}::api:${started.jobId}`), null, "the thread is released as usual");
});

// The race QA CAP-API-CONTROLS-01 found: a stop that lands after the engine's final result but
// before the run claims it. The lease is released as the turn closes, after the engine answered and
// before runMessage returns: the stop is issued right there, through each door. The stop wins: the
// run is stopped, its answer is never published, and the stop was answered as a stop.
for (const door of ["chat thread stop", "HTTP stop"]) {
  test(`a ${door} between the engine's final result and the run's answer wins: the run is stopped and answers nothing`, async () => {
    saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
    const id = door === "HTTP stop" ? "C_API_PAR_RACE_H" : "C_API_PAR_RACE_C";
    const entry = await channel(id, id.toLowerCase().replaceAll("_", "-"));
    const backend = createFakeRuntimeBackend();
    const { abortRunsInChannel } = await import("../src/slack/message-pipeline.js");
    let jobId = "";
    let stop = null;
    const acquireLease = backend.acquireLease.bind(backend);
    backend.acquireLease = (target, lease) => {
      const held = acquireLease(target, lease);
      return { ...held, release() {
        held.release();
        if (stop || lease?.kind !== "run" || !jobId) return;
        stop = door === "HTTP stop" ? stopApiRun(jobId) : abortRunsInChannel(id, entry.slug, "U_RACE_STOP", `api:${jobId}`);
      } };
    };
    setRuntimeResolver((slug, meta) => fakeTarget(backend, slug, meta));
    const reviews = [];
    const started = await startApiRun({ message: "say done", channel: id, queueMemoryReview: (args) => { reviews.push(args); return null; } });
    jobId = started.jobId;
    const job = await settled(jobId);
    assert.ok(backend.calls.spawn.length >= 1, "the engine ran and answered");
    assert.ok(stop, "the stop landed after the engine's result");
    if (door === "HTTP stop") assert.deepEqual(stop, { ok: true, jobId, status: "stopping" });
    else {
      assert.deepEqual(stop.stoppedRuns, [`api:${jobId}`], "the thread is told Stopped");
      assert.deepEqual(stop.finishedRuns, []);
    }
    assert.equal(job.status, "stopped", "a stop acknowledged as stopped leaves the job stopped, not completed");
    assert.equal(job.result, null, "no answer is published");
    assert.equal(job.deliveryPending, false, "nothing is left to deliver");
    assert.equal(reviews.length, 0, "nothing after the answer runs");
  });
}

test("a Slack steer on an API run's thread supersedes it and says so", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const entry = await channel("C_API_PAR_STEER", "api-par-steer");
  const backend = createFakeRuntimeBackend({ ensureUpDelayMs: 3_000 });
  setRuntimeResolver((slug, meta) => fakeTarget(backend, slug, meta));
  const { steerActiveRun } = await import("../src/slack/busy-thread-choice.js");

  const started = await startApiRun({ message: "draft the report", channel: "C_API_PAR_STEER" });
  const key = `${entry.slug}::api:${started.jobId}`;
  const until = Date.now() + 5_000;
  while (!runQueue.activeHandle(key) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(steerActiveRun(runQueue, key), "aborted");

  const job = await settled(started.jobId);
  assert.equal(job.status, "stopped");
  assert.match(job.error || "", /steered/i);
});

test("a completed API run reports the container resume command and queues the channel's memory review", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 1, composioMode: "personal" });
  const entry = await channel("C_API_PAR_DONE", "api-par-done");
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug, meta) => fakeTarget(backend, slug, meta));
  const reviews = [];

  const started = await startApiRun({
    message: "remember that invoices are due on the 5th",
    channel: "C_API_PAR_DONE",
    queueMemoryReview: (args) => { reviews.push(args); return null; },
  });
  // The command handed back at start already enters the channel's container: its engine sessions
  // live in the container's HOME volume, so a host `cd <folder> && claude -r …` would find nothing.
  // It is the operator attach helper, run in the gateway's checkout (never the session's folder).
  assert.match(started.resumeCommand, / && npm run -s attach -- \S+ --lane admin --engine \S+ -- /);
  assert.doesNotMatch(started.resumeCommand, /exec -it/);

  const job = await settled(started.jobId);
  assert.equal(job.status, "completed", job.error || "");
  assert.match(job.resumeCommand, / npm run -s attach -- /);
  assert.ok(job.resumeCommand.includes(job.sessionId), "the resume command names the run's session");
  assert.equal(backend.calls.spawn.length, 1);

  assert.equal(reviews.length, 1, "the post-reply memory review is offered exactly like a Slack turn's");
  assert.equal(reviews[0].slug, entry.slug);
  assert.equal(reviews[0].threadKey, `api:${started.jobId}`);
  assert.equal(reviews[0].authorId, "api", "the reviewer acts as the API principal, never a caller-named author");
  assert.match(await reviews[0].fetchTranscript(), /invoices are due on the 5th[\s\S]*Assistant:/);
});

test("an API run gets the organization's and the channel's secrets, skills and folder — and nobody's personal scope", async () => {
  const { setUser, getChannelMeta } = await import("../src/config/store.js");
  const { patchOrgEnv, patchUserEnv } = await import("../src/config/scoped-env.js");
  const { patchChannelEnv } = await import("../src/config/channel-env.js");
  const { createLocalSkill } = await import("../src/gateway/skills/authoring.js");
  const { existsSync } = await import("node:fs");
  const skill = (slug, personal = false) => createLocalSkill({ slug, createdBy: "U_API_SCOPE_ADMIN", personal, publish: false,
    files: [{ path: "SKILL.md", content: `---\nname: ${slug}\ndescription: API scope fixture ${slug}\n---\nbody\n` }] });
  await skill("api-scope-org-skill");
  await skill("api-scope-channel-skill");
  await skill("api-scope-personal-skill", true);

  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", accessGrants: { skills: ["api-scope-org-skill"] } });
  patchOrgEnv({ set: { name: "API_SCOPE_ORG_SECRET", value: "org-secret-value-123456" }, actor: "U_API_SCOPE_ADMIN" });
  // The caller NAMES an admin who has personal secrets and skills; none of it may reach the run.
  await setUser("U_API_SCOPE_ADMIN", { name: "Scope Admin", approved: true, isAdmin: true, skills: ["api-scope-personal-skill"] });
  await patchUserEnv("U_API_SCOPE_ADMIN", { set: { name: "API_SCOPE_PERSONAL_SECRET", value: "personal-secret-value-123456" } });

  const entry = await channel("C_API_PAR_SCOPE", "api-par-scope", { skills: ["api-scope-channel-skill"] });
  const meta = await getChannelMeta(entry.slug);
  await saveChannelMeta(entry.slug, { ...meta, env: patchChannelEnv(meta.env, { set: { name: "API_SCOPE_CHANNEL_SECRET", value: "channel-secret-value-123456" } }) });

  const backend = createFakeRuntimeBackend();
  const resolved = [];
  setRuntimeResolver((slug, m) => { resolved.push(m); return fakeTarget(backend, slug, m); });
  const started = await startApiRun({ message: "list what you can use", channel: "C_API_PAR_SCOPE", author: "U_API_SCOPE_ADMIN", queueMemoryReview: () => null });
  const job = await settled(started.jobId);
  assert.equal(job.status, "completed", job.error || "");

  const spawn = backend.calls.spawn[0];
  assert.equal(spawn.env.API_SCOPE_ORG_SECRET, "org-secret-value-123456", "organization secrets reach an API run");
  assert.equal(spawn.env.API_SCOPE_CHANNEL_SECRET, "channel-secret-value-123456", "channel secrets reach an API run");
  assert.equal(spawn.env.API_SCOPE_PERSONAL_SECRET, undefined, "no personal secret, even of the admin it names");

  const workDir = resolveRuntime(entry.slug, meta).cwd;
  assert.equal(spawn.cwd, workDir, "the run works in the channel's own folder (its files)");
  assert.ok(existsSync(path.join(workDir, ".claude", "skills", "api-scope-org-skill", "SKILL.md")), "organization skills are materialized");
  assert.ok(existsSync(path.join(workDir, ".claude", "skills", "api-scope-channel-skill", "SKILL.md")), "channel skills are materialized");
  // The run's effective grant set is the org + channel (+ author) union; the API run's has no author tier.
  const skills = resolved.at(-1).skills.map((s) => String(s).toLowerCase());
  assert.ok(skills.includes("api-scope-org-skill") && skills.includes("api-scope-channel-skill"));
  assert.ok(!skills.includes("api-scope-personal-skill"), "the named admin's personal skill never joins an API run");
});
