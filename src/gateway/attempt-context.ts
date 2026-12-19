// The ONE place the context of an attempt is built: what the run orchestrator (gateway/run.js)
// hands `adapter.run` for the turn's own attempt and for the attempt of a harness or license that
// takes the turn over.
//
// These were two hand-copied object literals. A fact added to one and not the other only showed
// when a turn failed over, the case least likely to be tested: a takeover once started with no
// connections, no channel lockdown and no approval route for exactly that reason. Now a fact is
// either the TURN's (`AttemptTurnFacts`, identical for every attempt and read where the turn
// resolved it) or the ATTEMPT's (`AttemptFacts`, required, so a call site that leaves one out does
// not type-check here and fails test/run-attempt-context.test.ts).
//
// Pure: no database, no settings, no file. It decides nothing. Every check that may refuse an
// attempt (the origin gate, admission, the channel budget, the harness approval, the credential
// resolution, the run slot) stays in run.js, before this is called.
import path from "node:path";
import { PRINCIPAL_KIND_BY_ORIGIN } from "./origins.ts";
import type { Origin } from "./origins.ts";
import type {
  AttemptConfinement, AttemptTarget, ComposioEndpoint, RunAttemptContext, RunAttemptRuntime, TurnEvent,
} from "./turn-request.ts";

/** What every attempt of one turn shares. Resolved once by the turn, before its first attempt. */
export interface AttemptTurnFacts {
  origin: Origin;
  authorId: string;
  /** No authenticated person stands behind the author: the attempt is audited as the daemon's. */
  untrustedPrincipal: boolean;
  /** The channel's work folder. */
  cwd: string;
  /** The channel's effective settings; only a harness's selected catalog servers are read. */
  meta: Record<string, unknown>;
  clean: boolean;
  strictMcp: boolean;
  dangerouslySkip: boolean;
  settingsFile: string;
  permissionPromptTool: string;
  timeoutMs: number;
  maxSilenceMs: number;
  signal: AbortSignal | null;
  onDelta: ((text: string) => unknown) | undefined;
  onEvent: ((event: TurnEvent) => unknown) | undefined;
  channelEnv: Record<string, string>;
  channelEnvFingerprint: string;
  browserNamespace: string;
  writable: boolean;
  autoApprove: boolean;
  composioUserEndpoint: ComposioEndpoint;
  composioEndpoint: ComposioEndpoint;
  composioUserToken: string;
  composioToken: string;
  makeToolboxUrl: string;
  makeToolboxKey: string;
  customMcps: Record<string, unknown>;
  gatewayFsRoot: string;
  gatewayWorkspaceRoot: string;
  progressReport: boolean;
  /** The run's materialized grants (gateway/run-grant-artifacts.js). */
  grantArtifacts: {
    claudePluginDirs?: unknown; claudePluginEphemeral?: unknown; claudeHome?: unknown; claudeConfigDir?: unknown;
    codexStateDir?: unknown; personalSkillCatalog?: unknown; pluginRuntime?: unknown; personalSkillsDir?: unknown;
  };
  grantFingerprint: string;
  attachments: string[];
  /** A side question (gateway/side-question.ts): the fork is written nowhere and may only read. */
  sideQuestion: boolean;
}

/** What belongs to ONE attempt: the harness or license that executes it, and its own session. */
export interface AttemptFacts {
  /** The adapter that executes this attempt: its catalog selection key, instruction file and MCP transport. */
  adapter: { mcpMetaKey: string; instructionFile: string; mcpTransport?: string };
  target: AttemptTarget;
  prompt: string;
  session: { id: string; fresh: boolean };
  /** This harness's own compiled confinement. */
  policy: AttemptConfinement;
  claudeOauthToken: string;
  claudeTokenFingerprint: string;
  reviewOnly?: boolean;
  preferCold: boolean;
  keepAliveMs: number;
  poolKey: string;
  /** What the turn materialized for this harness: a config file, "" (argv) or the run home (home-file). */
  mcpConfigFile: string;
  mcpConfigJson: string;
  mcpConfigFingerprint: string;
  gatewayCapability: string;
  pluginMcpServers: unknown;
  managedMcpServers: unknown;
  model: string;
  effort: string;
  onSessionResolved: (sessionId: string) => void;
  /**
   * The session this attempt forks natively, "" for none. Always "" for a takeover: the source
   * session belongs to the license that failed, and no other license can open it.
   */
  forkSourceSessionId: string;
}

export function buildAttemptContext(turn: AttemptTurnFacts, attempt: AttemptFacts): RunAttemptContext {
  const { target, claudeOauthToken } = attempt;
  const grants = turn.grantArtifacts;
  // A home-file harness's materialized path is its private run HOME (run-attempts/turn-shell.ts);
  // the config file it reads lives at a fixed place inside it (gateway/agy-run-home.ts).
  const runHome = attempt.adapter.mcpTransport === "home-file" ? attempt.mcpConfigFile : "";
  const mcpConfigFile = runHome ? path.join(runHome, ".gemini", "config", "mcp_config.json") : attempt.mcpConfigFile;
  const runtime: RunAttemptRuntime = {
    target, claudeOauthToken, claudeTokenFingerprint: attempt.claudeTokenFingerprint, artifactDir: target.artifactDir,
    preferCold: attempt.preferCold, keepAliveMs: attempt.keepAliveMs, poolKey: attempt.poolKey,
    mcpConfigFile, runHome, mcpConfigJson: attempt.mcpConfigJson, mcpConfigFingerprint: attempt.mcpConfigFingerprint,
    strictMcp: turn.strictMcp, dangerouslySkip: turn.dangerouslySkip, settingsFile: turn.settingsFile,
    model: attempt.model, effort: attempt.effort, permissionPromptTool: turn.permissionPromptTool,
    timeoutMs: turn.timeoutMs, maxSilenceMs: turn.maxSilenceMs, signal: turn.signal, onDelta: turn.onDelta, onEvent: turn.onEvent,
    onSessionResolved: attempt.onSessionResolved, forkSourceSessionId: attempt.forkSourceSessionId,
    channelEnv: turn.channelEnv, channelEnvFingerprint: turn.channelEnvFingerprint, browserNamespace: turn.browserNamespace,
    writable: turn.writable, autoApprove: turn.autoApprove, clean: turn.clean,
    composioUserEndpoint: turn.composioUserEndpoint, composioEndpoint: turn.composioEndpoint,
    composioUserToken: turn.composioUserToken, composioToken: turn.composioToken,
    makeToolboxUrl: turn.makeToolboxUrl, makeToolboxKey: turn.makeToolboxKey, customMcps: turn.customMcps,
    gatewayCapability: attempt.gatewayCapability, gatewayFsRoot: turn.gatewayFsRoot, gatewayWorkspaceRoot: turn.gatewayWorkspaceRoot,
    progressReport: turn.progressReport,
    allowedMcps: turn.clean ? [] : ((turn.meta[attempt.adapter.mcpMetaKey] as unknown[] | undefined) || []),
    claudePluginDirs: grants.claudePluginDirs,
    claudePluginEphemeral: grants.claudePluginEphemeral,
    instructionFile: path.join(turn.cwd, attempt.adapter.instructionFile),
    claudeHome: grants.claudeHome,
    claudeConfigDir: grants.claudeConfigDir,
    codexStateDir: grants.codexStateDir,
    personalSkillCatalog: grants.personalSkillCatalog,
    pluginRuntime: grants.pluginRuntime,
    pluginMcpServers: attempt.pluginMcpServers, managedMcpServers: attempt.managedMcpServers,
    grantFingerprint: turn.grantFingerprint,
    attachments: turn.attachments,
    sideQuestion: turn.sideQuestion, reviewOnly: Boolean(attempt.reviewOnly),
  };
  return {
    principal: { kind: turn.untrustedPrincipal ? "daemon" : PRINCIPAL_KIND_BY_ORIGIN[turn.origin] || "daemon", id: turn.authorId },
    origin: turn.origin, cwd: turn.cwd, prompt: attempt.prompt, session: attempt.session, policy: attempt.policy,
    // WHERE the runner spawns: it calls target.runtime.spawn/probe/signal instead of
    // child_process + kill(pid), and reads that runtime's credential/artifact facts beside it.
    // Mirrored into the runtime bag so an adapter can read either shape.
    target, claudeOauthToken, artifactDir: target.artifactDir,
    runtime,
  };
}
