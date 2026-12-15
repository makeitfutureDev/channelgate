// The facts of Slack's restart recovery that are about a RECOVERY, not about a turn
// (src/slack/run-recovery.ts): which replays the shared lifecycle's automatic resume may
// continue, what a stop of a replay leaves for the thread's next message, what happens to an
// answer that becomes ready while the daemon is exiting again, and what a delivered replay starts.
// The ordered traces of whole replays are test/slack-recovery-characterization.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

type Row = Record<string, any>;
const { getDb } = await import("../src/db/index.js");
const { recordActiveRun, clearActiveRun, takeStaleRuns } = await import("../src/gateway/active-runs.js") as unknown as {
  recordActiveRun: (id: string, rec: Row) => void; clearActiveRun: (id: string) => void; takeStaleRuns: () => Row[] };
const { recoverRuns } = await import("../src/slack/run-recovery.ts") as unknown as { recoverRuns: (stale: Row[], options: Row) => Promise<void> };
const { runQueue } = await import("../src/gateway/thread-turn-owner.ts");
const { saveSession } = await import("../src/gateway/sessions.js") as unknown as { saveSession: (slug: string, threadKey: string, sessionId: string, ...rest: unknown[]) => Promise<unknown> };
const { CONTINUE_PROMPT } = await import("../src/gateway/turn-resume.ts");
const { VOICE_CALL_ORIGIN } = await import("../src/gateway/delegated-turn.ts");

const died = () => Object.assign(new Error("Claude exited before finishing the turn"), { details: { engine: "claude", processEnded: true } });
const answer = { content: "done", engine: "claude", usage: { output_tokens: 3 }, costUSD: 0.01, durationMs: 5 };
const eventsOf = (slug: string) => (getDb().prepare("SELECT event FROM events WHERE slug = ? ORDER BY id").all(slug) as Row[]).map(row => row.event);
const rowOf = (id: string) => getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id) as Row | undefined;

function scene(name: string, more: Row = {}, options: Row = {}) {
  const slug = `rec-${name}`, id = `${slug}::1700000000.000100::1700000000.000200`;
  const rec = { id, channelId: `C_REC_${name.toUpperCase()}`, slug, authorId: "U_REC", threadKey: "1700000000.000100",
    text: "[Provenance: …]\n\nship the report", request: "ship the report", attachments: ["/tmp/report.csv"], ...more };
  recordActiveRun(id, rec);
  const posts: Row[] = [], runs: Row[] = [], delivered: Row[] = [];
  const client = { chat: { postMessage: async (message: Row) => { posts.push(message); return { ok: true, ts: "1.1" }; } } };
  const recover = (runner: (args: Row) => unknown, extra: Row = {}) => recoverRuns(takeStaleRuns(), {
    slack: { snapshot: () => ({ connected: true, teamId: "T_REC", botUserId: "U_BOT" }), getClient: () => client },
    runner: async (args: Row) => { runs.push(args); return runner(args); },
    deliver: async (_client: unknown, payload: Row) => { delivered.push(payload); },
    usageRecorder: async () => {}, ...options, ...extra,
  });
  return { slug, id, rec, posts, runs, delivered, recover };
}

test("a replay whose harness process dies is resumed once, automatically, and its answer is delivered", async () => {
  const s = scene("death", { privateAccess: true, slackMessageTs: "1797307740.123456" });
  let calls = 0;
  await s.recover(() => { if (++calls === 1) throw died(); return answer; });
  assert.equal(s.runs.length, 2);
  assert.equal(s.runs[0].text, s.rec.text, "the replay is given the stored prompt");
  assert.equal(s.runs[1].text, CONTINUE_PROMPT, "the resume continues the work the model already has");
  assert.deepEqual(s.runs[1].attachments, []);
  assert.equal(s.runs[1].origin, "recovery");
  for (const request of s.runs) {
    assert.equal(request.privateAccess, true);
    assert.equal(request.messageTimeMs, 1797307740123);
  }
  assert.ok(s.posts.some(post => /resuming automatically where it left off/.test(post.text)), "the thread is told");
  assert.ok(!s.posts.some(post => /but it failed/.test(post.text)));
  assert.equal(s.delivered.length, 1);
  assert.deepEqual(eventsOf(s.slug).filter(event => /^run_(?!recover_(?:begin|done))/.test(event)),
    ["run_recover_queued", "run_recover", "run_auto_resume", "run_done"]);
  assert.equal(rowOf(s.id), undefined);
});

test("a second death in the same replay is the failed resume the person is told about, audited before it is said", async () => {
  const s = scene("twice");
  await s.recover(() => { throw died(); }, { deliver: async () => assert.fail("nothing to deliver") });
  const order = eventsOf(s.slug).filter(event => /error|auto_resume/.test(event));
  assert.equal(s.runs.length, 2, "one automatic resume, never a loop");
  assert.deepEqual(order, ["run_auto_resume", "run_recover_error", "run_error"]);
  assert.match(s.posts.at(-1)?.text, /I tried to resume your last message after a restart, but it failed: Claude exited before finishing the turn\. Send it again/);
  assert.equal(rowOf(s.id), undefined, "the thread was told: the row is retired");
});

test("a replay whose row does not carry the person's request is never continued: a /compact passthrough, a delegated request, an older row", async () => {
  for (const [name, more] of [["compact", { text: "/compact", request: undefined }], ["older", { request: undefined }]] as Array<[string, Row]>) {
    const s = scene(name, more);
    await s.recover(() => { throw died(); });
    assert.equal(s.runs.length, 1, `${name}: not resumed`);
    assert.ok(s.posts.some(post => /but it failed/.test(post.text)), `${name}: the failure is reported`);
    assert.ok(!eventsOf(s.slug).includes("run_auto_resume"));
  }
  // A delegated request is run at most once, whatever its row carries.
  const s = scene("delegated", { origin: VOICE_CALL_ORIGIN, voiceExecutionStarted: true });
  await s.recover(() => assert.fail("a request that had started is never run twice"));
  assert.equal(s.runs.length, 0);
  assert.equal(rowOf(s.id), undefined);
});

test("stopping a replay leaves the person's request for the thread's next message, only when the session existed", async () => {
  for (const [name, hadSession] of [["stopsess", true], ["stopfresh", false]] as Array<[string, boolean]>) {
    const s = scene(name);
    if (hadSession) await saveSession(s.slug, s.rec.threadKey, "11111111-2222-4333-8444-555555555555");
    let handle: Row = {};
    await s.recover(async () => {
      handle = runQueue.activeHandle(`${s.slug}::${s.rec.threadKey}`) as Row;
      return answer;
    });
    assert.equal(handle.stoppedPrompt, "ship the report", "the request as the person made it, without replayed context");
    assert.deepEqual(handle.attachments, ["/tmp/report.csv"]);
    assert.equal(handle.replayStoppedTurn, hadSession);
    assert.equal(handle.recovery, true);
  }
});

test("an answer that becomes ready while the daemon is exiting again is left to the outbox, not sent", async () => {
  const s = scene("exit");
  let exiting = false;
  await s.recover(() => { exiting = true; return answer; }, { forceStopping: () => exiting });
  assert.equal(s.delivered.length, 0);
  const saved = getDb().prepare("SELECT state FROM turn_answers WHERE id = ?").get(s.id) as Row;
  assert.equal(saved.state, "pending", "the next start delivers it");
  assert.equal(rowOf(s.id), undefined, "the turn itself is over: it is not run a second time");
  assert.ok(!eventsOf(s.slug).includes("run_done"), "nothing a delivered answer starts has started");
});

test("a delivered replay is audited as done, and a failed one whose notice cannot be posted keeps its row", async () => {
  const ok = scene("done");
  await ok.recover(() => answer);
  assert.deepEqual(eventsOf(ok.slug).filter(event => event !== "run_recover_begin" && event !== "run_recover_done"), ["run_recover_queued", "run_recover", "run_done"]);

  const mute = scene("mute");
  const refuse = { chat: { postMessage: async (message: Row) => { if (/but it failed/.test(message.text)) throw new Error("channel_not_found"); return { ok: true }; } } };
  await mute.recover(() => { throw new Error("engine exploded"); }, { slack: { snapshot: () => ({ connected: true }), getClient: () => refuse } });
  assert.deepEqual(eventsOf(mute.slug).filter(event => /error/.test(event)), ["run_recover_error", "run_error"], "audited even though it could not be said");
  assert.ok(rowOf(mute.id), "nothing visible happened: the next start retries, up to the attempt cap");
  clearActiveRun(mute.id);
});
