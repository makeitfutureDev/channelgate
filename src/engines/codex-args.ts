// The `codex exec` argv: the sandbox mode, the approval policy, the `-c mcp_servers.*` and
// `apps.*` overrides, the prompt and its image flags, and the per-run `http_headers_helper` source.
// Moved out of codex.js unchanged (codex.js still re-exports these names); writing the helper files,
// the child environment and every login or relay stay in codex.js. test/codex-args.test.js records
// the whole argv for a matrix of inputs, so any change to a flag, value or position shows there.
import { fileURLToPath } from "node:url";
import { promptHandover, type PromptHandover } from "./prompt-handover.ts";
import { isIsolatedTarget, runtimeTargetOr } from "./runtime-target.js";
import { MCP_STARTUP_TIMEOUT_SECONDS } from "./mcp-timeouts.js";
import { gatewayRoot, runtimeSocketFile } from "../config/paths.js";
import { isDedicatedCodex, isChannelCodex } from "../gateway/channel-codex-paths.js";
import { planMcpServers, type ComposioEndpoint, type McpHeaderCredential } from "../gateway/mcp-plan.ts";
import { CODEX_NO_TELEMETRY } from "./codex-telemetry.js";

/** A helper the runtime backend names for this target (runtimes/contract.js HELPER_COMMANDS). */
type HelperCommand = { command: string; args?: string[] };
/** What the builder reads of a runtime target (engines/runtime-target.js). */
type CodexArgsTarget = {
  runtime: { helperCommand(target: CodexArgsTarget, name: string): HelperCommand };
  meta?: Record<string, unknown> | null;
};
/** One optional server of the host/runtime MCP policy (gateway/mcp-discovery.js codexMcpPolicyFor). */
export type CodexMcpServerPolicy = {
  name?: string;
  enabled?: boolean;
  toolTimeoutSec?: number;
  defaultToolsApprovalMode?: string;
  definition?: { transport?: string; url?: string; command?: string; args?: string[] } | null;
};
export type CodexMcpPolicy = { apps?: unknown[] | null; servers?: (CodexMcpServerPolicy | null)[] | null };
/** A per-run `http_headers_helper` the caller writes before the spawn (see headerHelperSource). */
export type CodexHeaderHelper = McpHeaderCredential & { path: string };
/** A provider license's CLI overrides (engines/license-adapters.js); the rest is the env's. */
export type CodexArgsProvider = { config?: string[] | null; [key: string]: unknown };

export type CodexArgsInput = {
  prompt: string;
  sessionId?: string;
  isNewSession?: boolean;
  forkSourceSessionId?: string;
  ephemeral?: boolean;
  cwd: string;
  dangerouslySkip?: boolean;
  writable?: boolean;
  networkMode?: string;
  clean?: boolean;
  autoApprove?: boolean;
  composioUserEndpoint?: ComposioEndpoint;
  composioEndpoint?: ComposioEndpoint;
  composioUserToken?: string;
  composioToken?: string;
  makeToolboxUrl?: string;
  makeToolboxKey?: string;
  customMcps?: Record<string, unknown> | null;
  secretBundlePath?: string;
  codexMcpPolicy?: CodexMcpPolicy | null;
  gatewayCapability?: string;
  gatewayFsRoot?: string;
  gatewayWorkspaceRoot?: string;
  progressReport?: boolean;
  model?: string;
  effort?: string;
  personalSkills?: unknown[] | null;
  pluginSkills?: unknown[] | null;
  attachments?: string[];
  target?: unknown;
  outFile: string;
  headerHelpers?: CodexHeaderHelper[];
  provider?: CodexArgsProvider | null;
};

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i;
/** `-c` override on every turn: natively discovered skills keep their descriptions (see buildCodexArgs). */
export const CODEX_KEEP_SKILL_DESCRIPTIONS = "features.omit_skill_descriptions=false";

// The daemon-side helpers an engine spawns during a run (the gateway control MCP, the secret
// bridges) are NOT resolved from this checkout any more: on the host they are these scripts, but
// inside a channel container they are the image's baked bundle and the checkout is not mounted.
// The runtime backend is the one home for that fact (runtimes/contract.js HELPER_COMMANDS), so
// every entry below is composed from `target.runtime.helperCommand()`.
//
// secret-env-bridge re-execs its target with process.execPath, so what it needs from the gateway
// helper is a SCRIPT path, not a command: take the helper's args when it has any, else its bare
// command. On the host that is exactly today's `[<src>/mcp/gateway-server.js]`.
//
// One requirement this places on an isolated backend's helper table, because Codex reaches that
// helper THROUGH the secret bridge rather than launching it itself: "gateway-mcp" must be node +
// a script path the bridge will accept (it validates a .js suffix), not a bare wrapper executable.
// There is no "mcp-remote" helper any more (retired in container-secrets P4): remote MCPs are
// relayed in a container; Composio is also relayed on host turns (see addRelayedRemote).
function helperScriptArgv(helper: HelperCommand): string[] {
  return helper.args?.length ? [...helper.args] : [helper.command];
}

// Where the per-run `http_headers_helper` for one remote MCP server lives: beside the run's secret
// bundle, in the artifact dir both sides of the container name identically. `.cjs` on purpose —
// the file is written outside any package, and the extension is what fixes the module system.
export function headerHelperPath(secretBundlePath: string, serverName: string): string {
  return `${String(secretBundlePath).replace(/\.json$/, "")}-${serverName}.headers.cjs`;
}

// The helper itself. Codex executes it at MCP startup and reads a JSON header map from stdout, so
// this is where the credential is resolved: out of the run's 0600 bundle, never from argv or the
// environment (which Codex persists into `.codex/shell_snapshots/*.sh`). Nothing secret is written
// into the script — only the bundle path and which entry to read.
export function headerHelperSource({ secretName, headerName, prefix = "", bundlePath }: { secretName: string; headerName: string; prefix?: string; bundlePath: string }): string {
  const literal = (value: unknown) => JSON.stringify(String(value));
  return `#!/usr/bin/env node
"use strict";
// Generated per run by the gateway. Prints ONE HTTP header for one remote MCP server.
const BUNDLE = ${literal(bundlePath)};
const SECRET = ${literal(secretName)};
const HEADER = ${literal(headerName)};
const PREFIX = ${literal(prefix)};
let bundle;
try {
  bundle = JSON.parse(require("node:fs").readFileSync(BUNDLE, "utf8"));
} catch {
  process.stderr.write("Remote MCP credential is unavailable\\n");
  process.exit(2);
}
const value = Object.prototype.hasOwnProperty.call(bundle, SECRET) ? bundle[SECRET] : "";
if (typeof value !== "string" || !value) {
  process.stderr.write("Remote MCP credential is unavailable\\n");
  process.exit(2);
}
process.stdout.write(JSON.stringify({ [HEADER]: PREFIX + value }));
`;
}

// Names that can ride in a `-c` dotted key path. TOML bare keys are exactly [A-Za-z0-9_-]; anything
// else needs quoting, and quoting a `-c` segment does not mean what it means in a TOML file.
const BARE_TOML_KEY = /^[A-Za-z0-9_-]{1,120}$/;

function tomlString(value: unknown): string {
  return JSON.stringify(String(value));
}

// A per-turn catalog supplements native repo/system skill discovery without changing HOME or
// CODEX_HOME. Empty catalogs explicitly supersede a previous author's grants on resumed threads.
export function codexPersonalSkillPrefix(skills: unknown): string {
  if (!Array.isArray(skills)) return "";
  return "[Current personal skill grants — this run only]\n"
    + "These instruction files supplement your native repository and system skills. When the user names a listed skill, or its description matches the task, read its SKILL.md before applying it. Resolve references and scripts relative to that file's directory. They are prompt-delivered skills, not native slash commands. Only the following personal catalog applies now; earlier personal catalogs and paths have expired. Do not copy these grants into shared project skill folders.\n"
    + JSON.stringify(skills) + "\n[End current personal skill grants]\n\n";
}

// Plugin package skills are scoped independently from personal grants. An empty catalog revokes
// the previous turn's plugin paths, including when a resumed thread enters clean mode.
export function codexPluginSkillPrefix(skills: unknown): string {
  if (!Array.isArray(skills)) return "";
  return "[Current approved plugin skills — this run only]\n"
    + "Only the following approved plugin skill catalog applies now; earlier plugin catalogs and paths have expired. An empty catalog means no plugin skills are available this turn. When a listed skill matches the task, read its SKILL.md and resolve references and scripts relative to that file's directory. These are prompt-delivered skills, not native plugin commands. Do not copy them into shared project skill folders.\n"
    + JSON.stringify(skills) + "\n[End current approved plugin skills]\n\n";
}

/**
 * Where this turn's whole prompt goes — the skill catalogs it carries first, then the gateway's
 * prompt — on argv or, above the argv limit, on stdin (prompt-handover.ts). buildCodexArgs puts the
 * argument (or `-`) on the command line and runCodex writes the stdin text: both ask this function.
 */
export function codexPromptHandover({ prompt, clean = false, personalSkills = null, pluginSkills = null }: Pick<CodexArgsInput, "prompt" | "clean" | "personalSkills" | "pluginSkills">): PromptHandover {
  return promptHandover((clean ? "" : codexPersonalSkillPrefix(personalSkills))
    + codexPluginSkillPrefix(clean && Array.isArray(pluginSkills) ? [] : pluginSkills) + prompt);
}

// Build `codex exec` argv. `outFile` receives the final agent message (authoritative content).
export function buildCodexArgs({ prompt, sessionId, isNewSession, forkSourceSessionId = "", ephemeral = false, cwd, dangerouslySkip, writable = false, networkMode = "off", clean = false, autoApprove = false, composioUserEndpoint = null, composioEndpoint = null, composioUserToken = "", composioToken = "", makeToolboxUrl = "", makeToolboxKey = "", customMcps = {}, secretBundlePath = "", codexMcpPolicy = null, gatewayCapability = "", gatewayFsRoot = "", gatewayWorkspaceRoot = "", progressReport = false, model = "", effort = "", personalSkills = null, pluginSkills = null, attachments = [], target = null, outFile, headerHelpers = [], provider = null }: CodexArgsInput): string[] {
  const runtimeTarget: CodexArgsTarget = runtimeTargetOr(target, cwd);
  const isolated = isIsolatedTarget(runtimeTarget);
  const helper = (name: string) => runtimeTarget.runtime.helperCommand(runtimeTarget, name);
  if (!["off", "on"].includes(networkMode)) throw new Error(`Unknown Codex network mode: ${networkMode}`);
  const resuming = !isNewSession || Boolean(forkSourceSessionId);
  // A resumed or forked session otherwise keeps the folder its rollout recorded: after the
  // conversation's work folder changed, its commands would start in a folder that is no longer
  // mounted and fail. `-C` is an option of `exec` itself, so it goes BEFORE the subcommand (the
  // `resume` and `fork` subcommands refuse it after their own name; checked against codex 0.174 and 0.177.4).
  const base = forkSourceSessionId ? ["exec", "-C", cwd, "fork", forkSourceSessionId] : isNewSession ? ["exec"] : ["exec", "-C", cwd, "resume", sessionId as string];
  // An EPHEMERAL run writes no rollout: the gateway's own restricted utility turn (utility-turn.ts,
  // fresh by definition) and a side question (gateway/side-question.ts), which forks the thread's
  // session and leaves nothing behind. Resuming a session in place is never ephemeral: that
  // would answer in the thread's own session and then lose the answer, so it is refused.
  if (ephemeral && resuming && !forkSourceSessionId) throw new Error("An ephemeral Codex run is a fresh session or a fork, never a resume");
  const args = [...base, ...(ephemeral ? ["--ephemeral"] : []), "--json", "--skip-git-repo-check", "-o", outFile];
  // No anonymous usage metrics to OpenAI from any turn (src/engines/codex-telemetry.js).
  args.push("-c", CODEX_NO_TELEMETRY);
  // Skill descriptions stay in the model's skill list. From codex 0.176 the CLI lists natively
  // discovered skills (the conversation's shared grants under `.agents/skills`) by name and path
  // only (`omit_skill_descriptions`, on by default), so the model could no longer tell when a
  // granted skill applies; `codex debug prompt-input` shows the list with this override as 0.174
  // gave it. The personal and plugin catalogs below carry their descriptions in the prompt anyway.
  args.push("-c", CODEX_KEEP_SKILL_DESCRIPTIONS);
  if (isDedicatedCodex(runtimeTarget?.meta) || isChannelCodex(runtimeTarget?.meta) || provider) args.push("-c", 'cli_auth_credentials_store="file"');
  // A provider license (engines/license-adapters.js) points this CLI at its own server. The
  // overrides ride argv because --ignore-user-config drops config.toml; they name the environment
  // variable that holds the credential, never the credential.
  if (provider) for (const override of provider.config || []) args.push("-c", override);
  // Slack is the only interactive surface for this daemon. In non-autonomous modes, fail closed:
  // approval-required Codex actions are rejected instead of hanging on an invisible prompt. In
  // autonomous mode, route eligible approvals through Codex auto-review so safe MCP reads (for
  // example Composio/Gmail metadata searches) can proceed without a Slack dialog.
  if (autoApprove && !dangerouslySkip && !clean) {
    args.push("-c", `approval_policy="on-request"`);
    args.push("-c", `approvals_reviewer="auto_review"`);
  } else {
    args.push("-c", `approval_policy="never"`);
  }
  // Working dir: fresh `exec` takes -C/--cd here. The `exec resume` subcommand DROPPED it (Codex
  // ≥0.14x) and errors out with exit 2 ("unexpected argument '-C'") if it follows the subcommand,
  // so a resume or fork carries it before the subcommand instead (see `base` above).
  if (!resuming) args.push("-C", cwd);
  if (model) args.push("-m", model);
  if (effort) args.push("-c", `model_reasoning_effort=${tomlString(effort)}`);
  // An ephemeral run is the gateway's restricted utility turn: it reads, and acts only through the
  // gateway server. Codex's hosted web search and its subagents are switched off for it — the twins
  // of WebSearch and Agent/Task, which the Claude Code utility turn denies — and since an ephemeral
  // run writes no rollout, a subagent's spend could not be counted anyway. The pinned CLI validates
  // `web_search` and honours both `features` flags (checked against codex 0.170).
  if (ephemeral) args.push("-c", 'web_search="disabled"', "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false");

  // Confinement mirrors the channel's mode: admin → full bypass · everything else runs inside
  // the container with Codex's own sandbox reduced to read-only for read mode. --ignore-user-config
  // keeps a personal config in the container's HOME from broadening a channel's run.
  // The gateway MCP server is the in-image bridge to the daemon's unix socket, outside the
  // command sandbox, so the daemon runtime root is never reachable from model-generated commands.
  if (dangerouslySkip) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    // Read mode still asks Codex for a read-only sandbox — defence in depth inside the container,
    // and the one mode where a stray write would be a real surprise. Everything else runs
    // unconfined INSIDE the container, whose mounts, caps and network are the actual boundary.
    // `exec resume` dropped -s/--sandbox (see the header note), so a resumed run states the same
    // policy through its config-override twin; the approval policy set above is untouched.
    args.push("--ignore-user-config");
    const sandbox = writable ? "danger-full-access" : "read-only";
    if (resuming) args.push("-c", `sandbox_mode=${tomlString(sandbox)}`);
    else args.push("--sandbox", sandbox);
    // Inside the container Codex's sandbox MECHANISM is bubblewrap (the pinned CLI no longer honours
    // the `features.use_legacy_landlock` fallback). bwrap refuses to start while the process holds
    // capabilities without being setuid ("bwrap: Unexpected capabilities but not setuid"), and the
    // container's `--cap-add` set reaches the agent user as AMBIENT caps — so every command failed,
    // reads included. The spawn therefore asks the backend to exec this run WITHOUT them
    // (codexSpawnDropsCapabilities below); argv states nothing about the mechanism.
  }

  // Optional host/runtime MCP policy. OpenAI injects `codex_apps` AFTER config parsing, so treating
  // it as a config.toml MCP server creates a transport-less invalid entry. Codex's documented
  // `apps.*` controls are the correct boundary: default-deny every runtime app, then enable only
  // selected tool-family slugs. Configured local MCP servers still use server-level `enabled`.
  const optionalPolicy: CodexMcpPolicy = codexMcpPolicy || { apps: [], servers: [] };
  args.push("-c", "apps._default.enabled=false");
  if (!clean) {
    for (const app of Array.isArray(optionalPolicy.apps) ? optionalPolicy.apps : []) {
      const id = String(app || "");
      if (!BARE_TOML_KEY.test(id)) continue;
      args.push("-c", `apps.${id}.enabled=true`);
    }
  }
  for (const server of Array.isArray(optionalPolicy.servers) ? optionalPolicy.servers : []) {
    if (!server?.name) continue;
    const name = String(server.name);
    // A `-c` dotted path takes its segments LITERALLY, quotes included (same probe finding as the
    // permission-profile keys above), so `mcp_servers."x"` addresses a table named `"x"` — not the
    // `x` we meant. Every catalog name we can express is a bare TOML key; one that is not cannot be
    // addressed through `-c` at all, so it is refused rather than written to a key nobody reads.
    if (!BARE_TOML_KEY.test(name)) {
      if (!clean && server.enabled) throw new Error(`Optional MCP ${server.name} has a name Codex config cannot address`);
      continue;
    }
    // A DISABLED server gets no override at all. The run's CODEX_HOME (codexEngineHome()) holds
    // only auth.json + sessions — never a config.toml — so there is no entry for `enabled=false` to
    // land on; it would DEFINE a table whose only key is `enabled`, and a server with neither
    // `command` nor `url` has no transport. Codex then refuses the whole config
    // ("Error loading config.toml: invalid transport"), so one unselected server discovered from
    // the host's own Codex install killed every run on that machine.
    if (clean || !server.enabled) continue;
    const definition = server.definition;
    if (!definition) throw new Error(`Optional MCP ${server.name} is missing a complete safe definition`);
    args.push("-c", `mcp_servers.${name}.enabled=true`);
    args.push("-c", `mcp_servers.${name}.startup_timeout_sec=${MCP_STARTUP_TIMEOUT_SECONDS}`);
    // Managed research can take several minutes. Ordinary selected/plugin servers retain the
    // CLI default; only daemon-owned metadata opts into this bounded call window/approval.
    if (Number.isInteger(server.toolTimeoutSec) && (server.toolTimeoutSec as number) > 0 && (server.toolTimeoutSec as number) <= 3600) args.push("-c", `mcp_servers.${name}.tool_timeout_sec=${server.toolTimeoutSec}`);
    if (server.defaultToolsApprovalMode === "approve") args.push("-c", `mcp_servers.${name}.default_tools_approval_mode="approve"`);
    if (definition.transport === "http" && definition.url) {
      args.push("-c", `mcp_servers.${name}.url=${JSON.stringify(definition.url)}`);
    } else if (definition.transport === "stdio" && definition.command) {
      args.push("-c", `mcp_servers.${name}.command=${JSON.stringify(definition.command)}`);
      args.push("-c", `mcp_servers.${name}.args=${JSON.stringify(definition.args || [])}`);
    } else {
      throw new Error(`Optional MCP ${server.name} uses an unsupported transport`);
    }
  }

  // The run's built-in servers. WHICH ones, and whether the daemon relays each, is the plan
  // (src/gateway/mcp-plan.ts) — the same one src/gateway/mcp.js encodes as JSON for Claude Code and
  // registers with the daemon's relay; this block only states it as `-c mcp_servers.*` overrides.
  // Clean mode plans nothing (bare run — no MCP servers at all), and a server the relay cannot
  // carry (a non-https override, a malformed header) is absent from the plan exactly as mcp.js
  // dropped and reported it, so nothing here starts as an entry the socket will refuse.
  const mcpPlan = planMcpServers({ clean, isolated, composioUserEndpoint, composioUserToken, composioEndpoint, composioToken, makeToolboxUrl, makeToolboxKey, customMcps });

  // Gateway control MCP server. Its signed run capability is inherited from the exact child-env
  // allowlist, never reconstructed from caller-controlled identity strings in argv.
  const addGateway = () => {
    const bridge = helper("secret-env-bridge");
    args.push("-c", `mcp_servers.gateway.command=${JSON.stringify(bridge.command)}`);
    args.push("-c", `mcp_servers.gateway.args=${JSON.stringify([...(bridge.args || []), secretBundlePath, "gatewayCapability", "CG_GATEWAY_CAPABILITY", ...helperScriptArgv(helper("gateway-mcp"))])}`);
    args.push("-c", `mcp_servers.gateway.env.CG_ENGINE="codex"`);
    if (!isolated) {
      args.push("-c", `mcp_servers.gateway.env.CG_FS_ROOT=${tomlString(gatewayFsRoot || cwd)}`);
      args.push("-c", `mcp_servers.gateway.env.CG_WORKSPACE_DIR=${tomlString(gatewayWorkspaceRoot || cwd)}`);
      args.push("-c", `mcp_servers.gateway.env.CHANNELGATE_DIR=${tomlString(gatewayRoot())}`);
      args.push("-c", `mcp_servers.gateway.env.PATH=${tomlString(process.env.PATH || "")}`);
    }
    if (progressReport) args.push("-c", `mcp_servers.gateway.env.CG_PROGRESS_REPORT="1"`);
    // This server is the gateway's own control plane (schedules/reminders/background/channel admin).
    // It already enforces channel/admin policy inside the tool handlers, so Codex should not add an
    // extra approval layer or invisible cancellation in headless Slack runs.
    args.push("-c", `mcp_servers.gateway.default_tools_approval_mode="approve"`);
    args.push("-c", `mcp_servers.gateway.startup_timeout_sec=60`);
  };

  // A header-bearing remote MCP (both Composio identities, Make and the custom MCP connections).
  //
  // RELAYED by the DAEMON over the control socket (always in the channel container; Composio and
  // custom MCPs on host turns too). The entry is the same secret-env-bridge → socket-bridge chain
  // the gateway entry uses — the signed capability comes out of the 0600 bundle, never argv/env —
  // selecting the `remote-mcp` service and naming the server; the daemon verifies the capability's
  // `remoteMcps` claim plus its own registration (made when the capability was minted,
  // src/gateway/mcp.js) and dials the real URL with the real header. In a container the bundle
  // then holds ONLY the capability and no headers helper is written, so no process in the
  // container can read a Composio or Make credential.
  //
  // Composio always uses this daemon boundary, including host turns, so tool approval cannot
  // bypass its mandatory membership card. Other remotes keep native HTTP on host runtimes.
  const connectorScript = () => isolated ? helperScriptArgv(helper("gateway-mcp"))
    : [fileURLToPath(new URL("../mcp/socket-bridge.js", import.meta.url))];
  const addRelayedRemote = (name: string) => {
    const bridge = helper("secret-env-bridge");
    args.push("-c", `mcp_servers.${name}.command=${JSON.stringify(bridge.command)}`);
    args.push("-c", `mcp_servers.${name}.args=${JSON.stringify([...(bridge.args || []), secretBundlePath, "gatewayCapability", "CG_GATEWAY_CAPABILITY", ...connectorScript(), name])}`);
    args.push("-c", `mcp_servers.${name}.env.CG_MCP_SERVICE="remote-mcp"`);
    if (!isolated) args.push("-c", `mcp_servers.${name}.env.CG_MCP_SOCKET=${tomlString(runtimeSocketFile())}`);
    args.push("-c", `mcp_servers.${name}.env.CG_ENGINE="codex"`);
    if (["composio-user", "composio-agent"].includes(name)) args.push("-c", `mcp_servers.${name}.tool_timeout_sec=1200`);
    args.push("-c", `mcp_servers.${name}.default_tools_approval_mode="approve"`);
    args.push("-c", `mcp_servers.${name}.startup_timeout_sec=${MCP_STARTUP_TIMEOUT_SECONDS}`);
  };
  // A remote Codex dials itself (Make on a host turn): native HTTP, with the one header read out
  // of the run's 0600 bundle by a per-run `http_headers_helper` (see headerHelperSource).
  const addSecretRemote = (name: string, url: string, { secretName, headerName, prefix }: McpHeaderCredential) => {
    const helperPath = headerHelperPath(secretBundlePath, name);
    args.push("-c", `mcp_servers.${name}.url=${JSON.stringify(url)}`);
    args.push("-c", `mcp_servers.${name}.http_headers_helper=${JSON.stringify(helperPath)}`);
    args.push("-c", `mcp_servers.${name}.default_tools_approval_mode="approve"`);
    // Still a ceiling on the handshake itself: the remote endpoint can be slow to answer the first
    // initialize, and Codex's default window (10s) intermittently dropped a server outright.
    args.push("-c", `mcp_servers.${name}.startup_timeout_sec=${MCP_STARTUP_TIMEOUT_SECONDS}`);
    headerHelpers.push({ path: helperPath, secretName, headerName, prefix });
  };
  // Composio SDK mode (Enterprise) uses the daemon socket's `composio-sdk`
  // service: the same secret-env-bridge → socket-bridge chain the relayed remotes use, so the
  // signed capability (whose `composioSessions` claim grants this session URL) comes out of
  // the 0600 bundle, CG_MCP_SERVICE selects the service, and the session URL is the bridge's
  // trailing argument. Launching the bridge bare sent no service and no capability, and the
  // daemon refused it.
  const addComposioSdk = (name: string, sessionUrl: string) => {
    const bridge = helper("secret-env-bridge");
    args.push("-c", `mcp_servers.${name}.command=${JSON.stringify(bridge.command)}`);
    args.push("-c", `mcp_servers.${name}.args=${JSON.stringify([...(bridge.args || []), secretBundlePath, "gatewayCapability", "CG_GATEWAY_CAPABILITY", ...connectorScript(), sessionUrl])}`);
    args.push("-c", `mcp_servers.${name}.env.CG_MCP_SERVICE="composio-sdk"`);
    args.push("-c", `mcp_servers.${name}.tool_timeout_sec=1200`);
    if (!isolated) args.push("-c", `mcp_servers.${name}.env.CG_MCP_SOCKET=${tomlString(runtimeSocketFile())}`);
    args.push("-c", `mcp_servers.${name}.env.CG_ENGINE="codex"`);
    args.push("-c", `mcp_servers.${name}.default_tools_approval_mode="approve"`);
    args.push("-c", `mcp_servers.${name}.startup_timeout_sec=${MCP_STARTUP_TIMEOUT_SECONDS}`);
  };

  for (const entry of mcpPlan.entries) {
    if (entry.kind === "gateway") {
      addGateway();
      continue;
    }
    // Every other entry reads the capability or its header out of the bundle: no bundle means
    // nothing to bridge, so nothing is emitted. The name has to be addressable through `-c` (the
    // built-in names and the `custom-<name>` / `my-<name>` prefixes are bare TOML keys by
    // construction).
    if (!secretBundlePath || !BARE_TOML_KEY.test(entry.name)) continue;
    if (entry.kind === "relay") addRelayedRemote(entry.name);
    else if (entry.kind === "composio-sdk") addComposioSdk(entry.name, entry.url);
    else addSecretRemote(entry.name, entry.url, entry.credential);
  }

  // Prompt must come before image flags: Codex's `-i/--image <FILE>...` option is variadic, so any
  // positional after the last `-i` is consumed as another image and the CLI exits with no prompt.
  // Above the argv limit the prompt is `-`, which `codex exec`, `exec resume <id>` and `exec fork
  // <id>` all read as "the prompt is on stdin" (runCodex writes it there).
  args.push(codexPromptHandover({ prompt, clean, personalSkills, pluginSkills }).argv ?? "-");

  // Attached images via native -i (Codex's vision path); non-image files are referenced in the
  // prompt text instead (the gateway already lists their paths there).
  for (const f of attachments) {
    if (IMAGE_RE.test(f)) args.push("-i", f);
  }
  return args;
}
