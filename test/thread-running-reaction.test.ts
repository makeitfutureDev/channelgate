import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { startProgress } = await import("../src/slack/progress.js");
const { startRunningReaction, queueRunningReactionsForRecovery, retryRunningReactions, syncThreadStatusReaction, STATUS_REACTIONS } = await import("../src/slack/thread-running-reaction.ts");
const { indexSlackThread, setSlackThreadDone, setSlackThreadLater } = await import("../src/gateway/slack-threads.js");
const { syncThreadDoneMarker } = await import("../src/slack/thread-done-marker.js");

type Reaction = { name: string; timestamp: string; channel: string };

function fakeSlack() {
  const calls: Array<[string, Reaction]> = [];
  const reactions = {
    async add(args: Reaction) { calls.push(["add", args]); return { ok: true }; },
    async remove(args: Reaction) { calls.push(["remove", args]); return { ok: true }; },
  };
  const client = {
    reactions, apiCall: async () => ({ ok: true }),
    chatStream: () => ({ append: async () => {}, stop: async () => {} }),
    chat: { postMessage: async () => ({ ts: "200.2" }) },
  };
  return { calls, client };
}

test("progress marks the root once until every turn on it has finalized or stopped", async () => {
  const { client, calls } = fakeSlack();
  const args = { channel: "C1", timestamp: "100.1", name: "arrow_forward" };
  const first = startProgress("stream", client, args.channel, args.timestamp);
  const second = startProgress("stream", client, args.channel, args.timestamp);
  await turn();
  assert.deepEqual(calls, [["add", args]]);
  await first.finalize({ content: "Done." });
  await first.stop();
  assert.equal(calls.length, 1);
  await second.stop();
  await turn();
  assert.deepEqual(calls, [["add", args], ["remove", args]]);
  assert.equal(getDb().prepare("SELECT count(*) n FROM slack_running_reactions").get().n, 0);
});

test("a slow add finishes before removal; headless synthetic keys never call Slack", async () => {
  const { client, calls } = fakeSlack();
  let finishAdd!: () => void;
  const added = new Promise<void>((resolve) => { finishAdd = resolve; });
  const original = client.reactions.add;
  client.reactions.add = async args => { const result = await original(args); await added; return result; };
  startRunningReaction(client, "C2", "sched-synthetic")();
  const stop = startRunningReaction(client, "C2", "123.456::agent-1");
  await turn();
  stop();
  stop();
  assert.deepEqual(calls.map(([verb, args]) => [verb, args.timestamp]), [["add", "123.456"]]);
  finishAdd();
  await turn();
  assert.deepEqual(calls.map(([verb, args]) => [verb, args.timestamp]), [["add", "123.456"], ["remove", "123.456"]]);
});

test("a failed removal retries; boot clears an interrupted marker even without a run to replay", async () => {
  const { client, calls } = fakeSlack();
  const remove = client.reactions.remove;
  let refuse = true;
  client.reactions.remove = async args => {
    await remove(args);
    return refuse ? { ok: false, error: "ratelimited" } : { ok: true };
  };
  const stop = startRunningReaction(client, "C3", "60.1");
  await turn();
  stop();
  await turn();
  const db = getDb();
  assert.ok(db.prepare("SELECT retry_ms FROM slack_running_reactions WHERE channel_id='C3'").get().retry_ms > 0);
  refuse = false;
  await retryRunningReactions(client, Date.now() + 120_000);
  assert.equal(calls.filter(([verb]) => verb === "remove").length, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM slack_running_reactions").get().n, 0);
  db.prepare("INSERT INTO slack_running_reactions(channel_id, thread_ts, retry_ms) VALUES('C4', '61.2', NULL)").run();
  queueRunningReactionsForRecovery();
  await retryRunningReactions(client);
  assert.deepEqual(calls.at(-1), ["remove", { channel: "C4", timestamp: "61.2", name: "arrow_forward" }]);
  assert.equal(db.prepare("SELECT count(*) n FROM slack_running_reactions").get().n, 0);
});

test("native reconnect marks the active voice turn and a queued handoff keeps its reaction", async (t) => {
  const { runQueue } = await import("../src/gateway/thread-turn-owner.ts");
  const { observeRunningTurns } = await import("../src/slack/thread-running-reaction.ts");
  const { client, calls } = fakeSlack();
  let connected = false;
  const stopObserving = observeRunningTurns(() => connected ? client : null);
  t.after(stopObserving);
  const key = "workspace::70.2";
  const voice = { channelId: "C5", threadKey: "70.2", origin: "voice_call" };
  const chat = { ...voice, origin: "slack_foreground" };
  const foreign = { channelId: "teams:room", threadKey: "70.2", origin: "msteams_foreground" };
  await runQueue.acquire(key, voice);
  await runQueue.acquire("external", foreign);
  const waiting = runQueue.acquire(key, chat);
  await turn();
  assert.equal(getDb().prepare("SELECT retry_ms FROM slack_running_reactions WHERE channel_id='C5'").get()?.retry_ms, 0);
  connected = true;
  await retryRunningReactions(client);
  const args = { channel: "C5", timestamp: "70.2", name: "arrow_forward" };
  assert.deepEqual(calls, [["add", args]]);
  runQueue.release(key, voice);
  await waiting;
  await turn();
  assert.deepEqual(calls, [["add", args]]);
  connected = false;
  runQueue.release(key, chat);
  runQueue.release("external", foreign);
  await turn();
  connected = true;
  await retryRunningReactions(client);
  assert.deepEqual(calls, [["add", args], ["remove", args]]);
});

// A thread a person started, as the intake indexes it.
function personThread(channelId: string, ts: string, user = "UPENDING") {
  indexSlackThread({ channelId, slug: `slug-${channelId}`, root: { ts, user, text: "Please look at this" }, agentEngaged: true });
  return { channel: channelId, timestamp: ts };
}
const rowOf = (channel: string) => getDb().prepare("SELECT thread_ts, retry_ms, shown FROM slack_running_reactions WHERE channel_id=?").get(channel) as { thread_ts: string; retry_ms: number | null; shown: string } | undefined;
const names = (calls: Array<[string, Reaction]>) => calls.map(([verb, args]) => `${verb} ${args.name}`);
const RUNNING = STATUS_REACTIONS.running, PENDING = STATUS_REACTIONS.pending;

test("a finished thread a person started carries the pending marker until its next turn", async () => {
  assert.equal(PENDING, "large_orange_circle");
  const { client, calls } = fakeSlack();
  const at = personThread("CPEND1", "300.000100");
  const stop = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  assert.deepEqual(names(calls), [`add ${RUNNING}`]);
  stop();
  await turn();
  assert.deepEqual(names(calls), [`add ${RUNNING}`, `remove ${RUNNING}`, `add ${PENDING}`], "the arrow comes off, then the pending marker goes on");
  assert.deepEqual(calls.at(-1)![1], { ...at, name: PENDING });
  assert.deepEqual({ ...rowOf(at.channel) }, { thread_ts: at.timestamp, retry_ms: null, shown: "pending" });
  // The next turn in the thread: one marker at a time.
  const again = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  assert.deepEqual(names(calls).slice(3), [`remove ${PENDING}`, `add ${RUNNING}`]);
  assert.equal(rowOf(at.channel)!.shown, "running");
  again();
  await turn();
  assert.deepEqual(names(calls).slice(5), [`remove ${RUNNING}`, `add ${PENDING}`]);
});

test("a thread nobody can mark Done gets no pending marker: the agent's own post, a root the gateway never indexed", async () => {
  const { client, calls } = fakeSlack();
  // A bot-authored root (a schedule's post) has no starter.
  assert.equal(indexSlackThread({ channelId: "CPEND2", slug: "slug-CPEND2", root: { ts: "301.000100", bot_id: "B1", text: "Daily report" } }), null);
  for (const ts of ["301.000100", "302.000100"]) {
    const stop = startRunningReaction(client, "CPEND2", ts);
    await turn();
    stop();
    await turn();
  }
  assert.deepEqual(names(calls), [`add ${RUNNING}`, `remove ${RUNNING}`, `add ${RUNNING}`, `remove ${RUNNING}`]);
  assert.equal(rowOf("CPEND2"), undefined);
});

test("Done and Later take the pending marker off; Reopen and Resume put it back", async () => {
  const { client, calls } = fakeSlack();
  (client as any).auth = { test: async () => ({ ok: true, user_id: "UBOT" }) };
  const at = personThread("CPEND3", "303.000100");
  startRunningReaction(client, at.channel, at.timestamp)();
  await turn();
  assert.equal(rowOf(at.channel)!.shown, "pending");
  calls.length = 0;

  assert.equal(setSlackThreadDone(at.channel, at.timestamp, "UPENDING", true), true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(names(calls), ["add white_check_mark", `remove ${PENDING}`]);
  assert.equal(rowOf(at.channel), undefined);
  // A turn that ends in a thread marked Done leaves no pending marker behind.
  calls.length = 0;
  await syncThreadStatusReaction(client, at.channel, at.timestamp);
  assert.deepEqual(calls, []);

  assert.equal(setSlackThreadDone(at.channel, at.timestamp, "UPENDING", false), true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(names(calls), ["remove white_check_mark", `add ${PENDING}`]);
  assert.equal(rowOf(at.channel)!.retry_ms, null);

  calls.length = 0;
  assert.equal(setSlackThreadLater(at.channel, at.timestamp, "UPENDING", true), true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  // (The completion marker's own mirror cleanup is not this test's subject.)
  const own = () => names(calls).filter(name => !name.endsWith("white_check_mark"));
  assert.deepEqual(own(), ["add clock3", `remove ${PENDING}`]);
  assert.equal(rowOf(at.channel), undefined);
  calls.length = 0;
  assert.equal(setSlackThreadLater(at.channel, at.timestamp, "UPENDING", false), true);
  await syncThreadDoneMarker(client, at.channel, at.timestamp);
  assert.deepEqual(own(), ["remove clock3", `add ${PENDING}`]);
});

test("a restart turns an interrupted arrow into the pending marker and leaves settled pending markers alone", async () => {
  const { client, calls } = fakeSlack();
  const settled = personThread("CPEND4", "304.000100");
  startRunningReaction(client, settled.channel, settled.timestamp)();
  await turn();
  const interrupted = personThread("CPEND5", "305.000100");
  getDb().prepare("INSERT INTO slack_running_reactions(channel_id, thread_ts, retry_ms) VALUES(?,?,NULL)").run(interrupted.channel, interrupted.timestamp);
  calls.length = 0;
  queueRunningReactionsForRecovery();
  assert.equal(rowOf(settled.channel)!.retry_ms, null, "nothing to ask Slack again about");
  await retryRunningReactions(client);
  assert.deepEqual(calls, [["remove", { ...interrupted, name: RUNNING }], ["add", { ...interrupted, name: PENDING }]]);
  assert.deepEqual({ ...rowOf(interrupted.channel) }, { thread_ts: interrupted.timestamp, retry_ms: null, shown: "pending" });
});

test("a pending marker Slack cannot take is retried, and given up on when the root is gone", async () => {
  const { client, calls } = fakeSlack();
  let answer: { ok: boolean; error?: string } = { ok: false, error: "ratelimited" };
  const add = client.reactions.add;
  client.reactions.add = async args => { await add(args); return args.name === PENDING ? answer : { ok: true }; };
  const at = personThread("CPEND6", "306.000100");
  const stop = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  stop();
  await turn();
  assert.equal(rowOf(at.channel)!.shown, "pending");
  assert.ok(rowOf(at.channel)!.retry_ms! > Date.now(), "due again later");
  await retryRunningReactions(client, Date.now() + 120_000);
  assert.equal(names(calls).filter(name => name === `add ${PENDING}`).length, 2);
  assert.equal(names(calls).filter(name => name === `remove ${RUNNING}`).length, 1, "the arrow is not removed twice");
  answer = { ok: false, error: "message_not_found" };
  await retryRunningReactions(client, Date.now() + 240_000);
  assert.equal(rowOf(at.channel), undefined);
  // Already there counts as in place.
  const other = personThread("CPEND7", "307.000100");
  answer = { ok: false, error: "already_reacted" };
  startRunningReaction(client, other.channel, other.timestamp)();
  await turn();
  assert.equal(rowOf(other.channel)!.retry_ms, null);
});

test("without a connection the marker is owed, and written once Slack is back", async () => {
  const { client, calls } = fakeSlack();
  const at = personThread("CPEND8", "308.000100");
  await syncThreadStatusReaction(null, at.channel, at.timestamp);
  assert.deepEqual({ ...rowOf(at.channel) }, { thread_ts: at.timestamp, retry_ms: 0, shown: "pending" });
  await retryRunningReactions(client);
  assert.deepEqual(calls, [["add", { ...at, name: PENDING }]]);
  assert.equal(rowOf(at.channel)!.retry_ms, null);
});

test("a swap whose removal Slack refuses keeps the old marker's row and converges on the retry", async () => {
  const { client, calls } = fakeSlack();
  let refuse = "ratelimited";
  const remove = client.reactions.remove;
  client.reactions.remove = async args => { await remove(args); return args.name === PENDING && refuse ? { ok: false, error: refuse } : { ok: true }; };
  const at = personThread("CPEND9", "309.000100");
  startRunningReaction(client, at.channel, at.timestamp)();
  await turn();
  assert.deepEqual({ ...rowOf(at.channel) }, { thread_ts: at.timestamp, retry_ms: null, shown: "pending" });
  const stop = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  assert.deepEqual(names(calls), [`add ${PENDING}`, `remove ${PENDING}`], "no arrow beside a pending marker that is still there");
  assert.equal(rowOf(at.channel)!.shown, "pending", "the row still names the marker on the message");
  assert.ok(rowOf(at.channel)!.retry_ms! > Date.now());
  // An archived conversation can come back: its marker is not forgotten.
  refuse = "is_archived";
  await retryRunningReactions(client, Date.now() + 120_000);
  assert.equal(rowOf(at.channel)!.shown, "pending");
  refuse = "";
  await retryRunningReactions(client, Date.now() + 240_000);
  assert.deepEqual(names(calls).slice(-2), [`remove ${PENDING}`, `add ${RUNNING}`]);
  assert.deepEqual({ ...rowOf(at.channel) }, { thread_ts: at.timestamp, retry_ms: null, shown: "running" });
  stop();
  await turn();
});

test("a swap on a root that is gone drops the row and adds nothing", async () => {
  const { client, calls } = fakeSlack();
  const remove = client.reactions.remove;
  client.reactions.remove = async args => { await remove(args); return { ok: false, error: "message_not_found" }; };
  const at = personThread("CPEND10", "310.000100");
  startRunningReaction(client, at.channel, at.timestamp)();
  await turn();
  const stop = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  assert.deepEqual(names(calls), [`add ${PENDING}`, `remove ${PENDING}`]);
  assert.equal(rowOf(at.channel), undefined);
  stop();
  await turn();
});

test("a marker to take off while Slack is disconnected stays owed under its own name", async () => {
  const { client, calls } = fakeSlack();
  const at = personThread("CPEND11", "311.000100");
  startRunningReaction(client, at.channel, at.timestamp)();
  await turn();
  setSlackThreadDone(at.channel, at.timestamp, "UPENDING", true);
  await syncThreadStatusReaction(null, at.channel, at.timestamp);
  assert.deepEqual({ ...rowOf(at.channel) }, { thread_ts: at.timestamp, retry_ms: 0, shown: "pending" });
  await retryRunningReactions(client);
  assert.deepEqual(names(calls), [`add ${PENDING}`, `remove ${PENDING}`]);
  assert.equal(rowOf(at.channel), undefined);
});

test("a turn that starts while the pending marker is being written ends on the arrow", async () => {
  const { client, calls } = fakeSlack();
  const held: Array<() => void> = [];
  const add = client.reactions.add;
  client.reactions.add = async args => {
    if (args.name === PENDING && !held.length) await new Promise<void>(resolve => { held.push(resolve); });
    return add(args);
  };
  const at = personThread("CPEND12", "312.000100");
  const first = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  first();
  await turn();
  assert.equal(held.length, 1, "the pending marker's write is in flight");
  const second = startRunningReaction(client, at.channel, at.timestamp);
  held[0]();
  await turn();
  assert.deepEqual(names(calls), [`add ${RUNNING}`, `remove ${RUNNING}`, `add ${PENDING}`, `remove ${PENDING}`, `add ${RUNNING}`]);
  assert.deepEqual({ ...rowOf(at.channel) }, { thread_ts: at.timestamp, retry_ms: null, shown: "running" });
  second();
  await turn();
});

test("while a background job launched from the thread still works, the root keeps the working marker", async () => {
  const { toJson } = await import("../src/db/index.js");
  const { client, calls } = fakeSlack();
  const at = personThread("CPEND13", "313.000100");
  const job = (id: string, threadKey: string) => getDb().prepare("INSERT INTO bg_jobs(id,data) VALUES(?,?)")
    .run(id, toJson({ id, channelId: at.channel, threadKey, label: "long task" }));
  const stop = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  job("job-pend-13", at.timestamp);
  job("job-elsewhere", "999.000100");
  stop();
  await turn();
  assert.deepEqual(names(calls), [`add ${RUNNING}`], "the turn ended, the agent still works here: the arrow stays");
  assert.deepEqual({ shown: rowOf(at.channel)!.shown, retry_ms: rowOf(at.channel)!.retry_ms }, { shown: "running", retry_ms: null });
  // A pass while the job runs asks Slack nothing.
  await retryRunningReactions(client, Date.now() + 120_000);
  assert.equal(calls.length, 1);
  // After a restart the arrow is confirmed once and stays.
  queueRunningReactionsForRecovery();
  await retryRunningReactions(client, Date.now() + 120_000);
  assert.deepEqual(names(calls).slice(1), [`add ${RUNNING}`]);
  assert.equal(rowOf(at.channel)!.shown, "running");
  // Delivered with no turn to follow (its author may no longer use the conversation): the next
  // pass swaps the arrow for the waiting marker.
  getDb().prepare("DELETE FROM bg_jobs WHERE id='job-pend-13'").run();
  await retryRunningReactions(client, Date.now() + 240_000);
  assert.deepEqual(names(calls).slice(2), [`remove ${RUNNING}`, `add ${PENDING}`]);
  assert.equal(rowOf(at.channel)!.shown, "pending");
  assert.equal(rowOf(at.channel)!.retry_ms, null);
  // A job started while the waiting marker is up brings the arrow back at the thread's next
  // change, and its continuation turn keeps it.
  job("job-pend-13b", at.timestamp);
  await syncThreadStatusReaction(client, at.channel, at.timestamp);
  assert.deepEqual(names(calls).slice(4), [`remove ${PENDING}`, `add ${RUNNING}`]);
  const continuation = startRunningReaction(client, at.channel, at.timestamp);
  await turn();
  assert.equal(calls.length, 6, "the arrow is already there");
  getDb().prepare("DELETE FROM bg_jobs").run();
  continuation();
  await turn();
  assert.deepEqual(names(calls).slice(6), [`remove ${RUNNING}`, `add ${PENDING}`]);
});

test("a row kept without a marker by an earlier build gets the working marker while its job runs", async () => {
  const { toJson } = await import("../src/db/index.js");
  const { client, calls } = fakeSlack();
  const at = personThread("CPEND15", "315.000100");
  getDb().prepare("INSERT INTO bg_jobs(id,data) VALUES(?,?)").run("job-pend-15", toJson({ id: "job-pend-15", channelId: at.channel, threadKey: at.timestamp }));
  getDb().prepare("INSERT INTO slack_running_reactions(channel_id, thread_ts, retry_ms, shown, name) VALUES(?,?,?,'none','')").run(at.channel, at.timestamp, 1);
  await retryRunningReactions(client);
  assert.deepEqual(names(calls), [`add ${RUNNING}`]);
  getDb().prepare("DELETE FROM bg_jobs").run();
  await retryRunningReactions(client);
  assert.deepEqual(names(calls).slice(1), [`remove ${RUNNING}`, `add ${PENDING}`]);
});

test("a background job in the agent's own thread keeps the working marker, and nothing follows it", async () => {
  const { toJson } = await import("../src/db/index.js");
  const { client, calls } = fakeSlack();
  getDb().prepare("INSERT INTO bg_jobs(id,data) VALUES(?,?)").run("job-bot-root", toJson({ id: "job-bot-root", channelId: "CPEND14", threadKey: "314.000100" }));
  const stop = startRunningReaction(client, "CPEND14", "314.000100");
  await turn();
  stop();
  await turn();
  assert.deepEqual(names(calls), [`add ${RUNNING}`]);
  getDb().prepare("DELETE FROM bg_jobs").run();
  await retryRunningReactions(client);
  assert.deepEqual(names(calls).slice(1), [`remove ${RUNNING}`]);
  assert.equal(rowOf("CPEND14"), undefined);
});
