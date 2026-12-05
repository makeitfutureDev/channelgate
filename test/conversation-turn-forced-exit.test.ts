// A turn the final sweep of a daemon exit ended does not answer with the shutdown error: it
// rethrows, so its durable row stays `running` and the next start re-runs it. The exit phase is a
// process-wide flag that never clears, which is why these cases have a file of their own.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const [{ conversationTurn }, { googleChatAdapter }, { performShutdown, isForceStopping }, { STEERED }] = await Promise.all([
  import("../src/platforms/conversation-turn.ts"), import("../src/platforms/googlechat.js"),
  import("../src/gateway/shutdown.js"), import("../src/platforms/conversation-controls.js"),
]);

const quiet = { error() {}, warn() {}, info() {}, log() {} };
function fixture() {
  const posts: Array<{ text: string }> = [], edits: Array<{ text: string; messageId: string }> = [];
  let stopped = 0;
  const connector = { platform: "googlechat", capabilities: googleChatAdapter.capabilities,
    async post(payload: { text: string }) { posts.push(payload); return { messageId: `m${posts.length}` }; },
    async edit(payload: { text: string; messageId: string }) { edits.push(payload); }, async remove() {} };
  const message = { conversationId: "googlechat:spaces/F", rawConversationId: "spaces/F", threadKey: "spaces/F/threads/t", userId: "users/1", attachments: [], text: "deploy" };
  const turn = conversationTurn({ connector, adapter: googleChatAdapter, message, entry: { slug: "space-f" }, meta: {}, sessionKey: "spaces/F/threads/t",
    controls: { async execute() {} }, log: quiet, run: async () => ({}), voice: async () => ({}), rememberReply() {}, replyMenu: () => null, reply: async () => {} } as never);
  const lane = (signal: AbortSignal) => ({ signal, progress: { async stop() { stopped += 1; } }, placeholder: { messageId: "working", conversationId: "spaces/F", threadKey: "spaces/F/threads/t" } }) as never;
  const said = () => [...posts, ...edits].map(payload => payload.text);
  return { turn, lane, said, stops: () => stopped };
}
const error = new Error("engine process ended");

test("a failed run answers with its error while the daemon is up", async () => {
  assert.equal(isForceStopping(), false);
  const f = fixture();
  const outcome = await f.turn.onRunError!(error, f.lane(new AbortController().signal), undefined);
  assert.deepEqual(outcome, { error });
  assert.deepEqual(f.said(), ["⚠️ engine process ended"]);
});

test("in the exit's final sweep a failed run rethrows and answers nothing; a stopped or steered one still answers", async () => {
  // The real exit sequence with nothing to drain or sweep, up to (not including) process.exit.
  await performShutdown({ reason: "test exit", drainTimeoutMs: 0, killAfterMs: 0, disconnectTimeoutMs: 0,
    stopMonitoring: async () => {}, getActivity: () => ({ total: 0, queued: 0, cold: 0, warmPending: 0, warmProcesses: 0 }),
    sweepWarm: () => 0, sweepCold: () => 0, sweepWarmFinal: () => 0, sweepColdFinal: () => 0,
    exit: (() => {}) as never, logger: quiet as never, sleep: (async () => {}) as never });
  assert.equal(isForceStopping(), true);

  const swept = fixture();
  await assert.rejects(async () => swept.turn.onRunError!(error, swept.lane(new AbortController().signal), undefined), error);
  assert.deepEqual(swept.said(), [], "a transient shutdown error is not an answer");
  assert.equal(swept.stops(), 1, "its progress updates stop");

  const stopped = fixture(), stop = new AbortController();
  stop.abort();
  assert.deepEqual(await stopped.turn.onRunError!(new Error("stopped"), stopped.lane(stop.signal), undefined), { error: new Error("stopped") });
  assert.deepEqual(stopped.said(), ["Stopped."]);

  const steered = fixture(), steer = new AbortController();
  steer.abort(STEERED);
  assert.deepEqual(await steered.turn.onRunError!(new Error("stopped"), steered.lane(steer.signal), undefined), { skipped: "steered" });
  assert.match(steered.said()[0], /Interrupted to answer your newer message/);
});
