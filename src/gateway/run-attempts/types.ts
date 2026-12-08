// What the attempt loop of a turn works with (see ./index.ts and gateway/run.js).
//
// The pre-attempt stages (gateway/run-stages/) hand over a context of facts that no longer change.
// From there on a turn makes one or more ATTEMPTS: its own, the same again after a pause or with
// another model or a fresh session, the next license of the selection, the other harness. They
// share a little state that does change (the model the turn settled on, the run slot it holds),
// and it is all in `AttemptLoopState`: there is no variable two modules share.
//
// The records traded here (a runner's result, a runtime target, an adapter) are still untyped
// JavaScript objects, typed loosely on purpose, like in run-stages/types.ts.
import type { AttemptTurnFacts } from "../attempt-context.ts";
import type { RunContext, RunTarget, TurnStart } from "../run-stages/types.ts";
import type { HandOver } from "./attempt.ts";
import type { FailoverPlan, ModelPin } from "./failover.ts";

/** What a harness runner returned for one attempt, with the orchestrator's own additions. */
export type AttemptResult = Record<string, any>;

/** An error a runner or the orchestrator threw: classification lives in `details`. */
export type TurnError = Error & {
  code?: string;
  details?: Record<string, any>;
  /** Every candidate a failed walk tried, in order. */
  fallbackTried?: TriedCandidate[];
  engineStarted?: boolean;
  engine?: string;
};

export interface TriedCandidate { engine: string; label: string; message?: string }

/**
 * The facts of the turn that are final once the stages ran. The three a later attempt may still
 * change (the model, the notes the answer leads with, the fork source) are left out, so they can
 * only be read from the state.
 */
export type TurnFacts = Omit<RunContext, "model" | "runWarning" | "forkSourceSessionId">;

/** The MCP payload minted for the turn's own license, once the run slot is held. */
export interface OwnMcpPayload {
  configFile: string;
  configJson: string;
  configFingerprint: string;
  gatewayCapability: string;
  pluginServers: unknown;
  managedServers: unknown;
}

/**
 * What a takeover decided for one candidate before anything is minted for it (./takeover.ts
 * `takeoverPlan`): the license, its view of the runtime, the model it starts on and its session key.
 */
export interface TakeoverPlan {
  /** The license that takes the turn over. */
  engine: string;
  adapter: Record<string, any>;
  /** The turn's machine boundary with the credential facts re-pointed at that license. */
  target: RunTarget;
  /** Another license of the turn's own harness, as opposed to the other harness. */
  sameHarnessMove: boolean;
  /** It runs on the model the turn was running on (and so on the turn's effort for it). */
  keepsTurnModel: boolean;
  /** The model it starts on; a retry on its gateway default may still move it. */
  model: string;
  /** Its own gateway default model, "" when it has none it still lists. */
  gatewayDefaultModel: string;
  /** The turn's model, and whether a person picked it (./failover.ts `mayRunOnModel`). */
  modelPin: ModelPin;
  /** Its own session key beside the thread's: `${threadKey}::${engine}-fallback`. */
  sessionKey: string;
}

/** The MCP payload reminted for a takeover's license, and the note on what it dropped. */
export interface TakeoverMcp {
  runtime: Record<string, any>;
  dropNote: string;
}

/** What a takeover's attempts start from, once every check that could refuse it passed. */
export interface TakeoverLaunch {
  /** The session the license kept for this thread from an earlier takeover, or null. */
  prior: string | null;
  /** The hand-over a fresh session is told first, read once. */
  handOver(): Promise<HandOver | null>;
  /** The effort for a model: the turn's or the license's default when it fits, else its fallback. */
  effortFor(model: string): string;
  confinement: Record<string, any>;
  claudeOauthToken: string;
  claudeTokenFingerprint: string;
  mcp: OwnMcpPayload;
}

/**
 * What making the turn's own license ready ended with (./prepare.ts): the answer of the
 * selection's other licenses or of the fallback harness, or the note on the connections the own
 * license's mint dropped, which its own answer leads with.
 */
export type PreparedOwnAttempt = { answeredBy: AttemptResult } | { mcpDropNote: string };

/**
 * Where the turn's own license stands (./recovery.ts): the ONLY place its session lives, so a
 * recovery, a skill swap or a heal that moves to another session moves it here, and the next
 * retry and the session row the turn leaves read it from here.
 */
export interface OwnAttemptCursor {
  /** The session the turn's own license runs on now. */
  sessionId: string;
  /** That session is new: created by this turn, not resumed. */
  fresh: boolean;
  /** The harness refused the native fork; the turn ran as a fresh session on the history copy. */
  forkFellBack: boolean;
  /** The note a capacity continuation leads the answer with, or "". */
  capacityNote: string;
}

/** What `decideSkillSwap` (gateway/skill-runtime.js) answered for one `use_skill` call. */
export interface SkillSwapDecision {
  action: string;
  reason: string;
  slug: string;
  model?: string;
  engine?: string;
}

/** An inline swap: it always names the skill's preferred model and its harness. */
export interface InlineSkillSwap extends SkillSwapDecision {
  model: string;
  engine: string;
}

/** A skill's preferred model asked for mid-turn (./skill-swap.ts). */
export interface SkillSwapState {
  /** An inline swap the model was told to stop for; the turn resumes on its model once answered. */
  pending: InlineSkillSwap | null;
  /** The turn already switched once: a second skill gets the subagent advice. */
  swapped: boolean;
  /** The note the continuation's answer leads with, or "". */
  note: string;
}

/** Everything the attempts of one turn change. */
export interface AttemptLoopState {
  /** The model the turn runs on now: a retry on the gateway default or a skill swap moves it. */
  model: string;
  own: OwnAttemptCursor;
  skillSwap: SkillSwapState;
  /** The gateway's notes the answer leads with; bringing the runtime up may add one. */
  runWarning: string;
  /** The session this turn forks from; cleared when the harness refused the fork. */
  forkSourceSessionId: string;
  /** An engine process was spawned (or was about to be): the session row is the engine's now. */
  engineStarted: boolean;
  /** The harness reported a manual compaction during the current attempt (`/compact`). */
  nativeCompacted: boolean;
  /** The model's last native loop decision, handed to the caller on the result. */
  loopWakeup: unknown;
  ownMcp: OwnMcpPayload;
  /** The global run slot and the runtime lease; a retry pause hands both back for its length. */
  releaseRunSlot: (() => void) | null;
  runtimeLease: { release(): void } | null;
  runtimeBroughtUp: boolean;
  /** The kinds of container process notice this turn already gave. */
  processNoticesGiven: Set<string>;
  /**
   * The selected connections the harness of the latest attempt cannot open, told to the thread
   * when the turn ends with an answer (./turn-shell.ts `closeTurn`); cleared when it fails.
   */
  pendingConnectionNotice: { unavailable: unknown; engine: string } | null;
}

/**
 * The orchestrator's own helpers (gateway/run.js). Handed in instead of imported, so no file here
 * imports the module that imports it. The classifiers (./classify.ts), the cooldowns
 * (./cooldowns.ts) and the run slot (../run-slots.ts) are imported directly.
 */
export interface AttemptSeams {
  /** The same gate as the stages': awaited before the environment, each attempt and a retry in place. */
  assertRuntimeCanStart(): void | Promise<void>;
  /** Throws the runtime's own sentence when this license cannot authenticate in it. */
  assertRuntimeCredentials(target: RunTarget, engine: string): void;
  /** How long bringing the runtime up may stay silent before it announces itself. */
  warmupNoticeMs: number;
}

/** What the turn does to the outside, built once by the orchestrator. */
export interface TurnIo {
  /** The caller's `onDelta` behind the secret redactor, or undefined when the caller gave none. */
  onDelta: ((text: string) => unknown) | undefined;
  /** Drops what the redactor still holds back of an answer that was superseded. */
  resetAnswerStream(): void;
  /** The gateway's own line at the head of the answer, for a surface that writes from the stream. */
  announceAnswerNote(text: string, options?: { replace?: boolean }): void;
  /** A provider's failure text, decoded and with every secret of the turn removed. */
  providerFailureSummary(message: unknown): string;
  /** What every attempt hands its harness (gateway/attempt-context.ts), read at each attempt. */
  attemptTurnFacts(): AttemptTurnFacts;
  /** The SDK-mode Composio script preamble; writes the turn's grant file on first use. */
  composioScriptPrefix(): Promise<string>;
  /** Saves the session id a self-minting harness announces under `key`, owned by `owner`. */
  sessionResolved(key: string, owner: string): (sessionId: string) => void;
  /** A sudo schedule or question whose authority was revoked while the turn waited throws here. */
  assertScheduledSudoAuthority(): Promise<void>;
  /** Writes a file-transport harness's MCP config (0600, swept when the turn settles); "" otherwise. */
  materializeMcpConfig(engine: string, json: string): Promise<string>;
  /** Logs the connections a harness's resolver dropped and returns the note for the answer. */
  reportRejectedMcps(rejected: unknown, engine: string): Promise<string>;
  /**
   * Records which selected connections `engine` cannot open. The thread is told (once per change)
   * when the turn has answered, for the harness that answered it — the last one recorded.
   */
  noticeConnections(unavailable: unknown, engine: string): void;
  /** The relay registrations this turn's capabilities took, released when it settles. */
  relayJtis: string[];
}

/** The pin facts and the failover plan of the turn (see ./failover.ts and ./candidates.ts). */
export interface TurnFailover extends FailoverPlan {
  /** A person picked this model for the thread or the run, and it belongs to the turn's harness. */
  modelPinnedByUser: boolean;
  /** The harness or model was picked by hand (or the turn is `/compact`): never traded away. */
  runtimePinned: boolean;
  /** The model somebody picked (thread, run or channel) that a pool license must be able to serve. */
  pickedModel: string;
  poolEngines: string[];
  crossEngines: string[];
}

/** One turn, as its attempts see it. */
export interface AttemptLoopTurn {
  ctx: TurnFacts;
  state: AttemptLoopState;
  io: TurnIo;
  seams: AttemptSeams;
  failover: TurnFailover;
  /** The facts every result of this turn carries, whichever license answered. */
  baseResult: Record<string, unknown>;
}

/** What the caller handed `runMessage` that the turn's shell reads as it was handed (./turn-shell.ts). */
export type TurnShellRequest = Pick<TurnStart,
  "channelId" | "authorId" | "threadKey" | "attachments" | "signal" | "onDelta" | "onEvent" | "onForkSessionResolved" |
  "getFallbackContext" | "progressReport" | "sudoScheduleId"> & { seams: AttemptSeams };

/** What only the orchestrator and the turn's own teardown use (./turn-shell.ts). */
export interface TurnShell {
  request: TurnShellRequest;
  /** Mints the turn's own MCP payload into `state.ownMcp`; returns the note on dropped connections. */
  mintOwnMcp(): Promise<string>;
  /** The thread's transcript and a session-was-lost note before the turn's text, or null. */
  healedPrompt(): Promise<string | null>;
  /** Every 0600 file this turn wrote under its artifact dir. */
  mcpConfigFiles: string[];
  /** What the answer stream's redactor still holds back. */
  flushAnswerStream(): string;
  /**
   * Set when they are taken (the skill-swap handler by ./skill-swap.ts, the liveness mark by
   * ./prepare.ts); released by `closeTurn`.
   */
  unregisterSkillSwap: (() => void) | null;
  releaseEgressLive: (() => void) | null;
}

/** One turn as the orchestrator holds it: the attempts' view plus its shell. */
export interface ShellTurn extends AttemptLoopTurn {
  ctx: RunContext;
  shell: TurnShell;
}
