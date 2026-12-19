// The failover decision ladder (src/gateway/run-attempts/failover.ts) is pure: what a turn does
// after an attempt failed is decided from the error class, the pin state, the pool and the policy.
// The recorded turns in run-failover-paths.test.ts prove the orchestrator acts on these decisions.
import test from "node:test";
import assert from "node:assert/strict";
import {
  askAfterFailedWalk, decideFailureAction, decideLimitedAnswer, decideTransientRetry, decideWalkStep,
  failoverWording, fallbackEndsTurn, labelList, planFailover, walkOrder,
} from "../src/gateway/run-attempts/failover.ts";
import type { FailureClassifiers, FailureSituation } from "../src/gateway/run-attempts/failover.ts";
import type { TurnError } from "../src/gateway/run-attempts/types.ts";

const fail = (details: Record<string, unknown> = {}, code = ""): TurnError => Object.assign(new Error("failed"), { details, ...(code ? { code } : {}) });

// The classifiers read plain marks off the error, so each rung can be reached on its own.
const classify: FailureClassifiers = {
  capacityContinuation: (error) => Boolean((error as TurnError).details?.capacity),
  gatewayDefaultModel: (error, { defaultModel }) => ((error as TurnError).details?.modelRejected ? defaultModel : ""),
  forkUnavailable: (error) => Boolean((error as TurnError).details?.forkRefused),
  replaySafeFallbackKind: (error) => String((error as TurnError).details?.switchKind || ""),
  transientProviderFailure: (error) => String((error as TurnError).details?.transientKind || ""),
  sessionNotFound: (error) => Boolean((error as TurnError).details?.sessionGone),
};

const plan = (poolEngines: string[] = [], crossEngines: string[] = ["codex"], fallbackPolicy = "") => planFailover({ poolEngines, crossEngines, fallbackPolicy });
const situation = (over: Partial<FailureSituation> = {}): FailureSituation => ({
  engine: "claude", model: "model-a", gatewayDefaultModel: "model-default", nativeCompact: false, sideQuestion: false, aborted: false,
  fresh: false, forking: false, modelPinnedByUser: false, runtimePinned: false, hasPool: false, plan: plan(), ...over,
});
const decide = (details: Record<string, unknown>, over: Partial<FailureSituation> = {}, code = "") => decideFailureAction(fail(details, code), situation(over), classify);

test("the plan: who may take a turn over, and who is asked first", () => {
  assert.deepEqual(plan([], ["codex"]), { crossEngine: "codex", askEngine: "", fallbackQueue: ["codex"], fallbackEngine: "codex", askFallback: false, canAsk: false, fallbackOn: true, outsideFallback: false });
  // A watched thread asks before the harness changes, and the card names it.
  assert.deepEqual(plan([], ["codex"], "ask"), { crossEngine: "codex", askEngine: "codex", fallbackQueue: [], fallbackEngine: "codex", askFallback: true, canAsk: true, fallbackOn: false, outsideFallback: false });
  // Licenses of the pool are never asked about: the card waits until every one of them failed.
  assert.deepEqual(plan(["claude-lic-1"], ["codex"], "ask"), { crossEngine: "codex", askEngine: "codex", fallbackQueue: ["claude-lic-1"], fallbackEngine: "claude-lic-1", askFallback: false, canAsk: true, fallbackOn: true, outsideFallback: false });
  assert.deepEqual(plan(["claude-lic-1"], ["codex", "codex-lic-2"], "auto").fallbackQueue, ["claude-lic-1", "codex", "codex-lic-2"]);
  // No other harness (a pinned thread, or failover off): nothing to switch to and nothing to ask.
  assert.deepEqual(plan([], [], "ask"), { crossEngine: "", askEngine: "", fallbackQueue: [], fallbackEngine: "", askFallback: false, canAsk: false, fallbackOn: false, outsideFallback: false });
});

test("a harness with no failover edge ends like a pinned one: its own error, marked for the hint", () => {
  const outside = planFailover({ poolEngines: [], crossEngines: [], fallbackPolicy: "auto", outsideFallback: true });
  assert.equal(outside.outsideFallback, true);
  assert.equal(outside.fallbackOn, false);
  // A default (not pinned) still gets the manual-switch remedy, never a takeover.
  assert.deepEqual(decide({ switchKind: "usage_limit" }, { plan: outside }), { action: "fail", markPinned: true });
  assert.deepEqual(decide({ providerError: true }, { plan: outside }), { action: "fail", markPinned: true });
  // A pool license of the same harness still takes over first.
  const pooled = planFailover({ poolEngines: ["agy-api-00000001"], crossEngines: [], fallbackPolicy: "auto", outsideFallback: true });
  assert.equal(decide({ switchKind: "usage_limit" }, { plan: pooled, hasPool: true }).action, "next-license");
  // A plan that can switch harness is never "outside" the graph.
  assert.equal(planFailover({ poolEngines: [], crossEngines: ["codex"], fallbackPolicy: "auto", outsideFallback: true }).outsideFallback, false);
  // Nothing else marks: an ordinary default with no provider error stays unmarked.
  assert.deepEqual(decide({}, { plan: outside }), { action: "fail", markPinned: false });
});

test("a named refusal ends the turn: no retry, no takeover", () => {
  const named = { endsTurn: true, switchKind: "authentication", sessionGone: true, capacity: true };
  assert.deepEqual(decide(named), { action: "fail", markPinned: false });
  assert.equal(fallbackEndsTurn(fail({ endsTurn: true })), true);
  assert.equal(decideWalkStep(fail({ endsTurn: true }), { spawned: false, last: false }), "end-turn");
});

test("a native compact and the spending limit end the turn before any other rung", () => {
  const everything = { capacity: true, modelRejected: true, switchKind: "usage_limit", sessionGone: true };
  assert.deepEqual(decide(everything, { nativeCompact: true }), { action: "fail", markPinned: false });
  assert.deepEqual(decide(everything, {}, "channel_spending_limit"), { action: "fail", markPinned: false });
});

test("a side question ends with its own error: never retried without its fork, moved or healed", () => {
  const everything = { capacity: true, modelRejected: true, switchKind: "usage_limit", sessionGone: true, forkRefused: true };
  assert.deepEqual(decide(everything, { sideQuestion: true, fresh: true, forking: true, hasPool: true }), { action: "fail", markPinned: false });
});

test("retry on the same license: continue the session, the gateway default model, without the fork, a fresh session", () => {
  assert.deepEqual(decide({ capacity: true, modelRejected: true }), { action: "retry-same", how: "continue-session", markPinned: false });
  // A cancelled turn is not continued; the next rung that applies decides.
  assert.deepEqual(decide({ capacity: true }, { aborted: true }), { action: "fail", markPinned: false });
  assert.deepEqual(decide({ modelRejected: true, switchKind: "usage_limit" }), { action: "retry-same", how: "default-model", defaultModel: "model-default", markPinned: false });
  // A model somebody picked is never substituted.
  assert.deepEqual(decide({ modelRejected: true }, { modelPinnedByUser: true }), { action: "fail", markPinned: false });
  assert.deepEqual(decide({ forkRefused: true }, { fresh: true, forking: true }), { action: "retry-same", how: "fresh-without-fork", markPinned: false });
  for (const over of [{ fresh: false, forking: true }, { fresh: true, forking: false }]) assert.equal(decide({ forkRefused: true }, over).action, "fail");
  assert.equal(decide({ forkRefused: true, toolUseCount: 1 }, { fresh: true, forking: true }).action, "fail");
  assert.deepEqual(decide({ sessionGone: true }), { action: "retry-same", how: "fresh-session", markPinned: false });
  assert.equal(decide({ sessionGone: true }, { fresh: true }).action, "fail");
});

test("a replay-safe failure moves the turn: the pool first, the other harness without one", () => {
  assert.deepEqual(decide({ switchKind: "usage_limit" }), { action: "take-over", kind: "usage_limit", cooldown: "usage_limit", markPinned: false });
  assert.deepEqual(decide({ switchKind: "authentication" }), { action: "take-over", kind: "authentication", cooldown: "authentication", markPinned: false });
  assert.deepEqual(decide({ switchKind: "usage_limit" }, { hasPool: true, plan: plan(["claude-lic-1"]) }), { action: "next-license", kind: "usage_limit", cooldown: "usage_limit", markPinned: false });
  // A transient failure moves only once the in-place retries were spent.
  assert.equal(decide({ transientKind: "overloaded" }).action, "fail");
  assert.deepEqual(decide({ transientKind: "overloaded", transientRetries: 2 }), { action: "take-over", kind: "overloaded", cooldown: "transient", markPinned: false });
  // A move wins over healing a lost session.
  assert.equal(decide({ switchKind: "usage_limit", sessionGone: true }).action, "take-over");
});

test("a pinned thread is never traded away, and its error says it was pinned", () => {
  const pinned = { runtimePinned: true, plan: plan([], []) };
  assert.deepEqual(decide({ switchKind: "usage_limit" }, pinned), { action: "fail", markPinned: true });
  assert.deepEqual(decide({ providerError: true }, pinned), { action: "fail", markPinned: true });
  assert.deepEqual(decide({}, pinned), { action: "fail", markPinned: false });
  assert.deepEqual(decide({ providerError: true, sessionGone: true }, pinned), { action: "retry-same", how: "fresh-session", markPinned: true });
  // The pool is the same harness, so a pinned thread still walks it, unmarked.
  assert.deepEqual(decide({ switchKind: "usage_limit" }, { runtimePinned: true, hasPool: true, plan: plan(["claude-lic-1"], []) }), { action: "next-license", kind: "usage_limit", cooldown: "usage_limit", markPinned: false });
  // An unpinned turn with nothing to switch to is not marked.
  assert.deepEqual(decide({ switchKind: "usage_limit" }, { plan: plan([], []) }), { action: "fail", markPinned: false });
});

test("ask mode hands the switch to the person watching, after the pool", () => {
  assert.deepEqual(decide({ switchKind: "usage_limit" }, { plan: plan([], ["codex"], "ask") }), { action: "ask", to: "codex", kind: "usage_limit", markPinned: false });
  assert.deepEqual(decide({ transientKind: "overloaded", transientRetries: 1 }, { plan: plan([], ["codex"], "ask") }), { action: "ask", to: "codex", kind: "overloaded", markPinned: false });
  // Not a failure anyone else could answer: no card.
  assert.equal(decide({}, { plan: plan([], ["codex"], "ask") }).action, "fail");
  assert.equal(decide({ switchKind: "usage_limit" }, { hasPool: true, plan: plan(["claude-lic-1"], ["codex"], "ask") }).action, "next-license");
  assert.deepEqual(askAfterFailedWalk(plan(["claude-lic-1"], ["codex"], "ask"), "usage_limit"), { askFallback: { to: "codex", kind: "usage_limit" } });
  assert.deepEqual(askAfterFailedWalk(plan([], ["codex"], "auto"), "usage_limit"), { askFallback: { to: "codex", kind: "usage_limit", bothFailed: true } });
  assert.deepEqual(askAfterFailedWalk(plan([], ["codex"]), "usage_limit"), {});
});

test("a limit notice that arrived as the answer", () => {
  assert.equal(decideLimitedAnswer({ limited: false, runtimePinned: true, plan: plan() }), "keep");
  assert.equal(decideLimitedAnswer({ limited: true, runtimePinned: false, plan: plan([], ["codex"], "ask") }), "ask");
  assert.equal(decideLimitedAnswer({ limited: true, runtimePinned: false, plan: plan() }), "walk");
  assert.equal(decideLimitedAnswer({ limited: true, runtimePinned: true, plan: plan(["claude-lic-1"], []) }), "walk");
  assert.equal(decideLimitedAnswer({ limited: true, runtimePinned: true, plan: plan([], []) }), "pinned-note");
  assert.equal(decideLimitedAnswer({ limited: true, runtimePinned: false, plan: plan([], []) }), "keep");
});

test("walking the queue: order, what ends the turn, what lets the next candidate try", () => {
  assert.deepEqual(walkOrder(["a", "b", "c"], (id) => id === "a"), ["b", "c", "a"]);
  assert.equal(fallbackEndsTurn(fail({}, "channel_spending_limit")), true);
  assert.equal(fallbackEndsTurn(fail({ incompleteTurn: true })), true);
  assert.equal(fallbackEndsTurn(fail({ incompleteTurn: true, replaySafe: true })), false);
  assert.equal(fallbackEndsTurn(fail({})), false);
  assert.equal(fallbackEndsTurn(null), false);
  assert.equal(decideWalkStep(fail({ incompleteTurn: true }), { spawned: true, last: false }), "end-turn");
  assert.equal(decideWalkStep(fail({}), { spawned: false, last: false }), "next");
  assert.equal(decideWalkStep(fail({ replaySafe: true }), { spawned: true, last: false }), "next");
  assert.equal(decideWalkStep(fail({ runtimeCredential: true }), { spawned: true, last: false }), "next");
  assert.equal(decideWalkStep(fail({}), { spawned: true, last: false }), "stop");
  assert.equal(decideWalkStep(fail({ replaySafe: true }), { spawned: true, last: true }), "stop");
});

test("retrying in place, and the words of a move", () => {
  assert.equal(decideTransientRetry({ kind: "overloaded", retries: 0, maxAttempts: 2, aborted: false }), "retry");
  assert.equal(decideTransientRetry({ kind: "", retries: 0, maxAttempts: 2, aborted: false }), "give-up");
  assert.equal(decideTransientRetry({ kind: "overloaded", retries: 2, maxAttempts: 2, aborted: false }), "give-up");
  assert.equal(decideTransientRetry({ kind: "overloaded", retries: 0, maxAttempts: 2, aborted: true }), "give-up");
  const words = (kind: string) => failoverWording(kind, { failed: () => "Claude", retries: 2 });
  assert.equal(words("authentication").noteFor("Codex"), "⚠️ _Claude authentication failed — using Codex._\n\n");
  assert.equal(words("authentication").failureContext, "its authentication failed before any tool call");
  assert.equal(words("usage_limit").noteFor("Codex"), "⚠️ _Claude hit its usage limit before any tool call — using Codex._\n\n");
  assert.equal(words("usage_limit").failureContext, "it hit a usage limit before any tool call");
  assert.equal(words("overloaded").noteFor("Codex"), "⚠️ _Claude hit a temporary provider error — retried 2× before giving up — using Codex._\n\n");
  assert.equal(words("overloaded").failureContext, "its provider stayed unavailable through 2 retries, before any tool call");
  assert.equal(labelList([]), "");
  assert.equal(labelList(["A"]), "A");
  assert.equal(labelList(["A", "B", "C"]), "A, B and C");
});
