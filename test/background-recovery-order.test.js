import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
process.env.CG_WORKSPACE_DIR = path.join(scratch, "workspace");
const { BackgroundJobs } = await import("../src/gateway/background.js");
const { getDb } = await import("../src/db/index.js");
const { upsertChannelEntry, saveChannelMeta, setUser } = await import("../src/config/store.js");
const { createFakeRuntimeBackend, fakeTarget, FAKE_CONTAINER } = await import("./runtime-fake.js");

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
async function waitFor(check, label) {
  for (let i = 0; i < 400 && !check(); i++) await settle();
  assert.ok(check(), label);
}
function finishEvent(id) {
  return getDb().prepare("SELECT data FROM events WHERE event = 'bg_finish' ORDER BY id DESC").all()
    .map(({ data }) => JSON.parse(data)).find((event) => event.id === id);
}
async function fixture(suffix) {
  getDb().exec("DELETE FROM bg_jobs");
  await setUser("U_RECOVERY_JOB", { name: "Recovery user", approved: true, isAdmin: true });
  const channelId = "C_RECOVERY_" + suffix;
  const entry = await upsertChannelEntry(channelId, { name: "recovery-" + suffix, type: "channel", isDM: false });
  const meta = { channelId, autoMode: true, allowBash: true, platform: "slack" };
  await saveChannelMeta(entry.slug, meta);
  const backend = createFakeRuntimeBackend();
  const target = fakeTarget(backend, entry.slug, meta);
  mkdirSync(path.join(target.artifactDir, "jobs"), { recursive: true });
  const row = (id, runtime = true) => ({
    id, kind: "shell", channelId, slug: entry.slug, authorId: "U_RECOVERY_JOB", threadKey: id,
    label: id, command: "true", startedAt: Date.now() - 1000, pid: null, maxMs: 60_000,
    logFile: path.join(target.artifactDir, "jobs", id + ".log"),
    ...(runtime ? { runtime: { backend: "container", runId: "job-" + id, container: FAKE_CONTAINER } } : {}),
  });
  const persist = (rec) => getDb().prepare("INSERT INTO bg_jobs(id, data) VALUES(?, ?)").run(rec.id, JSON.stringify(rec));
  return { backend, target, row, persist };
}

test("a recovered personal shell reopens only the owner's runtime and continues in the owner's session", async () => {
  const { backend, target, row, persist } = await fixture("personal");
  backend.alive = false;
  const rec = { ...row("personal"), privateAccess: true };
  writeFileSync(rec.logFile, "private fixture\n[cg-exit:0]\n");
  persist(rec);
  const targets = [], turns = [];
  const jobs = new BackgroundJobs({
    resolveTarget: (_slug, _meta, options) => { targets.push(options); return target; },
    runner: async turn => { turns.push(turn); return { content: "Published final", engine: "claude" }; },
    deliver: async () => {},
  });
  jobs._client = () => ({ platform: "slack", post: async () => ({ ok: true }) });
  jobs.jobs.set(rec.id, { ...rec, tail: "private fixture" });
  assert.equal(jobs.status(rec.id).tail, "");
  assert.equal(jobs.listForChannel(rec.slug).length, 0);
  jobs.jobs.delete(rec.id);
  await jobs.recover();
  assert.ok(targets.length > 0);
  assert.ok(targets.every(t => t.audience.ownerId === rec.authorId && t.audience.kind === "private" && !t.isAdminAuthor));
  assert.equal(turns.length, 1);
  assert.equal(turns[0].privateAccess, true);
  assert.equal(turns[0].authorId, rec.authorId);
});

test("recovery watches a later live job before waiting for an earlier continuation", async (t) => {
  const { backend, target, row, persist } = await fixture("ordering");
  const earlier = { ...row("earlier", false), kind: "agent" };
  const later = row("later");
  writeFileSync(earlier.logFile, "interrupted agent\n");
  writeFileSync(later.logFile, "working\n");
  persist(earlier); persist(later);
  let releaseEarlier, earlierEntered = false;
  const held = new Promise((resolve) => { releaseEarlier = resolve; });
  const delivered = [];
  const jobs = new BackgroundJobs({ resolveTarget: () => target,
    runner: async ({ threadKey }) => {
      if (threadKey === earlier.threadKey) { earlierEntered = true; await held; }
      return { content: "Recovery result", engine: "claude" };
    },
    deliver: async (_client, payload) => { delivered.push(payload.threadKey); },
  });
  jobs._client = () => ({ platform: "slack", post: async () => ({ ok: true }) });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const recovery = jobs.recover();
  try {
    await waitFor(() => earlierEntered, "earlier continuation entered");
    const watchedBeforeRelease = backend.calls.probe.includes("job-later") && Boolean(jobs.jobs.get("later")?.watchTimer);
    // The later shell exits while the earlier model turn is still held. Its actual wrapper
    // marker is available, so neither its supervision nor its outcome may depend on that turn.
    backend.alive = false;
    writeFileSync(later.logFile, "completed\n[cg-exit:0]\n");
    t.mock.timers.tick(5000);
    for (let i = 0; i < 20 && !finishEvent("later"); i++) await settle();
    const finishedBeforeRelease = Boolean(finishEvent("later"));
    releaseEarlier();
    await recovery;
    await waitFor(() => finishEvent("later"), "later outcome recorded");
    await waitFor(() => delivered.includes("later"), "later result delivered");
    assert.equal(finishEvent("later").ok, true, "a completed container job retains its known success");
    assert.equal(finishEvent("later").exitCode, 0);
    assert.equal(watchedBeforeRelease, true, "live jobs are supervised before a continuation can block recovery");
    assert.equal(finishedBeforeRelease, true, "the later result is checkpointed while the earlier continuation is blocked");
    assert.equal(delivered.filter((key) => key === "later").length, 1);
    assert.equal(backend.calls.spawn.length, 0, "recovery never reruns a job");
    assert.deepEqual(backend.calls.signal, [], "a completed job is never signalled");
  } finally {
    releaseEarlier();
    await recovery;
    for (const rec of jobs.jobs.values()) { clearInterval(rec.watchTimer); clearInterval(rec.tailTimer); rec.lease?.release(); }
  }
});

for (const expected of [0, 23, null]) {
  test(`recovery preserves a finished container job's ${expected === null ? "unknown" : expected} exit`, async () => {
    const suffix = expected === null ? "missing" : String(expected);
    const { backend, target, row, persist } = await fixture(suffix);
    const rec = row("finished-" + suffix);
    writeFileSync(rec.logFile, "completed\n" + (expected === null ? "" : `[cg-exit:${expected}]\n`));
    persist(rec); backend.alive = false;
    const jobs = new BackgroundJobs({ resolveTarget: () => target });
    jobs._client = () => null; // Keep the durable outcome available until its transport reconnects.
    await jobs.recover();
    const event = finishEvent(rec.id);
    assert.equal(event.exitCode, expected);
    assert.equal(event.ok, expected === null ? null : expected === 0);
    assert.equal(jobs.jobs.get(rec.id).pendingDelivery.outcome.ok, event.ok);
    assert.deepEqual(backend.calls.signal, []);
    assert.equal(backend.calls.spawn.length, 0);
    assert.ok(backend.calls.leases.every((lease) => lease.released));
  });
}
