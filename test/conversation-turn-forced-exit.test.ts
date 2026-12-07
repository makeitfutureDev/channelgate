// A turn the final sweep of a daemon exit ended does not answer with the shutdown error: it
// rethrows, so its durable row stays `running` and the next start re-runs it. The exit phase is a
// process-wide flag that never clears, which is why these cases have a file of their own.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const [{ conversationTurn }, { googleChatAdapter }, { performShutdown, isForceStopping }, { STEERED }, { harnessSwitchChoices }, { settleRunError }] = await Promise.all([
  import("../src/platforms/conversation-turn.ts"), import("../src/platforms/googlechat.js"),
  import("../src/gateway/shutdown.js"), import("../src/platforms/conversation-controls.js"),
  import("../src/platforms/harness-switch-choice.ts"), import("../src/gateway/turn-lifecycle.ts"),
]);
const [{ QuestionAccessLost, QUESTION_ACCESS_LOST_TEXT }, { readEvents }] = await Promise.all([
  import("../src/platforms/question-forms.ts"), import("../src/util/logger.js"),
]);
const runErrors = () => (readEvents({ limit: 500 }) as Array<{ event: string }>).filter(row => row.event === "run_error" || row.event === "run_ask_switch").length;

const quiet = { error() {}, warn() {}, info() {}, log() {} };
// `asking`: the surface's "ask before switching harness" card is on for this turn.
function fixture({ asking = false } = {}) {
  const cards: Array<{ choiceId: string; text: string }> = [];
  const posts: Array<{ text: string }> = [], edits: Array<{ text: string; messageId: string }> = [];
  let stopped = 0;
  const diagnosed: Array<Record<string, unknown>> = [];
  const connector = { platform: "googlechat", capabilities: googleChatAdapter.capabilities,
    async post(payload: { text: string }) { posts.push(payload); return { messageId: `m${posts.length}` }; },
    async edit(payload: { text: string; messageId: string }) { edits.push(payload); }, async remove() {} };
  const message = { conversationId: "googlechat:spaces/F", rawConversationId: "spaces/F", threadKey: "spaces/F/threads/t", userId: "users/1", attachments: [], text: "deploy" };
  const turn = conversationTurn({ connector, adapter: googleChatAdapter, message, entry: { slug: "space-f" }, meta: {}, sessionKey: "spaces/F/threads/t",
    controls: { async execute() {} }, log: quiet, run: async () => ({}), voice: async () => ({}), rememberReply() {}, replyMenu: () => null, reply: async () => {},
    diagnoseRunError: (args: Record<string, unknown>) => { diagnosed.push(args); },
    ...(asking ? { askHarnessSwitch: async (card: { choiceId: string; text: string }) => { cards.push(card); }, harnessReplay: { payload: { event: "original" } } } : {}) } as never);
  const lane = (signal: AbortSignal) => ({ signal, progress: { async stop() { stopped += 1; } }, placeholder: { messageId: "working", conversationId: "spaces/F", threadKey: "spaces/F/threads/t" } }) as never;
  const said = () => [...posts, ...edits].map(payload => payload.text);
  // What the shared lifecycle makes of a failed run, through this surface's ports.
  const failed = (err: unknown, signal: AbortSignal) => settleRunError(err, turn.facts, turn.surface(lane(signal), undefined));
  return { turn, lane, failed, said, cards, diagnosed, stops: () => stopped };
}
const error = new Error("engine process ended");
// A replay-safe provider failure the run handed back to the person (run.js `askFallback`).
const limit = () => Object.assign(new Error("Claude usage limit reached"), {
  details: { engine: "claude", providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, askFallback: { to: "codex", kind: "usage_limit" } } });

test("a failure left to the person posts the harness-switch card while the daemon is up", async () => {
  assert.equal(isForceStopping(), false);
  const f = fixture({ asking: true }), before = harnessSwitchChoices.size();
  assert.deepEqual(await f.failed(limit(), new AbortController().signal), { skipped: "harness-switch-ask" });
  assert.equal(f.cards.length, 1);
  assert.equal(harnessSwitchChoices.size(), before + 1, "the waiting message is on record");
  assert.ok(!f.said().some(text => /usage limit reached/.test(text)), "the card replaces the error line");
  assert.equal(f.diagnosed.length, 0, "a turn that ended on the card is not a failure to diagnose");
  harnessSwitchChoices.discard(f.cards[0].choiceId);
});

test("a failed run answers with its error while the daemon is up", async () => {
  assert.equal(isForceStopping(), false);
  const f = fixture();
  const outcome = await f.failed(error, new AbortController().signal);
  assert.deepEqual(outcome, { error });
  assert.deepEqual(f.said(), ["⚠️ engine process ended"]);
  // The failure the person was shown is handed to the self-diagnosis, once, after the answer.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.diagnosed.length, 1);
  assert.partialDeepStrictEqual(f.diagnosed[0], { err: error, channelId: "googlechat:spaces/F", slug: "space-f", threadKey: "spaces/F/threads/t", authorId: "users/1" });
});

test("a scheduled form's lost access is answered in words once: not a failure, no card, no diagnosis, no audit", async () => {
  assert.equal(isForceStopping(), false);
  // With the harness-switch card on: a refusal is never a question about another harness.
  for (const asking of [false, true]) {
    const f = fixture({ asking }), audited = runErrors();
    const outcome = await f.failed(new QuestionAccessLost(new Error("You no longer have access to answer these questions.")), new AbortController().signal);
    assert.deepEqual(outcome, { skipped: "question-access" });
    assert.deepEqual(f.said(), [QUESTION_ACCESS_LOST_TEXT], "the sentence, once, in place of the working line — never the raw cause or a ⚠️ line");
    assert.equal(f.stops(), 1, "its progress updates stop");
    assert.equal(f.cards.length, 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.diagnosed.length, 0, "an authorization answer is not a failure to diagnose");
    assert.equal(runErrors(), audited, "and is audited neither as a run error nor as an ask");
  }
  // A stop that arrived first still wins: the person asked for that.
  const stopped = fixture(), stop = new AbortController();
  stop.abort();
  await stopped.failed(new QuestionAccessLost(), stop.signal);
  assert.deepEqual(stopped.said(), ["Stopped."]);
});

test("in the exit's final sweep a failed run rethrows and answers nothing; a stopped or steered one still answers", async () => {
  // The real exit sequence with nothing to drain or sweep, up to (not including) process.exit.
  await performShutdown({ reason: "test exit", drainTimeoutMs: 0, killAfterMs: 0, disconnectTimeoutMs: 0,
    stopMonitoring: async () => {}, getActivity: () => ({ total: 0, queued: 0, cold: 0, warmPending: 0, warmProcesses: 0 }),
    sweepWarm: () => 0, sweepCold: () => 0, sweepWarmFinal: () => 0, sweepColdFinal: () => 0,
    exit: (() => {}) as never, logger: quiet as never, sleep: (async () => {}) as never });
  assert.equal(isForceStopping(), true);

  const swept = fixture();
  await assert.rejects(async () => swept.failed(error, new AbortController().signal), error);
  assert.deepEqual(swept.said(), [], "a transient shutdown error is not an answer");
  assert.equal(swept.stops(), 1, "its progress updates stop");
  assert.equal(swept.diagnosed.length, 0, "the daemon's exit is not a failure to diagnose");

  // The same sweep ends a turn whose failure would otherwise be asked about: no card is posted
  // and no waiting record is left, because the next start re-runs the row itself.
  const asked = fixture({ asking: true }), waiting = harnessSwitchChoices.size(), failure = limit();
  await assert.rejects(async () => asked.failed(failure, new AbortController().signal), failure);
  assert.equal(asked.cards.length, 0, "no harness-switch card during the final sweep");
  assert.equal(harnessSwitchChoices.size(), waiting, "and no waiting record");
  assert.deepEqual(asked.said(), [], "nor a shutdown error");
  assert.equal(asked.stops(), 1);

  // Nor is a refusal in words said during the sweep: the row stays and the next start decides.
  const refused = fixture(), lost = new QuestionAccessLost();
  await assert.rejects(async () => refused.failed(lost, new AbortController().signal), lost);
  assert.deepEqual(refused.said(), []);

  const stopped = fixture(), stop = new AbortController();
  stop.abort();
  assert.deepEqual(await stopped.failed(new Error("stopped"), stop.signal), { error: new Error("stopped") });
  assert.deepEqual(stopped.said(), ["Stopped."]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped.diagnosed.length, 0, "a stopped turn is not diagnosed");

  const steered = fixture(), steer = new AbortController();
  steer.abort(STEERED);
  assert.deepEqual(await steered.failed(new Error("stopped"), steer.signal), { skipped: "steered" });
  assert.match(steered.said()[0], /Interrupted to answer your newer message/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(steered.diagnosed.length, 0, "nor is a steered one");
});
