import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { runQueue } = await import("../src/gateway/thread-turn-owner.ts");
const { activityTurnProjection } = await import("../src/gateway/thread-turn-view.ts");
const { onThreadChanged } = await import("../src/gateway/thread-changes.js");

test("Activity snapshots expose current ownership and queue order only for visible native threads", async t => {
  const channel = "CROOM", thread = "44.001", key = "slug::44.001";
  const changes: string[] = [];
  const unsubscribe = onThreadChanged(({ channelId, threadTs }: { channelId: string; threadTs: string }) => changes.push(channelId + threadTs));
  t.after(unsubscribe);
  const voice = { authorId: "U_A", runId: "voice-id", origin: "voice_call", channelId: channel, threadKey: thread };
  const api = { ...voice, authorId: "ADMIN", runId: "api-id", origin: "api_foreground" };
  const text = { ...voice, authorId: "U_B", runId: "chat-id", origin: "slack_foreground" };
  const hidden = { ...api, runId: "silent-id", visible: false };
  const read = (status = "idle") => activityTurnProjection()(channel, thread, "U_B", status);
  await runQueue.acquire(key, voice);
  const waitApi = runQueue.acquire(key, api), waitHidden = runQueue.acquire(key, hidden), waitText = runQueue.acquire(key, text);
  const view = read();
  assert.equal(view.status, "working");
  assert.ok(view.workingSinceMs);
  assert.deepEqual(view.turnState?.active, { origin: "voice_call", mine: false });
  assert.deepEqual(view.turnState?.queued, [{ origin: "api_foreground", mine: false }, { origin: "slack_foreground", mine: true }]);
  assert.doesNotMatch(JSON.stringify(view), /U_A|U_B|ADMIN|voice-id|chat-id|api-id|silent-id/);
  assert.equal(read("waiting").status, undefined, "a pending question keeps its native Waiting status");
  runQueue.prioritizeQueued(key, text.runId);
  assert.deepEqual(read().turnState?.queued.map(q => q.origin), ["slack_foreground", "api_foreground"]);
  runQueue.release(key, voice);
  await waitText;
  assert.deepEqual(read().turnState?.active, { origin: "slack_foreground", mine: true });
  runQueue.release(key, text);
  await waitApi;
  runQueue.release(key, api);
  await waitHidden;
  assert.deepEqual(read(), {});
  const lastHint = changes.length;
  runQueue.release(key, hidden);
  assert.equal(changes.length, lastHint);
  assert.equal(changes.at(-1), channel + thread, "releasing the last visible turn wakes this thread");
});

test("a running turn outranks a stored Done or Later, and a turn that starts reopens the thread", async t => {
  const { onVisibleTurnStarted } = await import("../src/gateway/thread-turn-view.ts");
  const channel = "CDONE", thread = "55.001", key = "slug::55.001";
  const started: string[] = [];
  const off = onVisibleTurnStarted(({ channelId, threadTs }) => started.push(channelId + "/" + threadTs));
  t.after(() => { off(); });
  const run = { authorId: "U_A", runId: "done-run", origin: "loop_tick", channelId: channel, threadKey: thread };
  await runQueue.acquire(key, run);
  const read = (status: string) => activityTurnProjection()(channel, thread, "U_A", status);
  assert.equal(read("done").status, "working", "a running thread is never shown as done");
  assert.equal(read("done").completedMs, 0);
  assert.equal(read("later").status, "working");
  assert.equal(read("waiting").status, undefined);
  assert.deepEqual(started, [channel + "/" + thread], "the start is announced once per accepted run");
  runQueue.release(key, run);
  assert.deepEqual(started, [channel + "/" + thread]);
});

test("the continuation of a person's own turn after an approval is shown as any continuation", async () => {
  const channel = "CCONT", thread = "66.001", key = "slug::66.001";
  for (const origin of ["continuation", "approved_continuation"]) {
    const run = { authorId: "U_A", runId: `${origin}-id`, origin, channelId: channel, threadKey: thread };
    await runQueue.acquire(key, run);
    try {
      const view = activityTurnProjection()(channel, thread, "U_A", "idle");
      assert.deepEqual(view.turnState?.active, { origin: "continuation", mine: true }, origin);
      assert.equal(view.turnState?.label, "Continuation (yours)", origin);
    } finally { runQueue.release(key, run); }
  }
});
