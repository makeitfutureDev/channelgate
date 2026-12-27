// Headless `claude` CLI runner. Spawns one subprocess per Slack message inside the channel's
// gated folder, in stream-json mode, and resolves with the final assistant text + token/cost.
// Patterns follow the headless-app-creator skill (arg builder, line buffering, timeout) plus
// the gateway-specific flags: --mcp-config / --strict-mcp-config for per-run MCP injection and
// --dangerously-skip-permissions for admin authors only.
import { claudeProviderError, createStreamConsumer } from "./stream.js";
import { deliverPromptStdin, promptHandover, promptStdio } from "./prompt-handover.ts";
import { buildChildEnv } from "./child-env.js";
import { MCP_STARTUP_TIMEOUT_SECONDS } from "./mcp-timeouts.js";
import { safeSpawnEnv } from "../config/channel-env.js";
import { browserSpawnEnv } from "../gateway/browser-env.js";
import { conciseProcessDiagnostic, midToolKillDetails, processFailureMessage } from "../util/process-outcome.js";
import { appendTail } from "../util/tail.js";
import { trackEngineChild } from "./process-registry.js";
import { containerPaths, dropHostLocationEnv, isIsolatedTarget, probeEngineChild, runtimeTargetOr, signalEngineChild, spawnEngineChild } from "./runtime-target.js";
import { newRunId } from "../runtimes/contract.js";
import { applyEgressEnv } from "../runtimes/container/egress-env.js";
import { applyEngineKeyRelay } from "../runtimes/container/engine-key-env.ts";
import { claudeModelArg, claudeRouteIsAccount } from "./claude-model-arg.ts";
import { createStallWatchdog, watchdogFailureDetails, describeSilence, DEFAULT_SILENCE_WINDOWS } from "./watchdog.js";
import { QWEN_PROVIDERS } from "./qwen.js";
import { CLI_DEFAULT_BLOCK_CAP } from "../gateway/hooks/stop-subagents.mjs";

const MAX_LOG_CHARS = 8_000;
const MAX_RETAINED = 64_000; // stdout/stderr kept for error context — tail only, never unbounded

// Harness id → the name its provider failures use. Read from the PROVIDER TABLE, not the engine
// registry: this module sits BELOW the registry in the import graph (the registry imports the
// adapters, which import this file), so a registry lookup would close a cycle — but qwen.js
// imports nothing at all, so the table itself is safe to read here. A provider added there names
// its own failures without touching this file.
const HARNESS_LABELS = Object.fromEntries(QWEN_PROVIDERS.map((p) => [p.id, p.harnessLabel]));

// Plugin skill bodies may be loaded lazily after process startup. A run-private plugin directory
// is deleted when the turn settles, so such a process must be cold (and therefore gone before
// cleanup) rather than retained in the warm pool with dangling plugin paths.
export function canUseClaudeWarmPool(runtime = {}) {
  return !runtime.preferCold && !runtime.claudePluginEphemeral;
}

// Every name that authenticates this CLI against ANTHROPIC. A run pointed at a different provider
// (the Qwen adapter — src/engines/qwen.js) must carry NONE of them: an inherited ANTHROPIC_API_KEY
// would race the provider's own token for precedence, and a relayed CLAUDE_CODE_OAUTH_TOKEN would
// send the OPERATOR's Anthropic credential to a third-party host.
const ANTHROPIC_CREDENTIAL_NAMES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"];
// What a cloud route or another account's sign-in must not inherit either: every routing family,
// by prefix, and the three Google names that are not a family.
const PROVIDER_ROUTE_PREFIXES = ["ANTHROPIC_", "AWS_", "CLAUDE_CODE_USE_", "CLAUDE_CODE_SKIP_", "CLOUD_ML_", "VERTEX_REGION_"];
const PROVIDER_ROUTE_NAMES = ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"];
const isAtomicRoute = (providerEnv) => ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some((name) => providerEnv?.[name] === "1") || Boolean(providerEnv?.CLAUDE_CODE_OAUTH_TOKEN);

// The names and name prefixes a run on `providerEnv` drops before that environment is applied —
// one rule for a turn's child env (below) and for the `claude` of an SSH session
// (gateway/ssh-session.js). Without a `providerEnv` (a license that could not be placed) it is
// the widest set: such a `claude` is signed out, never on something inherited.
export function claudeProviderEnvStrip(providerEnv = null) {
  const atomic = !providerEnv || isAtomicRoute(providerEnv);
  return { names: [...ANTHROPIC_CREDENTIAL_NAMES, ...(atomic ? PROVIDER_ROUTE_NAMES : [])], prefixes: atomic ? [...PROVIDER_ROUTE_PREFIXES] : [] };
}

// `providerEnv` redirects this CLI at an Anthropic-COMPATIBLE endpoint. Gateway-owned and applied
// dead last — after the channel secrets, after HOME, after the login relay — and it clears the
// whole Anthropic credential family first, so the redirect can never be half-applied.
function applyProviderEnv(env, providerEnv) {
  if (!providerEnv) return env;
  for (const name of ANTHROPIC_CREDENTIAL_NAMES) delete env[name];
  // Provider routing must be atomic too. A cloud route (Bedrock, Vertex, Foundry) sends its
  // credential only to that cloud's endpoint; neither an inherited Anthropic login nor a channel's
  // AWS profile, Google region pin or another route's switch may displace or redirect it. The
  // provider adapter adds back its reviewed pins after this cleanup.
  if (isAtomicRoute(providerEnv)) {
    for (const name of Object.keys(env)) {
      if (PROVIDER_ROUTE_NAMES.includes(name) || PROVIDER_ROUTE_PREFIXES.some((prefix) => name.startsWith(prefix))) delete env[name];
    }
  }
  for (const [name, value] of Object.entries(providerEnv)) {
    if (value === undefined || value === null || value === "") continue;
    env[name] = String(value);
  }
  return env;
}

// Claude Code 2.1.281's "no-telemetry" level. Deliberately NOT CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:
// its "essential-traffic" level also drops feature flags, the version lookup and claude.ai plugin
// archive downloads, which production channels need.
export const CLAUDE_PROXY_TELEMETRY_ENV = Object.freeze({
  DISABLE_TELEMETRY: "1",
});

// `extraEnv` is the channel's own environment secrets (config/channel-env.js). Two independent
// guards, because `extra` beats everything inherited in buildChildEnv: it is re-filtered through
// safeSpawnEnv HERE rather than trusting the caller to have done it (PATH is inherited, so
// ordering alone would not save it), and the gateway's own HOME/CLAUDE_CONFIG_DIR are listed last
// so they win outright. `browserNamespace` is gateway-owned for the same reason and sits in the
// same last group: it decides which channel's browser daemon a browser MCP child attaches to
// (gateway/browser-env.js), so a channel secret must not be able to name it.
export function buildClaudeEnv({ home = "", configDir = "", extraEnv = {}, browserNamespace = "", target = null, oauthToken = "", providerEnv = null } = {}, source = process.env) {
  // Apply at every spawn (cold, warm, background and reviewer), preserving an operator override.
  // Channel secrets cannot override this reserved name; never mutate the shared source object.
  // The Stop-hook block cap is pinned the same way, so the CLI and the gateway's Stop hook (which
  // reads it from the environment the CLI hands it) agree on when the CLI would override the hook,
  // even if a later CLI changes its own default.
  source = {
    ...source,
    MCP_TIMEOUT: source.MCP_TIMEOUT || String(MCP_STARTUP_TIMEOUT_SECONDS * 1000),
    CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: source.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP || String(CLI_DEFAULT_BLOCK_CAP),
  };
  // An ISOLATED runtime (a channel container) has none of the host's layout: HOME, the config dir
  // and PATH are the image's, the daemon's toolchain launcher dir does not exist there, and the
  // engine authenticates with the gateway-held OAuth token rather than the operator's own login
  // (brief §14 — the synthetic Claude HOME symlinks into the operator's real ~/.claude and is
  // never mounted). The channel's own secrets still ride in, still re-filtered by safeSpawnEnv,
  // and the gateway-owned values are still applied LAST so a channel secret cannot displace them.
  if (isIsolatedTarget(target)) {
    const image = containerPaths(target);
    const base = buildChildEnv({ ...safeSpawnEnv(extraEnv), ...browserSpawnEnv(browserNamespace, { target }) }, source);
    // The egress proxy and CA variables (runtimes/container/egress-env.js) are gateway-owned and in
    // this last group too: with the proxy as the container's only network, a daemon HTTPS_PROXY
    // passed through child-env.js would be a dead route, and ALL_PROXY a bypass attempt.
    const egressEnv = applyEgressEnv({
      ...dropHostLocationEnv(base),
      HOME: image.home,
      CLAUDE_CONFIG_DIR: image.claudeConfigDir,
      PATH: image.path,
      TMPDIR: image.tmpDir,
      ...(oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: oauthToken } : {}),
    }, target);
    // The daemon's own Anthropic API key never enters a container whose only way out is the proxy
    // (engine-key-env.ts): this process holds the channel's relay placeholder under that name —
    // what authenticates it on an API-key install. A provider run replaces the whole Anthropic
    // family below, so nothing is minted for it.
    const env = providerEnv ? egressEnv : applyEngineKeyRelay(egressEnv, target);
    // Behind the proxy, no telemetry: an idle warm process kept posting its event-log batch
    // between turns, and with nothing live in the channel the proxy refused the relay placeholder
    // on every attempt. Gateway-owned and in this last group (DISABLE_TELEMETRY is a reserved
    // name), so a channel secret cannot turn it back on.
    if (env.CG_EGRESS === "proxy") Object.assign(env, CLAUDE_PROXY_TELEMETRY_ENV);
    // The channel launcher consumes this before exec'ing a gateway-managed main process.
    // Its children inherit no marker, so bare `claude` can use the independent nested login.
    if (env.CG_EGRESS === "proxy" && !providerEnv) env.CG_CLAUDE_MAIN = "1";
    return applyProviderEnv(env, providerEnv);
  }
  return applyProviderEnv(buildChildEnv({
    ...safeSpawnEnv(extraEnv),
    ...browserSpawnEnv(browserNamespace),
    ...(home ? { HOME: home } : {}),
    ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
    // The daemon's OWN turns (the update smoke probe — the only non-container spawn left) relay
    // the resolved login the same way. Same last group as HOME — gateway-owned, so a channel
    // secret can never displace it — and absent when there is nothing to relay.
    ...(oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: oauthToken } : {}),
  }, source), providerEnv);
}

function truncate(v) {
  if (!v) return "";
  return v.length > MAX_LOG_CHARS ? `${v.slice(0, MAX_LOG_CHARS)}\n...[truncated]` : v;
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// The dedicated read-only search tools every channel's lockdown allows (gateway/folders.js
// SAFE_BUILTIN_TOOLS). Claude Code 2.1.x folds file search into Bash (embedded find/grep) and leaves
// Glob and Grep out of a session UNLESS its launch names one of them in --allowedTools — a settings
// file's permissions.allow does not count. A Read-mode channel has no Bash, so without this opt-in a
// turn had only Read, which cannot list a folder (QA MD-01, 0.7.3). Naming them grants nothing the
// lockdown does not already allow: both are read-only, and the settings file's ask and deny rules
// still outrank the CLI's allow. A tool the launch disallows is never opted back in.
export const CLAUDE_SEARCH_TOOLS = Object.freeze(["Glob", "Grep"]);
// A side question (gateway/side-question.ts) answers from a fork of the thread's session and may
// only look: these are its whole built-in tool set, and it writes no session of its own.
export const CLAUDE_SIDE_QUESTION_TOOLS = Object.freeze(["Read", "Grep", "Glob"]);

function searchToolsOptIn(disallowedTools = []) {
  const tools = CLAUDE_SEARCH_TOOLS.filter((tool) => !disallowedTools.includes(tool));
  return tools.length ? ["--allowedTools", tools.join(",")] : [];
}

export function buildClaudeArgs({
  prompt,
  sessionId,
  isNewSession,
  forkSourceSessionId = "",
  mcpConfig, // value for --mcp-config: a PATH to a 0600 file (tokens must never ride on argv)
  strictMcp,
  dangerouslySkip,
  settingsFile,
  model,
  effort,
  permissionPromptTool,
  pluginDirs = [],
  instructionFile = "",
  disallowedTools = [],
  sideQuestion = false, reviewOnly = false,
  // A clean (Lean or `/clean`) run: the CLI's own built-in skills and commands are switched off too.
  clean = false,
  // A resume (or fork) with no model runs the account's default, as a new session does
  // (claude-model-arg.ts). False on a provider route, where runClaude leaves it as it was.
  resumeTakesCliDefault = true,
}) {
  // A prompt too large for one argument is left off and handed over on stdin (prompt-handover.ts):
  // `-p` is a switch, and with no prompt argument the CLI reads the prompt from stdin.
  const { argv: promptArg } = promptHandover(prompt);
  const args = ["-p", ...(promptArg === null ? [] : [promptArg]), "--output-format", "stream-json", "--verbose", "--include-partial-messages"];

  // The gateway grants project skills explicitly. Never inherit host-user skills/plugins/settings
  // from ~/.claude; they sit outside the org/channel/user access tiers and would defeat clean mode.
  args.push("--setting-sources", "");

  if (forkSourceSessionId) args.push("-r", forkSourceSessionId, "--fork-session");
  else if (sideQuestion && !isNewSession) throw new Error("A side question forks the thread's session or starts from a text checkpoint; it never resumes one");
  else if (isNewSession) args.push("--session-id", sessionId);
  else args.push("-r", sessionId);

  // Load the gateway lockdown explicitly so a custom (real-project) work dir is never modified.
  if (settingsFile) args.push("--settings", settingsFile);
  const argvModel = claudeModelArg({ model, resumes: Boolean(forkSourceSessionId) || !isNewSession, resumeTakesCliDefault });
  if (argvModel) args.push("--model", argvModel);
  if (effort) args.push("--effort", effort);
  for (const pluginDir of pluginDirs) {
    if (pluginDir) args.push("--plugin-dir", pluginDir);
  }
  // A clean run offers no skills at all: this switches off the CLI's built-in skills and commands
  // and the skills of the plugin folders above (their agents stay). Codex drops its skill
  // prefixes for a clean run in codex-args.ts.
  if (clean) args.push("--disable-slash-commands");
  // CLAUDE.md discovery is not an authority boundary. Supply the provisioned gateway instruction
  // file as an explicit prompt input while all settings sources are disabled above.
  if (instructionFile) args.push("--append-system-prompt-file", instructionFile);
  // Hard tool denials for reduced-purpose runs (the background memory review): a denied tool
  // never reaches the permission layer, so a headless run cannot even be asked about it.
  if (disallowedTools.length) args.push("--disallowedTools", disallowedTools.join(","));
  args.push(...searchToolsOptIn(disallowedTools));
  // A side question: the fork is never written to disk (nothing to resume, list or count as a
  // session later), and its built-in tools are only the ones that read.
  if (sideQuestion) args.push("--no-session-persistence");
  if (sideQuestion || reviewOnly) args.push("--tools", CLAUDE_SIDE_QUESTION_TOOLS.join(","));

  // Route permission prompts to our MCP tool (Slack approval buttons) instead of failing headless.
  if (permissionPromptTool) args.push("--permission-prompt-tool", permissionPromptTool);

  if (mcpConfig) {
    args.push("--mcp-config", mcpConfig);
    if (strictMcp) args.push("--strict-mcp-config");
  }

  // Admin authors in an adminMode channel only. The folder's settings also gate this:
  // the flag is ignored unless disableBypassPermissionsMode is "allow".
  if (dangerouslySkip) args.push("--dangerously-skip-permissions");

  return args;
}

// Args for a PERSISTENT (warm) session: identical gating, but the prompt is fed over stdin
// (--input-format stream-json) so one process can serve many turns without restarting.
// Only the built-in adapter, on the gateway's own Anthropic login, runs warm, so a resume with no
// model takes the account's default here unless told otherwise.
export function buildPersistentArgs({ sessionId, isNewSession, mcpConfig, strictMcp, dangerouslySkip, settingsFile, model, effort, permissionPromptTool, pluginDirs = [], instructionFile = "", disallowedTools = [], clean = false, resumeTakesCliDefault = true }) {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources", "",
  ];
  if (isNewSession) args.push("--session-id", sessionId);
  else args.push("-r", sessionId);
  if (settingsFile) args.push("--settings", settingsFile);
  const argvModel = claudeModelArg({ model, resumes: !isNewSession, resumeTakesCliDefault });
  if (argvModel) args.push("--model", argvModel);
  if (effort) args.push("--effort", effort);
  for (const pluginDir of pluginDirs) {
    if (pluginDir) args.push("--plugin-dir", pluginDir);
  }
  // A clean run offers no skills at all: this switches off the CLI's built-in skills and commands
  // and the skills of the plugin folders above (their agents stay). Codex drops its skill
  // prefixes for a clean run in codex-args.ts.
  if (clean) args.push("--disable-slash-commands");
  if (instructionFile) args.push("--append-system-prompt-file", instructionFile);
  if (disallowedTools.length) args.push("--disallowedTools", disallowedTools.join(","));
  args.push(...searchToolsOptIn(disallowedTools));
  if (permissionPromptTool) args.push("--permission-prompt-tool", permissionPromptTool);
  if (mcpConfig) {
    args.push("--mcp-config", mcpConfig);
    if (strictMcp) args.push("--strict-mcp-config");
  }
  if (dangerouslySkip) args.push("--dangerously-skip-permissions");
  return args;
}

function commandError(message, details = {}) {
  const err = new Error(message);
  err.details = details;
  return err;
}

// Run one message. Resolves { content, sessionId, usage, costUSD, durationMs }.
// onEvent (optional) receives lightweight verbose events for live Slack feedback.
export async function runClaude({
  cwd,
  prompt,
  sessionId,
  isNewSession,
  forkSourceSessionId = "",
  mcpConfig = null,
  strictMcp = true,
  dangerouslySkip = false,
  settingsFile = null,
  model = "",
  effort = "",
  permissionPromptTool = "",
  pluginDirs = [],
  instructionFile = "",
  disallowedTools = [],
  home = "",
  configDir = "",
  extraEnv = {},
  browserNamespace = "",
  // Where this turn runs (src/runtimes/). Absent = the host backend, i.e. today's direct spawn.
  target = null,
  // The gateway's resolved Claude login, relayed as an ACCESS token (src/gateway/claude-login.js →
  // claude-token-relay.js). Used on BOTH backends: a container has no login of its own, and a host
  // child no longer has a credentials file planted in its synthetic config dir.
  claudeOauthToken = "",
  // Present only for an adapter that drives this CLI against an Anthropic-COMPATIBLE provider
  // (src/engines/qwen.js). See applyProviderEnv.
  providerEnv = null,
  // Which ADAPTER is driving this CLI. Only labels (process registry, error details): the Qwen
  // adapter runs the same binary, and a hard-coded "claude" here would file its turns and its
  // failures under the wrong harness in /status and in the audit trail.
  engineId = "claude",
  harnessLabel = "",
  runId = "",
  timeoutMs = 10 * 60 * 1000,
  maxSilenceMs = null,
  signal = null,
  onDelta = null,
  onEvent = null,
  onSessionResolved = null,
  sideQuestion = false, reviewOnly = false, clean = false,
}) {
  const args = buildClaudeArgs({
    prompt, sessionId, isNewSession, forkSourceSessionId, mcpConfig, strictMcp, dangerouslySkip, settingsFile, model, effort, permissionPromptTool, pluginDirs, instructionFile, disallowedTools, sideQuestion, reviewOnly, clean,
    // The gateway's own login or a Claude sign-in license; a provider route keeps its resume as it was.
    resumeTakesCliDefault: claudeRouteIsAccount(providerEnv),
  });
  // The same decision buildClaudeArgs made: the prompt it left off argv goes to stdin.
  const handover = promptHandover(prompt);
  const runtime = runtimeTargetOr(target, cwd);
  // What a provider failure calls itself in the thread. "Claude" is the CLI; the harness may be
  // another provider driving it (src/engines/qwen.js), and the person reading the error has to
  // know which account to go and look at.
  const providerLabel = harnessLabel || (engineId === "claude" ? "Claude" : HARNESS_LABELS[engineId] || engineId);

  return new Promise((resolve, reject) => {
    // Minimal allowlisted env — the sandbox can't hide the child's own environment (see child-env.js).
    // detached → own process group, so kills take the MCP grandchildren too (see util/proc.js).
    const child = trackEngineChild(spawnEngineChild(runtime, {
      // A provider's main process keeps its provider env; bare nested `claude` goes through the
      // channel launcher, which resets that env to the protected Anthropic login.
      cmd: providerEnv && isIsolatedTarget(runtime) ? "/usr/local/bin/claude" : "claude",
      args,
      cwd,
      env: buildClaudeEnv({ home, configDir, extraEnv, browserNamespace, target: runtime, oauthToken: claudeOauthToken, providerEnv }),
      stdio: promptStdio(handover),
      detached: true,
      runId: runId || newRunId("run"),
      kind: "turn",
    }), { engine: engineId, kind: "cold" });

    let stdout = "";
    let stderr = "";
    let buffer = "";
    let result = null;
    let providerError = null;
    let timedOut = false;
    let aborted = false;
    // Native `/loop` pacing (engines/loop-wakeup.js). A print-mode CLI with a pending
    // ScheduleWakeup/CronCreate writes this turn's result and then STAYS ALIVE to fire the timer
    // itself, as a further hidden turn of the same process, exiting only once no wakeup is left.
    // Waiting for that exit turned a whole loop into one foreground turn that nobody could stop
    // between ticks and that never reached the daemon's durable loop store. The result line is
    // the turn boundary: once a pacing call was seen, the result ends the turn and the process
    // (and with it the CLI's own timer) is retired, so only the daemon owns the next tick.
    let pacingSeen = false;
    let pacingRetired = false;
    const stream = createStreamConsumer({ onDelta, onEvent: (event) => {
      if (event?.kind === "loop_wakeup") pacingSeen = true;
      return onEvent?.(event);
    } });

    const startedAt = Date.now();
    // Stall watchdog — INACTIVITY-based, not a runtime cap: every stdout chunk re-arms it. Quiet
    // stretches are REPORTED rather than killed (the model thinking, a subagent working, or the
    // provider backing off after a rate limit all look identical to silence); the run ends only
    // if the process disappears or the absolute silence budget is exhausted.
    let silenceMs = 0;
    let watchdogReason = "";
    const watchdog = createStallWatchdog({
      timeoutMs,
      maxSilenceMs: maxSilenceMs ?? timeoutMs * DEFAULT_SILENCE_WINDOWS,
      isAlive: () => probeEngineChild(child),
      onQuiet: ({ silentMs, livenessMs }) => {
        try {
          onEvent?.({ kind: "quiet", silentMs, livenessMs, source: "cold" });
        } catch {
          /* a status callback must never end a live run */
        }
      },
      onKill: ({ reason, silentMs }) => {
        watchdogReason = reason;
        timedOut = true;
        silenceMs = silentMs;
        signalEngineChild(child, "SIGTERM");
        setTimeout(() => signalEngineChild(child, "SIGKILL"), 1_000).unref();
      },
    });
    const armKillTimer = () => watchdog.touch();
    // stderr says the CLI is talking, not that the turn advanced — see watchdog.js. It is
    // recorded (and reported) but never resets the silence budget, or a CLI logging a failing
    // retry loop would keep a turn that produces nothing alive forever.
    const noteLiveness = () => watchdog.touchLiveness();

    // User "stop": kill the subprocess (group) instead of letting it run to completion.
    const onAbort = () => {
      aborted = true;
      signalEngineChild(child, "SIGTERM");
      setTimeout(() => signalEngineChild(child, "SIGKILL"), 1_000).unref();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    // Optional chaining, not paranoia: a runtime backend whose environment is unavailable returns
    // a child-shaped object that emits "error" and has no streams (contract.js). Touching a null
    // stream here would replace that legible failure with a TypeError.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    const handleLine = (line) => {
      const p = parseJsonLine(line);
      if (!p || pacingRetired) return;
      // The LAST provider error wins: an earlier one the CLI recovered from must not label the
      // failure that actually ended the turn.
      providerError = claudeProviderError(p, providerLabel) || providerError;
      stream.consume(p);
      if (forkSourceSessionId && p.type === "system" && p.subtype === "init" && p.session_id) onSessionResolved?.(p.session_id);
      if (p.type === "result" && !pacingRetired) {
        result = p;
        if (pacingSeen) {
          // The turn is complete; nothing after this line belongs to it. Not a kill for being
          // quiet: the CLI has said this turn is over and only its own timer keeps it running.
          pacingRetired = true;
          watchdog.stop();
          signalEngineChild(child, "SIGTERM");
          setTimeout(() => signalEngineChild(child, "SIGKILL"), 1_000).unref();
        }
      }
    };

    child.stdout?.on("data", (chunk) => {
      armKillTimer(); // output = progress; only silence trips the stall watchdog
      stdout = appendTail(stdout, chunk, MAX_RETAINED);
      buffer += chunk;
      while (buffer.includes("\n")) {
        const i = buffer.indexOf("\n");
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (line) handleLine(line);
      }
    });
    child.stderr?.on("data", (chunk) => {
      noteLiveness(); // a CLI announcing a retry or rate-limit wait is alive, but no further along
      stderr = appendTail(stderr, chunk, MAX_RETAINED);
    });
    // A prompt over the argv limit: written whole and stdin closed, so the CLI starts the turn.
    deliverPromptStdin(child, handover);

    child.on("error", (err) => {
      watchdog.stop();
      signal?.removeEventListener("abort", onAbort);
      reject(commandError(processFailureMessage("Claude", { spawnError: err, diagnostic: stderr }), {
        stdout: truncate(stdout),
        stderr: truncate(stderr),
        exitCode: null,
        signal: null,
      }));
    });

    child.on("close", (code, exitSignal) => {
      watchdog.stop();
      signal?.removeEventListener("abort", onAbort);
      const trailing = buffer.trim();
      if (trailing) handleLine(trailing);

      // A pacing turn the runner itself retired at its result (above): the signal is ours, the
      // turn completed, and a stop that arrived after the result has nothing left to stop.
      if (pacingRetired) {
        code = 0;
        exitSignal = null;
        aborted = false;
        timedOut = false;
      }
      if (aborted) {
        reject(commandError("Claude run was stopped before it finished.", { stdout: truncate(stdout), stderr: truncate(stderr), exitCode: code, signal: exitSignal || null, engine: engineId, runtime: runtime.backend, explicitStop: true }));
        return;
      }
      if (timedOut) {
        const message = watchdogReason === "process-gone"
          ? "Claude process disappeared before it finished"
          : `Claude produced no output for ${describeSilence(silenceMs || timeoutMs)} — giving up`;
        reject(commandError(message, {
          ...watchdogFailureDetails({ engine: engineId, reason: watchdogReason }),
          stdout: truncate(stdout), stderr: truncate(stderr), exitCode: null,
        }));
        return;
      }
      if (code !== 0 || exitSignal) {
        reject(commandError(providerError?.message || processFailureMessage("Claude", { code, signal: exitSignal, diagnostic: stderr, pendingToolNames: stream.pendingToolNames }), {
          stdout: truncate(stdout),
          stderr: truncate(stderr),
          exitCode: code,
          signal: exitSignal || null,
          engine: engineId,
          runtime: runtime.backend,
          processEnded: true,
          ...midToolKillDetails({ code, signal: exitSignal, pendingToolNames: stream.pendingToolNames }),
          providerError: Boolean(providerError),
          providerCode: providerError?.code || "",
          providerKind: providerError?.kind || "",
          // Replayable only when NOTHING of this turn reached anyone: no tool, and no text already
          // streamed to the thread (a replay would append a second answer under the first half).
          replaySafe: Boolean(providerError) && stream.toolUseCount === 0 && !stream.text.trim(),
          toolUseCount: stream.toolUseCount,
          requestedModel: model, // the same-engine model retry replays only when THIS is the rejected pick
        }));
        return;
      }

      const content = stream.text || result?.result || "";
      // Process exit is not a turn-completion event. Commentary can be streamed before either
      // an explicit harness failure or an exit that never delivered the terminal result.
      const engineError = !result || result.is_error === true || /^error(?:_|$)/.test(result.subtype || "");
      resolve({
        content,
        sessionId: result?.session_id ?? sessionId,
        usage: result?.usage ?? null,
        costUSD: result?.total_cost_usd ?? null,
        durationMs: Date.now() - startedAt,
        // How the CLI itself says the turn ended ("success", "error_during_execution",
        // "error_max_turns", …). Exit 0 does NOT mean the turn succeeded: the CLI reports an
        // aborted turn as a terminal result line with is_error and no `result` text. Kept on the
        // result so partial narration cannot hide an incomplete turn.
        endReason: String(result?.subtype || (!result ? "missing_terminal_result" : "")),
        engineError,
        completed: !engineError,
        toolUseCount: stream.toolUseCount,
        primaryModel: stream.model,
        sessionModel: stream.sessionModel,
        contextTokens: stream.contextTokens,
        // On a failed or answerless turn: the CLI's stderr tail is where the real cause of an
        // aborted turn is written, and exit 0 means no error path ever reads it. Redacted and
        // capped by conciseProcessDiagnostic; carried for the log, not for the reply.
        ...(!engineError && content.trim() ? {} : { diagnostic: conciseProcessDiagnostic(stderr) }),
        raw: result,
      });
    });
  });
}
