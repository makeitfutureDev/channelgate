// Codex event and failure mapping: what one line of `codex exec --json` (or of the session/app-server
// stream) means to the gateway. The runner (engines/codex.js) owns the process, the watchdog and the
// result; this module owns the pure part it consults per line — the TurnEvent or answer delta an
// item maps to, and the failure kind a provider error, a stderr line or a process log classifies as
// (the kinds the orchestrator acts on: retry with another model, replay on the other harness, or
// retry in place). Nothing here spawns, reads a file or keeps state beyond the per-run progress
// state its caller hands in.
import { redactLogValue } from "../util/redact.js";
import { conciseProcessDiagnostic, embeddedJsonObject, plainFailureText } from "../util/process-outcome.js";
import { isProgressReportTool, normalizeProgressReport } from "./progress-report.js";
import { isReplyBlocksTool } from "../platforms/reply-blocks.ts";
import { normalizeReplyBlocks } from "../platforms/slack.js";
import { thinkingSummary, toolTarget } from "./stream.js";
import type { AgentActivityEvent, EndedStatus, ReplyBlocksEvent, ReportProgressEvent, ToolResultEvent, ToolUseEvent, TurnEvent } from "./events.ts";

// ── The Codex JSONL shapes read here ───────────────────────────────────────────
// Only the fields this module reads. Every value arrives from a parsed JSON line, so each one is
// optional and re-checked where it is used; the same field often has a snake_case spelling (the
// `codex exec --json` schema) and a camelCase one (the session/app-server stream).

/** A provider error as Codex reports it: on the event, or inside a response body it hands back. */
export interface CodexErrorBody {
  message?: string;
  type?: string;
  code?: string;
  status?: number | string;
  codex_error_info?: unknown;
  error?: CodexErrorBody | string | null;
}

/** One child as a collab item lists it. */
export interface CodexReceiverAgent {
  thread_id?: string;
  threadId?: string;
  agent_nickname?: string;
  nickname?: string;
  agent_role?: string;
}

/** One child's state in a collab item's `agents_states`. */
export interface CodexAgentState {
  status?: string;
  message?: string;
}

/**
 * A stream item: an assistant message, reasoning, a shell command, an MCP tool call, a
 * collaboration call (spawn/wait/send_input/close_agent) or a sub-agent's activity.
 */
export interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  phase?: string;
  status?: unknown;
  error?: { message?: string } | null;
  // command_execution
  command?: string;
  exit_code?: number;
  // mcp_tool_call
  server?: string;
  tool?: string;
  tool_name?: string;
  arguments?: unknown;
  // collab_tool_call / CollabAgentToolCall
  name?: string;
  receiver_thread_ids?: unknown;
  receiverThreadIds?: unknown;
  receiver_thread_id?: string;
  receiverThreadId?: string;
  receiver_agents?: unknown;
  receiverAgents?: unknown;
  agents_states?: unknown;
  agentsStates?: unknown;
  // SubAgentActivity, and the child identity every agent row is built from
  event_id?: string;
  eventId?: string;
  call_id?: string;
  callId?: string;
  agent_thread_id?: string;
  agentThreadId?: string;
  new_thread_id?: string;
  newThreadId?: string;
  kind?: unknown;
  agent_status?: unknown;
  agentStatus?: unknown;
  task_name?: string;
  taskName?: string;
  agent_path?: string;
  agentPath?: string;
  agent_name?: string;
  agentName?: string;
  description?: string;
  message?: string;
  summary?: string;
  prompt?: string;
}

/** The session/app-server envelope: an item (or a response item such as a function call). */
export interface CodexPayload extends CodexItem {
  item?: CodexItem | null;
  namespace?: string;
}

/** One parsed line of a Codex stream. */
export interface CodexStreamEvent {
  type?: string;
  thread_id?: string;
  item?: CodexItem | null;
  item_id?: string;
  itemId?: string;
  payload?: CodexPayload | null;
  delta?: { text?: string } | null;
  text?: string;
  message?: string;
  status?: number | string;
  error?: CodexErrorBody | string | null;
  usage?: unknown;
}

/** The failure kinds the orchestrator acts on; "" is an ordinary opaque failure. */
export type CodexFailureKind = "" | "model_rejected" | "usage_limit" | "authentication" | "transient";

/** What one stream line maps to: a TurnEvent, several, or answer text. */
export interface CodexProgress {
  event?: TurnEvent;
  events?: TurnEvent[];
  delta?: string;
}

/** Per-run state for progressFromCodexEvent (see createCodexProgressState). */
export interface CodexProgressState {
  messageItemId: string;
  messageTail: string;
  /** An MCP tool call's readable target by item id, kept from its start until its completion. */
  toolTargets?: Map<string, string>;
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
export function classifyCodexFailure({ message = "", providerType = "", status = 0, source = "event" }: { message?: string; providerType?: string; status?: number | string; source?: "event" | "stderr" } = {}): CodexFailureKind {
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
  // LIVE_AUTH_FAILURE_RE (below) is the CLI's own sign-in-state wording that ends a live turn from
  // stderr; the same words in a terminal event or a corpse's log are the same verdict. Without it
  // a `turn.failed` "Failed to refresh token: 400 Bad Request" (the CLI's answer when its access
  // token is refused and the refresh fails — a withdrawn relay grant, an expired login) was an
  // unclassified provider error, while the very same line on stderr was "authentication".
  if (httpStatus === 401 || httpStatus === 403 || /auth|credential|unauthori[sz]ed/i.test(providerType) || AUTH_FAILURE_RE.test(text) || LIVE_AUTH_FAILURE_RE.test(text)) return "authentication";
  if (fromLog) return "";
  if (TRANSIENT_STATUSES.has(httpStatus) || httpStatus >= 500 || TRANSIENT_FAILURE_RE.test(text.replace(/_/g, " "))) return "transient";
  return "";
}

// Pre-generation rejections: the turn provably did nothing, so the orchestrator may replay it
// (with another model, on the other harness, or — for a transient provider failure — the same
// engine again after a pause) as long as no tool ran.
export const REPLAY_SAFE_KINDS: readonly CodexFailureKind[] = Object.freeze(["model_rejected", "usage_limit", "authentication", "transient"]);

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
export function isCodexResourceFailure(line = ""): boolean {
  return /\bcodex_core::tools::router:/.test(line)
    && /\bexec_command failed:.*CreateProcess.*Failed to create unified exec process: Resource temporarily unavailable/.test(line);
}

export function classifyCodexLiveStderr(line: unknown = ""): "authentication" | "" {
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
// "Reading prompt from stdin..." is the CLI's notice for a prompt too large for argv, which the
// runner hands over on stdin (prompt-handover.ts): the gateway's own doing, never a cause.
export const NODE_RUNTIME_NOISE_RE = /\[UNDICI-EHPA\]|Use `node --trace-warnings|^\s*Reading (?:additional input|prompt) from stdin|^\s*(?:warning:\s*)?Untrusted project-local configuration is disabled\b/;

export function withoutNodeRuntimeNoise(text: unknown = ""): string {
  return String(text || "").split(/\r?\n/).filter((line) => !NODE_RUNTIME_NOISE_RE.test(line)).join("\n");
}

// One short, secret-free line for a status row or an error message. Engine stderr is not a
// trusted channel: it can echo argv, headers, or a token, so everything that leaves here goes
// through the shared redactor and a hard length cap.
export function codexDiagnosticLine(text: unknown = ""): string {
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
export function codexProcessFailureMessage(kind: string, stderr = ""): string {
  const detail: string = conciseProcessDiagnostic(withoutNodeRuntimeNoise(stderr), 600);
  const labels: Record<string, string> = { usage_limit: "Codex usage limit reached", authentication: "Codex authentication failed" };
  const label = labels[kind] || "Codex provider error";
  return detail ? `${label}: ${detail}` : label;
}

// Codex reports provider-side request failures as structured JSON. Preserve the useful message and
// attach the classification above so the orchestrator can retry with another model or hand the
// turn to the other harness instead of collapsing it into an opaque error.
export interface CodexTurnError {
  message: string;
  details: {
    engine: "codex";
    providerError: boolean;
    providerCode: string;
    providerStatus: number | null;
    providerKind: CodexFailureKind;
  };
}

export function codexTurnError(event: CodexStreamEvent | null | undefined): CodexTurnError {
  const raw = event?.error;
  // The error's fields when it is an object; a string error has none of them.
  const rawBody: CodexErrorBody | null = raw && typeof raw === "object" ? raw : null;
  const reported = String(rawBody?.message || event?.message || (typeof raw === "string" ? raw : "") || "codex error").trim();
  // A ChatGPT-account Codex reports some provider refusals by handing the response BODY back
  // verbatim: the whole `{"type":"error","status":400,"error":{…}}` document arrives as the event's
  // message, with the status and the error type INSIDE it instead of on the event. Read them from
  // there, or a model the account cannot use looks like an unclassifiable failure — which is how a
  // misconfigured channel came to dead-end on raw JSON instead of falling back to the gateway
  // default (and saying so).
  const body: CodexErrorBody | null = embeddedJsonObject(reported);
  const nested = body?.error && typeof body.error === "object" ? body.error : null;
  const message: string = plainFailureText(reported, 600) || reported;
  const nativeCode = typeof rawBody?.codex_error_info === "string" ? rawBody.codex_error_info : "";
  const nestedNativeCode = typeof nested?.codex_error_info === "string" ? nested.codex_error_info : "";
  const providerType = String(nativeCode || rawBody?.type || rawBody?.code || nestedNativeCode || nested?.type || nested?.code || body?.type || "").trim();
  const status = Number(event?.status ?? rawBody?.status ?? body?.status ?? nested?.status ?? 0) || 0;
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
export function codexItemKey(value: unknown): string {
  return String(value || "").replace(/[._\s-]/g, "").toLowerCase();
}

export function codexItemMayExecuteTool(item: CodexItem = {}): boolean {
  const type = codexItemKey(item.type);
  return ["mcptoolcall", "commandexecution", "filechange", "websearch", "collabtoolcall", "collabagenttoolcall"].includes(type);
}

// Is this item the model coordinating with its children (spawn/wait/send_input/close_agent)?
export function codexIsCollabItem(item: CodexItem | null | undefined): boolean {
  const type = codexItemKey(item?.type);
  return type === "collabtoolcall" || type === "collabagenttoolcall";
}

function codexMcpToolName(item: CodexItem = {}): string {
  const server = String(item.server || "").trim();
  const tool = String(item.tool || item.tool_name || "").trim();
  if (server && tool) return `mcp__${server}__${tool}`;
  return tool || server || "mcp";
}

function codexAgentStatus(value: unknown): EndedStatus | "running";
function codexAgentStatus<F extends string>(value: unknown, fallback: F): EndedStatus | F;
function codexAgentStatus(value: unknown, fallback = "running"): string {
  const raw = typeof value === "object" && value ? (value as { status?: unknown }).status : value;
  const status = String(raw || "").replace(/[_\s-]/g, "").toLowerCase();
  if (status === "completed" || status === "complete" || status === "success") return "completed";
  if (status === "failed" || status === "error" || status === "errored" || status === "crashed" || status === "notfound") return "failed";
  if (status === "stopped" || status === "killed" || status === "interrupted" || status === "shutdown" || status === "cancelled" || status === "canceled" || status === "closed") return "stopped";
  return fallback;
}

function codexAgentName(value: unknown): string {
  const raw = String(value || "").trim();
  return raw.split("/").filter(Boolean).pop() || "";
}

function codexAgentEvent(
  payload: CodexItem,
  { spawnCompleted = false, id: idOverride = "", aliasIds = [], status: statusOverride }: { spawnCompleted?: boolean; id?: string; aliasIds?: unknown[]; status?: AgentActivityEvent["status"] } = {},
): AgentActivityEvent | null {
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

const isAgentEvent = (event: AgentActivityEvent | null): event is AgentActivityEvent => Boolean(event);

// Collab tool names: the model calls `spawn_agent`/`wait_agent`/`send_input`/`close_agent`, the
// exec JSON item reports `tool: "wait"` for the waiting family (Wait and ResumeAgent both map to
// it). One canonical name per family keeps the branches — and the rendered row — stable.
const COLLAB_TOOL_NAMES: Record<string, string> = {
  spawn_agent: "spawn_agent",
  spawn: "spawn_agent",
  send_input: "send_input",
  wait: "wait_agent",
  wait_agent: "wait_agent",
  resume_agent: "wait_agent",
  close_agent: "close_agent",
};

function codexCollabTool(value: unknown): string {
  const raw = String(value || "").replace(/-/g, "_").toLowerCase();
  return COLLAB_TOOL_NAMES[raw] || raw;
}

// The arguments of a collaboration function call arrive as a JSON STRING (`{"task_name":"…"}`);
// a structured stream may hand over the object itself. Never throw on either.
function codexToolArguments(value: unknown): Record<string, string | undefined> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, string | undefined>;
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
function codexSubAgentEvent(item: CodexItem): AgentActivityEvent | null {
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
function codexCollabEvents(item: CodexItem, eventType: "item.started" | "item.completed"): AgentActivityEvent[] {
  const tool = codexCollabTool(item.tool || item.name);
  const args = codexToolArguments(item.arguments);
  const rawReceiverAgents = item.receiver_agents || item.receiverAgents;
  const receiverAgents: (CodexReceiverAgent | null)[] = Array.isArray(rawReceiverAgents) ? rawReceiverAgents : [];
  const rawReceiverIds = item.receiver_thread_ids || item.receiverThreadIds;
  // One id per child: the same thread is often listed both as a bare id and as a receiver agent.
  const receivers = [...new Set([
    ...(Array.isArray(rawReceiverIds) ? rawReceiverIds : []),
    ...(item.receiver_thread_id || item.receiverThreadId ? [item.receiver_thread_id || item.receiverThreadId] : []),
    ...receiverAgents.map((agent) => agent?.thread_id || agent?.threadId || ""),
  ].filter(Boolean).map(String))];
  // Nicknames belong to ONE child each — never to the whole item, or a two-child wait would label
  // both rows with the first child's name.
  const nicknames = new Map<string | undefined, string>(receiverAgents
    .map((agent): [string, string] => [String(agent?.thread_id || agent?.threadId || ""), agent?.agent_nickname || agent?.nickname || agent?.agent_role || ""])
    .filter(([threadId, nickname]) => threadId && nickname));
  const rawStates = item.agents_states || item.agentsStates || {};
  const states = rawStates && typeof rawStates === "object" && !Array.isArray(rawStates)
    ? Object.entries(rawStates as Record<string, CodexAgentState | null>)
    : [];
  const toolFailed = codexAgentStatus(item.status, "") === "failed";
  // The requested identity of the child, wherever this shape carries it.
  const named = {
    ...item,
    ...(args.task_name || args.agent_type || args.name ? { task_name: args.task_name || args.agent_type || args.name } : {}),
    ...(args.description ? { description: args.description } : {}),
  };
  const forChild = (threadId: string | undefined): CodexItem => (nicknames.has(threadId) ? { ...named, agent_name: nicknames.get(threadId) } : named);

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
    )).filter(isAgentEvent);
  }
  // No per-child state, but the children are still named: mark them running again (a wait that
  // completed says nothing about which child finished, so status stays with the tool's own row).
  if (eventType !== "item.completed" && receivers.length) {
    return receivers.map((threadId) => codexAgentEvent(forChild(threadId), { id: threadId, status: "running" })).filter(isAgentEvent);
  }
  return [];
}

// The collab call itself, as a tool row. Multi-agent v2 reports `wait` items with no receivers and
// no `agents_states` at all (the child lifecycle rides events `codex exec --json` does not
// forward), so without this the card would say nothing while two subagents worked.
function codexCollabToolEvent(item: CodexItem, completed: boolean): { event: ToolUseEvent | ToolResultEvent } {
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
export function createCodexProgressState(): CodexProgressState {
  return { messageItemId: "", messageTail: "", toolTargets: new Map() };
}

// An MCP tool call's short readable target, read from its arguments by the SAME function that
// reads Claude Code's tool input (stream.js toolTarget), so both harnesses show one label for one
// call (a credential tool: "<type> <name|id>", never a value). The completed item may omit the
// arguments; the target its start computed is kept by item id until then.
function codexMcpTarget(name: string, item: CodexItem, state: CodexProgressState | null, phase: "start" | "end"): string {
  const id = item.id ? String(item.id) : "";
  const fromArgs = String(toolTarget(name, codexToolArguments(item.arguments)) || "");
  const targets = state?.toolTargets;
  if (phase === "start") {
    if (id && targets && fromArgs) targets.set(id, fromArgs);
    return fromArgs;
  }
  const kept = id && targets ? targets.get(id) || "" : "";
  if (id && targets) targets.delete(id);
  return fromArgs || kept;
}

// Codex reports each assistant message as its OWN completed item — a stage narration, then the
// answer — and the gateway streams their texts into one Slack message (a final-phase answer after
// commentary replaces that message instead: answer_reset in codex-stream.ts). Concatenating them verbatim
// is what glued sentences together ("…isolates conversations.ChannelGate isolates each…"), so a
// NEW message item opens a new paragraph. Deltas WITHIN one streamed item are never separated: the
// break marks a boundary, it does not reformat prose. Callers that map a single event in isolation
// pass no state and get the text unchanged.
function codexMessageDelta(text: string, { state = null, itemId = "", complete = false }: { state?: CodexProgressState | null; itemId?: unknown; complete?: boolean } = {}): string {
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

export function progressFromCodexEvent(p: CodexStreamEvent | null | undefined, state: CodexProgressState | null = null): CodexProgress | null {
  const payload: CodexPayload = p?.payload && typeof p.payload === "object" ? p.payload : {};
  // Two envelopes carry the same items. `codex exec --json` puts the item next to an
  // "item.started"/"item.completed" type at the top level; the session/app-server stream wraps an
  // "item_completed" payload (and spells the item types in PascalCase). Read the item and its
  // lifecycle from whichever envelope this line uses.
  const item: CodexItem = (p?.item && typeof p.item === "object" ? p.item : null)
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
        const event = normalizeProgressReport(item.arguments) as ReportProgressEvent | null;
        if (event) return { event };
        return null;
      }
      if (isReplyBlocksTool(name)) {
        const event = normalizeReplyBlocks(item.arguments) as ReplyBlocksEvent | null;
        if (event) return { event };
        return null;
      }
      const target = codexMcpTarget(name, item, state, "start");
      return { event: { kind: "tool_use", ...(item.id ? { id: String(item.id) } : {}), name, ...(target ? { target } : {}) } };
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
      const target = codexMcpTarget(name, item, state, "end");
      return {
        event: {
          kind: "tool_result",
          ...(item.id ? { id: String(item.id) } : {}),
          name,
          ...(target ? { target } : {}),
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
