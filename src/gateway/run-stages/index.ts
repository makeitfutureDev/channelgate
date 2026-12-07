// The pre-attempt stages of a turn: everything the run orchestrator (gateway/run.ts) decides and
// resolves between a turn's entry and the building of its first attempt.
//
// Each stage is one function: it takes the typed context as it stands (./types.ts), returns the
// facts it adds, and may end the turn with a refusal (./pipeline.ts) or by throwing. The ORDER is
// the explicit, typed list `PRE_ATTEMPT_STAGES` in ./order.ts, the one place the sequence of a
// turn's checks is read, and test/run-stages.test.ts pins it.
//
// The run slot, the attempt itself, the recovery and failover ladder and everything after the run
// are still the orchestrator's.
export { originGate, resolvePrincipal } from "./origin.ts";
export { resolveEffectiveSettings, recheckSudoAuthority } from "./settings.ts";
export { selectLicense, refuseUnauthorizedSudo, resolveCompactSession, substituteDisabledHarness, admitChannelHarness } from "./harness.ts";
export { checkChannelBudget } from "./budget.ts";
export { admitProductLicense, requireProductLicenseAdmission, settleProductLicenseAdmission } from "./product-license.ts";
export { resolveRuntimeTarget, provisionChannelFolder } from "./runtime.ts";
export { resolveThreadSession, resolveModel, resolveClaudeCredential, carryThreadHistory, dropMintedTurnSession, decideThreadEngine } from "./session.ts";
export { resolveRunEnvironment, resolveIntegrations } from "./environment.ts";
export { resolvePosture, recordRunConfig } from "./posture.ts";
export { ESCALATABLE_ORIGINS, originMayEscalate, mayEscalate, adminUnattendedTier, homeGuardRequired } from "./escalation.ts";
export { applyRunOverrides } from "./overrides.ts";
export { prepareGrantArtifacts, resolvePreambles } from "./grants.ts";
export { runPreAttemptStages, refuse, isRefusal } from "./pipeline.ts";
export { PRE_ATTEMPT_STAGES } from "./order.ts";
export type { Refusal, RefusalResult, Stage, PreAttemptOutcome } from "./pipeline.ts";
export type { PreAttemptStageList, RunContext, RunSeams, TurnStart } from "./types.ts";
