// One restart rule on the durable intake of Teams and Google Chat: a turn that was running when
// the daemon stopped is re-run once, a second interruption is reported, a stopped turn is never
// re-run, and queued events still resume in order behind it.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const [{ getDb, toJson }, inboxModule, answers, { runQueue }, { conversationTurn }, { googleChatAdapter }] = await Promise.all([
  import("../src/db/index.js"), import("../src/platforms/durable-inbox.js"), import("../src/gateway/turn-answer.ts"),
  import("../src/gateway/thread-turn-owner.ts"), import("../src/platforms/conversation-turn.ts"),
  import("../src/platforms/googlechat.js"),
]);
// The module's option types are inferred from its JavaScript defaults; the tests pass fuller handlers.
const createDurableInbox = inboxModule.createDurableInbox as unknown as (options: Record<string, unknown>) => {
  start(): void; stop(): void; accept(event: { id: string; conversationId: string; payload: unknown }): unknown };
const { currentInboundRequestId, currentInboundRerun, inboundRequestId, markInboundTurnStarted } = answers;

type Row = { status: string; data: string };
const row = (namespace: string, id: string) => getDb().prepare("SELECT status, data FROM inbound_events WHERE namespace = ? AND event_id = ?").get(namespace, id) as Row | undefined;
const stored = (namespace: string, id: string) => JSON.parse(row(namespace, id)?.data || "{}");
function seed(namespace: string, id: string, status: string, data: object, conversation = "A") {
  getDb().prepare("INSERT INTO inbound_events(namespace,event_id,conversation_id,status,created_ms,owner,data) VALUES(?,?,?,?,?,'previous-process',?)")
    .run(namespace, id, conversation, status, Date.now(), toJson(data));
}
async function until(predicate: () => boolean, what: string) {
  for (let count = 0; count < 300 && !predicate(); count++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), `did not reach: ${what}`);
}
const quiet = { error() {}, warn() {} };
// Each inbox stands for one daemon process; `dying` makes its handler failure a forced exit.
function daemon(namespace: string, options: Record<string, unknown>) {
  const state = { dying: false };
  const inbox = createDurableInbox({ namespace, log: quiet, concurrencyGroup: randomUUID(), rerunInterrupted: () => true,
    forceStopping: () => state.dying, ...options });
  return { inbox, state };
}

test("a turn running at a restart is re-run exactly once, and a restart during the re-run is reported", async () => {
  const namespace = `rerun-${randomUUID()}`;
  const runs: Array<{ payload: unknown; rerun: boolean }> = [], notices: Array<{ payload: unknown; context: unknown }> = [];
  const handle = (state: { dying: boolean }) => async (payload: unknown) => {
    runs.push({ payload, rerun: currentInboundRerun() });
    markInboundTurnStarted();
    state.dying = true;
    throw new Error("engine killed by the final sweep");
  };
  const interrupted = async (payload: unknown, context: unknown) => { notices.push({ payload, context }); };

  const first = { dying: false };
  const firstInbox = createDurableInbox({ namespace, log: quiet, concurrencyGroup: randomUUID(), rerunInterrupted: () => true,
    forceStopping: () => first.dying, handle: handle(first), interrupted });
  firstInbox.start();
  firstInbox.accept({ id: "m1", conversationId: "A", payload: { text: "deploy" } });
  await until(() => runs.length === 1, "first run");
  await new Promise(resolve => setTimeout(resolve, 10));
  firstInbox.stop();
  assert.equal(row(namespace, "m1")?.status, "running", "a forced exit leaves the turn's row running");
  assert.equal(stored(namespace, "m1").inboxTurn, 1);
  assert.equal(runs[0].rerun, false);

  const second = { dying: false };
  const secondInbox = createDurableInbox({ namespace, log: quiet, concurrencyGroup: randomUUID(), rerunInterrupted: () => true,
    forceStopping: () => second.dying, handle: handle(second), interrupted });
  secondInbox.start();
  await until(() => runs.length === 2, "the re-run");
  await new Promise(resolve => setTimeout(resolve, 10));
  secondInbox.stop();
  assert.deepEqual(runs[1], { payload: { text: "deploy" }, rerun: true }, "the handler gets the original payload, marked as the re-run");
  assert.equal(stored(namespace, "m1").inboxRerun, "used", "the one re-run is spent before the handler starts");
  assert.equal(notices.length, 0);

  const third = { dying: false };
  const thirdInbox = createDurableInbox({ namespace, log: quiet, concurrencyGroup: randomUUID(), rerunInterrupted: () => true,
    forceStopping: () => third.dying, handle: handle(third), interrupted });
  thirdInbox.start();
  await until(() => row(namespace, "m1")?.status === "done", "the report");
  thirdInbox.stop();
  assert.equal(runs.length, 2, "a second restart never re-runs again");
  assert.deepEqual(notices, [{ payload: { text: "deploy" }, context: { rerunAttempted: true } }]);
});

test("only a started turn of an inbox that opted in is re-run; everything else keeps the report", async () => {
  const cases = [
    { name: "no turn had started", data: { text: "/model" }, options: {} },
    { name: "the inbox did not opt in", data: { text: "x", inboxTurn: 1 }, options: { rerunInterrupted: null } },
    { name: "the payload is excluded", data: { text: "x", fork: { id: "f" }, inboxTurn: 1 }, options: { rerunInterrupted: (payload: { fork?: unknown }) => !payload.fork } },
  ];
  for (const item of cases) {
    const namespace = `rerun-${randomUUID()}`;
    const runs: unknown[] = [], notices: unknown[] = [];
    seed(namespace, "m1", "running", item.data);
    const { inbox } = daemon(namespace, { handle: async (payload: unknown) => { runs.push(payload); },
      interrupted: async (payload: unknown, context: unknown) => { notices.push([payload, context]); }, ...item.options });
    inbox.start();
    await until(() => row(namespace, "m1")?.status === "done", item.name);
    inbox.stop();
    assert.equal(runs.length, 0, item.name);
    const { inboxTurn: _turn, ...payload } = item.data as Record<string, unknown>;
    assert.deepEqual(notices, [[payload, { rerunAttempted: false }]], item.name);
  }
});

test("a handler that fails while the daemon stays up is reported, also after a later restart", async () => {
  const namespace = `rerun-${randomUUID()}`;
  let runs = 0, failNotice = true;
  const notices: unknown[] = [];
  const options = {
    handle: async () => { runs += 1; markInboundTurnStarted(); throw new Error("tool failed"); },
    interrupted: async (_payload: unknown, context: unknown) => { if (failNotice) throw new Error("surface down"); notices.push(context); },
  };
  const first = daemon(namespace, options);
  first.inbox.start();
  first.inbox.accept({ id: "m1", conversationId: "A", payload: { text: "x" } });
  await until(() => row(namespace, "m1")?.status === "notice_failed", "failed notice");
  first.inbox.stop();
  failNotice = false;
  const second = daemon(namespace, options);
  second.inbox.start();
  await until(() => row(namespace, "m1")?.status === "done", "notice after restart");
  second.inbox.stop();
  assert.equal(runs, 1);
  assert.deepEqual(notices, [{ rerunAttempted: false }]);
});

test("a restart while a failed handler's report is being posted never re-runs it", async () => {
  const namespace = `rerun-${randomUUID()}`;
  let runs = 0;
  const notices: unknown[] = [];
  const handle = async () => { runs += 1; markInboundTurnStarted(); throw new Error("tool failed"); };
  // The daemon exits while the notice of the failed handler is in flight.
  const first = daemon(namespace, { handle, interrupted: async () => { first.state.dying = true; throw new Error("connection closed by the exit"); } });
  first.inbox.start();
  first.inbox.accept({ id: "m1", conversationId: "A", payload: { text: "x" } });
  await until(() => first.state.dying, "notice in flight");
  await new Promise(resolve => setTimeout(resolve, 10));
  first.inbox.stop();
  assert.equal(row(namespace, "m1")?.status, "running", "the notice claim is still on disk");
  assert.deepEqual(stored(namespace, "m1"), { text: "x" }, "and no longer reads as a running turn");

  const second = daemon(namespace, { handle, interrupted: async (_payload: unknown, context: unknown) => { notices.push(context); } });
  second.inbox.start();
  await until(() => row(namespace, "m1")?.status === "done", "the report");
  second.inbox.stop();
  assert.equal(runs, 1, "a failed handler is reported, never repeated");
  assert.deepEqual(notices, [{ rerunAttempted: false }]);
});

test("a row that was only reported keeps no turn mark for a later start", async () => {
  // Excluded from the re-run by its payload, then the daemon exits during its notice.
  const namespace = `rerun-${randomUUID()}`;
  seed(namespace, "m1", "running", { text: "x", fork: { id: "f" }, inboxTurn: 1 });
  const rerunInterrupted = (payload: { fork?: unknown }) => !payload.fork;
  const first = daemon(namespace, { rerunInterrupted, handle: async () => assert.fail("never run"),
    interrupted: async () => { first.state.dying = true; throw new Error("exit"); } });
  first.inbox.start();
  await until(() => first.state.dying, "notice in flight");
  await new Promise(resolve => setTimeout(resolve, 10));
  first.inbox.stop();
  assert.deepEqual(stored(namespace, "m1"), { text: "x", fork: { id: "f" } });
});

test("a re-run whose handler fails on its own is reported as a failure, not as interrupted again", async () => {
  const namespace = `rerun-${randomUUID()}`;
  let runs = 0;
  const notices: unknown[] = [];
  seed(namespace, "m1", "running", { text: "x", inboxTurn: 1 });
  const { inbox } = daemon(namespace, {
    handle: async () => { runs += 1; assert.equal(currentInboundRerun(), true); markInboundTurnStarted(); throw new Error("answer could not be delivered"); },
    interrupted: async (_payload: unknown, context: unknown) => { notices.push(context); } });
  inbox.start();
  await until(() => row(namespace, "m1")?.status === "done", "the report");
  inbox.stop();
  assert.equal(runs, 1);
  assert.deepEqual(notices, [{ rerunAttempted: false }]);
});

test("a turn the person stopped is never re-run", async () => {
  const namespace = `rerun-${randomUUID()}`, key = `stopped::${randomUUID()}`;
  let runs = 0;
  const notices: unknown[] = [];
  const options = {
    handle: async () => {
      runs += 1;
      markInboundTurnStarted();
      const id = currentInboundRequestId()!;
      const handle = { runId: id, durable: true, controller: new AbortController(), aborted: false };
      await runQueue.acquire(key, handle);
      assert.equal(runQueue.stopActive(key, id), "stopped");
      runQueue.release(key, handle);
      first.state.dying = true;
      throw new Error("daemon exits right after the stop");
    },
    interrupted: async (_payload: unknown, context: unknown) => { notices.push(context); },
  };
  const first = daemon(namespace, options);
  first.inbox.start();
  first.inbox.accept({ id: "m1", conversationId: "A", payload: { text: "x" } });
  await until(() => runs === 1 && row(namespace, "m1")?.status === "done", "stop closes the row");
  await new Promise(resolve => setTimeout(resolve, 10));
  first.inbox.stop();
  const second = daemon(namespace, options);
  second.inbox.start();
  await new Promise(resolve => setTimeout(resolve, 40));
  second.inbox.stop();
  assert.equal(runs, 1);
  assert.deepEqual(notices, []);
  // The stop's receipt also refuses a recovery claim, whatever became of the intake row.
  await assert.rejects(runQueue.acquire(key, { runId: inboundRequestId(namespace, "m1"), durable: true, recovery: true }), { name: "DuplicateTurnRequest" });
});

test("a re-run reclaims its interrupted receipt, which an ordinary duplicate cannot", async () => {
  const key = `receipt::${randomUUID()}`, runId = inboundRequestId("rerun-receipts", randomUUID());
  const before = { runId, durable: true };
  await runQueue.acquire(key, before);
  // The in-memory slot is gone with the process, and boot reconciliation marks the receipt.
  runQueue.release(key, before);
  getDb().prepare("UPDATE thread_turn_receipts SET state='interrupted' WHERE owner_key=? AND request_id=?").run(key, runId);
  await assert.rejects(runQueue.acquire(key, { runId, durable: true }), { name: "DuplicateTurnRequest" });
  const again = { runId, durable: true, recovery: true };
  assert.equal(await runQueue.acquire(key, again), false);
  runQueue.release(key, again);
});

test("queued events resume in order behind the re-run", async () => {
  const namespace = `rerun-${randomUUID()}`;
  const order: string[] = [];
  seed(namespace, "a1", "running", { id: "a1", inboxTurn: 1 }, "A");
  seed(namespace, "a2", "queued", { id: "a2" }, "A");
  seed(namespace, "a3", "queued", { id: "a3" }, "A");
  seed(namespace, "b1", "queued", { id: "b1" }, "B");
  const { inbox } = daemon(namespace, {
    handle: async (payload: { id: string }) => { await new Promise(resolve => setTimeout(resolve, payload.id === "a1" ? 20 : 1)); order.push(`${payload.id}${currentInboundRerun() ? ":rerun" : ""}`); },
    interrupted: async () => assert.fail("nothing is reported"),
  });
  inbox.start();
  await until(() => order.length === 4, "all four events");
  inbox.stop();
  assert.deepEqual(order.filter(id => id.startsWith("a")), ["a1:rerun", "a2", "a3"], "the conversation keeps its order");
  assert.ok(order.includes("b1"));
  for (const id of ["a1", "a2", "a3", "b1"]) assert.equal(row(namespace, id)?.status, "done");
});

test("the re-run tells the thread in Slack's words and claims its turn as a recovery", async () => {
  const posts: Array<{ text: string; threadKey: string }> = [];
  const executed: Array<Record<string, unknown>> = [];
  const connector = { platform: "googlechat", async post(payload: { text: string; threadKey: string }) { posts.push(payload); return { messageId: `m${posts.length}` }; },
    async edit() {}, async remove() {} };
  const message = { conversationId: "googlechat:spaces/A", rawConversationId: "spaces/A", threadKey: "spaces/A/threads/t", userId: "users/1", attachments: [], text: "deploy" };
  const controls = { async execute(args: Record<string, unknown>) { executed.push(args); return (args.work as (signal: AbortSignal) => Promise<unknown>)(new AbortController().signal); } };
  const turn = conversationTurn({ connector, adapter: googleChatAdapter, message, entry: { slug: "space-a" }, meta: {}, sessionKey: "spaces/A/threads/t",
    controls, log: quiet, run: async () => ({}), voice: async () => ({}), rememberReply() {}, replyMenu: () => null, reply: async () => {} } as never);
  const scope = { namespace: "rerun-turn", eventId: "e1", owner: "o" };
  await answers.withInboundAnswerScope({ ...scope, rerun: true }, () => turn.withQueue(undefined, async lane => { await lane.progress.stop(); return { skipped: "test" }; }));
  assert.equal(executed[0].recovery, true);
  assert.equal(executed[0].requestId, inboundRequestId("rerun-turn", "e1"));
  assert.equal(posts[0].text, "🔁 I was interrupted by a gateway restart while working on your last message — picking it back up now…");
  assert.equal(posts[0].threadKey, "spaces/A/threads/t");
  assert.equal(posts.length, 2, "then the usual working message");

  posts.length = 0;
  await answers.withInboundAnswerScope(scope, () => turn.withQueue(undefined, async lane => { await lane.progress.stop(); return { skipped: "test" }; }));
  assert.equal(executed[1].recovery, false);
  assert.equal(posts.length, 1, "an ordinary turn posts only its working message");
});

test("the re-run's notice replaces the working message the interrupted run left behind", async () => {
  const posts: Array<{ text: string }> = [], edits: Array<Record<string, unknown>> = [];
  let editFails = false;
  const connector = { platform: "googlechat", async post(payload: { text: string }) { posts.push(payload); return { messageId: `m${posts.length}` }; },
    async edit(payload: Record<string, unknown>) { if (editFails) throw new Error("message is gone"); edits.push(payload); }, async remove() {} };
  const message = { conversationId: "googlechat:spaces/B", rawConversationId: "spaces/B", threadKey: "spaces/B/threads/t", userId: "users/1", attachments: [], text: "deploy" };
  const controls = { async execute(args: Record<string, unknown>) { return (args.work as (signal: AbortSignal) => Promise<unknown>)(new AbortController().signal); } };
  const turn = conversationTurn({ connector, adapter: googleChatAdapter, message, entry: { slug: "space-b" }, meta: {}, sessionKey: "spaces/B/threads/t",
    controls, log: quiet, run: async () => ({}), voice: async () => ({}), rememberReply() {}, replyMenu: () => null, reply: async () => {},
    interruptedWorking: { conversationId: "spaces/B", messageId: "old-working" } } as never);
  const scope = { namespace: "rerun-turn", eventId: "e2", owner: "o" };
  const once = (rerun: boolean) => answers.withInboundAnswerScope({ ...scope, rerun }, () => turn.withQueue(undefined, async lane => { await lane.progress.stop(); return { skipped: "test" }; }));
  await once(true);
  assert.deepEqual(edits, [{ conversationId: "spaces/B", messageId: "old-working", text: "🔁 I was interrupted by a gateway restart while working on your last message — picking it back up now…" }]);
  assert.equal(posts.length, 1, "only the new working message is posted");

  // The old message cannot be edited any more: the notice is posted instead.
  editFails = true; posts.length = 0;
  await once(true);
  assert.match(posts[0].text, /picking it back up now/);
  assert.equal(posts.length, 2);

  // An ordinary turn never touches a remembered working message.
  editFails = false; edits.length = 0; posts.length = 0;
  await once(false);
  assert.equal(edits.length, 0);
  assert.equal(posts.length, 1);
});
