// The two shapes the run orchestrator (gateway/run.ts) trades in: what a caller hands
// `runMessage` to start a turn, and what one attempt of that turn hands its harness.
//
// `runMessage(request: TurnRequest)` is type-checked, so a key the orchestrator reads that is not
// declared here does not compile, and neither does a TypeScript caller that misspells one;
// gateway/attempt-context.ts builds the second shape. test/turn-request.test.ts reads run.ts and
// also fails when this file declares a key `runMessage` does not read, or when an attempt carries a
// key that is not declared here. A new turn option is therefore one key here and one in run.ts.
//
// Types only: nothing here runs.
import type { TurnEvent } from "../engines/events.ts";
import type { Origin, OriginPrincipalKind } from "./origins.ts";

/** One progress event of a running turn: the typed union every harness emits (engines/events.ts). */
export type { TurnEvent };

/** The harness, model and place a turn resolved to, told to the caller before the harness starts. */
export type ResolvedRuntime = {
  engine?: string; model?: string; effort?: string;
  /** The runtime backend's id ("container", "host"). */
  runtime?: string; isolated?: boolean; container?: string; image?: string;
  [field: string]: unknown;
};

/** Per-run choices of the HTTP run API (`applyRunOverrides` in run-stages/overrides.ts). An unknown value is ignored. */
export type RunOverrides = {
  /** A license id. Named, it is a pin: the turn is never answered by the other harness. */
  engine?: string;
  model?: string;
  effort?: string;
  /** A mode preset, intersected with what the channel allows. */
  mode?: string;
  /** More licenses of the same harness to walk, read only beside a valid `engine`. */
  licensePool?: unknown;
};

/**
 * Everything `runMessage` accepts. The comment of each key says what the orchestrator does with
 * it today; "default" is what an absent key means.
 */
export interface TurnRequest {
  // ── Who, where, what ───────────────────────────────────────────────────────────────────────
  /** The conversation's own id (a bare Slack id, or a namespaced id of another chat system). */
  channelId: string;
  /** The person the turn is authored by. The API principal's id ranks as an admin with no personal scope. */
  authorId: string;
  /** What set the turn in motion (gateway/origins.ts). A missing or unknown origin is refused. */
  origin: Origin;
  /** The turn's own text, before the orchestrator's preambles. */
  text: string;
  /** The admitted chat message alone, without replay, provenance, files or form answers. */
  chatInput?: string;
  /** The thread whose harness session this turn continues or starts. */
  threadKey: string;
  /** The author's workspace, for resolving their connections. Default "". */
  workspaceId?: string;
  /** Paths of the files saved for this turn, handed to the harness as attachments. Default none. */
  attachments?: string[];
  /**
   * Files EARLIER messages of this thread saved into the channel folder, which this turn does not
   * carry itself (a thread root's file already on disk, say). Told only to a session that starts
   * fresh on this turn's attempt — a switched harness, a lane change, a takeover — never to one
   * that resumes and so has seen them already (gateway/attachment-note.ts `earlierAttachmentNote`).
   * Default none.
   */
  earlierAttachments?: Array<{ path: string; mimetype?: string | null; name?: string | null }>;

  // ── Thread keys beside the session's own ───────────────────────────────────────────────────
  /** The thread the product license counts this turn under. Default `threadKey`. */
  admissionThreadKey?: string;
  /** The thread whose stored settings apply: this thread, or the one that launched it. Default `threadKey`. */
  settingsThreadKey?: string;
  /** The thread whose `/sudo` flag a background continuation inherits. Default `threadKey`. */
  sudoSourceThreadKey?: string;
  /** A schedule created with sudo: re-authorized against its creator before every attempt. Default "". */
  sudoScheduleId?: string;
  /**
   * The chat thread a scheduled task's question form is shown in, while its session stays on the
   * per-fire `threadKey`. The scheduler passes its delivery thread; for a submitted form
   * `runMessage` sets it from the submission named by `questionSubmissionId`.
   */
  questionThreadKey?: string;
  /** The submitted question record. Set by `runMessage` from `questionSubmissionId`, never by a caller. */
  scheduledQuestion?: { sourceSudo?: boolean; [field: string]: unknown } | null;
  /** A submitted question form whose answers this turn carries; its identity is re-checked first. */
  questionSubmissionId?: string;
  /** Called before a scheduled task's question continues, to re-check the person's access. May throw. */
  verifyQuestionAccess?: () => unknown;

  // ── The session ────────────────────────────────────────────────────────────────────────────
  /** A session id minted by the caller (the run API): saved for the thread and used as is. Default "". */
  sessionId?: string;
  /** The session a fresh turn forks from. A fork starts cold and gets no memory catalog. Default "". */
  forkSourceSessionId?: string;
  /** Called with the forked session's id once the harness announced it or the turn ended. */
  onForkSessionResolved?: (sessionId: string) => unknown;
  /** The source thread's history, fetched when the harness cannot fork and the turn starts fresh. */
  getForkFallbackContext?: (() => Promise<string>) | null;
  /** The thread's history, fetched when a session is healed, switched or taken over by another harness. */
  getFallbackContext?: (() => Promise<string>) | null;

  // ── The runtime ────────────────────────────────────────────────────────────────────────────
  /** Per-run harness, model, effort and mode. A named harness is a pin. Default none. */
  overrides?: RunOverrides | null;
  /** Start a new harness process instead of reusing a warm one. Default false. */
  preferCold?: boolean;
  /** Who decides a switch to the other harness: "ask" stops for the person, "auto" or "" switches. */
  fallbackPolicy?: "" | "ask" | "auto";
  /** A reduced gateway tool surface (mcp/gateway-server.js toolsets). Default "": the full set. */
  toolset?: string;
  /** The author's identity is not authenticated: no admin rank, no personal scope. Default false. */
  untrustedPrincipal?: boolean;

  // ── What the caller hears back ─────────────────────────────────────────────────────────────
  /** Stops the turn. Default: the turn cannot be stopped by its caller. */
  signal?: AbortSignal | null;
  /** The answer as it streams, already redacted. */
  onDelta?: (text: string) => unknown;
  /** Progress events, already redacted. */
  onEvent?: (event: TurnEvent) => unknown;
  /** The harness, model, effort and runtime the turn resolved to; called again for a takeover. */
  onRuntimeResolved?: (runtime: ResolvedRuntime) => unknown;
  /** The caller shows the harness's `report_progress` and reply-block events. Default false. */
  progressReport?: boolean;
}

// ── One attempt ──────────────────────────────────────────────────────────────────────────────

/**
 * WHERE an attempt runs (src/runtimes/). The orchestrator hands it on untouched; only the
 * artifact directory is read on the way.
 */
export type AttemptTarget = { artifactDir?: string; [fact: string]: unknown };

/** What a harness's own confinement compiler returned (`adapter.compileConfinement`). */
export type AttemptConfinement = { supported: boolean; [fact: string]: unknown };

/** A Composio connection's address and identity (gateway/run-integrations.js), or none. */
export type ComposioEndpoint = { [fact: string]: unknown } | null;

/**
 * The runtime bag of one attempt: everything a harness runner reads beside the context's own
 * fields. Flat and partly harness-named for historical reasons; a runner ignores what is not its
 * own. Declared in the order the orchestrator has always written it.
 */
export interface RunAttemptRuntime {
  /** The same target as the context's, mirrored so a runner can read either shape. */
  target: AttemptTarget;
  /** The relayed Claude access token (or its placeholder) this attempt may present. "" for none. */
  claudeOauthToken: string;
  /** The login's source and token expiry, never the token: retires a warm process on refresh. */
  claudeTokenFingerprint: string;
  artifactDir: string | undefined;
  /** Never reuse a warm process. Always true for a takeover. */
  preferCold: boolean;
  /** How long a warm process may idle. 0 for a takeover. */
  keepAliveMs: number;
  /** The warm pool's key: the channel and the session's thread key. */
  poolKey: string;
  /**
   * The 0600 MCP config file of a file-transport harness, "" for an argv-transport one; for a
   * home-file harness, the mcp_config.json inside `runHome`.
   */
  mcpConfigFile: string;
  /**
   * The PRIVATE per-attempt HOME of a home-file harness (gateway/agy-run-home.ts: its MCP config,
   * hook entry, personal skills and rules; containers/bin/cg-agy starts the CLI in it), "" for
   * every other harness. Same absolute path on both sides of the container; swept with the turn.
   */
  runHome: string;
  mcpConfigJson: string;
  mcpConfigFingerprint: string;
  strictMcp: boolean;
  /** The admin bypass: only an admin author's live turn in an Admin channel. */
  dangerouslySkip: boolean;
  /** The channel lockdown file a harness that reads one is started with. */
  settingsFile: string;
  model: string;
  effort: string;
  /** The gateway tool that raises an approval card, "" under bypass or Lean. */
  permissionPromptTool: string;
  /** How often a quiet turn reports itself, never when it dies. */
  timeoutMs: number;
  /** The absolute silence budget. */
  maxSilenceMs: number;
  signal: AbortSignal | null;
  onDelta: ((text: string) => unknown) | undefined;
  onEvent: ((event: TurnEvent) => unknown) | undefined;
  /** Saves the session id a self-minting harness announces, under this attempt's own thread key. */
  onSessionResolved: (sessionId: string) => void;
  /**
   * The session to fork natively, "" for none. Always "" for a takeover: a session of the license
   * that failed cannot be opened by another one.
   */
  forkSourceSessionId: string;
  /** A side question (gateway/side-question.ts): its fork is written nowhere and may only read. */
  sideQuestion: boolean;
  /** A read-only proposal turn. Harnesses which have a tool allow-list receive only readers. */
  reviewOnly: boolean;
  /** The environment secrets of this turn (values, or placeholders behind the egress proxy). */
  channelEnv: Record<string, string>;
  channelEnvFingerprint: string;
  browserNamespace: string;
  /** Shell and file writes are allowed (every harness reads it, whatever the variable is called). */
  writable: boolean;
  /** Tool requests are approved without a card (Auto). */
  autoApprove: boolean;
  /** Lean: no optional skills or connectors. */
  clean: boolean;
  composioUserEndpoint: ComposioEndpoint;
  composioEndpoint: ComposioEndpoint;
  composioUserToken: string;
  composioToken: string;
  makeToolboxUrl: string;
  makeToolboxKey: string;
  /** The custom MCP connections of this run, by server name. */
  customMcps: Record<string, unknown>;
  /** The signed run capability of the harness that executes this attempt. */
  gatewayCapability: string;
  gatewayFsRoot: string;
  gatewayWorkspaceRoot: string;
  progressReport: boolean;
  /** The channel's selected catalog servers for this harness, none under Lean. */
  allowedMcps: unknown[];
  claudePluginDirs: unknown;
  claudePluginEphemeral: unknown;
  /** The instruction file of the harness that executes this attempt, in the work folder. */
  instructionFile: string;
  claudeHome: unknown;
  claudeConfigDir: unknown;
  codexStateDir: unknown;
  personalSkillCatalog: unknown;
  pluginRuntime: unknown;
  pluginMcpServers: unknown;
  managedMcpServers: unknown;
  /** The grants this run was materialized from, as a digest for the warm pool. */
  grantFingerprint: string;
  attachments: string[];
}

/** What one attempt hands `adapter.run`, before `validateRunContext` freezes it. */
export interface RunAttemptContext {
  /** Audit labeling only. An untrusted author is always the daemon's. */
  principal: { kind: OriginPrincipalKind; id: string };
  origin: Origin;
  /** The channel's work folder. */
  cwd: string;
  /** The turn's text behind the orchestrator's preambles, assembled by the caller. */
  prompt: string;
  session: { id: string; fresh: boolean };
  /** The compiled confinement of the harness that executes this attempt. */
  policy: AttemptConfinement;
  /** WHERE the runner spawns, probes and signals. */
  target: AttemptTarget;
  claudeOauthToken: string;
  artifactDir: string | undefined;
  runtime: RunAttemptRuntime;
}
