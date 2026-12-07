// A second restart that lands while a replay is running (src/slack/run-recovery.ts): the final
// sweep kills the replay's harness process, and that death is NOT one the shared run step resumes
// (src/gateway/turn-resume.ts) — nothing resumes in an exiting daemon. The replay ends silently
// and its durable row stays for the next start. Its own file: the daemon's exit cannot be undone
// in a process, so no other test may share it.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

type Row = Record<string, any>;
const { getDb } = await import("../src/db/index.js");
const { recordActiveRun, takeStaleRuns } = await import("../src/gateway/active-runs.js") as unknown as {
  recordActiveRun: (id: string, rec: Row) => void; takeStaleRuns: () => Row[] };
const { recoverRuns } = await import("../src/slack/run-recovery.ts") as unknown as { recoverRuns: (stale: Row[], options: Row) => Promise<void> };
const { performShutdown, isForceStopping } = await import("../src/gateway/shutdown.js") as unknown as {
  performShutdown: (options: Row) => Promise<unknown>; isForceStopping: () => boolean };
const { runWithAutoResume } = await import("../src/gateway/turn-resume.ts");

// What the sweep's SIGTERM leaves: a process death the resume would otherwise "continue".
const swept = () => Object.assign(new Error("Claude exited before finishing the turn"), { details: { engine: "claude", processEnded: true, signal: "SIGTERM" } });
const quiet = { log() {}, warn() {}, error() {} };
// The real shutdown sequence with nothing to sweep and no process exit.
const exitDaemon = () => performShutdown({ force: true, reason: "test restart", stopMonitoring() {}, getActivity: () => ({ total: 0, queued: 0, cold: 0, warmPending: 0 }),
  sweepWarm: () => 0, sweepCold: () => 0, sweepWarmFinal: () => 0, sweepColdFinal: () => 0, exit() {}, logger: quiet, sleep: async () => {}, killAfterMs: 0, disconnectTimeoutMs: 0 });

test("a restart that interrupts a replay: no automatic resume, no notice, the row stays for the next start", async () => {
  const slug = "rec-exit", id = `${slug}::1700000000.000100::1700000000.000200`, channelId = "C_REC_EXIT";
  recordActiveRun(id, { id, channelId, slug, authorId: "U_REC", threadKey: "1700000000.000100",
    text: "[Provenance: …]\n\nship the report", request: "ship the report", attachments: [] });
  const posts: string[] = [];
  let runs = 0;
  const client = { chat: { postMessage: async (message: Row) => { posts.push(String(message.text)); return { ok: true, ts: "1.1" }; } } };
  await recoverRuns(takeStaleRuns(), {
    slack: { snapshot: () => ({ connected: true, teamId: "T_REC", botUserId: "U_BOT" }), getClient: () => client },
    runner: async () => { runs++; await exitDaemon(); throw swept(); },
    deliver: async () => assert.fail("nothing to deliver"), usageRecorder: async () => {},
  });
  assert.equal(isForceStopping(), true);
  assert.equal(runs, 1, "the swept run is not sent again");
  assert.equal(posts.length, 1, posts.join("\n"));
  assert.match(posts[0], /interrupted by a gateway restart/);
  const events = (getDb().prepare("SELECT event FROM events WHERE slug = ? ORDER BY id").all(slug) as Row[]).map(row => row.event);
  assert.deepEqual(events.filter(event => /^run_(?!recover_(?:begin|done))/.test(event)), ["run_recover_queued", "run_recover"]);
  const row = getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id) as Row | undefined;
  assert.equal(JSON.parse(row?.data || "{}").attempts, 1, "kept, with its attempt counted");
});

test("the shared run step never resumes a process death while the daemon is exiting, on any chat system", async () => {
  assert.equal(isForceStopping(), true);
  let runs = 0;
  const resume = { eligible: () => true, notice: () => assert.fail("no notice") };
  await assert.rejects(runWithAutoResume({ slug: "rec-exit-step", channelId: "C_REC_EXIT_STEP" } as Parameters<typeof runWithAutoResume>[0], resume,
    () => { runs++; throw swept(); }), /exited before finishing/);
  assert.equal(runs, 1);
  assert.equal(getDb().prepare("SELECT count(*) AS n FROM events WHERE event = 'run_auto_resume' AND slug = 'rec-exit-step'").get()?.n, 0);
});
