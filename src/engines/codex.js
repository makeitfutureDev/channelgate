// OpenAI Codex CLI runner (`codex exec`). The headless counterpart to engines/claude.js, used
// when the gateway engine is set to "codex". Codex differs from Claude in several ways the
// gateway accounts for:
//   - One-shot per message: a new turn resumes the thread (`codex exec resume <id>`), so there
//     are no warm sessions — each message spawns a fresh process.
//   - Confinement via Codex permission profiles (`default_permissions` + a per-run
//     `[permissions.*]` definition passed as -c overrides), not a settings file; cwd via the
//     spawn { cwd } (fresh runs also pass -C). Our .claude lockdown does not apply. Full access
//     is the only non-profile path (--dangerously-bypass-approvals-and-sandbox).
//     NOTE: the `exec resume` subcommand dropped -C/--cd and -s/--sandbox; profiles are plain
//     config overrides, so the same flags work on fresh and resumed runs — see buildCodexArgs.
//   - MCP injected with `-c mcp_servers.*` overrides — identical on a fresh run and on a resume,
//     because `exec resume` reads them the same way. Header-bearing remote MCPs (Composio and
//     Make): in a CONTAINER they are relayed by the daemon over the control socket (the
//     `remote-mcp` service), so the container holds no credential at all. Composio also uses
//     that relay on host turns for mandatory membership approvals; other host remotes use native
//     HTTP with a per-run `http_headers_helper` (see addSecretRemote).
//   - JSONL events (`--json`): thread.started carries the session id; the authoritative final
//     message is read from the `-o` file. Token usage comes from turn.completed; no dollar cost.
//   - timeoutMs is an inactivity watchdog, not a wall-clock runtime cap: a busy Codex turn may run
//     as long as it keeps producing JSONL/progress output.
import { resourceSnapshotFacts } from "../runtimes/resource-snapshot.js";
import { makeSharedTempDir, readInSharedDir, removeSharedPath, writeSharedFile } from "../gateway/shared-files.ts";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { buildChildEnv } from "./child-env.js";
import { safeSpawnEnv } from "../config/channel-env.js";
import { browserSpawnEnv } from "../gateway/browser-env.js";
import { appendTail } from "../util/tail.js";
import { trackEngineChild } from "./process-registry.js";
import { applyEgressEnv } from "../runtimes/container/egress-env.js";
import { applyEngineKeyRelay } from "../runtimes/container/engine-key-env.ts";
import { egressActive } from "../runtimes/container/egress-hook.js";
import { containerPaths, dropHostLocationEnv, isIsolatedTarget, probeEngineChild, runtimeTargetOr, signalEngineChild, spawnEngineChild } from "./runtime-target.js";
import { newRunId } from "../runtimes/contract.js";
import { createStallWatchdog, describeSilence, DEFAULT_SILENCE_WINDOWS } from "./watchdog.js";
import { midToolKillDetails, processFailureMessage } from "../util/process-outcome.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { createCodexUsageReader, subtractCodexTokenUsage } from "./codex-usage.js";
import { gatewayRoot, runTmpDir } from "../config/paths.js";
import { readCodexAuthState, describeCodexAuth } from "./codex-auth.js";
import { channelCodexHome, dedicatedCodexLogin, isDedicatedCodex, isChannelCodex } from "../gateway/channel-codex-paths.js";
import {
  classifyCodexFailure, classifyCodexLiveStderr, codexDiagnosticLine, codexIsCollabItem, codexItemKey, codexItemMayExecuteTool,
  codexProcessFailureMessage, codexTurnError, createCodexProgressState, isCodexResourceFailure, NODE_RUNTIME_NOISE_RE,
  progressFromCodexEvent, REPLAY_SAFE_KINDS, withoutNodeRuntimeNoise,
} from "./codex-events.ts";
// The event and failure mapping lives in codex-events.ts; these names are still imported from here.
export { classifyCodexFailure, codexTurnError, createCodexProgressState, progressFromCodexEvent };
import { buildCodexArgs, codexPersonalSkillPrefix, codexPluginSkillPrefix, headerHelperPath, headerHelperSource } from "./codex-args.ts";
// The `codex exec` argv lives in codex-args.ts; these names are still imported from here.
export { buildCodexArgs, codexPersonalSkillPrefix, codexPluginSkillPrefix, headerHelperPath, headerHelperSource };

const MAX_RETAINED = 64_000; // stdout/stderr/delta kept for error context — tail only, never unbounded
const NOTE_INTERVAL_MS = 15_000; // floor between stderr diagnostics shown to the user (see handleStderrLine)
// How often a turn with a child still running re-reads the children's rollouts. stdout says nothing
// when ONE child finishes while the parent waits on another, so this is the only way its row closes
// before the parent does. Read per run; CG_CODEX_CHILD_POLL_MS overrides (tests use a short one).
const CHILD_POLL_MS = 5_000;
function codexChildPollMs() {
  const value = Number(process.env.CG_CODEX_CHILD_POLL_MS);
  return Number.isFinite(value) && value >= 10 ? value : CHILD_POLL_MS;
}

// What the run's 0600 bundle holds. In a container it is ONLY the signed capability: the remote
// MCP credentials are relayed by the daemon (see addRelayedRemote), and the artifact dir the bundle
// lives in is readable by every process in the container. A sudo-host turn keeps the tokens its
// headers helpers read.
export function codexSecretBundle({ isolated = false, gatewayCapability = "", composioUserToken = "", composioToken = "", makeToolboxKey = "", customMcps = {} } = {}) {
  if (isolated) return { gatewayCapability };
  // Custom servers always use the daemon relay, even on the host: no custom values in artifacts.
  return { gatewayCapability, composioUserToken, composioToken, makeToolboxKey };
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// Does this run's Codex sandbox need a process without the container's added capabilities? Only
// when Codex enforces a sandbox itself (not the admin bypass, not danger-full-access) inside an
// isolated runtime: bubblewrap is the mechanism, and it will not start while ambient caps are held
// (see buildCodexArgs). Dropping them only ever narrows what the run can do.
export function codexSpawnDropsCapabilities({ target = null, cwd = "", dangerouslySkip = false, writable = false } = {}) {
  return isIsolatedTarget(runtimeTargetOr(target, cwd)) && !dangerouslySkip && !writable;
}

export const CODEX_PROXY_NODE_OPTIONS = "--disable-warning=UNDICI-EHPA";

// See buildClaudeEnv: the channel's own secrets are re-filtered at this boundary and go in first,
// so the gateway's TMPDIR / HOME / CODEX_HOME — and the browser namespace, which is a
// confinement boundary, not a preference (gateway/browser-env.js) — always win.
// The names that authenticate or redirect this CLI at OpenAI. A provider license's run must carry
// none of them: an inherited key would be sent to a third-party server, and an inherited base URL
// would send the license's key somewhere else.
export const OPENAI_ROUTING_NAMES = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID"];

// `provider` (a provider license) is gateway-owned and applied dead last, like Claude's
// providerEnv: the OpenAI routing names go, whatever family the provider's own SDK path reads
// (`provider.strip`, e.g. every AWS_* name for Bedrock) goes, then the license's pins come back.
function applyCodexProviderEnv(env, provider) {
  if (!provider) return env;
  for (const name of OPENAI_ROUTING_NAMES) delete env[name];
  if (provider.strip instanceof RegExp) {
    for (const name of Object.keys(env)) if (provider.strip.test(name)) delete env[name];
  }
  for (const [name, value] of Object.entries(provider.env || {})) {
    if (value === undefined || value === null || value === "") continue;
    env[name] = String(value);
  }
  return env;
}

// The OpenAI names a container run on a SIGN-IN must not inherit, because each one outranks or
// redirects the login file the gateway placed: an API key in the environment answers instead of
// the relayed sign-in, and a dedicated login (Codex EU, an added license, the channel's own
// account) must not be pointed at another endpoint, organization or project either. One list for
// a turn's environment (below) and for the `codex` an SSH session runs (gateway/ssh-session.js),
// so a terminal can never be on a different account than the same channel's turn.
export function codexLoginEnvStrip(target) {
  const dedicated = isDedicatedCodex(target?.meta) || isChannelCodex(target?.meta);
  if (!dedicated && target?.container?.credentialMode?.codex !== "relay") return [];
  return ["OPENAI_API_KEY", "CODEX_API_KEY", ...(dedicated ? ["OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID"] : [])];
}

export function buildCodexEnv({ extraEnv = {}, browserNamespace = "", target = null, provider = null } = {}, source = process.env) {
  // An ISOLATED runtime has the image's layout, not the host's: HOME and CODEX_HOME are the
  // container's (CODEX_HOME is the bind-mounted per-install codex home that carries auth.json),
  // TMPDIR is the container's tmpfs, and PATH is the image's — the daemon's toolchain launcher dir
  // does not exist there. The channel's own secrets still ride in through safeSpawnEnv, and the
  // gateway-owned values are still applied last so a channel secret cannot displace them.
  if (isIsolatedTarget(target)) {
    const image = containerPaths(target);
    const base = buildChildEnv({
      ...safeSpawnEnv(extraEnv),
      ...browserSpawnEnv(browserNamespace, { target }),
      NODE_USE_ENV_PROXY: "1",
      ...(!provider && !isDedicatedCodex(target?.meta) && !isChannelCodex(target?.meta) && (source.CODEX_API_KEY || source.OPENAI_API_KEY) ? { CODEX_API_KEY: source.CODEX_API_KEY || source.OPENAI_API_KEY } : {}),
    }, source);
    // The egress proxy/CA variables are gateway-owned and applied last (see buildClaudeEnv).
    // The daemon's own Anthropic API key rides the passthrough list into this environment too;
    // where the proxy is the container's only way out it becomes the channel's relay placeholder
    // (engine-key-env.ts), so a Codex turn cannot read the key a Claude turn no longer holds.
    const env = applyEngineKeyRelay(applyEgressEnv({
      ...dropHostLocationEnv(base),
      HOME: image.home,
      CODEX_HOME: image.codexHome,
      TMPDIR: image.tmpDir,
      PATH: image.path,
    }, target), target);
    for (const name of codexLoginEnvStrip(target)) delete env[name];
    // Behind the proxy NODE_USE_ENV_PROXY=1 makes Node 22 print its experimental-EnvHttpProxyAgent
    // warning on every node process's stderr — the Codex npm launcher's and every node child a
    // shell command starts. Gateway-owned and set LAST: NODE_OPTIONS is a reserved name a channel
    // secret can never carry (channel-env.js, re-filtered by safeSpawnEnv above) and it is not in
    // the host passthrough list, so there is nothing of anyone else's to merge. The image's Node 24
    // accepts --disable-warning in NODE_OPTIONS.
    applyCodexProviderEnv(env, provider);
    if (env.CG_EGRESS === "proxy") env.NODE_OPTIONS = CODEX_PROXY_NODE_OPTIONS;
    return env;
  }
  const hostEnv = buildChildEnv({
    ...safeSpawnEnv(extraEnv),
    ...browserSpawnEnv(browserNamespace),
    NODE_USE_ENV_PROXY: "1",
  }, source);
  if (isDedicatedCodex(target?.meta) || isChannelCodex(target?.meta)) {
    hostEnv.CODEX_HOME = dedicatedCodexLogin(target?.meta)?.home || channelCodexHome(target.meta.channelId);
    delete hostEnv.OPENAI_API_KEY;
    delete hostEnv.CODEX_API_KEY;
    delete hostEnv.OPENAI_BASE_URL;
    delete hostEnv.OPENAI_ORG_ID;
    delete hostEnv.OPENAI_PROJECT_ID;
  }
  if (provider) {
    applyCodexProviderEnv(hostEnv, provider);
    // The license's own directory, never the operator's CODEX_HOME: its sessions stay apart and
    // the operator's ChatGPT sign-in is not in reach of a third-party server's run.
    hostEnv.CODEX_HOME = provider.home;
  }
  return hostEnv;
}

// Write the relayed Codex login into an isolated runtime's HOME. → null when placed, else the
// operator-facing sentence. The credential module is imported lazily: it reaches the egress grants
// (and the database) that a host-only or test import of this runner must not pull in.
export async function installRelayedCodexLogin(target, deps = null) {
  if (typeof target?.runtime?.writeHomeFile !== "function") {
    return "this runtime cannot hold a relayed Codex sign-in (no writeHomeFile)";
  }
  if ((target.container?.mounts || []).some((mount) => mount.kind === (isDedicatedCodex(target?.meta) ? "codex-eu-auth" : "codex-auth"))) {
    return "the container still mounts the shared Codex sign-in file; it is recreated on the next run";
  }
  const credential = deps?.credential || (await import("../gateway/egress/grants.js")).containerCodexCredential;
  const relayed = await credential({ target, channelId: target?.meta?.channelId || "" });
  if (!relayed?.authJson) return `${CODEX_CONTAINER_LOGIN_PREFIX}${relayed?.error || "the gateway has no Codex sign-in to relay"}. Run \`codex login\` in the selected Codex home on the gateway host.`;
  await target.runtime.writeHomeFile(target, { file: `${containerPaths(target).codexHome}/auth.json`, body: relayed.authJson });
  return null;
}
export const CODEX_CONTAINER_LOGIN_PREFIX = "This channel runs in a container, but ";

function commandError(message, details = {}) {
  const err = new Error(message);
  err.details = details;
  return err;
}


export async function runCodex({
  cwd,
  prompt,
  extraEnv = {},
  browserNamespace = "",
  sessionId,
  isNewSession,
  forkSourceSessionId = "",
  // No rollout written: the gateway's own restricted utility turn (engines/utility-turn.ts).
  ephemeral = false,
  dangerouslySkip = false,
  writable = false,
  networkMode = "off",
  clean = false,
  autoApprove = false,
  composioUserEndpoint = null,
  composioEndpoint = null,
  composioUserToken = "",
  composioToken = "",
  makeToolboxUrl = "",
  makeToolboxKey = "",
  customMcps = {},
  codexMcpPolicy = null,
  gatewayCapability = "",
  gatewayFsRoot = "",
  gatewayWorkspaceRoot = "",
  progressReport = false,
  model = "",
  effort = "",
  codexStateDir = "",
  personalSkills = null,
  pluginSkills = null,
  attachments = [],
  // Where this turn runs (src/runtimes/): normally the channel container; a sudo thread uses host.
  target = null,
  // Per-run ENGINE-FACING files (the -o answer file, the secret bundle) for an isolated target:
  // a host directory bind-mounted at the IDENTICAL absolute path, so both sides name it the same
  // way. Null/absent keeps today's host locations (gatewayRoot()/tmp and runTmpDir()).
  artifactDir = null,
  runId = "",
  timeoutMs = 10 * 60 * 1000,
  maxSilenceMs = null,
  resourceRecoveryMs = 15_000,
  signal = null,
  onDelta = null,
  onEvent = null,
  onSessionResolved = null,
  // TEST SEAM: { credential } replaces containerCodexCredential (src/gateway/egress/grants.js).
  codexRelayDeps = null,
  // A provider license's routing (engines/license-adapters.js): `{ config, env, strip, home }`.
  // Its credential is an environment variable the adapter resolved (a placeholder in a
  // container), so no Codex sign-in is checked, relayed or written for such a run.
  provider = null,
}) {
  // Sign-in is checked BEFORE anything is spawned. A logged-out Codex is not reliably a fast
  // failure — depending on build and credential shape it can sit there refreshing or waiting,
  // producing no JSONL at all, which the watchdog (correctly) reads as a live-but-quiet turn and
  // the user reads as a hang. Classified here, the turn is a replay-safe `authentication` failure
  // before any work exists to lose, so the orchestrator diverts it to the other harness with a
  // visible reason. The probe fails OPEN: only a positively absent/empty credential lands here.
  const runtime = runtimeTargetOr(target, cwd);
  if (!isDedicatedCodex(runtime?.meta) && isChannelCodex(runtime?.meta)) {
    const { requireEnterpriseFeature } = await import("../ee/feature-entitlements.js");
    requireEnterpriseFeature("channelCodexLogin");
  }
  const isolated = isIsolatedTarget(runtime);
  if (isolated && !artifactDir) {
    throw commandError("Codex container runs require an artifact directory", { engine: "codex", providerError: false });
  }
  // The container backend owns its copied login. A direct host run reads the exact CODEX_HOME the
  // CLI will use, preserving the same fail-open credential semantics as every other probe.
  let credentialFailure = null;
  if (provider) {
    // Checked by the license's adapter before this call; the default account's login is not this run's.
  } else if (isolated && typeof runtime.runtime.credentialError === "function") {
    credentialFailure = await runtime.runtime.credentialError(runtime, dedicatedCodexLogin(runtime?.meta)?.id || (runtime?.meta?.engine === "codex-channel" ? "codex-channel" : "codex"));
  } else if (!isolated) {
    const channelHome = dedicatedCodexLogin(runtime?.meta)?.home || (isChannelCodex(runtime?.meta) ? channelCodexHome(runtime.meta.channelId) : "");
    const state = await readCodexAuthState({ codexHome: channelHome || codexStateDir, hostCodexHome: channelHome || undefined, env: channelHome ? { CODEX_HOME: channelHome } : process.env });
    if (state.known && !state.authenticated) credentialFailure = describeCodexAuth(state);
  }
  // Behind the egress proxy the container has no Codex login of its own: it gets the channel's
  // ACCESS-ONLY auth.json (a JWT-shaped relay placeholder, no refresh token — see
  // src/gateway/codex-token-relay.js), written into its HOME volume right here, before every spawn,
  // so the claims it carries follow the daemon's current token. Failing to place it is a
  // credential failure like any other: replay-safe, before any work exists to lose.
  if (!provider && !credentialFailure && isolated && (isDedicatedCodex(runtime?.meta) || isChannelCodex(runtime?.meta) ? egressActive(runtime) : runtime.container?.credentialMode?.codex === "relay")) {
    credentialFailure = await installRelayedCodexLogin(runtime, codexRelayDeps).catch((error) => `Codex could not be signed in inside the container: ${error?.message || error}`);
  }
  // A backend may answer with an Error or with the sentence itself; both mean the same thing here.
  const authDetail = typeof credentialFailure === "string" ? credentialFailure : String(credentialFailure?.message || "");
  if (authDetail) {
    throw commandError(String(authDetail), {
      engine: "codex",
      providerError: true,
      providerCode: "",
      providerStatus: null,
      providerKind: "authentication",
      requestedModel: model,
      replaySafe: true,
      toolUseCount: 0,
    });
  }

  // Different gateway keys can still point at the same provider thread. Serializing on the actual
  // resume id keeps the cumulative baseline single-valued and prevents divergent interleaved
  // branches. Fresh locally minted ids are already stable within their gateway thread.
  const releaseSession = await acquireKeyedLock("codex-session", sessionId || `fresh:${cwd}`, { signal });
  const accountingStartedAt = Date.now();
  const usageReader = createCodexUsageReader(runtime, codexStateDir);
  let scratch = null;
  try {
  const usageSnapshot = isNewSession
    ? { file: "", offset: 0, total: {}, model: "" }
    : await usageReader.snapshot(sessionId);
  // Per-run scratch dir (mkdtemp → mode 0700) and the secret bundle are ENGINE-FACING: the CLI
  // writes the answer to the -o file and the secret bridges read the bundle, so both live in the
  // run's artifact dir — bind-mounted at the identical absolute path — never under the gateway
  // root, which a container is deliberately denied.
  //
  // That directory is writable from inside the container, as the daemon's own uid. So the scratch
  // dir is created and PINNED here (shared-files.ts), and the answer is later read through that
  // descriptor, never by path: a link planted on the answer file, on the run directory or on
  // `tmp` — to the operator's keys, say — must never be read back as this turn's reply.
  const scratchRoot = artifactDir || gatewayRoot();
  scratch = makeSharedTempDir(scratchRoot, "tmp", "run-");
  const scratchDir = path.join(scratchRoot, "tmp", scratch.name);
  const outName = `cg-codex-${randomUUID()}.txt`;
  const outFile = path.join(scratchDir, outName);
  const secretRoot = artifactDir || runTmpDir();
  const secretDir = artifactDir ? path.join(artifactDir, "run") : runTmpDir();
  const bundle = codexSecretBundle({ isolated, gatewayCapability, composioUserToken, composioToken, makeToolboxKey, customMcps });
  const secretBundlePath = !clean && Object.values(bundle).some(Boolean)
    ? path.join(secretDir, `cg-codex-secrets-${randomUUID()}.json`)
    : "";
  if (secretBundlePath) writeSharedFile(secretRoot, secretBundlePath, JSON.stringify(bundle), { mode: 0o600 });
  // The `http_headers_helper` scripts the argv names: written here because buildCodexArgs stays a
  // pure argv builder. They carry no credential of their own — each one reads its entry out of the
  // 0600 bundle above — but they are still per-run files, created and removed with it.
  const headerHelpers = [];
  const args = buildCodexArgs({ prompt, sessionId, isNewSession, forkSourceSessionId, ephemeral, cwd, dangerouslySkip, writable, networkMode, clean, autoApprove, composioUserEndpoint, composioEndpoint, composioUserToken, composioToken, makeToolboxUrl, makeToolboxKey, customMcps, secretBundlePath, codexMcpPolicy, gatewayCapability, gatewayFsRoot, gatewayWorkspaceRoot, progressReport, model, effort, codexStateDir, personalSkills, pluginSkills, attachments, target: runtime, outFile, headerHelpers, provider });
  for (const spec of headerHelpers) {
    writeSharedFile(secretRoot, spec.path, headerHelperSource({ ...spec, bundlePath: secretBundlePath }), { mode: 0o700 });
  }
  const removeRunFiles = () => {
    try { removeSharedPath(scratchRoot, scratchDir); } catch { /* best effort: the stale-file sweep is the backstop */ }
    for (const file of [secretBundlePath, ...headerHelpers.map((spec) => spec.path)].filter(Boolean)) {
      try { removeSharedPath(secretRoot, file); } catch { /* as above */ }
    }
  };

  return await new Promise((resolve, reject) => {
    // Minimal allowlisted env — the sandbox can't hide the child's own environment (see child-env.js).
    // detached → own process group, so kills take the MCP grandchildren too (see util/proc.js).
    const child = trackEngineChild(spawnEngineChild(runtime, {
      cmd: "codex",
      args,
      cwd,
      env: buildCodexEnv({ extraEnv, browserNamespace, target: runtime, provider }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      runId: runId || newRunId("run"),
      kind: "turn",
      dropCapabilities: codexSpawnDropsCapabilities({ target: runtime, cwd, dangerouslySkip, writable }),
    }), { engine: "codex", kind: "cold" });

    let stdout = "";
    let stderr = "";
    let buffer = "";
    let deltaText = "";
    let answerText = "";
    let phasedAnswerText = "";
    let hasMessagePhase = false;
    const messagePhases = new Map();
    let completed = false;
    const answerState = createCodexProgressState();
    const phasedAnswerState = createCodexProgressState();
    // Per-run, because the only cross-event state a mapping needs is where the previous assistant
    // message segment ended (see codexMessageDelta in codex-events.ts).
    const progressState = createCodexProgressState();
    let resolvedSessionId = sessionId;
    let usage = null;
    let raw = null;
    let turnError = null;
    let reconnectError = null;
    let toolUseCount = 0;
    const pendingTools = new Map();
    let timedOut = false;
    let liveFailure = null;
    let resourceTimer = null;
    let resourceSnapshot = { unavailable: true };
    let resourceObserved = false;
    let resourceGeneration = 0;
    let lastSuccessfulCommandAt = 0;
    let closing = false;
    const clearResourceTimer = () => { clearTimeout(resourceTimer); resourceTimer = null; };
    let stderrBuffer = "";
    let lastNote = "";
    let lastNoteAt = 0;
    const startedAt = Date.now();
    // The state each child's card row was last given ("running" | "completed:<tokens>:<ms>"), by the child's own
    // thread id. `codex exec --json` reports collaboration as ONE anonymous `wait` item and nothing
    // when a child finishes, so both the identity and the lifecycle come from the children's
    // rollouts (see announceChildAgents). This map is what makes a repeated scan emit only CHANGES,
    // and what tells the parent-close pass which rows were already closed live.
    const childStates = new Map();
    let childScan = Promise.resolve();
    let childPollTimer = null;
    const childPollMs = codexChildPollMs();
    const clearChildPoll = () => { clearTimeout(childPollTimer); childPollTimer = null; };
    let inspectionWarning = false;
    const warnInspection = () => {
      if (inspectionWarning) return;
      inspectionWarning = true;
      try { onEvent?.({ kind: "engine_note", source: "codex", text: "Codex usage inspection is unavailable; subagent details and accounting may be incomplete." }); } catch { /* status only */ }
    };

    // Open a row per spawned child, and close it the moment that child's own rollout says it
    // finished. Triggered by a collaboration item — the one signal stdout gives that children
    // exist — then re-polled while any child is still running, because a parent waiting on ALL of
    // its children prints nothing when the first one finishes. Serialized, so two triggers in a
    // row never scan the same rollouts twice and emit a change twice. Purely additive: a failed
    // scan leaves every row exactly as it was. Live closes carry no billing; the usage ledger
    // still comes only from the parent-close accounting below.
    const announceChildAgents = () => {
      if (!resolvedSessionId || closing) return;
      clearChildPoll();
      childScan = childScan.then(async () => {
        const children = await usageReader.children({
          rootSessionId: resolvedSessionId,
          startedAtMs: accountingStartedAt,
        }).catch(() => { warnInspection(); return []; });
        for (const thread of children) {
          const status = thread.status === "completed" ? "completed" : "running";
          // A finished child can be handed more work (a later `task_started` in its own rollout),
          // so a closed row reopens, and closes again with its NEW metrics; only a change is emitted.
          const state = status === "completed" ? `completed:${thread.tokens || 0}:${thread.durationMs || 0}` : "running";
          if (childStates.get(thread.sessionId) === state) continue;
          childStates.set(thread.sessionId, state);
          try {
            onEvent?.({
              kind: "agent_activity",
              id: thread.sessionId,
              engine: "codex",
              ...(thread.name ? { name: thread.name } : {}),
              status,
              ...(status === "completed" && thread.durationMs ? { elapsedMs: thread.durationMs } : {}),
              ...(status === "completed" && thread.tokens ? { tokens: thread.tokens } : {}),
            });
          } catch {
            /* a status callback must never end a live run */
          }
        }
        if (!closing && [...childStates.values()].includes("running")) {
          clearChildPoll();
          childPollTimer = setTimeout(() => { childPollTimer = null; announceChildAgents(); }, childPollMs);
          childPollTimer.unref?.();
        }
      }).catch(() => {});
    };

    const onAbort = () => {
      signalEngineChild(child, "SIGTERM");
      setTimeout(() => signalEngineChild(child, "SIGKILL"), 800).unref();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    // Quiet ≠ dead: while the model thinks or the provider backs off after a rate limit, Codex
    // emits nothing. Report those stretches and keep waiting; end the turn only if the process is
    // gone or the absolute silence budget is exhausted.
    let silenceMs = 0;
    const watchdog = createStallWatchdog({
      timeoutMs,
      maxSilenceMs: maxSilenceMs ?? timeoutMs * DEFAULT_SILENCE_WINDOWS,
      isAlive: () => probeEngineChild(child),
      onQuiet: ({ silentMs, livenessMs }) => {
        try {
          onEvent?.({ kind: "quiet", silentMs, livenessMs, source: "codex" });
        } catch {
          /* a status callback must never end a live run */
        }
      },
      onKill: ({ silentMs }) => {
        timedOut = true;
        silenceMs = silentMs;
        onAbort();
      },
    });

    const handleLine = (line) => {
      const p = parseJsonLine(line);
      if (!p) return;
      const messageId = p.item?.id || p.item_id || p.itemId;
      const explicitPhase = p.item?.phase ?? p.phase;
      if (p.type === "turn.completed" || (p.type === "item.completed" && codexItemKey(p.item?.type) === "commandexecution" && p.item?.exit_code === 0)) {
        clearResourceTimer();
        resourceObserved = false;
        resourceGeneration += 1;
        lastSuccessfulCommandAt = Date.now();
      }
      if (messageId && explicitPhase) messagePhases.set(messageId, explicitPhase);
      if (codexItemMayExecuteTool(p.item)) {
        if (p.type === "item.started") {
          toolUseCount += 1;
          if (messageId) pendingTools.set(messageId, p.item.type);
        } else if (p.type === "item.completed") {
          if (toolUseCount === 0) toolUseCount = 1;
          pendingTools.delete(messageId);
        }
      }
      switch (p.type) {
        case "thread.started":
          if (p.thread_id) {
            resolvedSessionId = p.thread_id;
            // A first turn can be stopped before any result exists. Publish the native id now
            // so the gateway's Stop/resume controls never retain its provisional UUID.
            onSessionResolved?.(resolvedSessionId);
          }
          break;
        case "turn.completed":
          completed = true;
          // Only an explicit successful turn recovers a preceding CLI retry notice. A terminal
          // failure stays authoritative even if the CLI later emits a completion event.
          reconnectError = null;
          // Token usage (best-effort across schema variants).
          usage = p.usage || p.turn?.usage || usage;
          raw = p;
          break;
        case "turn.failed":
          turnError = codexTurnError(p);
          usage = p.usage || p.turn?.usage || usage;
          break;
        case "error": {
          const failure = codexTurnError(p);
          // Codex emits reconnect progress as `error`, even when its retry succeeds. Keep only
          // that narrow notice separate: an arbitrary provider error is still a terminal verdict.
          if (failure.details.providerKind === "transient" && /^reconnecting\b/i.test(failure.message)) {
            reconnectError = failure;
          } else {
            turnError = failure;
          }
          usage = p.usage || p.turn?.usage || usage;
          break;
        }
        default: {
          // A collaboration item is stdout's ONLY sign that children exist: multi-agent v2 sends an
          // anonymous `wait` (no receivers, no `agents_states`), and the spawn call never reaches
          // this stream at all. Use it as the cue to go and read who those children are.
          if (codexIsCollabItem(p.item)) announceChildAgents();
          // Best-effort live progress for Slack; final answer content still comes from outFile.
          const progress = progressFromCodexEvent(p, progressState);
          const phase = explicitPhase || messagePhases.get(messageId);
          if (progress?.delta || (phase && codexItemKey(p.item?.type) === "agentmessage")) {
            // Commentary remains live progress, never a final answer. Older CLI releases omit
            // phase entirely; their text stays compatible once turn.completed proves success.
            if (phase) hasMessagePhase = true;
            if (!phase || phase === "final" || phase === "final_answer") {
              const answer = progressFromCodexEvent(p, answerState);
              if (answer?.delta) answerText = appendTail(answerText, answer.delta, MAX_RETAINED);
            }
            if (phase === "final" || phase === "final_answer") {
              const answer = progressFromCodexEvent(p, phasedAnswerState);
              if (answer?.delta) phasedAnswerText = appendTail(phasedAnswerText, answer.delta, MAX_RETAINED);
            }
          }
          if (progress?.delta) {
            deltaText = appendTail(deltaText, progress.delta, MAX_RETAINED); // fallback content only — outFile is authoritative
            onDelta?.(progress.delta);
          }
          for (const event of [progress?.event, ...(progress?.events || [])]) {
            if (!event) continue;
            // A collaboration item that names a child (send_input, wait) can reopen its row; the
            // close pass below must then close it again rather than trust the earlier live close.
            if (event.kind === "agent_activity" && event.status === "running") {
              for (const id of [event.id, ...(event.aliasIds || [])].filter(Boolean).map(String)) {
                if (childStates.has(id)) childStates.set(id, "running");
              }
            }
            onEvent?.(event);
          }
        }
      }
    };

    // Codex talks about its own health on stderr. Two jobs here: keep the user's status row
    // honest about what a quiet turn is waiting on, and END a turn whose credential is gone
    // instead of letting it heartbeat "starting" until somebody presses stop.
    const handleStderrLine = (line) => {
      if (!line || NODE_RUNTIME_NOISE_RE.test(line)) return;
      const note = codexDiagnosticLine(line);
      // First one immediately (it is the one that explains a stall), then at most one per window:
      // a retry loop whose text changes every attempt would otherwise redraw the Slack row as
      // fast as the CLI can log.
      const now = Date.now();
      if (note && note !== lastNote && (lastNoteAt === 0 || now - lastNoteAt >= NOTE_INTERVAL_MS)) {
        lastNote = note;
        lastNoteAt = now;
        try {
          onEvent?.({ kind: "engine_note", source: "codex", text: note });
        } catch {
          /* a status callback must never end a live run */
        }
      }
      const diagnosticAt = Date.parse(/^\S+/.exec(line)?.[0] || "");
      // stdout/stderr are separate pipes. A successful command may arrive before an OLDER
      // timestamped failure log. Treat that as possible recovery, never kill on stale evidence.
      const recoveredDiagnostic = lastSuccessfulCommandAt > 0 && Number.isFinite(diagnosticAt) && diagnosticAt <= lastSuccessfulCommandAt;
      if (!completed && !resourceObserved && !recoveredDiagnostic && isCodexResourceFailure(line)) {
        resourceObserved = true;
        resourceSnapshot = { unavailable: true };
        const generation = ++resourceGeneration;
        // Capture where the engine runs, before killing it. A failed or slow probe never changes
        // the recovery deadline. Optional backends cannot leak arbitrary fields into the log.
        Promise.resolve().then(() => runtime.runtime.inspectResources?.(runtime, {
          pid: child.pid, runId: child.runtime?.runId || "",
        })).then((value) => { if (generation === resourceGeneration) resourceSnapshot = resourceSnapshotFacts(value); }).catch(() => {});
        if (!closing) resourceTimer = setTimeout(() => {
          resourceTimer = null;
          if (closing || completed || signal?.aborted) return;
          liveFailure = { kind: "runtime_resource" };
          onAbort();
        }, Math.max(1, resourceRecoveryMs));
        resourceTimer?.unref?.();
      }
      if (liveFailure || classifyCodexLiveStderr(line) !== "authentication") return;
      // Only while the turn provably has nothing to lose. Once a tool ran or text streamed, a log
      // line never ends the run — and never makes it replayable on the other harness.
      if (toolUseCount > 0 || deltaText.trim()) return;
      liveFailure = { kind: "authentication", line: note };
      onAbort();
    };

    // Optional chaining: a backend whose environment is unavailable returns a child-shaped object
    // that emits "error" and carries no streams (runtimes/contract.js).
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      watchdog.touch();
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
      // Liveness, NOT progress (see watchdog.js): counting stderr as activity would reset the
      // silence budget every time the CLI logged a retry, making a wedged-but-chatty process —
      // the classic expired-credential retry loop — immortal.
      watchdog.touchLiveness();
      stderr = appendTail(stderr, chunk, MAX_RETAINED);
      stderrBuffer += chunk;
      let i = stderrBuffer.indexOf("\n");
      while (i !== -1) {
        handleStderrLine(stderrBuffer.slice(0, i).trim());
        stderrBuffer = stderrBuffer.slice(i + 1);
        i = stderrBuffer.indexOf("\n");
      }
      if (stderrBuffer.length > 4_000) { handleStderrLine(stderrBuffer.trim()); stderrBuffer = ""; }
      else if (isCodexResourceFailure(stderrBuffer)) handleStderrLine(stderrBuffer.trim());
    });

    child.on("error", (err) => {
      closing = true;
      clearResourceTimer();
      clearChildPoll();
      watchdog.stop();
      removeRunFiles();
      reject(commandError(processFailureMessage("Codex", { spawnError: err, diagnostic: withoutNodeRuntimeNoise(stderr), pendingToolNames: [...pendingTools.values()] }), {
        stderr: stderr.slice(0, 4000),
        exitCode: null,
        signal: null,
      }));
    });

    child.on("close", async (code, exitSignal) => {
      closing = true;
      clearResourceTimer();
      clearChildPoll();
      watchdog.stop();
      if (buffer.trim()) handleLine(buffer.trim());
      if (stderrBuffer.trim()) { handleStderrLine(stderrBuffer.trim()); stderrBuffer = ""; }

      // The output file is answer content, never proof that the process finished successfully.
      let finalText = "";
      try {
        // Through the directory pinned before the engine started, and only a regular file: what
        // the container left on this name can be anything, including a link out of the mount.
        finalText = (readInSharedDir(scratch.dir, outName)?.toString("utf8") || "").trim();
      } catch {
        /* no file (failed turn) */
      }
      removeRunFiles();

      // Failed turns often have no terminal usage event. Inspect their rollouts through the same
      // runtime reader as successful turns before choosing the outcome, including child spend.
      let accounting;
      let terminalUsage = usage || {};
      try {
        // The reducer compares request rows with a cumulative counter. A failed CLI may omit
        // that counter from stdout; its latest rollout snapshot supplies the same evidence.
        if (!usage) terminalUsage = (await usageReader.snapshot(resolvedSessionId)).total || {};
        accounting = await usageReader.root({
          sessionId: resolvedSessionId,
          snapshot: usageSnapshot,
          terminalUsage,
          configuredModel: model,
          startedAtMs: accountingStartedAt,
        });
      } catch {
        warnInspection();
        accounting = {
          usage: subtractCodexTokenUsage(terminalUsage, usageSnapshot.total || {}),
          requests: [],
          exactRequests: false,
          model: model || usageSnapshot.model || "",
          sourceId: `codex-turn:${resolvedSessionId}:${Math.floor(accountingStartedAt / 1000)}`,
          startedAt: new Date(accountingStartedAt).toISOString(),
          endedAt: new Date().toISOString(),
        };
      }
      const accountingEndedAt = Date.now();
      const children = await usageReader.accounting({
        rootSessionId: resolvedSessionId,
        startedAtMs: accountingStartedAt,
        endedAtMs: accountingEndedAt,
      }).catch(() => { warnInspection(); return []; });
      // A turn that attempted ANY tool, or already streamed text, may have mutated something — it
      // is never replayed, whatever the provider said. `didWork` is the single proof every failure
      // path below shares.
      const didWork = toolUseCount > 0 || Boolean(deltaText.trim()) || Boolean(finalText);
      const failureDetails = {
        engine: "codex",
        partialContent: finalText || deltaText,
        incompleteTurn: true,
        sessionId: resolvedSessionId,
        usage: accounting.usage,
        result: {
          content: finalText || deltaText,
          sessionId: resolvedSessionId,
          usage: accounting.usage,
          usageRequests: accounting.requests,
          contextTokens: accounting.context?.tokens || 0,
          contextWindow: accounting.context?.window || 0,
          usageAccounting: { root: accounting, children },
          runtimeModel: accounting.model || model || "",
          costUSD: null,
          durationMs: Date.now() - startedAt,
          toolUseCount,
          raw,
          engine: "codex",
        },
        durationMs: Date.now() - startedAt,
        toolUseCount,
        replaySafe: false,
        exitCode: code,
        signal: exitSignal || null,
      };
      if (!signal?.aborted && (liveFailure?.kind === "runtime_resource" || (resourceObserved && !completed && code !== 0))) {
        return reject(commandError("Codex could not create a tool process because runtime resources were unavailable. Check process/thread limits and running jobs before retrying.", {
          ...failureDetails, engine: "codex", errorCode: "ENGINE_RESOURCE_EXHAUSTED",
          processEnded: true, resourceSnapshot, replaySafe: false,
          stderr: stderr.slice(0, 4000),
        }));
      }
      if (timedOut) {
        // A wedged turn is still worth classifying: the reason it went quiet is usually sitting in
        // the stderr we buffered. Naming it turns an opaque "no output" into an actionable
        // failure the orchestrator can fail over on (when nothing ran), instead of a dead end.
        // `source: "stderr"` — a log, not a verdict: only the explicit limit/auth phrasings count,
        // never the transient wording, so a wedge that already spent the whole silence budget is
        // not replayed for another one on the strength of a recovered retry line.
        const wedgedKind = classifyCodexFailure({ message: stderr, source: "stderr" });
        const waited = describeSilence(silenceMs || timeoutMs);
        if (wedgedKind && wedgedKind !== "model_rejected") {
          return reject(commandError(`${codexProcessFailureMessage(wedgedKind, stderr)} (no output for ${waited})`, {
            ...failureDetails,
            engine: "codex",
            providerError: true,
            providerCode: "",
            providerStatus: null,
            providerKind: wedgedKind,
            stderr: stderr.slice(0, 4000),
            requestedModel: model,
            replaySafe: !didWork,
            toolUseCount,
          }));
        }
        const wedgedNote = codexDiagnosticLine(stderr);
        return reject(commandError(
          `Codex produced no output for ${waited} — giving up${wedgedNote ? ` (last diagnostic: ${wedgedNote})` : ""}`,
          { ...failureDetails, stderr: stderr.slice(0, 4000) },
        ));
      }
      if (signal?.aborted) {
        return reject(Object.assign(commandError("Codex run was stopped before it finished.", {
          ...failureDetails,
          stderr: stderr.slice(0, 4000),
          exitCode: code,
          signal: exitSignal || null,
        }), { name: "AbortError" }));
      }
      // Credential loss caught on stderr mid-run (see handleStderrLine): the process was ended on
      // purpose, so report the classified failure rather than the exit code that ending produced.
      if (liveFailure) {
        return reject(commandError(codexProcessFailureMessage(liveFailure.kind, liveFailure.line || stderr), {
          ...failureDetails,
          engine: "codex",
          providerError: true,
          providerCode: "",
          providerStatus: null,
          providerKind: liveFailure.kind,
          stderr: stderr.slice(0, 4000),
          requestedModel: model,
          replaySafe: !didWork,
          toolUseCount,
          exitCode: code,
          signal: exitSignal || null,
        }));
      }
      const terminalError = turnError || reconnectError;
      if (terminalError) {
        const turnError = terminalError;
        const replaySafe = REPLAY_SAFE_KINDS.includes(turnError.details.providerKind) && !didWork;
        return reject(commandError(turnError.message, {
          ...failureDetails,
          ...turnError.details,
          stderr: stderr.slice(0, 4000),
          requestedModel: model,
          replaySafe,
          toolUseCount,
        }));
      }
      if (code !== 0 || exitSignal) {
        // Some Codex builds print the limit/auth notice on stderr and exit nonzero WITHOUT emitting
        // a JSON error event. Classify that too, so the same actionable message and failover path
        // apply instead of an opaque "Codex exited with code 1". Same `source: "stderr"` rule as
        // the wedge above: an unexplained exit whose log merely mentions a timeout or a reset is
        // an ordinary process failure, not a provider outage to replay.
        const kind = classifyCodexFailure({ message: stderr, source: "stderr" });
        if (kind && kind !== "model_rejected") {
          return reject(commandError(codexProcessFailureMessage(kind, stderr), {
            ...failureDetails,
            engine: "codex",
            providerError: true,
            providerCode: "",
            providerStatus: null,
            providerKind: kind,
            stderr: stderr.slice(0, 4000),
            requestedModel: model,
            replaySafe: !didWork,
            toolUseCount,
            exitCode: code,
            signal: exitSignal || null,
          }));
        }
        return reject(commandError(processFailureMessage("Codex", { code, signal: exitSignal, diagnostic: withoutNodeRuntimeNoise(stderr), pendingToolNames: [...pendingTools.values()] }), {
          ...failureDetails,
          stderr: stderr.slice(0, 4000),
          exitCode: code,
          signal: exitSignal || null,
          engine: "codex",
          runtime: runtime.backend,
          processEnded: true,
          ...midToolKillDetails({ code, signal: exitSignal, pendingToolNames: [...pendingTools.values()] }),
        }));
      }

      if (!completed) {
        return reject(commandError("Codex stopped before reporting that the turn completed.", {
          ...failureDetails,
          stderr: stderr.slice(0, 4000),
          runtime: runtime.backend,
          processEnded: true,
        }));
      }

      // Let any in-flight live announcement land FIRST. A "running" row that arrived after the
      // terminal one below would reopen a child that has already finished.
      await childScan;
      // Close each child's row with what only the rollouts know: its name, how long it ran and what
      // it spent. A child announced live gets its own row updated (same thread id); one that only
      // the accounting pass found opens its row here rather than staying invisible. A child the live
      // scan already closed with exactly these metrics is not closed twice; one that was reopened
      // since (more work, or a stdout collaboration item naming it) or whose final numbers differ is
      // closed again here. Its spend is billed once, through `children` below.
      for (const thread of children) {
        const finalState = `completed:${thread.usage?.total_tokens || 0}:${thread.durationMs || 0}`;
        if (childStates.get(thread.sessionId) === finalState) continue;
        try {
          onEvent?.({
            kind: "agent_activity",
            id: thread.sessionId,
            engine: "codex",
            ...(thread.name ? { name: thread.name } : {}),
            status: "completed",
            ...(thread.durationMs ? { elapsedMs: thread.durationMs } : {}),
            ...(thread.usage?.total_tokens ? { tokens: thread.usage.total_tokens } : {}),
          });
        } catch {
          /* a status callback must never fail a finished turn */
        }
      }

      resolve({
        content: hasMessagePhase ? (phasedAnswerText ? finalText || phasedAnswerText : "") : (finalText || answerText || ""),
        sessionId: resolvedSessionId,
        usage: accounting.usage,
        usageRequests: accounting.requests,
        contextTokens: accounting.context?.tokens || 0,
        contextWindow: accounting.context?.window || 0,
        usageAccounting: { root: accounting, children },
        runtimeModel: accounting.model || model || "",
        costUSD: null, // Codex doesn't report a dollar cost
        durationMs: Date.now() - startedAt,
        // Codex has no terminal subtype to report, so only the step count travels — enough for an
        // answerless turn's notice (run.js) to say how much work ran before the silence.
        toolUseCount,
        raw,
      });
    });
  });
  } finally {
    scratch?.dir.close();
    releaseSession();
  }
}
