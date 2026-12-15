import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { runQueue, turnReceipt } = await import("../src/gateway/thread-turn-owner.ts");
const { recordActiveRun, listActiveRuns, reserveRecoveryRuns } = await import("../src/gateway/active-runs.js");
const { hasCompletedMessage } = await import("../src/gateway/message-receipts.ts");
const { canMergeQueuedRun, mergeQueuedRun } = await import("../src/gateway/queued-run-merge.ts");

async function fixture(t: any, changes: Record<string, unknown> = {}) {
  const key = t.name;
  const active = { runId: `${key}:active`, authorId: "sender", controller: new AbortController() };
  await runQueue.acquire(key, active);
  const records = ["first", "second", "last"].map((part, i) => ({ id: `${key}:${part}`, authorId: "sender", channelId: key,
    threadKey: key, slug: key, slackMessageTs: String(i), mergeable: true, request: part, text: `provenance\n${part}`,
    attachments: [`/${part}`, "/shared"], ...(i === 1 ? changes : {}) }));
  const handles = records.map(rec => ({ runId: rec.id, authorId: rec.authorId, durable: true, queuedInput: rec, stoppedPrompt: rec.request, attachments: rec.attachments }));
  const waiting = records.map((rec, i) => { recordActiveRun(rec.id, rec); return runQueue.acquire(key, handles[i]); });
  t.after(async () => { runQueue.abort(key); runQueue.release(key, active); await Promise.all(waiting); });
  return { key, active, records, handles };
}

test("merge commits one ordered payload and files, keeps FIFO and active run, and fences redelivery", async t => {
  const f = await fixture(t);
  const sourceId = f.records[1].id;
  assert.equal(canMergeQueuedRun(f.key, sourceId), true);
  assert.equal(mergeQueuedRun(f.key, sourceId), true);
  const durable = listActiveRuns().find((r: any) => r.id === f.records[0].id);
  assert.match(durable.request, /^first[\s\S]*second$/);
  assert.match(durable.text, /^provenance\nfirst[\s\S]*second$/);
  assert.deepEqual(durable.attachments, ["/first", "/shared", "/second"]);
  assert.equal(f.handles[0].stoppedPrompt, durable.request);
  assert.deepEqual(f.handles[0].attachments, durable.attachments);
  assert.equal(f.handles[0].queuedInput.request, durable.request, "waiting runner sees the committed payload");
  assert.equal(listActiveRuns().some((r: any) => r.id === sourceId), false);
  assert.equal(turnReceipt(f.key, sourceId)?.state, "cancelled");
  assert.equal(hasCompletedMessage(f.key, "1"), true);
  assert.deepEqual(runQueue.snapshot(f.key).queued.map(r => r.requestId), [f.records[0].id, f.records[2].id]);
  assert.equal(f.active.controller.signal.aborted, false);
  assert.equal(mergeQueuedRun(f.key, sourceId), false, "a repeated merge cannot append twice");
  assert.equal(canMergeQueuedRun(f.key, f.records[0].id), false, "never merge into the running request");
});

for (const changes of [{ privateAccess: true }, { authorId: "another" }, { mergeable: false }, { threadKey: "elsewhere" }, { channelId: "elsewhere" }]) {
  test(`incompatible queued requests keep their separate slots: ${JSON.stringify(changes)}`, async t => {
    const f = await fixture(t, changes);
    const before = listActiveRuns();
    assert.equal(canMergeQueuedRun(f.key, f.records[1].id), false);
    assert.equal(mergeQueuedRun(f.key, f.records[1].id), false);
    assert.deepEqual(listActiveRuns(), before);
    assert.equal(runQueue.count(f.key), 4);
  });
}

test("a failed durable receipt rolls back both payloads and leaves the source waiting", async t => {
  const f = await fixture(t);
  const before = listActiveRuns();
  const db = getDb();
  db.exec("CREATE TEMP TRIGGER fail_merge_receipt BEFORE UPDATE ON thread_turn_receipts WHEN NEW.state='cancelled' BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END");
  try { assert.throws(() => mergeQueuedRun(f.key, f.records[1].id), /fixture receipt failure/); }
  finally { db.exec("DROP TRIGGER fail_merge_receipt"); }
  assert.deepEqual(listActiveRuns(), before);
  assert.equal(runQueue.count(f.key), 4);
  assert.equal(runQueue.isQueued(f.key, f.records[1].id), true);
  assert.equal(f.handles[0].queuedInput.request, "first");
  assert.equal(hasCompletedMessage(f.key, "1"), false);
});

test("restart reservations share the merged payload and a predecessor that starts cannot receive a merge", async t => {
  const key = t.name;
  const rows = ["active", "previous", "source"].map(part => ({ id: `${key}:${part}`, slug: key, threadKey: key,
    channelId: key, authorId: "sender", mergeable: true, text: part, request: part, attachments: [] }));
  const reserved = reserveRecoveryRuns(rows);
  t.after(async () => { runQueue.abort(key + "::" + key); runQueue.release(key + "::" + key, reserved[0].handle); await Promise.all(reserved.map(r => r.acquired)); });
  const owner = reserved[0].runKey;
  assert.equal(mergeQueuedRun(owner, rows[2].id), true);
  assert.match(reserved[1].rec.request, /previous[\s\S]*source$/);
  runQueue.release(owner, reserved[0].handle);
  assert.equal(canMergeQueuedRun(owner, rows[1].id), false);
  assert.equal(mergeQueuedRun(owner, rows[1].id), false);
  runQueue.release(owner, reserved[1].handle);
});


test("a source that starts during merge authority lookup gets a terminal answer", async () => {
  const { answerQueueChoice, QUEUE_DONE_TEXT } = await import("../src/platforms/queue-choice.ts");
  let started = false;
  const answer = await answerQueueChoice({ action: "queue.merge", data: { q: "run", e: "source" },
    conversationId: "room", actorId: "sender", lanes: new Set(["run"]), auditEvent: "merge_race_test",
    store: { queuedEvent: () => ({ status: started ? "started" : "queued", conversationId: "room", authorId: "sender" }),
      mergeQueuedEvent: () => { started = true; return false; }, cancelQueuedEvent: () => false, queuedAhead: () => [], prioritizeQueuedEvent: () => false },
    conversation: { steerState: () => "own", steer: () => "steered" } });
  assert.equal(answer.final, true);
  assert.equal(answer.text, QUEUE_DONE_TEXT);
  assert.equal(answer.outcome, "not-queued");
});
