// ── What a turn decides before its first attempt, in order ──────────────────────────────────────
// Each entry is one stage of this folder: it takes the context the stages before it built, adds
// its own facts, and may end the turn (a refusal result, or a throw). The ORDER of this list is the
// order of a turn's checks and is safety-relevant: nothing is provisioned, minted, spawned or
// billed before the product license admitted the turn, and the license is asked only about a turn
// that passed the origin gate, the live authority re-check, the harness approval and the channel's
// own budget. The list is typed position by position (./types.ts `PreAttemptStageList`), so a list
// that leaves the admission out or moves it does not compile; ./pipeline.ts refuses a context
// without the admission at run time as well. test/run-stages.test.ts pins the list;
// test/run-pre-attempt-refusals pins what each refusal returns. gateway/run.ts runs it first in
// every turn; the run slot is acquired after the last stage, by run-attempts/prepare.ts.
import { originGate, resolvePrincipal } from "./origin.ts";
import { resolveEffectiveSettings, recheckSudoAuthority } from "./settings.ts";
import { selectLicense, refuseUnauthorizedSudo, resolveCompactSession, substituteDisabledHarness, admitChannelHarness } from "./harness.ts";
import { checkChannelBudget } from "./budget.ts";
import { admitProductLicense } from "./product-license.ts";
import { resolveRuntimeTarget, provisionChannelFolder } from "./runtime.ts";
import { resolveThreadSession, resolveModel, resolveClaudeCredential, carryThreadHistory } from "./session.ts";
import { resolveRunEnvironment, resolveIntegrations } from "./environment.ts";
import { resolvePosture, recordRunConfig } from "./posture.ts";
import { prepareGrantArtifacts, resolvePreambles } from "./grants.ts";
import type { PreAttemptStageList } from "./types.ts";

export const PRE_ATTEMPT_STAGES: PreAttemptStageList = Object.freeze<PreAttemptStageList>([
  originGate,                // a known origin and a settings thread that is the run's own, or throw
  resolvePrincipal,          // the API principal, a daemon that may start runs, the channel entry
  resolveEffectiveSettings,  // channel + template + grants + thread settings + per-run overrides; the author's CURRENT admin role
  recheckSudoAuthority,      // the thread's, schedule's or question's sudo flag, honoured for a current admin only
  selectLicense,             // the license and its pool: per-run override, thread pin, channel, gateway default
  refuseUnauthorizedSudo,    // a sudo thread or schedule whose author is not (or no longer) authorized
  resolveCompactSession,     // `/compact`: the existing session and its own license, or a refusal
  substituteDisabledHarness, // a switched-off license: another one of its harness, another harness, or a refusal
  admitChannelHarness,       // the channel's approved harnesses, asked about the thread's actual license
  checkChannelBudget,        // the channel's monthly spending limit (asked again before every attempt)
  admitProductLicense,       // REQUIRED: the product license (src/ee/limits.js); the last gate before any side effect
  resolveRuntimeTarget,      // where the turn runs, and how a container run gets its Claude credential
  provisionChannelFolder,    // the channel folder and its lockdown settings
  resolveThreadSession,      // resume, mint or reset the session; settles which license runs
  resolveModel,              // model and effort; tells the caller what the turn resolved to
  resolveClaudeCredential,   // the Claude credential of the license that will run, or the remedy
  carryThreadHistory,        // bring the thread's native history to the runtime this turn runs in
  resolveRunEnvironment,     // environment secrets across the three scopes, behind the egress proxy
  resolveIntegrations,       // Composio identities, the Make toolbox, custom MCP connections
  resolvePosture,            // escalation, the admin unattended tier, the home guard, compiled confinement
  recordRunConfig,           // the `run_config` event
  prepareGrantArtifacts,     // the run's skills and its private settings copy
  resolvePreambles,          // the memory catalog and the linked-workspace guide
]);
