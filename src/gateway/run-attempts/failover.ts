// The failover decision ladder of a turn: given how an attempt failed, what the thread pinned,
// which licenses may still answer and who decides a switch of harness, what happens next.
//
// Pure: no settings, no database, no clock. The orchestrator (gateway/run.js) resolves the
// candidates and performs the action; every "should it" is decided here, in the order the checks
// have always run, so the precedence is one readable function with a unit test
// (test/run-failover-ladder.test.ts) instead of the nesting of a try and catch.
//
// The words:
//   - retry-same   the turn's own license runs again: the same session continued, the same turn
//                  on the gateway default model, or the same turn on a fresh session;
//   - next-license another license of the selection's pool takes the turn (same harness: this
//                  applies to a pinned thread too), and when every one of them fails the walk
//                  goes on to the other harness if the plan's queue holds it;
//   - take-over    the selection has no other license: the other harness takes the turn (never
//                  for a pinned thread);
//   - ask          the failure is handed back with `details.askFallback`: the thread gets a card
//                  and nothing runs until someone clicks;
//   - fail         the turn ends on this error.
//
// A model a PERSON picked is held by one rule, `mayRunOnModel` below: every step that would run
// the turn on another model asks it, here and in the modules that act on these decisions.
import type { TurnError } from "./types.ts";

// ── A model a person picked ──────────────────────────────────────────────────────────────────

/** The model of the turn, and whether a person picked it for this thread or this run. */
export interface ModelPin {
  modelPinnedByUser: boolean;
  model: string;
}

const modelId = (model: string): string => String(model || "").trim().toLowerCase();

/**
 * THE RULE for a model a person picked (the thread's model pin, a model named for one run): the
 * turn runs on that model, or it ends on the harness's own error with the manual-switch hint. No
 * automatic step runs it on another one: not the retry on the gateway default, not a capacity
 * continuation, not a skill's preferred model, not a license that takes the turn over or stands
 * in for a switched-off one, not the other harness. Same reasoning as the pinned harness: the
 * person asked for this model, and an answer from another one is an answer to a different ask.
 *
 * A conversation default and the gateway default are not pins: recovery moves them as it always
 * has. Another license running the SAME model is not a change of model.
 *
 * `to` is the model the step would run the turn on ("" is the CLI's own default).
 */
export function mayRunOnModel(pin: ModelPin, to: string): boolean {
  return !pin.modelPinnedByUser || modelId(to) === modelId(pin.model);
}

/**
 * The licenses of `candidates` that may answer instead of the turn's own. With a model a person
 * picked (`pinnedModel`), only the ones that serve it, in their order: one that cannot is skipped,
 * and when none can there is nobody to move to. `serves` is the registry's answer.
 */
export function licensesKeepingModel(candidates: readonly string[], pinnedModel: string, serves: (license: string, model: string) => boolean): string[] {
  return pinnedModel ? candidates.filter((id) => serves(id, pinnedModel)) : [...candidates];
}

// ── Who may answer instead ───────────────────────────────────────────────────────────────────

export interface FailoverPlan {
  /** The first license of the other harness, "" when the turn may not switch harness at all. */
  crossEngine: string;
  /** That license, when the caller's policy is to ask before switching to it. */
  askEngine: string;
  /** Everything that may take the turn without asking: the pool first, then the other harness. */
  fallbackQueue: string[];
  /** The head of the queue, or the license a card would offer. */
  fallbackEngine: string;
  /** A replay-safe failure goes straight to the card: there is no pool to walk first. */
  askFallback: boolean;
  /** A person is watching, so a failure nothing could answer may be handed back as a choice. */
  canAsk: boolean;
  fallbackOn: boolean;
  /**
   * The turn's harness has no cross-harness failover edge at all (registry harnessOutsideFailover:
   * Antigravity). A failure no pool license takes over then ends like a pinned one — the harness's
   * own error plus the manual-switch hint — whether a person pinned it or a default chose it.
   */
  outsideFallback: boolean;
}

/**
 * `fallbackPolicy` is the caller's word on WHO decides a switch of HARNESS: "auto" (or nothing:
 * every unattended origin) switches; "ask" (a watched thread) asks. Licenses of the selection's
 * pool are never asked about: with a pool, the card appears only once every license of it failed.
 */
export function planFailover({ poolEngines, crossEngines, fallbackPolicy, outsideFallback = false }: { poolEngines: readonly string[]; crossEngines: readonly string[]; fallbackPolicy: string; outsideFallback?: boolean }): FailoverPlan {
  const crossEngine = crossEngines[0] || "";
  const askEngine = crossEngine && fallbackPolicy === "ask" ? crossEngine : "";
  const fallbackQueue = [...poolEngines, ...(crossEngine && !askEngine ? crossEngines : [])];
  const fallbackEngine = fallbackQueue[0] || askEngine;
  const askFallback = Boolean(askEngine) && !poolEngines.length;
  const canAsk = Boolean(crossEngine) && (fallbackPolicy === "ask" || fallbackPolicy === "auto");
  const fallbackOn = fallbackQueue.length > 0;
  return { crossEngine, askEngine, fallbackQueue, fallbackEngine, askFallback, canAsk, fallbackOn, outsideFallback: Boolean(outsideFallback) && !crossEngine };
}

// ── After the turn's own attempt threw ───────────────────────────────────────────────────────

/** The classifiers of ./classify.ts (FAILURE_CLASSIFIERS), called lazily and in the ladder's own order. */
export interface FailureClassifiers {
  /** Codex refused for capacity after tools ran: the same session can continue. */
  capacityContinuation(error: unknown): boolean;
  /** The gateway default to retry on when the provider rejected the model before any work, or "". */
  gatewayDefaultModel(error: unknown, input: { engine: string; model: string; defaultModel: string }): string;
  forkUnavailable(error: unknown): boolean;
  /** "authentication" or "usage_limit" when the runner proved nothing of the turn ran, else "". */
  replaySafeFallbackKind(error: unknown, engine: string): string;
  /** The transient kind of a replay-safe provider failure, else "". */
  transientProviderFailure(error: unknown, engine: string): string;
  sessionNotFound(error: unknown): boolean;
}

export interface FailureSituation {
  engine: string;
  /** The model the failed attempt ran on. */
  model: string;
  gatewayDefaultModel: string;
  /** The turn is the harness's own `/compact`: it is never retried, moved or healed. */
  nativeCompact: boolean;
  /** A side question (gateway/side-question.ts): its fork is the whole point, so it is never retried, moved or healed either. */
  sideQuestion: boolean;
  aborted: boolean;
  /** The failed attempt started a fresh session. */
  fresh: boolean;
  /** The failed attempt forked a native session. */
  forking: boolean;
  modelPinnedByUser: boolean;
  runtimePinned: boolean;
  /** The selection has other licenses of the same harness to walk. */
  hasPool: boolean;
  plan: FailoverPlan;
}

export type FailureDecision =
  | { action: "fail"; markPinned: boolean }
  /**
   * `continue-session`: a new turn in the session that already holds the completed tools. Which
   * model it runs on is `capacityContinuationModel` below.
   */
  | { action: "retry-same"; how: "continue-session"; markPinned: false }
  | { action: "retry-same"; how: "default-model"; defaultModel: string; markPinned: false }
  /** `fresh-without-fork`: the harness refused the fork before any tool ran. */
  | { action: "retry-same"; how: "fresh-without-fork"; markPinned: false }
  /** `fresh-session`: the stored session no longer exists. */
  | { action: "retry-same"; how: "fresh-session"; markPinned: boolean }
  | { action: "ask"; to: string; kind: string; markPinned: boolean }
  /** `cooldown`: which cooldown the failed license gets before the queue is walked. */
  | { action: "next-license" | "take-over"; kind: string; cooldown: "authentication" | "usage_limit" | "transient"; markPinned: false };

/**
 * `markPinned`: the error is stamped `runtimePinned` (with the pinned license and model) before
 * the action — or `outsideFallback` when nobody pinned it and its harness has no failover edge
 * (`pinnedFailureDetails`). It is diagnostic only, for the manual-switch hint, and never
 * authorizes a move.
 */
export function decideFailureAction(error: TurnError, situation: FailureSituation, classify: FailureClassifiers): FailureDecision {
  const { engine, model, plan } = situation;
  // `endsTurn`: a named refusal (the Antigravity workspace check) is the answer itself, never retried.
  // So is the approved-harness refusal (`channelEngineRefused`, channel-engines.js): the turn's own
  // license is no longer approved here — no retry, no cooldown, no other harness.
  if (situation.nativeCompact || situation.sideQuestion || error.code === "channel_spending_limit" || error?.details?.endsTurn === true
    || error?.details?.channelEngineRefused === true) return { action: "fail", markPinned: false };
  if (classify.capacityContinuation(error) && !situation.aborted) return { action: "retry-same", how: "continue-session", markPinned: false };
  // A thread or per-run model is an explicit choice: its provider error is kept, never substituted.
  const defaultModel = classify.gatewayDefaultModel(error, { engine, model, defaultModel: situation.gatewayDefaultModel });
  if (defaultModel && mayRunOnModel(situation, defaultModel)) return { action: "retry-same", how: "default-model", defaultModel, markPinned: false };
  if (situation.fresh && situation.forking && classify.forkUnavailable(error) && !(Number(error?.details?.toolUseCount) > 0)) {
    return { action: "retry-same", how: "fresh-without-fork", markPinned: false };
  }
  // The failover cases: a replay-safe limit or credential failure, or a transient provider failure
  // that outlived every in-place retry (`transientRetries` proves the budget was spent). Same rule
  // for both: nothing of the turn ran, so somebody else may answer.
  const switchKind = classify.replaySafeFallbackKind(error, engine) || (error?.details?.transientRetries ? classify.transientProviderFailure(error, engine) : "");
  const fallbackKind = plan.fallbackOn ? switchKind : "";
  // A pinned provider failure still needs the manual move or repin remedy when nothing takes over;
  // so does one of a harness no other harness ever takes over from (`plan.outsideFallback`), even
  // when only a default chose it. Never derived from a harness name: from the empty failover edge.
  const markPinned = !fallbackKind && (situation.runtimePinned || plan.outsideFallback === true) && Boolean(switchKind || error?.details?.providerError === true);
  // Ask mode: the decision goes to the person watching. No cooldown is written, so "try again"
  // stays a real re-probe.
  if (plan.askFallback && switchKind) return { action: "ask", to: plan.askEngine, kind: switchKind, markPinned };
  if (fallbackKind) {
    const cooldown = fallbackKind === "authentication" ? "authentication" : fallbackKind === "usage_limit" ? "usage_limit" : "transient";
    return { action: situation.hasPool ? "next-license" : "take-over", kind: fallbackKind, cooldown, markPinned: false };
  }
  if (!situation.fresh && classify.sessionNotFound(error)) return { action: "retry-same", how: "fresh-session", markPinned };
  return { action: "fail", markPinned };
}

/**
 * The diagnostic facts a marked failure is stamped with (`markPinned`, and the terminal error of a
 * turn whose credential gate failed): `runtimePinned` when a person pinned the runtime, else
 * `outsideFallback` for a harness that is never moved away from automatically.
 */
export function pinnedFailureDetails({ runtimePinned, engine, model }: { runtimePinned: boolean; engine: string; model: string }): Record<string, unknown> {
  return { ...(runtimePinned ? { runtimePinned: true } : { outsideFallback: true }), pinnedEngine: engine, pinnedModel: model || "" };
}

/**
 * The model a capacity continuation runs on: the provider said the turn's model is at capacity,
 * so another catalog model (`alternative`) continues the session, unless a person picked the
 * turn's model. Then the same session continues on it.
 */
export function capacityContinuationModel(pin: ModelPin, alternative: string): string {
  return alternative && mayRunOnModel(pin, alternative) ? alternative : pin.model;
}

/** The sentence a takeover's answer leads with, and what the license taking over is told happened. */
export function failoverWording(kind: string, { failed, retries }: { failed: () => string; retries: number }): { noteFor: (label: string) => string; failureContext: string } {
  const transient = kind !== "authentication" && kind !== "usage_limit";
  return {
    noteFor: (label) => kind === "authentication"
      ? `⚠️ _${failed()} authentication failed — using ${label}._\n\n`
      : transient
        ? `⚠️ _${failed()} hit a temporary provider error — retried ${retries}× before giving up — using ${label}._\n\n`
        : `⚠️ _${failed()} hit its usage limit before any tool call — using ${label}._\n\n`,
    failureContext: kind === "authentication"
      ? "its authentication failed before any tool call"
      : transient
        ? `its provider stayed unavailable through ${retries} retries, before any tool call`
        : "it hit a usage limit before any tool call",
  };
}

/**
 * Everything that could take over failed too. When a person is watching, the original error is
 * handed back as a choice instead of a dead end: the other harness when ask mode kept it out of
 * the walk, else "try either again".
 */
export function askAfterFailedWalk(plan: FailoverPlan, kind: string): { askFallback?: { to: string; kind: string; bothFailed?: true } } {
  if (plan.askEngine) return { askFallback: { to: plan.askEngine, kind } };
  if (plan.canAsk) return { askFallback: { to: plan.crossEngine, kind, bothFailed: true } };
  return {};
}

// ── After the turn's own attempt answered with a limit notice ────────────────────────────────

export type LimitedAnswerAction = "keep" | "ask" | "pinned-note" | "walk";

/**
 * The engine exited 0 and its "answer" IS the limit notice (zero tokens, no tool). `walk`: the
 * queue takes the turn; `pinned-note`: nothing is switched and the notice says why; `ask`: the
 * same card a thrown limit gets.
 */
export function decideLimitedAnswer({ limited, runtimePinned, plan }: { limited: boolean; runtimePinned: boolean; plan: FailoverPlan }): LimitedAnswerAction {
  if (!limited) return "keep";
  if (plan.askFallback) return "ask";
  if (plan.fallbackOn) return "walk";
  return runtimePinned ? "pinned-note" : "keep";
}

// ── Walking the queue ────────────────────────────────────────────────────────────────────────

/** A license known to be limited right now is tried last, not re-probed first. */
export function walkOrder(queue: readonly string[], coolingDown: (engine: string) => boolean): string[] {
  return [...queue.filter((id) => !coolingDown(id)), ...queue.filter(coolingDown)];
}

/**
 * A takeover that failed ends the whole turn only when it cannot be repeated: the channel's
 * spending limit, a named refusal, or a turn that stopped part-way through real work. A license refused before any
 * tool ran reports an incomplete turn too, but a replay-safe one: the next license may try.
 */
export function fallbackEndsTurn(error: TurnError | null | undefined): boolean {
  return error?.code === "channel_spending_limit"
    // A named refusal (`details.endsTurn`, e.g. unapproved Antigravity configuration in the work
    // folder): the next license would meet the same folder, so the refusal is the turn's answer.
    || error?.details?.endsTurn === true
    || Boolean(error?.details?.incompleteTurn && error.details.replaySafe !== true);
}

/**
 * What a walk does with a candidate that failed. `end-turn`: rethrown as it is. `stop`: thrown
 * with every candidate tried so far. `next`: the candidate provably did nothing (it never spawned,
 * or its runner classified the failure replay-safe), so the next one may try.
 */
export function decideWalkStep(error: TurnError, { spawned, last }: { spawned: boolean; last: boolean }): "end-turn" | "stop" | "next" {
  if (fallbackEndsTurn(error)) return "end-turn";
  const untouched = !spawned || error?.details?.replaySafe === true || error?.details?.runtimeCredential === true;
  return !untouched || last ? "stop" : "next";
}

// ── Retrying in place ────────────────────────────────────────────────────────────────────────

/**
 * Whether a failed attempt runs again on the same license after a pause: only a transient,
 * replay-safe provider failure (`kind`), within the retry budget, and never past a cancel.
 */
export function decideTransientRetry({ kind, retries, maxAttempts, aborted }: { kind: string; retries: number; maxAttempts: number; aborted: boolean }): "give-up" | "retry" {
  return !kind || retries >= maxAttempts || aborted ? "give-up" : "retry";
}

export function labelList(labels: readonly string[]): string {
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0] || "";
}
