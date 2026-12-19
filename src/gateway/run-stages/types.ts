// The typed context the pre-attempt stages of a turn accumulate (see ./index.ts for the stages and
// ./order.ts for the ordered list gateway/run.ts executes).
//
// Every stage takes the context as it stands when its turn comes and returns only the facts it
// adds. A stage that reassigns an earlier fact (the effective settings, the license the turn runs
// on) returns the new value under the same name, and the next stage sees that one: there is no
// variable two stages share. The input type of each stage is the context after the stage before
// it, so a stage file that reads a fact an earlier stage has not produced yet does not compile.
//
// The records the orchestrator trades in (channel settings, a runtime target, a harness adapter)
// are still untyped JavaScript objects; they are named here and typed loosely on purpose, so this
// file says which stage owns which fact without claiming a shape nothing checks.
import type { Origin } from "../origins.ts";
import type { ResolvedRuntime, RunOverrides, TurnEvent } from "../turn-request.ts";
import type { ProductLicenseAdmission } from "./product-license.ts";
import type { TurnRuntimeFacts } from "../runtime-provenance.ts";
import type { Stage } from "./pipeline.ts";
import type { DisplacedSkill } from "../skills/displaced.ts";
import type { SkillOffer } from "../skills/session-offers.ts";
import type { ApprovalDecisionNote } from "../approval-decision-notes.ts";

/**
 * A function of an unchecked JavaScript module, called through this type where the signature
 * TypeScript infers from its parameter defaults is narrower than what the function accepts.
 */
export type Untyped = (...args: any[]) => any;
/** A channel's settings record at some point of the cascade (store, template, grants, overrides). */
export type Meta = Record<string, any>;
/** A resolved runtime target (src/runtimes/resolve.js). */
export type RunTarget = Record<string, any>;
/** The channel registry entry (config/store.js `getChannelEntry`). */
export type ChannelEntry = { slug: string; name?: string; type?: string; isDM?: boolean; [field: string]: any };
/** A license's Claude credential for a container run, or null when the turn needs none. */
export type ClaudeRelay = Record<string, any> | null;

/**
 * Helpers that still live in the orchestrator's own module. They are handed in instead of
 * imported, so no stage file imports gateway/run.ts (which runs the stages). Every other helper
 * a stage calls is imported from its own module (./escalation.ts, ./overrides.ts, ...).
 */
export interface RunSeams {
  /** Throws an AbortError in the final exit phase; waits out a shutdown that has begun (run-start-gate.ts). */
  assertRuntimeCanStart(): void | Promise<void>;
  /** `resolveRuntime` of src/runtimes/resolve.js, or the fake a test installed. */
  resolveRuntime(slug: string, meta: Meta, options: { isAdminAuthor: boolean }): RunTarget;
  /** How a container run of this turn gets a license's Claude credential (see run.ts). */
  claudeCredentialResolver(input: { target: RunTarget; isolatedRuntime: boolean; channelId: string }): Pick<RuntimeFacts, "claudeRelayOnce" | "claudeCredentialFor">;
  /** How long a wait before the first attempt may stay silent before it announces itself. */
  warmupNoticeMs: number;
}

/** What `runMessage` was handed, with every default applied. Nothing has been checked yet. */
export interface TurnStart {
  channelId: string;
  authorId: string;
  workspaceId: string;
  text: unknown;
  chatInput?: string;
  threadKey: string;
  admissionThreadKey: string;
  attachments: string[];
  /** Files earlier messages of the thread saved, for a session that starts fresh (turn-request.ts). */
  earlierAttachments: Array<{ path: string; mimetype?: string | null; name?: string | null }>;
  signal: AbortSignal | null;
  onDelta: ((text: string) => unknown) | undefined;
  onEvent: ((event: TurnEvent) => unknown) | undefined;
  onRuntimeResolved: ((runtime: ResolvedRuntime) => unknown) | undefined;
  onForkSessionResolved: ((sessionId: string) => unknown) | undefined;
  /** A session id the caller minted (`sessionId` of the turn request). */
  presetSessionId: string;
  forkSourceSessionId: string;
  getForkFallbackContext: (() => Promise<string>) | null;
  overrides: RunOverrides | null;
  getFallbackContext: (() => Promise<string>) | null;
  preferCold: boolean;
  progressReport: boolean;
  untrustedPrincipal: boolean;
  /** Unchecked: the origin gate is the first stage. */
  origin: string;
  fallbackPolicy: string;
  sudoSourceThreadKey: string;
  sudoScheduleId: string;
  questionThreadKey: string | undefined;
  scheduledQuestion: { sourceSudo?: boolean; [field: string]: unknown } | null;
  toolset: string;
  settingsThreadKey: string;
  seams: RunSeams;
}

/** The context after a stage: what was there, with the stage's facts added or replaced. */
type Then<Context, Added> = Omit<Context, keyof Added> & Added;
/** A stage that only checks: it adds nothing, or ends the turn. */
export type NoFacts = Record<string, never>;

// ── What each stage adds, in the order the stages run ────────────────────────────────────────

export interface OriginGateFacts {
  origin: Origin;
  /** The thread whose stored settings this run uses. */
  settingsKey: string;
  /**
   * A side question (gateway/side-question.ts): it forks the settings thread's session, runs bare
   * (no connections, no secrets), only reads, writes no session, and is never retried elsewhere.
   */
  sideQuestion: boolean;
}
export type AfterOriginGate = Then<TurnStart, OriginGateFacts>;

export interface PrincipalFacts {
  /** The author is the HTTP run API's principal: an admin credential with no person behind it. */
  apiKeyPrincipal: boolean;
  /** The author's rank was never authenticated (and the author is not the API principal). */
  rankUntrusted: boolean;
  /** Personal lookups are withheld: an unauthenticated author, or the API principal. */
  untrustedPrincipal: boolean;
  entry: ChannelEntry;
  turnText: string;
  /** The turn is the harness's own `/compact`, which must stay the entire prompt. */
  nativeCompact: boolean;
}
export type AfterPrincipal = Then<AfterOriginGate, PrincipalFacts>;

export interface SettingsFacts {
  /** The channel's own settings: template, code-channel origin and assigned skills applied. */
  channelMeta: Meta;
  threadSettings: Record<string, any>;
  runGrants: Record<string, any>;
  /** Re-derived now, never read from a stored claim. */
  trustedAdminAuthor: boolean;
  /** The channel's Admin posture before a per-run override narrowed the run's. */
  channelAdminMode: boolean;
  /** This run's effective settings. */
  meta: Meta;
}
export type AfterSettings = Then<AfterPrincipal, SettingsFacts>;

export interface SudoFacts {
  sudoKey: string;
  sudoThread: boolean;
  sudoSchedule: boolean;
  sudoQuestion: boolean;
  meta: Meta;
}
export type AfterSudo = Then<AfterSettings, SudoFacts>;

export interface SelectionFacts {
  threadEngine: string;
  channelEngine: string;
  /** The license this turn runs on. Later stages may move it. */
  engine: string;
  licensePool: unknown;
  /** The harness the selection was made for. */
  selectionHarness: string;
  /** The ask names a license for this thread or run (or a switched-off one was substituted). */
  engineExplicit: boolean;
  /** A person named this harness for this thread or run. */
  enginePinnedByUser: boolean;
  pinnedSelection: { engine: string; pool: unknown } | null;
  requestedEngine: string;
}
export type AfterSelection = Then<AfterSudo, SelectionFacts>;

export interface CompactFacts {
  /** The existing session a `/compact` turn operates on; null for every other turn. */
  compactSession: { sessionId: string; isNew: boolean; engine: string; runtime: string } | null;
  engine: string;
}
export type AfterCompact = Then<AfterSelection, CompactFacts>;

export interface SubstituteFacts {
  engine: string;
  engineExplicit: boolean;
}
export type AfterSubstitute = Then<AfterCompact, SubstituteFacts>;

export interface HarnessApprovalFacts {
  /** The license the thread's existing session belongs to, when nothing named another. */
  storedEngine: string;
  /** The license the channel's approved-harness list was asked about. */
  admittedEngine: string;
}
export type AfterHarnessApproval = Then<AfterSubstitute, HarnessApprovalFacts>;

export interface BudgetFacts {
  /** The channel's spending limit admitted this turn (it is asked again before every attempt). */
  budgetChecked: true;
}
export type AfterBudget = Then<AfterHarnessApproval, BudgetFacts>;

export interface ProductLicenseFacts {
  /** Proof that the product license admitted this turn. Only `admitProductLicense` can make one. */
  productLicense: ProductLicenseAdmission;
  /** The 80% notice an admitted turn's answer leads with, or "". */
  licenseWarning: string;
}
/** Every stage from here on requires the admission by its input type. */
export type AfterProductLicense = Then<AfterBudget, ProductLicenseFacts>;

export interface RuntimeFacts {
  /** What the channel folder is provisioned from: organization and channel grants only. */
  provisionMeta: Meta;
  runtimeEngine: string;
  target: RunTarget;
  isolatedRuntime: boolean;
  /** The container's Claude login, resolved at most once per turn. */
  claudeRelayOnce: () => Promise<Record<string, any>>;
  /** The Claude credential a license's container run receives; throws when there is none. */
  claudeCredentialFor: (forEngine: string) => Promise<ClaudeRelay>;
  sharesChannelHistory: (engineId: string) => boolean;
  runtimeStampFor: (engineId: string) => string;
  runtimeSignal: Readonly<{ runtime: string; isolated: boolean; container: string; image: string }>;
}
export type AfterRuntime = Then<AfterProductLicense, RuntimeFacts>;

export interface FolderFacts {
  cwd: string;
  settingsFile: string;
  adminSettingsFile: string;
  /** Skills written straight into the workspace and moved aside, not announced before this turn. */
  displacedSkills: DisplacedSkill[];
}
export type AfterFolder = Then<AfterRuntime, FolderFacts>;

export interface SessionFacts {
  sessionId: string;
  isNew: boolean;
  /** The license that owns the resolved session row. */
  sessionEngine: string;
  /** The session was reset for another license or runtime: the thread's history is replayed. */
  switchedEngine: boolean;
  sessionRuntime: string;
  /** The thread's clear-generation, carried by every later session write of this turn. */
  sessionGen: number;
  engine: string;
  forkSourceSessionId: string;
}
export type AfterSession = Then<AfterFolder, SessionFacts>;

export interface ModelFacts {
  threadModel: string;
  threadEffort: string;
  threadSkillModel: string;
  gatewayDefaultModel: string;
  model: string;
  gatewayDefaultEffort: string;
  effortForModel: (selectedModel: string) => string;
  /** Where the turn's engine, model and effort come from (../runtime-provenance.ts), for each attempt's runtime note. */
  runtimeFacts: TurnRuntimeFacts;
  /** The once-per-thread sentence saying the model this turn would have run on was retired, or "". */
  retiredModelNote: string;
}
export type AfterModel = Then<AfterSession, ModelFacts>;

export interface CredentialFacts {
  /** This turn minted the session row, so a turn that never starts must drop it again. */
  mintedThisTurn: boolean;
  claudeRelay: ClaudeRelay | undefined;
  /** A missing sign-in held back because the selection has another license to hand the turn to. */
  heldCredentialError: (Error & { details?: Record<string, any> }) | null;
  claudeOauthToken: string;
  claudeTokenFp: string;
}
export type AfterCredential = Then<AfterModel, CredentialFacts>;

export interface CarryFacts {
  /** The direction the thread's history was carried in, or "". */
  sessionCarried: string;
}
export type AfterCarry = Then<AfterCredential, CarryFacts>;

export interface EnvironmentFacts {
  /** Lean: no optional skills, connections or secrets. */
  clean: boolean;
  userSkills: unknown[];
  egressRunEnv: Record<string, any>;
  channelEnv: Record<string, string>;
  channelEnvFp: string;
  channelCredentialsPrefix: string;
  browserNamespace: string;
  /** Every value the turn's output is redacted for. */
  outputSecrets: string[];
}
export type AfterEnvironment = Then<AfterCarry, EnvironmentFacts>;

export interface IntegrationsFacts {
  progressReportEnabled: boolean;
  userIdentity: Record<string, any>;
  composio: Record<string, any>;
  composioUserToken: string;
  composioToken: string;
  composioUserEndpoint: Record<string, unknown> | null;
  composioEndpoint: Record<string, unknown> | null;
  emailSecrets: string[];
  makeToolboxUrl: string;
  makeToolboxKey: string;
  customMcps: Record<string, unknown>;
  composioIdentityPrefix: string;
  authorIsAdmin: boolean;
  outputSecrets: string[];
  gatewayFsRoot: string;
  gatewayWorkspaceRoot: string;
  /** What every MCP payload of this turn is built from, whichever license it is minted for. */
  mcpRuntimeInput: Record<string, unknown>;
}
export type AfterIntegrations = Then<AfterEnvironment, IntegrationsFacts>;

export interface PostureFacts {
  dangerouslySkip: boolean;
  adminUnattended: boolean;
  meta: Meta;
  homeGuarded: boolean;
  sharedRunSettingsFile: string;
  timeoutMs: number;
  maxSilenceMs: number;
  permissionPromptTool: string;
  adapter: Record<string, any>;
  codexWritable: boolean;
  confinement: Record<string, any>;
  networkPolicy: Record<string, any>;
  codexNetwork: boolean;
  codexAutoApprove: boolean;
}
export type AfterPosture = Then<AfterIntegrations, PostureFacts>;

export interface GrantsFacts {
  needsClaudeSettings: boolean;
  grantArtifacts: Record<string, any>;
  runSettingsFile: string;
  skillWarning: string;
  skippedGrantWarning: string;
  /** The notes the answer leads with, as they stand before the runtime is brought up. */
  runWarning: string;
  grantFingerprint: string;
}
export type AfterGrants = Then<AfterPosture, GrantsFacts>;

export interface PreambleFacts {
  memoryPrefix: string;
  linkedGuidePrefix: string;
  /** The note on skills moved out of the workspace, on every attempt of this turn; "" otherwise. */
  displacedSkillPrefix: string;
  /** The skills this turn offers its author; a resumed session is told which earlier ones are gone. */
  skillOffer: SkillOffer;
  /** The decisions on this thread's approval cards its session has not heard yet, on every attempt of this turn. */
  approvalDecisions: ApprovalDecisionNote;
}

/** Everything the turn resolved before its first attempt. */
export type RunContext = Then<AfterGrants, PreambleFacts>;

/**
 * The ordered list of the pre-attempt stages (./order.ts), one position per stage: each position
 * takes the context after the position before it and adds its own facts. The product license's
 * position takes `AfterBudget` and must add `ProductLicenseFacts`, whose admission only
 * `admitProductLicense` can make, and every position after it takes a context that carries one;
 * so a list that leaves the admission out, moves it or puts another stage in its place does not
 * type-check (test/run-stages.test.ts holds the `@ts-expect-error` cases).
 */
export type PreAttemptStageList = readonly [
  Stage<TurnStart, OriginGateFacts>,
  Stage<AfterOriginGate, PrincipalFacts>,
  Stage<AfterPrincipal, SettingsFacts>,
  Stage<AfterSettings, SudoFacts>,
  Stage<AfterSudo, SelectionFacts>,
  Stage<AfterSelection, NoFacts>,
  Stage<AfterSelection, CompactFacts>,
  Stage<AfterCompact, SubstituteFacts>,
  Stage<AfterSubstitute, HarnessApprovalFacts>,
  Stage<AfterHarnessApproval, BudgetFacts>,
  Stage<AfterBudget, ProductLicenseFacts>,
  Stage<AfterProductLicense, RuntimeFacts>,
  Stage<AfterRuntime, FolderFacts>,
  Stage<AfterFolder, SessionFacts>,
  Stage<AfterSession, ModelFacts>,
  Stage<AfterModel, CredentialFacts>,
  Stage<AfterCredential, CarryFacts>,
  Stage<AfterCarry, EnvironmentFacts>,
  Stage<AfterEnvironment, IntegrationsFacts>,
  Stage<AfterIntegrations, PostureFacts>,
  Stage<AfterPosture, NoFacts>,
  Stage<AfterPosture, GrantsFacts>,
  Stage<AfterGrants, PreambleFacts>,
];
