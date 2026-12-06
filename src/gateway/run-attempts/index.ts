// The attempt loop of a turn: everything between the pre-attempt stages (../run-stages/) and the
// result. The orchestrator (gateway/run.js) keeps the ORDER of a turn's steps (making the turn's
// own license ready, the skill-swap handler, the turn's own attempt and what follows its answer);
// the steps themselves are here:
//   turn-shell.ts       what the turn sets up before its first attempt and sweeps after its last
//   prepare.ts          the run slot, the credential gate, the lease, the liveness mark, bringing the
//                       runtime up, the cooldown reroute and the mint, in that order
//   candidates.ts       who may answer instead of the turn's own license, and the pin facts
//   failover.ts         the decision ladder, as pure functions
//   attempt.ts          one attempt: the turn's own, or a takeover's
//   recovery.ts         the turn's own attempt, and one action per decision of the ladder after it fails
//   skill-swap.ts       a skill's preferred model asked for mid-turn, and the continuation on it
//   after-answer.ts     everything after the turn's own license answered, in the order the answer shows
//   transient-retry.ts  retrying an attempt in place, and the pause that hands the slot back
//   classify.ts         how an attempt's result or error is read, and the gateway's sentences about it
//   cooldowns.ts        how long a failed license is passed over (module state, held once)
//   takeover.ts         the walk over the candidates and one candidate's attempt
//   runtime-up.ts       bringing the run environment up
//   post-run.ts         the session row, the result object, a failed turn's usage
export { finishOwnAnswer } from "./after-answer.ts";
export { ownAttempt, runAttempt } from "./attempt.ts";
export { resolveTurnFailover } from "./candidates.ts";
export { askAfterFailedWalk, capacityContinuationModel, decideFailureAction, decideLimitedAnswer, failoverWording, fallbackEndsTurn, labelList } from "./failover.ts";
export { assembleOwnResult, baseResultFacts, recordFailedTurn, settleOwnSession } from "./post-run.ts";
export { prepareOwnAttempt } from "./prepare.ts";
export { remintFreshSession, runOwnAttempt } from "./recovery.ts";
export { bringRuntimeUp } from "./runtime-up.ts";
export { registerTurnSkillSwap, resumeAfterSkillSwap } from "./skill-swap.ts";
export { walkFallbackQueue } from "./takeover.ts";
export { closeTurn, failTurn, openTurn, runArtifactRoot } from "./turn-shell.ts";
export { parkForRetry, resumeFromRetry, transientRetryNote, withTransientRetry } from "./transient-retry.ts";
