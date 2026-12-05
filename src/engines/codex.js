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
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { argvSafePrompt } from "./contract.js";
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
import { isProgressReportTool, normalizeProgressReport } from "./progress-report.js";
import { isReplyBlocksTool } from "../platforms/reply-blocks.ts";
import { normalizeReplyBlocks } from "../platforms/slack.js";
import { thinkingSummary } from "./stream.js";
import { createStallWatchdog, describeSilence, DEFAULT_SILENCE_WINDOWS } from "./watchdog.js";
import { redactLogValue } from "../util/redact.js";
import { conciseProcessDiagnostic, midToolKillDetails, embeddedJsonObject, plainFailureText, processFailureMessage } from "../util/process-outcome.js";
import { acquireKeyedLock } from "../util/keyed-lock.js";
import { createCodexUsageReader, subtractCodexTokenUsage } from "./codex-usage.js";
import { MCP_STARTUP_TIMEOUT_SECONDS } from "./mcp-timeouts.js";
import { gatewayRoot, runTmpDir, runtimeSocketFile } from "../config/paths.js";
import { readCodexAuthState, describeCodexAuth } from "./codex-auth.js";
import { channelCodexHome, dedicatedCodexLogin, isDedicatedCodex, isChannelCodex } from "../gateway/channel-codex-paths.js";
import { planMcpServers } from "../gateway/mcp-plan.ts";
import { CODEX_NO_TELEMETRY } from "./codex-telemetry.js";

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i;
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
function helperScriptArgv(helper) {
  return helper.args?.length ? [...helper.args] : [helper.command];
}

// Where the per-run `http_headers_helper` for one remote MCP server lives: beside the run's secret
// bundle, in the artifact dir both sides of the container name identically. `.cjs` on purpose —
// the file is written outside any package, and the extension is what fixes the module system.
export function headerHelperPath(secretBundlePath, serverName) {
  return `${String(secretBundlePath).replace(/\.json$/, "")}-${serverName}.headers.cjs`;
}

// The helper itself. Codex executes it at MCP startup and reads a JSON header map from stdout, so
// this is where the credential is resolved: out of the run's 0600 bundle, never from argv or the
// environment (which Codex persists into `.codex/shell_snapshots/*.sh`). Nothing secret is written
// into the script — only the bundle path and which entry to read.
export function headerHelperSource({ secretName, headerName, prefix = "", bundlePath }) {
  const literal = (value) => JSON.stringify(String(value));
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
// What the run's 0600 bundle holds. In a container it is ONLY the signed capability: the remote
// MCP credentials are relayed by the daemon (see addRelayedRemote), and the artifact dir the bundle
// lives in is readable by every process in the container. A sudo-host turn keeps the tokens its
// headers helpers read.
export function codexSecretBundle({ isolated = false, gatewayCapability = "", composioUserToken = "", composioToken = "", makeToolboxKey = "", customMcps = {} } = {}) {
  if (isolated) return { gatewayCapability };
  // Custom servers always use the daemon relay, even on the host: no custom values in artifacts.
  return { gatewayCapability, composioUserToken, composioToken, makeToolboxKey };
}

// Names that can ride in a `-c` dotted key path. TOML bare keys are exactly [A-Za-z0-9_-]; anything
// else needs quoting, and quoting a `-c` segment does not mean what it means in a TOML file.
const BARE_TOML_KEY = /^[A-Za-z0-9_-]{1,120}$/;

function tomlString(value) {
  return JSON.stringify(String(value));
}

function parseJsonLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

const MODEL_REJECTION_RE = /(?:\bmodel\b[^\n]{0,180}\b(?:not supported|unsupported|not available|unavailable|does not exist|not found|requires (?:a )?newer version|invalid)\b|\b(?:unsupported|invalid)\s+model\b)/i;
// `exec --json` can omit the native model_not_found metadata. Accept this exact ChatGPT
// refusal only as a provider event; generic unsupported-model prose and stderr are insufficient.
const CHATGPT_MODEL_REJECTION_RE = /^The '[^'\r\n]+' model is not supported when using Codex with a ChatGPT account\.$/;
// Codex plan/credit exhaustion, e.g. "You've hit your usage limit. Visit
// https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Aug 20th…".
// Like a model rejection this lands BEFORE any generation, so the turn did no work and is safe to
// replay on another harness.
const USAGE_LIMIT_RE = /(?:hit|reached|exceeded)[^.\n]{0,40}(?:usage|rate|quota|credit|spend|weekly|monthly|token)\s+limit|usage limit|rate limit(?:ed|s)?\b|quota exceeded|purchase more credits|out of credits|insufficient (?:credits|quota|balance|funds)|codex\/settings\/usage/i;
const AUTH_FAILURE_RE = /not logged in|log ?in (?:again|with)|sign ?in (?:again|to)|unauthori[sz]ed|invalid api key|authentication (?:failed|error)|expired (?:token|credential|session)|run `?codex login/i;

// Classify a Codex provider failure into the kinds the orchestrator knows how to act on. Only
// pre-generation rejections get a kind: a model-availability rejection is retryable with another
// model, and authentication / usage-limit failures are the operator-authorized cross-engine
// failover cases. Anything else stays an ordinary opaque failure.
// Provider-side failures worth retrying IN PLACE: the request never got a real answer. 5xx and 529
// (overloaded) are the textbook cases; 404 is listed on purpose — on 2026-09-03 the ChatGPT Codex
// backend answered every request with "404 Not Found: Unknown error" for a few minutes, and a
// retry ten seconds later was the right response, not a red error in the thread. A 400 is NOT
// here: it says the request itself was wrong, and a model rejection has its own kind above — that
// check runs first, so the 404 an OpenAI-style backend answers for a model that does not exist
// ("model_not_found") is a rejection, not an outage. Every 5xx qualifies via `>= 500`, so only the
// sub-500 members are listed.
const TRANSIENT_STATUSES = new Set([404, 408, 409, 425]);
// Codex names most of these as underscore codes in `error.type` (internal_server_error,
// response_stream_disconnected, http_connection_failed, retry_limit, …); the text is matched with
// underscores folded to spaces so one vocabulary covers both the code and the prose.
const TRANSIENT_FAILURE_RE = /unknown error|timed? ?out|ECONN(?:RESET|REFUSED|ABORTED)|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|network (?:error|failure)|stream (?:disconnected|failed)|connection (?:reset|refused|closed|error|failed)|reconnecting|overloaded|high load|at capacity|server (?:had an )?error|service unavailable|bad gateway|gateway time-?out|temporarily unavailable|internal (?:server )?error|too many failed attempts|retry limit/i;

// `source` says what `message` IS. "event" (default): one structured failure report — a JSON error
// event, a credential probe. "stderr": the process's accumulated log, which is not a verdict: it
// carries the CLI's own recovered retries ("stream disconnected … retrying", an "unexpected status
// 429" it got past) and boilerplate, so from a log only the explicit usage-limit / authentication
// phrasings count — never a status quoted in passing, never the transient wording. A wedge or an
// unexplained exit is therefore never replayed on the strength of its log; the in-place retry is
// decided from the event the provider actually answered with.
export function classifyCodexFailure({ message = "", providerType = "", status = 0, source = "event" } = {}) {
  const text = `${providerType} ${message}`;
  const fromLog = source === "stderr";
  // The HTTP status often travels only in the prose ("unexpected status 404 Not Found: …") — but
  // not in a "Reconnecting... 2/5 (unexpected status 429 …)" progress line, which reports a
  // failure the CLI is still retrying: transient by definition, whatever status it quotes.
  const quoted = fromLog || /\breconnecting\b/i.test(message) ? null : /unexpected status (\d{3})\b/i.exec(message);
  const httpStatus = Number(status) || (quoted ? Number(quoted[1]) : 0);
  if (!fromLog && CHATGPT_MODEL_REJECTION_RE.test(message)) return "model_rejected";
  if ((httpStatus === 400 || httpStatus === 404 || /invalid[_ -]?request|model[_ -]?not[_ -]?found/i.test(providerType)) && MODEL_REJECTION_RE.test(message)) return "model_rejected";
  if (httpStatus === 429 || /rate[_ -]?limit|quota|insufficient[_ -]?quota|usage[_ -]?limit/i.test(providerType) || USAGE_LIMIT_RE.test(text)) return "usage_limit";
  if (httpStatus === 401 || httpStatus === 403 || /auth|credential|unauthori[sz]ed/i.test(providerType) || AUTH_FAILURE_RE.test(text)) return "authentication";
  if (fromLog) return "";
  if (TRANSIENT_STATUSES.has(httpStatus) || httpStatus >= 500 || TRANSIENT_FAILURE_RE.test(text.replace(/_/g, " "))) return "transient";
  return "";
}

// Pre-generation rejections: the turn provably did nothing, so the orchestrator may replay it
// (with another model, on the other harness, or — for a transient provider failure — the same
// engine again after a pause) as long as no tool ran.
const REPLAY_SAFE_KINDS = Object.freeze(["model_rejected", "usage_limit", "authentication", "transient"]);

// Codex's OWN logged-out phrasing, matched on stderr WHILE the process is still running.
// Deliberately narrower than AUTH_FAILURE_RE, which only ever runs on a corpse: this match ENDS a
// live turn, and Codex's stderr can also carry a line from an MCP child, so a bare "401" or
// "unauthorized" must not be enough to blame the harness's own credential. Every alternative here
// names the CLI's sign-in state, which no MCP server has any reason to talk about.
const LIVE_AUTH_FAILURE_RE = /not (?:logged|signed) in|run `?codex login|please (?:re-?)?(?:log|sign) ?in|(?:token|credential) refresh failed|failed to refresh (?:the )?(?:auth|access|id)?\s*token|(?:auth(?:entication)?|credentials?|session|refresh token|api key) (?:is |has |was )?(?:expired|revoked|invalid)|(?:expired|revoked|invalid) (?:auth(?:entication)?|credentials?|session|refresh token|api key)/i;

// Only "authentication" is actionable live. A usage limit reliably arrives as a JSON error event
// or a nonzero exit, both already handled on close; killing a live turn on stderr prose about
// limits would risk ending a healthy run that merely quoted one.
// Require the CLI router's own CreateProcess diagnostic; generic EAGAIN/network errors and
// text printed by a tool are not evidence that the harness cannot create a process.
export function isCodexResourceFailure(line = "") {
  return /\bcodex_core::tools::router:/.test(line)
    && /\bexec_command failed:.*CreateProcess.*Failed to create unified exec process: Resource temporarily unavailable/.test(line);
}

export function classifyCodexLiveStderr(line = "") {
  return LIVE_AUTH_FAILURE_RE.test(String(line)) ? "authentication" : "";
}

// Codex stderr lines worth showing the user while a turn is quiet: its own problem reports, not
// routine tracing. Answering "what is it stuck on?" is the whole point, so the filter is about
// signal, not severity.
const DIAGNOSTIC_LINE_RE = /\b(?:error|warn(?:ing)?|fail(?:ed|ure)?|retry|retrying|backoff|timed? ?out|unauthori[sz]ed|forbidden|rate.?limit|quota|log(?:in|ged) in|sign(?:ed)? in|credentials?|token|stream disconnected|connection (?:refused|reset))\b/i;

// Node's own runtime chatter, never Codex's: NODE_USE_ENV_PROXY=1 (behind the egress proxy) makes
// Node 22 print `(node:N) [UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental…` plus the
// `(Use \`node --trace-warnings ...\`…)` hint on every node process's stderr. The word "Warning"
// made it the status row's "what is it stuck on?" line and the lead of a failure sentence. It is
// dropped from everything shown to a person; the raw tail in the error details keeps it.
// The Codex CLI's own "Reading additional input from stdin..." notice is the same kind of
// noise: it is printed whenever stdin is not a TTY, says nothing about why a turn failed, and
// used to lead the failure sentence ("forcibly stopped before it finished: Reading additional
// input from stdin... · Killed", 2026-09-27 campaign, EN-09). codex-cli 0.170's project-trust
// advisory ("Untrusted project-local configuration is disabled. Run `codex exec --trust`…") is
// printed on every exec in a project folder; it disables nothing the gateway uses (MCP servers and
// settings arrive as `-c` overrides, not project config) and became every turn's heartbeat label.
const NODE_RUNTIME_NOISE_RE = /\[UNDICI-EHPA\]|Use `node --trace-warnings|^\s*Reading additional input from stdin|^\s*(?:warning:\s*)?Untrusted project-local configuration is disabled\b/;

export function withoutNodeRuntimeNoise(text = "") {
  return String(text || "").split(/\r?\n/).filter((line) => !NODE_RUNTIME_NOISE_RE.test(line)).join("\n");
}

// One short, secret-free line for a status row or an error message. Engine stderr is not a
// trusted channel: it can echo argv, headers, or a token, so everything that leaves here goes
// through the shared redactor and a hard length cap.
export function codexDiagnosticLine(text = "") {
  const lines = withoutNodeRuntimeNoise(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (DIAGNOSTIC_LINE_RE.test(lines[i])) return redactLogValue(lines[i]).slice(0, 200);
  }
  return lines.length ? redactLogValue(lines[lines.length - 1]).slice(0, 200) : "";
}

// The user-facing sentence for a classified failure that arrived on stderr rather than as a JSON
// event. Keeps the CLI's own actionable text (reset time, top-up link) instead of an exit code —
// as the redacted last lines of the log, never the raw buffer: this sentence is posted to the
// thread and stored in the event log, and a CLI that fails will happily echo a token into its own
// error line (src/util/redact.js).
export function codexProcessFailureMessage(kind, stderr = "") {
  const detail = conciseProcessDiagnostic(withoutNodeRuntimeNoise(stderr), 600);
  const label = { usage_limit: "Codex usage limit reached", authentication: "Codex authentication failed" }[kind] || "Codex provider error";
  return detail ? `${label}: ${detail}` : label;
}

// Codex reports provider-side request failures as structured JSON. Preserve the useful message and
// attach the classification above so the orchestrator can retry with another model or hand the
// turn to the other harness instead of collapsing it into an opaque error.
export function codexTurnError(event) {
  const raw = event?.error;
  const reported = String(raw?.message || event?.message || (typeof raw === "string" ? raw : "") || "codex error").trim();
  // A ChatGPT-account Codex reports some provider refusals by handing the response BODY back
  // verbatim: the whole `{"type":"error","status":400,"error":{…}}` document arrives as the event's
  // message, with the status and the error type INSIDE it instead of on the event. Read them from
  // there, or a model the account cannot use looks like an unclassifiable failure — which is how a
  // misconfigured channel came to dead-end on raw JSON instead of falling back to the gateway
  // default (and saying so).
  const body = embeddedJsonObject(reported);
  const nested = body?.error && typeof body.error === "object" ? body.error : null;
  const message = plainFailureText(reported, 600) || reported;
  const nativeCode = typeof raw?.codex_error_info === "string" ? raw.codex_error_info : "";
  const nestedNativeCode = typeof nested?.codex_error_info === "string" ? nested.codex_error_info : "";
  const providerType = String(nativeCode || raw?.type || raw?.code || nestedNativeCode || nested?.type || nested?.code || body?.type || "").trim();
  const status = Number(event?.status ?? raw?.status ?? body?.status ?? nested?.status ?? 0) || 0;
  // Recent Codex builds sometimes report a provider refusal as
  // `{ type: "turn.failed", error: "Selected model is at capacity…" }`: the error is a plain
  // string rather than the object older builds emitted. `turn.failed` is still the CLI's terminal
  // provider verdict. Treat the event shape as authoritative so the message reaches the normal
  // classifier; an unrecognized sentence remains unclassified and therefore cannot authorize a
  // replay on its own.
  const providerError = event?.type === "turn.failed" || event?.type === "error"
    || Boolean(raw && typeof raw === "object") || Boolean(body);
  return {
    message,
    details: {
      engine: "codex",
      providerError,
      providerCode: providerType,
      providerStatus: status || null,
      providerKind: providerError ? classifyCodexFailure({ message, providerType, status }) : "",
    },
  };
}

// Item type as a comparison key. Codex writes the same item under two spellings depending on the
// stream: the `codex exec --json` schema is snake_case (`collab_tool_call`), the session/app-server
// stream is PascalCase (`CollabAgentToolCall`). Folding both to letters means one branch covers the
// item wherever it came from.
function codexItemKey(value) {
  return String(value || "").replace(/[._\s-]/g, "").toLowerCase();
}

function codexItemMayExecuteTool(item = {}) {
  const type = codexItemKey(item.type);
  return ["mcptoolcall", "commandexecution", "filechange", "websearch", "collabtoolcall", "collabagenttoolcall"].includes(type);
}

// Is this item the model coordinating with its children (spawn/wait/send_input/close_agent)?
function codexIsCollabItem(item) {
  const type = codexItemKey(item?.type);
  return type === "collabtoolcall" || type === "collabagenttoolcall";
}

function codexMcpToolName(item = {}) {
  const server = String(item.server || "").trim();
  const tool = String(item.tool || item.tool_name || "").trim();
  if (server && tool) return `mcp__${server}__${tool}`;
  return tool || server || "mcp";
}

function codexAgentStatus(value, fallback = "running") {
  const raw = typeof value === "object" && value ? value.status : value;
  const status = String(raw || "").replace(/[_\s-]/g, "").toLowerCase();
  if (status === "completed" || status === "complete" || status === "success") return "completed";
  if (status === "failed" || status === "error" || status === "errored" || status === "crashed" || status === "notfound") return "failed";
  if (status === "stopped" || status === "killed" || status === "interrupted" || status === "shutdown" || status === "cancelled" || status === "canceled" || status === "closed") return "stopped";
  return fallback;
}

function codexAgentName(value) {
  const raw = String(value || "").trim();
  return raw.split("/").filter(Boolean).pop() || "";
}

function codexAgentEvent(payload, { spawnCompleted = false, id: idOverride = "", aliasIds = [], status: statusOverride } = {}) {
  const id = String(
    idOverride ||
    payload.event_id || payload.eventId ||
    payload.id ||
    payload.agent_thread_id || payload.agentThreadId ||
    payload.new_thread_id || payload.newThreadId ||
    "",
  ).trim();
  if (!id) return null;
  const explicitAgentStatus = payload.agent_status ?? payload.agentStatus;
  const lifecycle = payload.kind ?? explicitAgentStatus;
  const status = statusOverride || (spawnCompleted && explicitAgentStatus == null
    ? "running"
    : codexAgentStatus(lifecycle));
  const name = codexAgentName(
    payload.task_name || payload.taskName ||
    payload.agent_path || payload.agentPath ||
    payload.agent_name || payload.agentName,
  );
  const description = String(
    payload.description || payload.message || payload.summary || payload.prompt || "",
  ).trim();
  return {
    kind: "agent_activity",
    id,
    engine: "codex",
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    status,
    ...(aliasIds.length ? { aliasIds: [...new Set(aliasIds.filter(Boolean).map(String))] } : {}),
  };
}

// Collab tool names: the model calls `spawn_agent`/`wait_agent`/`send_input`/`close_agent`, the
// exec JSON item reports `tool: "wait"` for the waiting family (Wait and ResumeAgent both map to
// it). One canonical name per family keeps the branches — and the rendered row — stable.
const COLLAB_TOOL_NAMES = {
  spawn_agent: "spawn_agent",
  spawn: "spawn_agent",
  send_input: "send_input",
  wait: "wait_agent",
  wait_agent: "wait_agent",
  resume_agent: "wait_agent",
  close_agent: "close_agent",
};

function codexCollabTool(value) {
  const raw = String(value || "").replace(/-/g, "_").toLowerCase();
  return COLLAB_TOOL_NAMES[raw] || raw;
}

// The arguments of a collaboration function call arrive as a JSON STRING (`{"task_name":"…"}`);
// a structured stream may hand over the object itself. Never throw on either.
function codexToolArguments(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// A `SubAgentActivity` item — the shape Codex's session/app-server stream uses to announce a child
// thread starting and finishing. The child's THREAD id is the identity that survives its whole
// life; the item id differs between the start (the spawning call id) and the finish (a synthetic
// `subagent-completed-…`), so both ride along as aliases and Slack merges them into one row.
function codexSubAgentEvent(item) {
  const threadId = String(item.agent_thread_id || item.agentThreadId || item.new_thread_id || item.newThreadId || "").trim();
  const itemId = String(item.id || item.event_id || item.eventId || "").trim();
  if (!threadId && !itemId) return null;
  return codexAgentEvent(item, {
    id: threadId || itemId,
    aliasIds: [threadId, itemId, item.call_id, item.callId],
    status: codexAgentStatus(item.kind ?? item.agent_status ?? item.agentStatus ?? item.status),
  });
}

// Rows for the children of a collab tool call. Codex reports them in three different places
// depending on the CLI version and the multi-agent mode, so all three are read here:
//   · `agents_states` — one entry per child with its own status (multi-agent v1, and every
//     version's spawn/send_input/close_agent items that carry state);
//   · `receiver_agents` — the same children as objects (thread id + nickname/role);
//   · `receiver_thread_ids` — bare ids, the last resort for identity.
// Returning [] is meaningful: it says this item named no child at all (multi-agent v2 sends empty
// `wait` items), and the caller then renders the coordination step itself rather than nothing.
function codexCollabEvents(item, eventType) {
  const tool = codexCollabTool(item.tool || item.name);
  const args = codexToolArguments(item.arguments);
  const rawReceiverAgents = item.receiver_agents || item.receiverAgents;
  const receiverAgents = Array.isArray(rawReceiverAgents) ? rawReceiverAgents : [];
  const rawReceiverIds = item.receiver_thread_ids || item.receiverThreadIds;
  // One id per child: the same thread is often listed both as a bare id and as a receiver agent.
  const receivers = [...new Set([
    ...(Array.isArray(rawReceiverIds) ? rawReceiverIds : []),
    ...(item.receiver_thread_id || item.receiverThreadId ? [item.receiver_thread_id || item.receiverThreadId] : []),
    ...receiverAgents.map((agent) => agent?.thread_id || agent?.threadId || ""),
  ].filter(Boolean).map(String))];
  // Nicknames belong to ONE child each — never to the whole item, or a two-child wait would label
  // both rows with the first child's name.
  const nicknames = new Map(receiverAgents
    .map((agent) => [String(agent?.thread_id || agent?.threadId || ""), agent?.agent_nickname || agent?.nickname || agent?.agent_role || ""])
    .filter(([threadId, nickname]) => threadId && nickname));
  const rawStates = item.agents_states || item.agentsStates || {};
  const states = rawStates && typeof rawStates === "object" && !Array.isArray(rawStates)
    ? Object.entries(rawStates)
    : [];
  const toolFailed = codexAgentStatus(item.status, "") === "failed";
  // The requested identity of the child, wherever this shape carries it.
  const named = {
    ...item,
    ...(args.task_name || args.agent_type || args.name ? { task_name: args.task_name || args.agent_type || args.name } : {}),
    ...(args.description ? { description: args.description } : {}),
  };
  const forChild = (threadId) => (nicknames.has(threadId) ? { ...named, agent_name: nicknames.get(threadId) } : named);

  if (tool === "spawn_agent") {
    const stateIds = states.map(([threadId]) => threadId);
    const aliases = [...receivers, ...stateIds];
    const state = states[0]?.[1];
    const status = toolFailed ? "failed" : codexAgentStatus(state?.status, "running");
    // A spawn always deserves a row, even from a build that reports no child identity yet: the
    // call id then holds the row until a later event supplies the thread id as an alias.
    const event = codexAgentEvent(
      {
        ...forChild(aliases[0]),
        ...(toolFailed && item.error?.message ? { message: item.error.message } : {}),
      },
      {
        id: item.id || aliases[0],
        aliasIds: aliases,
        status,
        spawnCompleted: eventType === "item.completed",
      },
    );
    return event ? [event] : [];
  }

  // wait/send_input/close_agent can report several children in one item. Emit one sparse update
  // per child thread; Slack's alias map reconnects it to the original spawn row.
  if (states.length) {
    return states.map(([threadId, state]) => codexAgentEvent(
      {
        ...forChild(threadId),
        message: ["failed", "errored", "not_found"].includes(String(state?.status || "").toLowerCase())
          ? state?.message
          : "",
      },
      { id: threadId, status: codexAgentStatus(state?.status) },
    )).filter(Boolean);
  }
  // No per-child state, but the children are still named: mark them running again (a wait that
  // completed says nothing about which child finished, so status stays with the tool's own row).
  if (eventType !== "item.completed" && receivers.length) {
    return receivers.map((threadId) => codexAgentEvent(forChild(threadId), { id: threadId, status: "running" })).filter(Boolean);
  }
  return [];
}

// The collab call itself, as a tool row. Multi-agent v2 reports `wait` items with no receivers and
// no `agents_states` at all (the child lifecycle rides events `codex exec --json` does not
// forward), so without this the card would say nothing while two subagents worked.
function codexCollabToolEvent(item, completed) {
  const name = codexCollabTool(item.tool || item.name) || "collab";
  const id = String(item.id || "").trim();
  if (!completed) return { event: { kind: "tool_use", ...(id ? { id } : {}), name } };
  return {
    event: {
      kind: "tool_result",
      ...(id ? { id } : {}),
      name,
      status: item.error ? "failed" : codexAgentStatus(item.status, "completed"),
    },
  };
}

// Per-run state for progressFromCodexEvent: which message item is currently writing, and the last
// characters it wrote. Only the answer-segment separation needs it; every other mapping is pure.
export function createCodexProgressState() {
  return { messageItemId: "", messageTail: "" };
}

// Codex reports each assistant message as its OWN completed item — a stage narration, then the
// answer — and the gateway streams their texts into one Slack message. Concatenating them verbatim
// is what glued sentences together ("…isolates conversations.ChannelGate isolates each…"), so a
// NEW message item opens a new paragraph. Deltas WITHIN one streamed item are never separated: the
// break marks a boundary, it does not reformat prose. Callers that map a single event in isolation
// pass no state and get the text unchanged.
function codexMessageDelta(text, { state = null, itemId = "", complete = false } = {}) {
  if (!state) return text;
  const key = String(itemId || "");
  const boundary = complete || !key || key !== state.messageItemId;
  const wroteBefore = Boolean(state.messageTail);
  state.messageItemId = complete ? "" : key;
  let out = text;
  if (wroteBefore && boundary) {
    const gap = /\n\n$/.test(state.messageTail) ? "" : (/\n$/.test(state.messageTail) ? "\n" : "\n\n");
    out = `${gap}${text.replace(/^\n+/, "")}`;
  }
  state.messageTail = `${state.messageTail}${out}`.slice(-2);
  return out;
}

export function progressFromCodexEvent(p, state = null) {
  const payload = p?.payload && typeof p.payload === "object" ? p.payload : {};
  // Two envelopes carry the same items. `codex exec --json` puts the item next to an
  // "item.started"/"item.completed" type at the top level; the session/app-server stream wraps an
  // "item_completed" payload (and spells the item types in PascalCase). Read the item and its
  // lifecycle from whichever envelope this line uses.
  const item = (p?.item && typeof p.item === "object" ? p.item : null)
    || (payload.item && typeof payload.item === "object" ? payload.item : null)
    || {};
  const itemType = String(item.type || "");
  const normalizedItemType = codexItemKey(itemType);
  const normalizedPayloadType = codexItemKey(payload.type);
  const eventKey = codexItemKey(p?.item ? p?.type : (payload.item ? payload.type : p?.type));
  const startedEvent = eventKey === "itemstarted";
  const completedEvent = eventKey === "itemcompleted";

  // A child thread starting or finishing. Codex announces this as a SubAgentActivity item — the
  // only place a child's name and its completion appear when multi-agent v2 is in charge.
  if (normalizedItemType === "subagentactivity" || (!itemType && normalizedPayloadType === "subagentactivity")) {
    const event = codexSubAgentEvent(normalizedItemType === "subagentactivity" ? item : payload);
    return event ? { event } : null;
  }

  // A raw collaboration tool CALL. Streams that carry response items (rather than only the mapped
  // thread items) report a spawn here, and the child's requested name rides in its arguments.
  if (normalizedPayloadType === "functioncall" && String(payload.namespace || "").toLowerCase() === "collaboration") {
    if (codexCollabTool(payload.name) !== "spawn_agent") return null;
    const args = codexToolArguments(payload.arguments);
    // Deliberately NOT payload.arguments.message: a spawn's message is an encrypted blob.
    const event = codexAgentEvent(
      { task_name: args.task_name || args.agent_type || "", description: args.description || "" },
      { id: payload.call_id || payload.id, status: "running" },
    );
    return event ? { event } : null;
  }

  if (normalizedItemType === "collabtoolcall" || normalizedItemType === "collabagenttoolcall") {
    const events = codexCollabEvents(item, completedEvent ? "item.completed" : "item.started");
    if (events.length === 1) return { event: events[0] };
    if (events.length > 1) return { events };
    // The item named no child (multi-agent v2 sends empty `wait` items). Render the coordination
    // step itself so the card is not silent while subagents work.
    if (startedEvent || completedEvent) return codexCollabToolEvent(item, completedEvent);
    return null;
  }

  if (startedEvent) {
    if (normalizedItemType === "mcptoolcall") {
      const name = codexMcpToolName(item);
      if (isProgressReportTool(name)) {
        const event = normalizeProgressReport(item.arguments);
        if (event) return { event };
        return null;
      }
      if (isReplyBlocksTool(name)) {
        const event = normalizeReplyBlocks(item.arguments);
        if (event) return { event };
        return null;
      }
      return { event: { kind: "tool_use", ...(item.id ? { id: String(item.id) } : {}), name } };
    }
    if (normalizedItemType === "commandexecution") {
      return {
        event: {
          kind: "tool_use",
          ...(item.id ? { id: String(item.id) } : {}),
          name: item.command ? String(item.command) : "shell",
        },
      };
    }
    if (/reasoning|thinking/i.test(itemType)) return { event: { kind: "thinking" } };
  }
  if (completedEvent) {
    if (normalizedItemType === "mcptoolcall") {
      const name = codexMcpToolName(item);
      if (isProgressReportTool(name) || isReplyBlocksTool(name)) return null;
      return {
        event: {
          kind: "tool_result",
          ...(item.id ? { id: String(item.id) } : {}),
          name,
          status: item.error ? "failed" : codexAgentStatus(item.status, "completed"),
        },
      };
    }
    if (normalizedItemType === "commandexecution") {
      return {
        event: {
          kind: "tool_result",
          ...(item.id ? { id: String(item.id) } : {}),
          name: item.command ? String(item.command) : "shell",
          status: item.error ? "failed" : codexAgentStatus(item.status, "completed"),
        },
      };
    }
    if (normalizedItemType === "agentmessage" && typeof item.text === "string" && item.text) {
      return { delta: codexMessageDelta(item.text, { state, itemId: item.id, complete: true }) };
    }
    if (/reasoning|thinking/i.test(itemType)) {
      // Completed reasoning items carry Codex's own summary text — surface its gist so the
      // status line says WHAT it was reasoning about, mirroring Claude's thinking summaries.
      const summary = typeof item.text === "string" ? thinkingSummary(item.text) : "";
      return { event: summary ? { kind: "thinking", summary } : { kind: "thinking" } };
    }
  }
  const t = p?.delta?.text ?? item.text ?? p?.text ?? "";
  if (typeof t === "string" && t && /message|delta|agent/i.test(String(p?.type || ""))) {
    // A delta INSIDE one streamed message item: the item id (when the stream carries one) is what
    // tells a continuation apart from the start of the next segment.
    return { delta: codexMessageDelta(t, { state, itemId: item.id || p?.item_id || p?.itemId }) };
  }
  return null;
}

// A per-turn catalog supplements native repo/system skill discovery without changing HOME or
// CODEX_HOME. Empty catalogs explicitly supersede a previous author's grants on resumed threads.
export function codexPersonalSkillPrefix(skills) {
  if (!Array.isArray(skills)) return "";
  return "[Current personal skill grants — this run only]\n"
    + "These instruction files supplement your native repository and system skills. When the user names a listed skill, or its description matches the task, read its SKILL.md before applying it. Resolve references and scripts relative to that file's directory. They are prompt-delivered skills, not native slash commands. Only the following personal catalog applies now; earlier personal catalogs and paths have expired. Do not copy these grants into shared project skill folders.\n"
    + JSON.stringify(skills) + "\n[End current personal skill grants]\n\n";
}

// Plugin package skills are scoped independently from personal grants. An empty catalog revokes
// the previous turn's plugin paths, including when a resumed thread enters clean mode.
export function codexPluginSkillPrefix(skills) {
  if (!Array.isArray(skills)) return "";
  return "[Current approved plugin skills — this run only]\n"
    + "Only the following approved plugin skill catalog applies now; earlier plugin catalogs and paths have expired. An empty catalog means no plugin skills are available this turn. When a listed skill matches the task, read its SKILL.md and resolve references and scripts relative to that file's directory. These are prompt-delivered skills, not native plugin commands. Do not copy them into shared project skill folders.\n"
    + JSON.stringify(skills) + "\n[End current approved plugin skills]\n\n";
}

// Does this run's Codex sandbox need a process without the container's added capabilities? Only
// when Codex enforces a sandbox itself (not the admin bypass, not danger-full-access) inside an
// isolated runtime: bubblewrap is the mechanism, and it will not start while ambient caps are held
// (see buildCodexArgs). Dropping them only ever narrows what the run can do.
export function codexSpawnDropsCapabilities({ target = null, cwd = "", dangerouslySkip = false, writable = false } = {}) {
  return isIsolatedTarget(runtimeTargetOr(target, cwd)) && !dangerouslySkip && !writable;
}

// Build `codex exec` argv. `outFile` receives the final agent message (authoritative content).
export function buildCodexArgs({ prompt, sessionId, isNewSession, forkSourceSessionId = "", ephemeral = false, cwd, dangerouslySkip, writable = false, networkMode = "off", clean = false, autoApprove = false, composioUserEndpoint = null, composioEndpoint = null, composioUserToken = "", composioToken = "", makeToolboxUrl = "", makeToolboxKey = "", customMcps = {}, secretBundlePath = "", codexMcpPolicy = null, gatewayCapability = "", gatewayFsRoot = "", gatewayWorkspaceRoot = "", progressReport = false, model = "", effort = "", personalSkills = null, pluginSkills = null, attachments = [], target = null, outFile, headerHelpers = [], provider = null }) {
  const runtimeTarget = runtimeTargetOr(target, cwd);
  const isolated = isIsolatedTarget(runtimeTarget);
  const helper = (name) => runtimeTarget.runtime.helperCommand(runtimeTarget, name);
  if (!["off", "on"].includes(networkMode)) throw new Error(`Unknown Codex network mode: ${networkMode}`);
  const resuming = !isNewSession || Boolean(forkSourceSessionId);
  const base = forkSourceSessionId ? ["exec", "fork", forkSourceSessionId] : isNewSession ? ["exec"] : ["exec", "resume", sessionId];
  // An EPHEMERAL run writes no rollout (the gateway's own restricted utility turn, utility-turn.ts):
  // it is fresh by definition, so a resume or fork asked to be one is refused, not half-honoured.
  if (ephemeral && resuming) throw new Error("An ephemeral Codex run is always a fresh session");
  const args = [...base, ...(ephemeral ? ["--ephemeral"] : []), "--json", "--skip-git-repo-check", "-o", outFile];
  // No anonymous usage metrics to OpenAI from any turn (src/engines/codex-telemetry.js).
  args.push("-c", CODEX_NO_TELEMETRY);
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
  // Working dir: fresh `exec` takes -C/--cd, but the `exec resume` subcommand DROPPED it (Codex
  // ≥0.14x) and errors out with exit 2 ("unexpected argument '-C'") if it's present. We always
  // spawn codex with { cwd } anyway, so on a resume we let the process cwd stand in for the flag.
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
  const optionalPolicy = codexMcpPolicy || { apps: [], servers: [] };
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
    if (Number.isInteger(server.toolTimeoutSec) && server.toolTimeoutSec > 0 && server.toolTimeoutSec <= 3600) args.push("-c", `mcp_servers.${name}.tool_timeout_sec=${server.toolTimeoutSec}`);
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
  const addRelayedRemote = (name) => {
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
  const addSecretRemote = (name, url, { secretName, headerName, prefix }) => {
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
  const addComposioSdk = (name, sessionUrl) => {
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
  args.push(argvSafePrompt((clean ? "" : codexPersonalSkillPrefix(personalSkills))
    + codexPluginSkillPrefix(clean && Array.isArray(pluginSkills) ? [] : pluginSkills) + prompt));

  // Attached images via native -i (Codex's vision path); non-image files are referenced in the
  // prompt text instead (the gateway already lists their paths there).
  for (const f of attachments) {
    if (IMAGE_RE.test(f)) args.push("-i", f);
  }
  return args;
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
    // message segment ended (see codexMessageDelta).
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
