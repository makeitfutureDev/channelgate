// What a running `agy -p --output-format stream-json` turn's two output pipes mean to the gateway.
// The runner (engines/agy.ts) owns the process: the spawn, the stall watchdog (stdout is progress,
// stderr only liveness — the runner touches the watchdog before handing a chunk here), the stop and
// the result. This module owns the evidence the pipes build up between spawn and close — the
// conversation id, the model, the streamed text, the tool steps, the usage, the result event, the
// CLI's structured `AGY_ERROR` report — and reads it into one verdict when the process has closed
// (agyCloseVerdict). Nothing here spawns or decides HOW a failure is raised.
//
// The stream (agy 1.5.25; probes P6, P7, P8 and the recorded shapes in
// test/fixtures/agy-event-streams.json):
//   init         conversation_id → the session; init.model → the model the CLI runs
//   step_update  agent_response ACTIVE text_delta → text; DONE (may carry a last delta) closes the
//                segment. tool ACTIVE → tool_use; DONE → tool_result; ERROR → a failed tool_result
//                (a hook or settings deny lands here and the turn continues). subagent → agent
//                activity rows. error_message → a warning row. user_input, checkpoint and
//                system_message are not shown.
//   result       SUCCESS | ERROR | CANCELED | INTERRUPTED | WAITING | INVALID | RUNNING, the final
//                `response`, `usage` and `denied_actions` (an approval headless mode could not ask
//                for). Only SUCCESS and ERROR were ever seen; an interrupt is ERROR "interrupted".
//
// The stream carries NO tool-call id (P8). A step is named by (conversation_id, step_index), which
// is what the approval hook receives as (conversationId, stepIdx); onToolStep hands exactly that to
// the approval guard. The ACTIVE step is written about 85 ms BEFORE the hook runs.
//
// Redaction boundary: an interactive sign-in prints a Google OAuth link on stderr. It is withheld
// from everything retained here (and so from every message and log built from it): a turn cannot
// answer it, and a link in a shared conversation would invite someone to sign in with their own
// account.
import { appendTail } from "../util/tail.js";
import type { TurnEvent, TurnEventHandler } from "./events.ts";

export const MAX_RETAINED = 64_000; // stderr/delta kept for error context — tail only, never unbounded
const HARNESS = "agy";
const LABEL = "Antigravity";

export type AgyUsage = {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
};
type AgyToolInfo = { name?: string; parameters?: Record<string, unknown> | null; output?: unknown; error?: { type?: string; message?: string } | null };
type AgySubagent = { type_name?: string; role?: string; initial_prompt?: string; conversation_id?: string };
type AgyStep = {
  conversation_id?: string;
  step_index?: number;
  state?: string;
  step_type?: string;
  text_delta?: string;
  tool_name?: string;
  usage?: AgyUsage | null;
  tool_info?: AgyToolInfo | null;
  subagent_info?: { subagents?: AgySubagent[] | null } | null;
  error?: { message?: string } | string | null;
  message?: string;
};
export type AgyResult = {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  finished_reason?: string;
  duration_seconds?: number;
  num_turns?: number;
  usage?: AgyUsage | null;
  denied_actions?: { action?: string; display_name?: string }[] | null;
};
export type AgyStreamEvent = {
  event?: string;
  conversation_id?: string;
  init?: { model?: string; cwd?: string } | null;
  step_update?: AgyStep | null;
  result?: AgyResult | null;
};

/** The CLI's structured failure report: `AGY_ERROR: {…}` on stderr, exit code 3. */
export type AgyErrorReport = {
  shortError: string;
  status: string;
  errorCode: number;
  codeKind: string;
  retryable: boolean;
  errorId: string;
};

/** The provider kinds the orchestrator reads (run-attempts/classify.ts); "" is an unclassified failure. */
export type AgyFailureKind = "authentication" | "usage_limit" | "transient" | "model_rejected" | "";

/** A tool step as the approval guard needs it: the hook's (conversationId, stepIdx) is `id`. */
export type AgyToolStep = { id: string; conversationId: string; stepIndex: number; name: string; args: Record<string, unknown> };

export type AgyStreamCallbacks = {
  onDelta?: ((delta: string) => unknown) | null;
  onEvent?: TurnEventHandler | null;
  onSessionResolved?: ((sessionId: string) => unknown) | null;
  onToolStep?: ((step: AgyToolStep) => unknown) | null;
  /** End the process now (the runner's group stop): only for a sign-in prompt caught live. */
  abort?: ((reason: "authentication") => unknown) | null;
};

// ── Failure classification ───────────────────────────────────────────────────────────────────

// The CLI's OWN sign-in prompts, matched on STDERR only and only at the start of a line (after an
// optional `Error:` prefix), so neither the model's answer (stdout) nor a tool or MCP server that
// merely mentions signing in can end a healthy turn. Without a cached credential the CLI prints one
// of these and then waits 60 s for a pasted code that never comes.
const LIVE_AUTH_RE = /^\s*(?:error:\s*)?(?:authentication required\b|authentication failed or timed out\b|please sign in\b)/i;
const SIGN_IN_LINK_RE = /https?:\/\/\S*(?:accounts\.google\.com|oauth2?)\S*/gi;
const CONVERSATION_NOT_FOUND_RE = /conversation\s+"?([^"\s]*)"?\s+not found/i;
const INVALID_MODEL_RE = /invalid model(?: selection)?\b|unknown model\b|model[^\n]{0,40}\b(?:not found|is not supported|not available)/i;
const AUTH_TEXT_RE = /api key (?:not valid|expired|invalid)|api_key_invalid|unauthenticated|invalid authentication|authentication (?:required|failed)|please sign in|permission[_ ]denied|invalid[_ ]grant|token (?:has been )?(?:expired|revoked)/i;
const QUOTA_TEXT_RE = /resource[_ ]exhausted|quota|rate[_ -]?limit|too many requests|exhausted your (?:capacity|quota)|usage limit|out of credits?|billing (?:is )?(?:not enabled|disabled)/i;
const TRANSIENT_TEXT_RE = /\b(?:unavailable|deadline[_ ]exceeded|overloaded|temporarily|internal error|try again later|connection reset|timed out|timeout|model unavailable)\b/i;
const TRANSIENT_STATUSES = new Set(["UNAVAILABLE", "DEADLINE_EXCEEDED", "INTERNAL", "ABORTED"]);

/** Read one stderr line as the CLI's `AGY_ERROR: {…}` report, or null. */
export function parseAgyErrorLine(line: unknown): AgyErrorReport | null {
  const match = /AGY_ERROR:\s*(\{.*\})\s*$/.exec(String(line ?? ""));
  if (!match) return null;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  return {
    shortError: String(body.short_error ?? ""),
    status: String(body.status ?? ""),
    errorCode: Number(body.error_code) || 0,
    codeKind: String(body.code_kind ?? ""),
    retryable: body.retryable === true,
    errorId: String(body.error_id ?? ""),
  };
}

/** The readable part of a CLI error: the executor's wrapper prefixes dropped, one line, bounded. */
export function agyErrorText(message: unknown): string {
  return String(message ?? "")
    .replace(/^(?:error:\s*)?(?:agent executor error:\s*)?(?:generating and executing:\s*)?/i, "")
    .replace(/,?\s*Details:\s*\[.*$/s, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

/**
 * The provider kind of a failure the CLI reported. A structured report (`AGY_ERROR`) is read by its
 * status, HTTP or gRPC code and retryability first; the wording decides only what those leave open.
 */
export function classifyAgyFailure({ status = "", errorCode = 0, codeKind = "", retryable = false, message = "" }: Partial<AgyErrorReport> & { message?: string } = {}): AgyFailureKind {
  const text = String(message || "");
  const upper = String(status || "").toUpperCase();
  const http = codeKind === "http" ? Number(errorCode) || 0 : 0;
  // A refusal by ChannelGate's own egress proxy is not a credential problem of the license.
  const fromGateway = /channelgate|egress/i.test(text);
  // 1. The structured status, HTTP code and retryability. A 503 or a 429 whose wording says "model
  //    ... not available" is the service or the quota speaking, never a rejected model: reading the
  //    wording first turned a busy model into a dead end with no retry and no failover.
  if (upper === "NOT_FOUND" && /\bmodels?\b/i.test(text)) return "model_rejected";
  if (!fromGateway && (upper === "UNAUTHENTICATED" || upper === "PERMISSION_DENIED" || http === 401 || http === 403)) return "authentication";
  if (upper === "RESOURCE_EXHAUSTED" || http === 429) return "usage_limit";
  if (retryable || TRANSIENT_STATUSES.has(upper) || http === 408 || http >= 500) return "transient";
  // 2. The wording, only for what the structured facts left open.
  if (INVALID_MODEL_RE.test(text)) return "model_rejected";
  if (!fromGateway && AUTH_TEXT_RE.test(text)) return "authentication";
  if (QUOTA_TEXT_RE.test(text)) return "usage_limit";
  if (TRANSIENT_TEXT_RE.test(text)) return "transient";
  return "";
}

/** The sentence a classified failure is raised with. */
export function agyFailureMessage(kind: AgyFailureKind, detail = "", { model = "" }: { model?: string } = {}): string {
  const said = agyErrorText(detail);
  // "<sentence>: <the CLI's words>." — one closing stop, whether or not the CLI wrote one.
  const tail = said ? `: ${said}${/[.!?]$/.test(said) ? "" : "."}` : ".";
  switch (kind) {
    case "authentication": return `${LABEL} could not authenticate with this license${tail} Check the license's key or sign-in on the gateway's Licenses page.`;
    case "usage_limit": return `${LABEL} reached a quota or usage limit for this license${tail}`;
    case "transient": return `${LABEL}'s model service did not answer${tail}`;
    case "model_rejected": return `${LABEL} does not offer the model ${model || "requested"} to this license${tail}`;
    default: return `${LABEL} failed${tail}`;
  }
}

export const AGY_LIVE_AUTH_MESSAGE = `${LABEL} is not signed in for this license: it asked for an interactive Google sign-in, which a turn cannot answer. Sign the license in again on the gateway's Licenses page.`;

// ── Per-event mapping ────────────────────────────────────────────────────────────────────────

const clip = (value: unknown, max = 60): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const baseName = (value: unknown): string => String(value ?? "").split("/").filter(Boolean).pop() || "";

/** The name a tool row shows: `ServerName/ToolName` for an MCP call, the CLI's own name otherwise. */
export function agyToolName(info: AgyToolInfo | null | undefined, toolName = ""): string {
  const name = String(info?.name || toolName || "tool");
  const params = info?.parameters || {};
  if (name === "call_mcp_tool" && params.ServerName && params.ToolName) return `${params.ServerName}/${params.ToolName}`;
  return name;
}

/** A short readable argument for a tool row (the stream's parameters are a summary, P8). */
export function agyToolTarget(info: AgyToolInfo | null | undefined): string {
  const p = (info?.parameters || {}) as Record<string, unknown>;
  if (typeof p.CommandLine === "string") return clip(p.CommandLine);
  for (const key of ["Path", "AbsolutePath", "TargetFile", "File"]) if (typeof p[key] === "string") return baseName(p[key]);
  for (const key of ["Query", "Url", "URL", "Pattern", "Name"]) if (typeof p[key] === "string") return clip(p[key]);
  const first = Object.values(p).find((v) => typeof v === "string" && v.trim());
  return first ? clip(first) : "";
}

const sumUsage = (a: AgyUsage, b: AgyUsage | null | undefined): AgyUsage => {
  const out: AgyUsage = { ...a };
  for (const key of ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"] as const) {
    const n = Number(b?.[key]);
    if (Number.isFinite(n) && n > 0) out[key] = (out[key] || 0) + n;
  }
  return out;
};

// ── The handler ──────────────────────────────────────────────────────────────────────────────

export function createAgyStreamHandler(callbacks: AgyStreamCallbacks = {}) {
  const { onDelta = null, onEvent = null, onSessionResolved = null, onToolStep = null, abort = null } = callbacks;
  const emit = (event: TurnEvent) => {
    try { onEvent?.(event); } catch { /* a status callback must never end a live run */ }
  };
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let stderr = "";
  let deltaText = "";
  let sessionId = "";
  let model = "";
  let result: AgyResult | null = null;
  let agyError: AgyErrorReport | null = null;
  let liveFailure: { kind: "authentication"; line: string } | null = null;
  let toolUseCount = 0;
  let stepUsage: AgyUsage = {};
  let lastTextStep = "";
  let raw: AgyStreamEvent | null = null;
  const pendingTools = new Map<string, string>();
  const subagents = new Map<string, string>();

  const resolveSession = (id: unknown) => {
    const value = String(id || "").trim();
    if (!value || value === sessionId) return;
    sessionId = value;
    try { onSessionResolved?.(value); } catch { /* status only */ }
  };

  const text = (step: AgyStep, key: string) => {
    const delta = typeof step.text_delta === "string" ? step.text_delta : "";
    if (!delta) return;
    // A new answer segment after tool steps starts on its own paragraph in the live view; the
    // final answer is the result's `response`, not this concatenation.
    let out = delta;
    if (key !== lastTextStep && deltaText && !deltaText.endsWith("\n\n")) out = `${deltaText.endsWith("\n") ? "\n" : "\n\n"}${delta}`;
    lastTextStep = key;
    deltaText = appendTail(deltaText, out, MAX_RETAINED);
    try { onDelta?.(out); } catch { /* streaming only */ }
  };

  const tool = (step: AgyStep, key: string, conversationId: string) => {
    const info = step.tool_info || null;
    const name = agyToolName(info, step.tool_name);
    const target = agyToolTarget(info);
    const state = String(step.state || "");
    if (state === "ACTIVE") {
      if (pendingTools.has(key)) return;
      pendingTools.set(key, name);
      toolUseCount += 1;
      emit({ kind: "tool_use", id: key, name, ...(target ? { target } : {}) });
      try {
        onToolStep?.({ id: key, conversationId, stepIndex: Number(step.step_index), name: String(info?.name || step.tool_name || ""), args: { ...(info?.parameters || {}) } });
      } catch { /* the guard records; it never ends the stream */ }
      return;
    }
    if (state !== "DONE" && state !== "ERROR") return;
    // A step can end without its ACTIVE having been seen (a very short one); it still ran.
    if (!pendingTools.has(key)) toolUseCount += 1;
    pendingTools.delete(key);
    const failed = state === "ERROR" || Boolean(info?.error?.message);
    emit({ kind: "tool_result", id: key, name, ...(target ? { target } : {}), status: failed ? "failed" : "completed" });
  };

  const subagent = (step: AgyStep, key: string) => {
    const list = Array.isArray(step.subagent_info?.subagents) ? step.subagent_info!.subagents! : [];
    const state = String(step.state || "");
    const status = state === "ACTIVE" ? "running" : state === "ERROR" ? "failed" : "completed";
    list.forEach((child, index) => {
      const id = `${key}:${index}`;
      const was = subagents.get(id);
      if (was === status) return;
      subagents.set(id, status);
      const name = String(child?.type_name || child?.role || "").trim();
      const description = clip(child?.initial_prompt, 120);
      emit({
        kind: "agent_activity", id, engine: HARNESS, status,
        ...(name ? { name } : {}), ...(description ? { description } : {}),
        ...(child?.conversation_id ? { aliasIds: [String(child.conversation_id)] } : {}),
      });
    });
  };

  const errorRow = (step: AgyStep) => {
    const said = typeof step.error === "string" ? step.error : step.error?.message || step.message || "";
    emit({ kind: "engine_note", text: `⚠️ ${LABEL} reported an error${said ? `: ${agyErrorText(said)}` : " in this step."}` });
  };

  function handleEvent(event: AgyStreamEvent) {
    raw = event;
    switch (event.event) {
      case "init": {
        resolveSession(event.conversation_id);
        const reported = String(event.init?.model || "").trim();
        if (reported && reported !== model) {
          model = reported;
          emit({ kind: "runtime_model", model: reported });
        }
        return;
      }
      case "step_update": {
        const step = event.step_update || {};
        const conversationId = String(step.conversation_id || sessionId || "");
        // Subagents' own steps are never in the parent stream (P5); a step of another conversation
        // would still be named by its own id.
        const key = `${conversationId}:${Number(step.step_index)}`;
        if (step.state === "DONE" && step.usage) stepUsage = sumUsage(stepUsage, step.usage);
        switch (step.step_type) {
          case "agent_response": return text(step, key);
          case "tool": return tool(step, key, conversationId);
          case "subagent": return subagent(step, key);
          case "error_message": return errorRow(step);
          default: return; // user_input, checkpoint, system_message
        }
      }
      case "result": {
        result = event.result || {};
        resolveSession(result.conversation_id);
        return;
      }
      default: return;
    }
  }

  function readStdoutLine(line: string) {
    if (!line.trim()) return;
    let event: AgyStreamEvent;
    try {
      event = JSON.parse(line);
    } catch {
      return; // not an event (the CLI never mixes prose into stream-json stdout)
    }
    if (event && typeof event === "object") handleEvent(event);
  }

  function readStderrLine(raw: string) {
    const line = raw.replace(SIGN_IN_LINK_RE, "<sign-in link withheld>");
    stderr = appendTail(stderr, `${line}\n`, MAX_RETAINED);
    const report = parseAgyErrorLine(line);
    if (report) agyError = report;
    if (!liveFailure && LIVE_AUTH_RE.test(line)) {
      liveFailure = { kind: "authentication", line: line.trim() };
      try { abort?.("authentication"); } catch { /* the runner's stop is best effort */ }
    }
  }

  const split = (buffer: string, chunk: string, read: (line: string) => void): string => {
    const lines = (buffer + chunk).split("\n");
    const rest = lines.pop() ?? "";
    for (const line of lines) read(line.replace(/\r$/, ""));
    return rest;
  };

  return {
    readStdout(chunk: string) { stdoutBuffer = split(stdoutBuffer, String(chunk), readStdoutLine); },
    readStderr(chunk: string) { stderrBuffer = split(stderrBuffer, String(chunk), readStderrLine); },
    /** Read an unterminated last line of either pipe (after the process closed). */
    flush() {
      if (stdoutBuffer) readStdoutLine(stdoutBuffer);
      if (stderrBuffer) readStderrLine(stderrBuffer);
      stdoutBuffer = "";
      stderrBuffer = "";
    },
    get sessionId() { return sessionId; },
    get model() { return model; },
    get result() { return result; },
    get agyError() { return agyError; },
    get liveFailure() { return liveFailure; },
    get stderr() { return stderr; },
    get deltaText() { return deltaText; },
    get toolUseCount() { return toolUseCount; },
    get pendingToolNames() { return [...pendingTools.values()]; },
    get raw() { return raw; },
    /** The turn's token counts: the result's figures, or the steps' where those are larger (an interrupt). */
    get usage(): AgyUsage {
      const reported = result?.usage || {};
      const out: AgyUsage = {};
      for (const key of ["input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens", "total_tokens"] as const) {
        out[key] = Math.max(Number(reported[key]) || 0, Number(stepUsage[key]) || 0);
      }
      return out;
    },
  };
}

export type AgyStreamHandler = ReturnType<typeof createAgyStreamHandler>;

// ── The verdict ──────────────────────────────────────────────────────────────────────────────

export type AgyVerdict =
  | { outcome: "answer"; text: string }
  /** Ended by the gateway's own stop (or a stop status): the turn was stopped on purpose. */
  | { outcome: "stopped"; status: string }
  /** Ended by a signal the gateway did not send (the CLI's "interrupted"): a process death. */
  | { outcome: "interrupted" }
  | { outcome: "silence" }
  | { outcome: "failure"; reason: "provider"; kind: AgyFailureKind; message: string; live?: boolean }
  | { outcome: "failure"; reason: "session_lost"; message: string }
  | { outcome: "failure"; reason: "denied"; message: string; denied: string[] }
  | { outcome: "failure"; reason: "state"; message: string; status: string }
  | { outcome: "failure"; reason: "process"; message: string };

type CloseFacts = { code?: number | null; signal?: string | null; aborted?: boolean; timedOut?: boolean; model?: string };

const isInterrupted = (result: AgyResult): boolean =>
  /^interrupted$/i.test(String(result.error || "").trim()) || /^interrupted$/i.test(String(result.finished_reason || "").trim());

/** What the CLI's evidence says about a failure it reported (stderr report first, then its words). */
function providerVerdict(stream: AgyStreamHandler, message: string, model: string): AgyVerdict {
  const said = `${message}\n${stream.stderr}`;
  const missing = CONVERSATION_NOT_FOUND_RE.exec(said);
  if (missing) {
    return { outcome: "failure", reason: "session_lost", message: `${LABEL} conversation not found (${missing[1] || "unknown id"}): the conversation this thread resumes no longer exists.` };
  }
  const report = stream.agyError;
  const detail = report?.shortError || message || (stream.stderr.trim().split("\n").filter(Boolean).pop() ?? "");
  const kind = classifyAgyFailure({ ...(report || {}), message: `${detail}\n${message}` });
  return { outcome: "failure", reason: "provider", kind, message: agyFailureMessage(kind, detail, { model }) };
}

/** How a closed `agy -p` turn ended, read from what its pipes said. Pure. */
export function agyCloseVerdict(stream: AgyStreamHandler, { code = 0, signal = null, aborted = false, timedOut = false, model = "" }: CloseFacts = {}): AgyVerdict {
  if (aborted) return { outcome: "stopped", status: String(stream.result?.status || "") };
  const live = stream.liveFailure;
  if (live) return { outcome: "failure", reason: "provider", kind: "authentication", message: AGY_LIVE_AUTH_MESSAGE, live: true };
  if (timedOut) return { outcome: "silence" };
  const result = stream.result;
  if (result) {
    const status = String(result.status || "").toUpperCase();
    if (status === "SUCCESS") {
      const response = String(result.response || "");
      const denied = (Array.isArray(result.denied_actions) ? result.denied_actions : [])
        .map((entry) => {
          const shown = String(entry?.display_name || "").trim();
          const action = String(entry?.action || "").trim();
          return shown && action && shown !== action ? `${shown} (${action})` : shown || action || "a tool";
        });
      if (denied.length && !response.trim()) {
        return {
          outcome: "failure", reason: "denied", denied,
          message: `${LABEL} ended the turn without an answer: it was not allowed to use ${denied.map((d) => `\`${d}\``).join(", ")} and could not ask for approval in a headless run.`,
        };
      }
      return { outcome: "answer", text: response };
    }
    if (status === "CANCELED" || status === "INTERRUPTED") return { outcome: "stopped", status };
    if (status === "ERROR") {
      if (isInterrupted(result)) return { outcome: "interrupted" };
      return providerVerdict(stream, String(result.error || ""), model);
    }
    return { outcome: "failure", reason: "state", status: status || "unknown", message: `${LABEL} ended in state ${status || "unknown"}.` };
  }
  // No result: the CLI stopped before or without reporting one.
  if (stream.agyError || CONVERSATION_NOT_FOUND_RE.test(stream.stderr) || INVALID_MODEL_RE.test(stream.stderr)) {
    return providerVerdict(stream, "", model);
  }
  if (code !== 0 || signal) return { outcome: "failure", reason: "process", message: "" };
  return { outcome: "failure", reason: "process", message: `${LABEL} stopped before reporting that the turn completed.` };
}
