// The shared turn lifecycle (src/gateway/turn-lifecycle.ts) against a recording surface: what a
// failed run becomes, in which order, and what a delivered answer starts. The two real surfaces
// are characterized end to end in turn-lifecycle-characterization.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { settleRunError, deliverTurn, createTurnUsageBank, auditTurnStart } = await import("../src/gateway/turn-lifecycle.ts");
const { createRunQueue } = await import("../src/gateway/thread-turn-queue.ts");
const { TurnRefusal } = await import("../src/gateway/turn-refusal.ts");
const { readEvents } = await import("../src/util/logger.js");
const { getDb } = await import("../src/db/index.js");
const { readSessionContext } = await import("../src/gateway/session-context.ts");

type Row = Record<string, unknown>;
type Answer = { content: string; engine?: string; costUSD?: number; durationMs?: number; loopWakeup?: unknown };
let scene = 0;
function fixture(over: Row = {}, deliveryOver: Row = {}) {
  const steps: string[] = [];
  const facts = { channelId: `C_LIFECYCLE_${++scene}`, authorId: "U_LIFECYCLE", slug: "lifecycle", sessionKey: "T1", taskKind: "interactive" };
  const delivery = {
    saved: { platform: "test", channelId: facts.channelId, rawChannelId: facts.channelId, threadKey: "T1", sessionKey: "T1",
      authorId: facts.authorId, slug: facts.slug, isDM: false, text: "the answer", footer: "" },
    handle: {} as { aborted?: boolean; finished?: boolean },
    cancelled: () => false,
    closeProgress: () => { steps.push("progress closed"); },
    send: () => { steps.push("sent"); },
    undelivered: (outcome: string) => { steps.push(`undelivered ${outcome}`); return outcome; },
    delivered: () => { steps.push("surface delivered"); },
    result: () => "delivered",
    followUp: () => { steps.push("follow-up"); },
    memoryReview: () => ({ meta: {}, userText: "remember this", savedInTurn: false, fetchTranscript: () => "" }),
    armLoop: () => { steps.push("loop armed"); },
    ...deliveryOver,
  };
  const surface = {
    client: { id: "client" },
    progress: { stop: () => { steps.push("progress stopped"); } },
    record: { settle: (end: string) => { steps.push(`record ${end}`); } },
    interruption: (): "steered" | "stopped" | null => null,
    interrupted: (kind: string) => { steps.push(kind); return kind; },
    forcedExit: () => "exit",
    refused: (refusal: Error & { kind: string }) => { steps.push(`said "${refusal.message}"`); return `refused ${refusal.kind}`; },
    failed: () => { steps.push("failure noted"); },
    reportFailure: () => { steps.push("failure reported"); },
    end: (end: string) => { steps.push(`end ${end}`); return end; },
    queueMemoryReview: (args: Row) => { steps.push(`memory review of "${args.userText}" for ${args.threadKey}`); return null; },
    diagnoseRunError: (args: Row) => { steps.push(`diagnosis for ${args.threadKey}`); },
    answer: () => delivery,
    ...over,
  };
  const events = () => (readEvents({ limit: 500 }) as Row[]).filter(row => row.channel === facts.channelId).reverse().map(row => row.event);
  return { facts, surface, delivery, steps, events };
}
const askable = () => Object.assign(new Error("Claude usage limit reached"), { details: { engine: "claude", askFallback: { to: "codex", kind: "usage_limit" } } });
const tick = () => new Promise(resolve => setImmediate(resolve));

test("a steered or stopped run is neither audited nor diagnosed", async () => {
  for (const kind of ["steered", "stopped"] as const) {
    const f = fixture({ interruption: () => kind });
    assert.equal(await settleRunError(new Error("aborted"), f.facts, f.surface), kind);
    await tick();
    assert.deepEqual(f.steps, ["progress stopped", "record interrupted", kind]);
    assert.deepEqual(f.events(), []);
  }
});

test("a held message ends the turn before anything is reported", async () => {
  const f = fixture({ hold: async () => true });
  assert.equal(await settleRunError(new Error("membership"), f.facts, f.surface), "held");
  assert.deepEqual(f.steps, ["progress stopped", "record held", "end held"]);
  assert.deepEqual(f.events(), []);
});

test("a refusal in words is said once and is not a failure: no audit, no diagnosis, no hold, no card", async () => {
  const refusal = () => new TurnRefusal("question-access", "The answers were not run.", { cause: new Error("raw cause") });
  const f = fixture({
    hold: async () => { f.steps.push("hold asked"); return true; },
    askHarnessSwitch: async () => { f.steps.push("card posted"); return true; },
  });
  assert.equal(await settleRunError(refusal(), f.facts, f.surface), "refused question-access");
  await tick();
  assert.deepEqual(f.steps, ["progress stopped", "record refused", 'said "The answers were not run."']);
  assert.deepEqual(f.events(), [], "neither run_error nor run_ask_switch");
  // A subclass a feature raises is the same case (platforms/question-forms.ts QuestionAccessLost).
  class Lost extends TurnRefusal { constructor() { super("lost", "Access was lost."); } }
  const g = fixture();
  assert.equal(await settleRunError(new Lost(), g.facts, g.surface), "refused lost");
  await tick();
  assert.deepEqual(g.steps, ["progress stopped", "record refused", 'said "Access was lost."']);
  assert.deepEqual(g.events(), []);
});

test("a stop or a steer comes before a refusal in words", async () => {
  // The daemon's exit comes before it too: test/conversation-turn-forced-exit.test.ts.
  const refusal = new TurnRefusal("question-access", "The answers were not run.");
  for (const kind of ["steered", "stopped"] as const) {
    const f = fixture({ interruption: () => kind });
    assert.equal(await settleRunError(refusal, f.facts, f.surface), kind);
    assert.deepEqual(f.steps, ["progress stopped", "record interrupted", kind]);
  }
});

test("a failure left to the person posts the card, closes the record, then audits the ask", async () => {
  const f = fixture({ askHarnessSwitch: async () => { f.steps.push("card posted"); return true; }, auditPlatform: "test" });
  assert.equal(await settleRunError(askable(), f.facts, f.surface), "asked");
  await tick();
  assert.deepEqual(f.steps, ["progress stopped", "failure noted", "card posted", "record asked", "end asked"]);
  assert.deepEqual(f.events(), ["run_ask_switch"]);
  const [asked] = (readEvents({ limit: 500 }) as Row[]).filter(row => row.channel === f.facts.channelId);
  assert.partialDeepStrictEqual(asked, { threadKey: "T1", platform: "test", engine: "claude", to: "codex", kind: "usage_limit", bothFailed: false, error: "Claude usage limit reached" });
});

test("a card that could not be posted, or a surface that cannot ask, reports the failure", async () => {
  for (const over of [{ askHarnessSwitch: async () => false }, {}]) {
    const f = fixture(over);
    assert.equal(await settleRunError(askable(), f.facts, f.surface), "failed");
    await tick();
    assert.deepEqual(f.steps, ["progress stopped", "failure noted", "failure reported", "record failed", "end failed", "diagnosis for T1"]);
    assert.deepEqual(f.events(), ["run_error"]);
  }
});

test("an automated turn's failure is audited but never authors a diagnosis", async () => {
  const f = fixture();
  await settleRunError(new Error("boom"), { ...f.facts, automated: true }, f.surface);
  await tick();
  assert.equal(f.steps.some(step => step.startsWith("diagnosis")), false);
  assert.deepEqual(f.events(), ["run_error"]);
});

test("a delivered answer banks usage once, then starts the post-delivery hooks in one order", async () => {
  const f = fixture();
  await auditTurnStart(f.facts, { when: "running", files: () => ({ files: 2 }) }, "accepted", undefined);
  assert.deepEqual(f.events(), [], "a surface that audits just before the run writes nothing at acceptance");
  await auditTurnStart(f.facts, { when: "running", files: () => ({ files: 2 }) }, "running", undefined);
  const answer: Answer = { content: "the answer", engine: "claude", costUSD: 0.02, durationMs: 9, loopWakeup: { delaySeconds: 60 } };
  const bank = createTurnUsageBank<Answer>(f.facts);
  assert.equal(await deliverTurn(answer, f.delivery, f.facts, f.surface, bank), "delivered");
  assert.deepEqual(f.steps, ["progress closed", "sent", "surface delivered", "record delivered", "follow-up",
    'memory review of "remember this" for T1', "loop armed"]);
  assert.deepEqual(f.events(), ["run_start", "run_done"]);
  await bank(answer);
  const usage = getDb().prepare("SELECT engine, task_kind, author_id FROM usage WHERE channel_id = ?").all(f.facts.channelId);
  assert.deepEqual(usage.map((row: Row) => ({ ...row })), [{ engine: "claude", task_kind: "interactive", author_id: "U_LIFECYCLE" }]);
  assert.equal(readSessionContext(f.facts.channelId, "T1"), null, "a result without context usage records none");
});

test("private working history cannot trigger shared memory review and the delivery checkpoint carries the audience", async () => {
  const requestId = "lifecycle-private-checkpoint";
  const f = fixture({}, { requestId, send: () => {
    const row = getDb().prepare("SELECT payload FROM turn_answers WHERE id=?").get(requestId);
    assert.equal(JSON.parse(String(row?.payload)).privateAccess, true);
  } });
  const answer = { content: "shared answer", engine: "claude", privateAccess: true };
  assert.equal(await deliverTurn(answer, f.delivery, f.facts, f.surface, createTurnUsageBank(f.facts)), "delivered");
  assert.ok(!f.steps.some(step => step.startsWith("memory review")));
});

test("an answer stopped before the send reaches none of the hooks, and an automated turn is not reviewed", async () => {
  const stopped = fixture({}, { cancelled: () => true });
  const answer: Answer = { content: "the answer", engine: "claude" };
  assert.equal(await deliverTurn(answer, stopped.delivery, stopped.facts, stopped.surface, createTurnUsageBank<Answer>(stopped.facts)), "cancelled");
  assert.deepEqual(stopped.steps, ["progress closed", "record undelivered", "undelivered cancelled"]);
  assert.deepEqual(stopped.events(), []);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM usage WHERE channel_id = ?").get(stopped.facts.channelId)?.n, 1, "the run still cost what it cost");

  const automated = fixture();
  const facts = { ...automated.facts, automated: true, taskKind: "meeting-transcript" };
  await deliverTurn(answer, automated.delivery, facts, automated.surface, createTurnUsageBank<Answer>(facts));
  assert.equal(automated.steps.some(step => step.startsWith("memory review")), false);
  assert.deepEqual(getDb().prepare("SELECT task_kind FROM usage WHERE channel_id = ?").all(facts.channelId).map((row: Row) => row.task_kind), ["meeting-transcript"]);
});

// The race between a stop and a finishing turn (QA CAP-API-CONTROLS-01): the answer is claimed on
// the turn's queue handle just before the send (thread-turn-queue.ts claimFinish), and every stop
// door claims the same handle (claimStop). Whichever comes first wins; the other is told so.
test("a stop between the engine's result and the send wins: the answer is never sent, even where the surface did not see the stop", async () => {
  const q = createRunQueue({ waitNoticeMs: -1 });
  const handle = { aborted: false, runId: "race-before", controller: new AbortController() };
  await q.acquire("lifecycle::T1", handle);
  // The surface's own check reads nothing: only the claim on the handle stands between the stop
  // and the send.
  const f = fixture({}, { handle, cancelled: () => false });
  const answer: Answer = { content: "the answer", engine: "claude" };
  let verdict = "";
  const bank = async (result: Answer) => {
    // Usage is banked after the engine's final result and before the send: a stop lands here.
    verdict = q.stopActive("lifecycle::T1", "race-before");
    return createTurnUsageBank<Answer>(f.facts)(result);
  };
  assert.equal(await deliverTurn(answer, f.delivery, f.facts, f.surface, bank), "cancelled");
  assert.equal(verdict, "stopped", "the stop was answered as a stop");
  assert.equal(handle.aborted, true);
  assert.equal(f.steps.includes("sent"), false, "a stop acknowledged as stopped is never followed by the answer");
  assert.deepEqual(f.steps, ["progress closed", "record undelivered", "undelivered cancelled"]);
  q.release("lifecycle::T1", handle);
});

test("a stop that arrives while the answer is being sent stops nothing and is told the turn finished", async () => {
  const q = createRunQueue({ waitNoticeMs: -1 });
  const handle = { aborted: false, runId: "race-after", controller: new AbortController() };
  await q.acquire("lifecycle::T1", handle);
  const verdicts: unknown[] = [];
  const f = fixture({}, {
    handle,
    cancelled: () => handle.aborted,
    options: { signal: handle.controller.signal, cancelled: () => handle.aborted },
    send: async () => {
      // The send has started (the answer is claimed); a stop through any door arrives now.
      verdicts.push(q.stopActive("lifecycle::T1", "race-after"), q.abort("lifecycle::T1")?.finished);
      await tick();
      f.steps.push("sent");
    },
  });
  const answer: Answer = { content: "the answer", engine: "claude" };
  assert.equal(await deliverTurn(answer, f.delivery, f.facts, f.surface, createTurnUsageBank<Answer>(f.facts)), "delivered");
  assert.deepEqual(verdicts, ["finished", true], "every stop door is told the turn had finished");
  assert.equal(handle.aborted, false, "the finished turn is left alone");
  assert.equal(handle.controller.signal.aborted, false);
  assert.ok(f.steps.includes("sent"));
  assert.ok(f.steps.includes("record delivered"));
  q.release("lifecycle::T1", handle);
});

test("a failure is audited before the person is told, on every surface", async () => {
  const seen: string[] = [];
  const f = fixture({ reportFailure: () => { seen.push(`reported after ${f.events().join(",") || "nothing"}`); } });
  await settleRunError(new Error("boom"), f.facts, f.surface);
  assert.deepEqual(seen, ["reported after run_error"]);
  // The Audit feed has the error even when the notice itself cannot be posted.
  const unposted = fixture({ reportFailure: () => { throw new Error("thread is gone"); } });
  await assert.rejects(settleRunError(new Error("boom"), unposted.facts, unposted.surface), /thread is gone/);
  assert.deepEqual(unposted.events(), ["run_error"]);
});

test("a memory review that cannot be queued is logged by the surface, in its own words, and never fails the turn", async () => {
  const warned: string[] = [];
  const f = fixture({ warn: (what: string, error: Error) => { warned.push(`[testchat] ${what}: ${error.message}`); } },
    { memoryReview: () => { throw new Error("transcript unavailable"); } });
  const answer: Answer = { content: "the answer", engine: "claude" };
  assert.equal(await deliverTurn(answer, f.delivery, f.facts, f.surface, createTurnUsageBank<Answer>(f.facts)), "delivered");
  assert.deepEqual(warned, ["[testchat] memory review not queued: transcript unavailable"]);
});
