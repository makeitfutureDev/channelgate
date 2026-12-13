// The RESTRICTED UTILITY TURN of the engine contract (contract.js `utilityTurn`): a short run the
// GATEWAY starts for itself, never a person's turn. Today its one caller is the memory reviewer
// (gateway/memory-review.js), which reads a finished conversation and may save a fact.
//
// What every harness guarantees for such a turn, each with its own primitives:
//   • a FRESH session of its own, with a locally minted id. It never resumes or forks a thread's
//     session, so it reads none of a thread's history and cannot touch a thread's prompt cache;
//   • read-only: nothing it runs can write a file. The network follows the conversation's switch,
//     compiled by the harness exactly as for a turn of its own;
//   • the gateway control server ONLY, whose signed capability already narrows it to the caller's
//     toolset. No Composio identity, no catalog connection, no plugin package, no personal skill;
//   • no channel secret and no personal environment in the process;
//   • never the admin bypass, and nothing that could wait for an approval nobody can give;
//   • ONE fixed model per harness that the gateway chooses (`model`, or the operator's value under
//     the setting `modelKey`), never the thread's or the conversation's model;
//   • the license's own sign-in, resolved through the same relay path a turn uses.
// Claude Code states read-only as a deny list of its mutating tools over the channel's lockdown
// settings; Codex as its read-only sandbox with an approval policy that never asks; Antigravity as
// its PreToolUse hook armed with the reviewer row set (gateway/agy-tool-policy.ts
// agyReviewerDecision: reads and the one memory save, everything else denied). Who may run,
// in which container, under which lease, and what is recorded afterwards is the caller's.
//
// A harness that cannot make these guarantees declares no utility turn, and is skipped.
import { randomUUID } from "node:crypto";
import { runClaude } from "./claude.js";

/** A RuntimeTarget (src/runtimes/contract.js): where the process is spawned, probed and signalled. */
type Target = Record<string, any>;
type Result = Record<string, any>;

/** A license signed in on a target, ready for one utility turn. */
export interface UtilityTurnAccess {
  /** The target the turn runs on: the resolved one, carrying this license's own directories. */
  target: Target;
  /** Claude Code on the gateway's own login: the relayed sign-in (a placeholder behind the egress proxy). */
  claudeOauthToken?: string;
  /** An added license's own sign-in environment, applied last. */
  providerEnv?: Record<string, string> | null;
  /** Real credential values a host-side process could echo; kept out of what the turn reports. */
  secrets: string[];
}
/** Why this license cannot sign in on the target. The caller moves to its next candidate. */
export interface UtilityTurnUnavailable { unavailable: string }

export interface UtilityTurnRequest {
  cwd: string;
  prompt: string;
  /** The harness's fixed utility model, as the gateway resolved it. */
  model: string;
  timeoutMs: number;
  /** One id for the lease the caller holds and the process group this turn spawns. */
  runId: string;
  access: UtilityTurnAccess;
  /** The run origin (gateway/origins.ts) and the person the turn follows from: audit facts only. */
  origin: string;
  authorId: string;
  /** The conversation's network switch, compiled by the harness as for any turn of its own. */
  allowNetwork: boolean;
  /** The gateway control server narrowed to the caller's toolset: as a config file where the harness reads one, and as the signed capability. */
  mcpConfigFile: string;
  gatewayCapability: string;
  gatewayFsRoot: string;
  gatewayWorkspaceRoot: string;
  /** The conversation's own lockdown settings, where the harness reads a settings file. */
  settingsFile: string;
  /** A home-file harness's private run HOME (gateway/agy-run-home.ts), holding its MCP config. */
  runHome?: string;
  /** The harness homes of the target (gateway/run-grant-artifacts.js). */
  home: string;
  configDir: string;
  codexStateDir: string;
  onEvent?: (event: Record<string, any>) => void;
  /** TEST SEAM: replaces the harness's process runner and receives exactly what it would have. */
  runner?: ((args: Record<string, any>) => Promise<Result>) | null;
}

export interface UtilityTurn {
  /** The id of the adapter that declared this turn (see `utilityTurnOf` in registry.js). */
  engine: string;
  /** The gateway setting that names the turn's fixed model, and the small model it defaults to. */
  modelKey: string;
  model: string;
  access(input: { target: Target; channelId: string }): Promise<UtilityTurnAccess | UtilityTurnUnavailable>;
  run(request: UtilityTurnRequest): Promise<Result>;
}

interface Declared { engine: string; modelKey: string; model: string }
const reason = (error: unknown) => String(error && typeof error === "object" && "message" in error ? error.message : error);

// Everything in Claude Code that could act on the world. The turn reads (Read/Grep/Glob stay
// allowed, so it can open a file before deciding) and acts through the gateway's one narrowed
// server; nothing else.
export const CLAUDE_UTILITY_DISALLOWED_TOOLS = Object.freeze([
  "Bash", "Monitor", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Agent", "Task",
  "TodoWrite", "KillShell", "BashOutput", "Skill", "ScheduleWakeup", "CronCreate",
]);

/** What an added Claude sign-in license resolves for a process of its own (license-adapters.js `claudeRunAccess`). */
type ClaudeLicenseAccess = (target: Target) => Promise<{ target: Target; providerEnv: Record<string, string>; secrets?: string[] }>;

// Claude Code. `licenseAccess` is given by an added sign-in license; without it the turn signs in
// as the gateway's own Claude login, exactly as any Claude run in the channel's container does.
export function claudeUtilityTurn({ engine, modelKey, model, label = "", licenseAccess = null }: Declared & { label?: string; licenseAccess?: ClaudeLicenseAccess | null }): UtilityTurn {
  const turn: UtilityTurn = {
    engine, modelKey, model,
    async access({ target, channelId }) {
      if (licenseAccess) {
        try {
          const own = await licenseAccess(target);
          return { target: own.target, claudeOauthToken: "", providerEnv: own.providerEnv, secrets: own.secrets || [] };
        } catch (error) {
          return { unavailable: reason(error) };
        }
      }
      // The gateway's own login authenticates exactly like any other Claude run in the channel's
      // container: a relay of the login the gateway resolved (src/gateway/claude-login.js).
      if (typeof target.runtime.credentialError === "function") {
        const blocked = await target.runtime.credentialError(target, engine);
        if (blocked) return { unavailable: reason(blocked) };
      }
      // Imported lazily, like adapters.js reads the login: both reach src/config/settings.js,
      // which imports the engine registry.
      const { resolveContainerClaudeToken } = await import("../gateway/claude-token-relay.js");
      const relay: Record<string, any> = await resolveContainerClaudeToken();
      // In a container there is no other way in, so say why rather than let every such turn end
      // in "Not logged in" (seen live on a Codex container channel, 2026-09-02).
      if (!relay.token && relay.source !== "api-key") return { unavailable: String(relay.error || "no Claude login") };
      const { containerClaudeCredential } = await import("../gateway/egress/grants.js");
      // Through the egress proxy, the channel's relay PLACEHOLDER rather than the access token itself.
      const credential: Record<string, any> | null = containerClaudeCredential({ target, relay, channelId });
      return { target, claudeOauthToken: credential?.token || "", providerEnv: null, secrets: [] };
    },
    run(request) {
      const { access } = request;
      const args = {
        cwd: request.cwd,
        prompt: request.prompt,
        dangerouslySkip: false, // a utility turn never receives the admin bypass
        sessionId: randomUUID(),
        isNewSession: true,
        mcpConfig: request.mcpConfigFile,
        strictMcp: true,
        settingsFile: request.settingsFile, // the channel's own lockdown — never the admin variant
        model: request.model,
        timeoutMs: request.timeoutMs,
        home: request.home,
        configDir: request.configDir,
        target: access.target,
        claudeOauthToken: access.claudeOauthToken,
        // A license signs in through its own environment, applied last (see applyProviderEnv).
        ...(access.providerEnv ? { providerEnv: access.providerEnv, engineId: engine, harnessLabel: label } : {}),
        artifactDir: access.target.artifactDir,
        runId: request.runId,
        disallowedTools: CLAUDE_UTILITY_DISALLOWED_TOOLS,
        onEvent: request.onEvent,
      };
      return request.runner ? request.runner(args) : runClaude(args as unknown as Parameters<typeof runClaude>[0]);
    },
  };
  return Object.freeze(turn);
}

// Codex. The turn goes through the license's OWN `run`, so everything a Codex turn of that license
// does to sign in stays the one path: the default sign-in's access-only relay file, a license's
// own directory and placeholder, the pre-spawn credential gate, the stall watchdog. What makes it
// a utility turn is the context it is handed: a read-only sandbox, an approval policy that can
// never ask, and nothing optional — no selected server, no Composio identity, no Make toolbox, no
// custom connection, no plugin package, no personal skill, no channel secret, no attachment.
// `adapter` is a thunk because the adapter that declares this turn is still being built.
export function codexUtilityTurn({ engine, modelKey, model, adapter }: Declared & { adapter: () => Record<string, any> }): UtilityTurn {
  const turn: UtilityTurn = {
    engine, modelKey, model,
    async access({ target: resolved, channelId }) {
      const self = adapter();
      // The target was resolved for the conversation's stored engine. Re-pointed at THIS license
      // — which login its container run is relayed, which directory holds its sessions — exactly
      // as a turn that moves to another license of its pool is (gateway/engine-target.js).
      // Imported lazily: that module reads the engine registry, which imports this one.
      const { engineRuntimeTarget } = await import("../gateway/engine-target.js");
      const target: Target = engineRuntimeTarget(resolved, engine);
      // An added license knows whether its own sign-in is usable (and matches its declared plan).
      if (typeof self.selectionReadiness === "function") {
        const ready: Record<string, any> | null = await self.selectionReadiness({ channelId, meta: target.meta });
        if (!ready?.ready) return { unavailable: String(ready?.reason || `${self.label} is not ready`) };
      }
      // The pre-spawn question the runner asks too, asked here so a signed-out harness is a
      // quiet skip with its remedy instead of a failed run after the container was warmed.
      if (typeof target.runtime.credentialError === "function") {
        const blocked = await target.runtime.credentialError(target, engine);
        if (blocked) return { unavailable: reason(blocked) };
      }
      return { target, secrets: [] };
    },
    run(request) {
      const self = adapter();
      const { target } = request.access;
      const policy: Record<string, any> = self.compileConfinement({ allowNetwork: request.allowNetwork, writable: false, dangerouslySkip: false });
      if (!policy.supported) throw new Error(policy.reason || `${self.label} cannot run this turn`);
      return self.run({
        principal: { kind: "daemon", id: request.authorId },
        origin: request.origin,
        cwd: request.cwd,
        prompt: request.prompt,
        // Fresh, with an id minted here: `codex exec --ephemeral`, never `exec resume` or `exec
        // fork`. Ephemeral: no rollout is written, so the turn leaves nothing in the
        // conversation's Codex history to resume, list or count as somebody's session.
        session: { id: randomUUID(), fresh: true },
        policy,
        target,
        artifactDir: target.artifactDir,
        runtime: {
          target,
          artifactDir: target.artifactDir,
          dangerouslySkip: false,
          writable: false, // Codex's read-only sandbox
          ephemeral: true,
          autoApprove: false, // approval_policy="never": nothing can wait for a card
          clean: false, // a bare run would drop the gateway server too
          allowedMcps: [], pluginMcpServers: [], managedMcpServers: [],
          composioUserEndpoint: null, composioEndpoint: null, composioUserToken: "", composioToken: "",
          makeToolboxUrl: "", makeToolboxKey: "", customMcps: {},
          channelEnv: {}, browserNamespace: "",
          gatewayCapability: request.gatewayCapability,
          gatewayFsRoot: request.gatewayFsRoot,
          gatewayWorkspaceRoot: request.gatewayWorkspaceRoot,
          progressReport: false,
          model: request.model,
          effort: "",
          codexStateDir: request.codexStateDir,
          personalSkillCatalog: null, pluginRuntime: {}, attachments: [],
          forkSourceSessionId: "",
          timeoutMs: request.timeoutMs,
          signal: null, onDelta: null, onEvent: request.onEvent,
          runId: request.runId,
          utilityRunner: request.runner || null,
        },
      });
    },
  };
  return Object.freeze(turn);
}

// Antigravity's fixed review model and the setting that names it (one source: the license adapters
// declare it, settings.js reads its default from here).
export const AGY_UTILITY_TURN = Object.freeze({ modelKey: "memoryReviewAgyModel", model: "gemini-3.8-flash-low" });
// Belt and braces under the hook (probe P3: a settings deny errors the step and the turn goes on,
// and beats a hook auto_approve): the shell, the one rule form the probe proved.
export const AGY_UTILITY_SETTINGS = Object.freeze({ permissions: Object.freeze({ deny: Object.freeze(["command(*)"]) }) });

// Antigravity. Like Codex, the turn goes through the license's OWN `run`, so the pre-spawn checks,
// the launcher and the approval hook stay the one path. What makes it a utility turn: a fresh
// conversation (no `--conversation`), the run's private HOME the caller wrote (its mcp_config.json
// holds only the gateway server, whose capability carries the `memory-review` toolset), the hook
// armed with the REVIEWER row set (the capability's toolset and origin say so too, so the hook
// cannot be armed with a channel's posture for this run), never the bypass, never Lean (Lean would
// drop the gateway server), no channel secret, the fixed model. The sign-in file is copied into the
// home by the caller exactly as for a turn (gateway/agy-login.ts seedAgyRunHome).
export function agyUtilityTurn({ engine, modelKey, model, adapter }: Declared & { adapter: () => Record<string, any> }): UtilityTurn {
  const turn: UtilityTurn = {
    engine, modelKey, model,
    async access({ target: resolved, channelId }) {
      const self = adapter();
      const { engineRuntimeTarget } = await import("../gateway/engine-target.js");
      const target: Target = engineRuntimeTarget(resolved, engine);
      // The license's own sign-in (a personal Google sign-in: is its file there and usable).
      if (typeof self.selectionReadiness === "function") {
        const ready: Record<string, any> | null = await self.selectionReadiness({ channelId, meta: target.meta });
        if (!ready?.ready) return { unavailable: String(ready?.reason || `${self.label} is not ready`) };
      }
      if (typeof target.runtime.credentialError === "function") {
        const blocked = await target.runtime.credentialError(target, engine);
        if (blocked) return { unavailable: reason(blocked) };
      }
      return { target, secrets: [] };
    },
    run(request) {
      const self = adapter();
      const { target } = request.access;
      if (!request.runHome) throw new Error(`${self.label} cannot review without its private run home`);
      const policy: Record<string, any> = self.compileConfinement({ allowNetwork: request.allowNetwork, writable: false, dangerouslySkip: false });
      if (!policy.supported) throw new Error(policy.reason || `${self.label} cannot run this turn`);
      return self.run({
        principal: { kind: "daemon", id: request.authorId },
        origin: request.origin,
        cwd: request.cwd,
        prompt: request.prompt,
        // Fresh: the CLI mints the conversation id; nothing is resumed.
        session: { id: "", fresh: true },
        policy,
        target,
        artifactDir: target.artifactDir,
        runtime: {
          target,
          artifactDir: target.artifactDir,
          runHome: request.runHome,
          dangerouslySkip: false,
          autoApprove: false,
          clean: false, // Lean would drop the gateway server
          reviewer: true, // the hook's reviewer row set
          agySettings: AGY_UTILITY_SETTINGS,
          channelEnv: {}, browserNamespace: "",
          gatewayCapability: request.gatewayCapability,
          model: request.model,
          effort: "",
          timeoutMs: request.timeoutMs,
          signal: null, onDelta: null, onEvent: request.onEvent,
          runId: request.runId,
          utilityRunner: request.runner || null,
        },
      });
    },
  };
  return Object.freeze(turn);
}
