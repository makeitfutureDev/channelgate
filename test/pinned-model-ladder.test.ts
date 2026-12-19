// The pinned-model rule on the failover ladder (src/gateway/run-attempts/failover.ts): a model a
// person picked for a thread or for one run is never changed by an automatic recovery step.
//
// Every class of failure the ladder tells apart, against the three things a turn can have pinned
// (a model, only a harness, nothing), with and without another license of the same harness to
// move to. The pin facts are the ones src/gateway/run-attempts/candidates.ts hands the ladder: a
// pinned turn has no other harness in its plan, and a pinned model also sets `modelPinnedByUser`.
// test/pinned-model-recovery.test.ts proves the orchestrator acts on these decisions for both
// harnesses.
import test from "node:test";
import assert from "node:assert/strict";
import {
  capacityContinuationModel, decideFailureAction, decideLimitedAnswer, licensesKeepingModel, mayRunOnModel, planFailover,
} from "../src/gateway/run-attempts/failover.ts";
import type { FailureClassifiers, FailureDecision, FailureSituation } from "../src/gateway/run-attempts/failover.ts";
import type { TurnError } from "../src/gateway/run-attempts/types.ts";

// The classifiers read plain marks off the error, so each rung can be reached on its own.
const classify: FailureClassifiers = {
  capacityContinuation: (error) => Boolean((error as TurnError).details?.capacity),
  gatewayDefaultModel: (error, { defaultModel }) => ((error as TurnError).details?.modelRejected ? defaultModel : ""),
  forkUnavailable: (error) => Boolean((error as TurnError).details?.forkRefused),
  replaySafeFallbackKind: (error) => String((error as TurnError).details?.switchKind || ""),
  transientProviderFailure: (error) => String((error as TurnError).details?.transientKind || ""),
  sessionNotFound: (error) => Boolean((error as TurnError).details?.sessionGone),
};

const PINNED_MODEL = "model-a";
const GATEWAY_DEFAULT = "model-default";
const POOL = ["claude-lic-1"];
const OTHER_HARNESS = ["codex"];

type Pin = "model" | "harness" | "nothing";
const PINS: readonly Pin[] = ["model", "harness", "nothing"];

// What the turn pinned, as the ladder is told: a pin of either kind leaves no other harness in
// the plan (candidates.ts), and the pool is the same harness, so it stays.
function situation(pin: Pin, pool: boolean, over: Partial<FailureSituation> = {}, policy = ""): FailureSituation {
  const pinned = pin !== "nothing";
  return {
    engine: "claude", model: PINNED_MODEL, gatewayDefaultModel: GATEWAY_DEFAULT, nativeCompact: false, sideQuestion: false, aborted: false,
    fresh: false, forking: false, modelPinnedByUser: pin === "model", runtimePinned: pinned, hasPool: pool,
    plan: planFailover({ poolEngines: pool ? POOL : [], crossEngines: pinned ? [] : OTHER_HARNESS, fallbackPolicy: policy }),
    ...over,
  };
}
const fail = (details: Record<string, unknown>, code = ""): TurnError => Object.assign(new Error("failed"), { details, ...(code ? { code } : {}) });

const FAILS = (markPinned: boolean): FailureDecision => ({ action: "fail", markPinned });
const DEFAULT_MODEL: FailureDecision = { action: "retry-same", how: "default-model", defaultModel: GATEWAY_DEFAULT, markPinned: false };
const CONTINUE: FailureDecision = { action: "retry-same", how: "continue-session", markPinned: false };
const moves = (action: "next-license" | "take-over", kind: string): FailureDecision => ({
  action, kind, cooldown: kind === "authentication" ? "authentication" : kind === "usage_limit" ? "usage_limit" : "transient", markPinned: false,
});

type Expected = Record<Pin, { alone: FailureDecision; pool: FailureDecision }>;
type ErrorClass = { name: string; details: Record<string, unknown>; code?: string; over?: Partial<FailureSituation>; expected: Expected };
const same = (decision: FailureDecision): Expected[Pin] => ({ alone: decision, pool: decision });
// A failure somebody else could answer: the pool first, then (unpinned only) the other harness.
const answerable = (kind: string): Expected => ({
  model: { alone: FAILS(true), pool: moves("next-license", kind) },
  harness: { alone: FAILS(true), pool: moves("next-license", kind) },
  nothing: { alone: moves("take-over", kind), pool: moves("next-license", kind) },
});

const CLASSES: readonly ErrorClass[] = [
  {
    // The step the rule exists for: the provider refused the model before any work.
    name: "the model was rejected before any work",
    details: { modelRejected: true, providerError: true },
    expected: { model: same(FAILS(true)), harness: same(DEFAULT_MODEL), nothing: same(DEFAULT_MODEL) },
  },
  {
    name: "the model was at capacity after tools ran",
    details: { capacity: true, providerError: true },
    expected: { model: same(CONTINUE), harness: same(CONTINUE), nothing: same(CONTINUE) },
  },
  { name: "a usage limit before any tool", details: { switchKind: "usage_limit", providerError: true }, expected: answerable("usage_limit") },
  { name: "an authentication failure before any tool", details: { switchKind: "authentication", providerError: true }, expected: answerable("authentication") },
  { name: "a transient provider failure past its retries", details: { transientKind: "overloaded", transientRetries: 2, providerError: true }, expected: answerable("overloaded") },
  {
    name: "a transient provider failure with retries left",
    details: { transientKind: "overloaded", providerError: true },
    expected: { model: same(FAILS(true)), harness: same(FAILS(true)), nothing: same(FAILS(false)) },
  },
  {
    name: "the harness refused the fork before any tool",
    details: { forkRefused: true },
    over: { fresh: true, forking: true },
    expected: {
      model: same({ action: "retry-same", how: "fresh-without-fork", markPinned: false }),
      harness: same({ action: "retry-same", how: "fresh-without-fork", markPinned: false }),
      nothing: same({ action: "retry-same", how: "fresh-without-fork", markPinned: false }),
    },
  },
  {
    name: "the stored session is gone",
    details: { sessionGone: true },
    expected: {
      model: same({ action: "retry-same", how: "fresh-session", markPinned: false }),
      harness: same({ action: "retry-same", how: "fresh-session", markPinned: false }),
      nothing: same({ action: "retry-same", how: "fresh-session", markPinned: false }),
    },
  },
  {
    name: "a provider failure of no class",
    details: { providerError: true },
    expected: { model: same(FAILS(true)), harness: same(FAILS(true)), nothing: same(FAILS(false)) },
  },
  { name: "an error of the gateway's own", details: {}, expected: { model: same(FAILS(false)), harness: same(FAILS(false)), nothing: same(FAILS(false)) } },
  {
    name: "the conversation's spending limit",
    details: { modelRejected: true, switchKind: "usage_limit", providerError: true },
    code: "channel_spending_limit",
    expected: { model: same(FAILS(false)), harness: same(FAILS(false)), nothing: same(FAILS(false)) },
  },
  {
    name: "the harness's own /compact",
    details: { modelRejected: true, switchKind: "usage_limit", providerError: true },
    over: { nativeCompact: true },
    expected: { model: same(FAILS(false)), harness: same(FAILS(false)), nothing: same(FAILS(false)) },
  },
];

for (const row of CLASSES) {
  for (const pin of PINS) {
    test(`${row.name}: ${pin} pinned`, () => {
      for (const pool of [false, true]) {
        const decision = decideFailureAction(fail(row.details, row.code), situation(pin, pool, row.over), classify);
        assert.deepEqual(decision, row.expected[pin][pool ? "pool" : "alone"], pool ? "with another license of the harness" : "with no other license");
      }
    });
  }
}

// The model a decision would run the turn on, as the orchestrator carries it out: a retry on the
// gateway default runs that default, a capacity continuation runs what `capacityContinuationModel`
// answers for the catalog's alternative, and every other decision runs the turn's own model (a
// move to another license of the harness keeps it; the other harness has models of its own).
const ALTERNATIVE = "model-b";
function modelAfter(decision: FailureDecision, at: FailureSituation): string {
  if (decision.action === "take-over" || decision.action === "ask") return "(another harness)";
  if (decision.action === "retry-same" && decision.how === "default-model") return decision.defaultModel;
  if (decision.action === "retry-same" && decision.how === "continue-session") return capacityContinuationModel(at, ALTERNATIVE);
  return at.model;
}

test("with a pinned model no decision runs the turn on another model, whatever failed and whoever decides a switch", () => {
  for (const row of CLASSES) {
    for (const pool of [false, true]) {
      for (const policy of ["", "auto", "ask"]) {
        const at = situation("model", pool, row.over, policy);
        const decision = decideFailureAction(fail(row.details, row.code), at, classify);
        assert.equal(modelAfter(decision, at), PINNED_MODEL, `${row.name} (${pool ? "pool" : "alone"}, policy "${policy}")`);
        // The pool is the only place a pinned turn moves to, and it holds the same harness.
        if (decision.action === "next-license") assert.deepEqual(at.plan.fallbackQueue, POOL);
      }
    }
  }
});

test("a pinned harness keeps its harness, and a default model on it still recovers", () => {
  for (const row of CLASSES) {
    for (const pool of [false, true]) {
      for (const policy of ["", "auto", "ask"]) {
        const at = situation("harness", pool, row.over, policy);
        const decision = decideFailureAction(fail(row.details, row.code), at, classify);
        assert.notEqual(modelAfter(decision, at), "(another harness)", `${row.name} (${pool ? "pool" : "alone"}, policy "${policy}")`);
      }
    }
  }
  // The model on a pinned harness is the conversation's or the gateway's default: not a pin.
  const rejected = decideFailureAction(fail({ modelRejected: true, providerError: true }), situation("harness", false), classify);
  assert.equal(modelAfter(rejected, situation("harness", false)), GATEWAY_DEFAULT);
  const capacity = situation("harness", false);
  assert.equal(modelAfter(decideFailureAction(fail({ capacity: true }), capacity, classify), capacity), ALTERNATIVE);
});

test("with nothing pinned recovery works as before: the default model, another model at capacity, the other harness, or a question", () => {
  const at = situation("nothing", false);
  assert.equal(modelAfter(decideFailureAction(fail({ modelRejected: true, providerError: true }), at, classify), at), GATEWAY_DEFAULT);
  assert.equal(modelAfter(decideFailureAction(fail({ capacity: true }), at, classify), at), ALTERNATIVE);
  assert.equal(decideFailureAction(fail({ switchKind: "usage_limit" }), at, classify).action, "take-over");
  // A watched thread is asked before the harness changes; a pinned one is never asked, because
  // there is nothing to offer.
  assert.deepEqual(decideFailureAction(fail({ switchKind: "usage_limit" }), situation("nothing", false, {}, "ask"), classify), { action: "ask", to: "codex", kind: "usage_limit", markPinned: false });
  for (const pin of ["model", "harness"] as const) {
    assert.deepEqual(decideFailureAction(fail({ switchKind: "usage_limit" }), situation(pin, false, {}, "ask"), classify), FAILS(true), pin);
  }
});

test("a limit notice that arrived as the answer keeps a pinned turn where it is", () => {
  for (const pin of ["model", "harness"] as const) {
    assert.equal(decideLimitedAnswer({ limited: true, runtimePinned: true, plan: situation(pin, false).plan }), "pinned-note", pin);
    // Another license of the same harness may answer: the model does not change.
    assert.equal(decideLimitedAnswer({ limited: true, runtimePinned: true, plan: situation(pin, true).plan }), "walk", pin);
  }
  assert.equal(decideLimitedAnswer({ limited: true, runtimePinned: false, plan: situation("nothing", false).plan }), "walk");
});

test("the rule itself: a picked model is the only model the turn may run on", () => {
  const pinned = { modelPinnedByUser: true, model: "Model-A" };
  assert.equal(mayRunOnModel(pinned, "model-a"), true, "the same model, however it is written");
  assert.equal(mayRunOnModel(pinned, " model-a "), true);
  assert.equal(mayRunOnModel(pinned, "model-b"), false);
  assert.equal(mayRunOnModel(pinned, ""), false, "the CLI's own default is another model");
  // A conversation or gateway default is not a pin: anything may follow it.
  const byDefault = { modelPinnedByUser: false, model: "model-a" };
  for (const to of ["model-a", "model-b", ""]) assert.equal(mayRunOnModel(byDefault, to), true, to);
});

test("a capacity continuation moves to another catalog model only when nobody picked the turn's", () => {
  assert.equal(capacityContinuationModel({ modelPinnedByUser: true, model: "model-a" }, "model-b"), "model-a");
  assert.equal(capacityContinuationModel({ modelPinnedByUser: false, model: "model-a" }, "model-b"), "model-b");
  // No other model in the catalog: the same session continues on the same model either way.
  assert.equal(capacityContinuationModel({ modelPinnedByUser: false, model: "model-a" }, ""), "model-a");
  assert.equal(capacityContinuationModel({ modelPinnedByUser: false, model: "" }, ""), "");
});

test("a license that cannot serve a picked model is skipped, and when none can there is nobody to move to", () => {
  const serves = (license: string, model: string) => license !== "server" || model === "team-large";
  assert.deepEqual(licensesKeepingModel(["server", "seat-2", "seat-3"], "model-a", serves), ["seat-2", "seat-3"]);
  assert.deepEqual(licensesKeepingModel(["server"], "model-a", serves), []);
  assert.deepEqual(licensesKeepingModel(["server", "seat-2"], "team-large", serves), ["server", "seat-2"]);
  // Nothing picked: every candidate stays, in its order, and the registry is not asked.
  assert.deepEqual(licensesKeepingModel(["server", "seat-2"], "", () => { throw new Error("not asked"); }), ["server", "seat-2"]);
});
