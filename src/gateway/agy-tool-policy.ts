// What an Antigravity (`agy`) tool call may do, decided by the daemon for the run's PreToolUse hook
// (src/gateway/hooks/agy-pretool.ts → the control socket → `tool_permission_decision`).
//
// agy has no settings file the gateway can lock (Claude Code reads `.claude/settings.json`), and no
// `--permission-prompt-tool`. What it has is a PreToolUse hook that fires for EVERY tool call — the
// model's, a subagent's, a swarm worker's, a workflow agent's (probe P5) — and whose answer is final:
// `auto_approve` runs the call (every action, unsandboxed ones included: probe P4), `deny` refuses it.
// Anything else is unsafe: an empty answer is a deny, and `allow` falls through to agy's own check,
// which in headless mode soft-denies AND ends the turn (probe P1). So this module answers only
// auto_approve or deny; an `ask` becomes one of the two after a person decides the card.
//
// The policy reads the SAME posture Claude's lockdown file is built from (gateway/tool-posture.ts),
// so a mode means the same thing to both harnesses (test/tool-posture-parity.test.ts). Rows, first
// match wins:
//   1. a write into a file that decides what agy starts (the run's private home, any `.gemini`
//      folder, a workspace `.agents|.agent|_agents|_agent` hooks.json or mcp_config.json, a
//      `.claude/settings.json`) → deny, in every posture, the admin bypass included. A link never
//      hides one: the nearest existing ancestor is resolved first.
//   2. the home guard (the container mounts the operator home, the author is not an admin) → the
//      shell and every write are denied, as Claude's HOME_GUARD_DENY.
//   3. always denied: Antigravity's own `schedule` (it dies with the turn: the gateway's schedules
//      outlive it), `ask_question` (headless, it answers "User Skipped"), a tool this gateway does
//      not know, and an MCP call that names no server or tool. Under the bypass too (deliberate).
//   4. network off: `search_web` (it runs on Google's side, where the egress proxy cannot see it)
//      and the URL tools → deny, under the bypass too.
//   5. the admin bypass → auto_approve.
//   6. the shell and writes granted (posture.bashy) → auto_approve.
//   7. otherwise the shell and writes ask; the channel's MEMORY.md is written without a card when
//      memory is on (posture.memoryWrite), as Claude's narrow Write(MEMORY.md) grant.
//   8. reads, task bookkeeping and the subagent family → auto_approve (their own tool calls come
//      back through this hook).
//   9. an MCP tool the channel's lockdown admits (folders.js lockdownMcpToolRefs) → auto_approve;
//      any other asks.
//  10. web search and URL fetches with network on → ask.
// Clean (`posture.clean`) has no approval path, exactly as Claude's Clean run has no permission
// tool: whatever would ask is denied.
// The memory reviewer's run (engines/utility-turn.ts agyUtilityTurn) is decided by its own row set
// instead (agyReviewerDecision): reads and the one gateway memory save, everything else denied.
//
// An `ask` is remembered under Claude's own tool names (`Bash`, `Write`, `Edit`, `WebSearch`,
// `WebFetch`, `mcp__<server>__<tool>`), so a tool approved "forever" in a channel means the same
// thing to both harnesses, and requestApproval (gateway/approvals.ts) decides it exactly as it
// decides Claude's permission_prompt: Auto mode, the admin author in an Admin channel, a tool
// approved for the channel or the thread, otherwise a card.
//
// Forgery: the hook's capability exposes only the decision tool, but the run's own files sit in a
// folder the run can read, so a request may come from the model rather than from agy. Such a
// request must never leave a remembered grant behind. The thread and forever scopes are offered
// only when the engine's OWN output stream reported the very step the request names: agy emits the
// ACTIVE tool step about 85 ms before it starts the hook (probe P8), and the stream carries no
// tool-call id, so the match is (conversationId, stepIdx) with the same tool name and the stream's
// parameter summary agreeing with the hook's arguments, each step used once. A subagent's calls
// never appear in the parent's stream (P8), so they are always decided once.
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { maskPermissionInput } from "./permission-input-mask.ts";
import type { ToolPosture } from "./tool-posture.ts";

export type AgyDecision = "auto_approve" | "deny";
export type AgyPolicyDecision = AgyDecision | "ask";

export interface AgyPolicyPaths {
  /** The run's working folder (agy's workspace). */
  cwd: string;
  /** The run's private HOME (gateway/agy-run-home.ts). */
  runHome: string;
  /** The hook capability file inside that home. */
  hookCapFile?: string;
}

export interface AgyPolicyInput {
  posture: ToolPosture;
  /** The channel's network switch, read when the call arrives. */
  network: boolean;
  tool: string;
  args: Record<string, unknown> | null | undefined;
  /** The MCP tool refs the lockdown admits (`mcp__<server>` or `mcp__<server>__<tool>`). */
  allowRefs?: readonly string[];
  paths: AgyPolicyPaths;
}

export interface AgyPolicyResult {
  decision: AgyPolicyDecision;
  reason: string;
  /** Claude's name for the tool: what an approval card shows and a remembered grant stores. */
  rememberKey: string;
  /** The card's preview of the call (secret-looking values masked). */
  cardInput: Record<string, unknown>;
}

const SHELL_TOOLS = new Set(["run_command", "run_workflow"]);
const WRITE_TOOLS = new Set(["write_file", "edit_file"]);
const ALWAYS_APPROVED = new Set(["read_file", "list_resources", "read_resource", "update_steps", "manage_task", "finish"]);
// Their own tool calls come back through this same hook in-process (probe P5): approving the
// delegation hands over nothing the children could not ask for themselves.
const SUBAGENT_TOOLS = new Set(["invoke_subagent", "swarm", "define_subagent", "manage_subagents", "send_message"]);
const URL_TOOLS = new Set(["read_url", "execute_url"]);
const ALWAYS_DENIED: Readonly<Record<string, string>> = Object.freeze({
  schedule: "use the gateway's schedule tools; Antigravity's own schedule does not outlive the turn",
  ask_question: "ask in the reply; nobody can answer Antigravity's own question prompt here",
});
export const AGY_KNOWN_TOOLS: readonly string[] = Object.freeze([...SHELL_TOOLS, ...WRITE_TOOLS, ...ALWAYS_APPROVED, ...SUBAGENT_TOOLS, ...URL_TOOLS, ...Object.keys(ALWAYS_DENIED), "search_web", "call_mcp_tool"]);
const KNOWN_TOOLS = new Set(AGY_KNOWN_TOOLS);

export const HOME_GUARD_REASON = "this channel mounts the operator home; only an admin author may change files or run commands";
export const PRIVATE_RUN_FILE_REASON = "this file holds the gateway's own credentials for this run; a run never reads it";
export const MANAGED_PATH_REASON = "this file decides which tools and servers Antigravity starts; a run never changes it";
export const NETWORK_OFF_REASON = "network is off in this channel";
export const LEAN_REASON = "Approval cards are unavailable in Clean mode. Use a channel with Clean off.";

const AGENT_CONFIG_DIRS = new Set([".agents", ".agent", "_agents", "_agent"]);
const AGENT_CONFIG_FILES = new Set(["hooks.json", "mcp_config.json"]);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

// A path as the kernel would open it: the nearest existing ancestor resolved through its links, a
// dangling link followed by hand (writing through it creates its target), the not-yet-existing
// rest appended. Never throws.
function realish(absolute: string, depth = 0): string {
  let head = absolute;
  const rest: string[] = [];
  for (;;) {
    const tail = [...rest].reverse();
    try {
      return path.join(realpathSync(head), ...tail);
    } catch { /* not there, or a dangling link */ }
    try {
      if (depth < 16 && lstatSync(head).isSymbolicLink()) return realish(path.join(path.resolve(path.dirname(head), readlinkSync(head)), ...tail), depth + 1);
    } catch { /* not there */ }
    const parent = path.dirname(head);
    if (parent === head) return absolute;
    rest.push(path.basename(head));
    head = parent;
  }
}

const inside = (child: string, parent: string): boolean => Boolean(parent) && (child === parent || child.startsWith(`${parent.replace(/\/+$/, "")}/`));

function managedByName(absolute: string): boolean {
  const parts = absolute.split("/").filter(Boolean);
  if (parts.includes(".gemini")) return true;
  if (absolute.endsWith("/.claude/settings.json")) return true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (AGENT_CONFIG_DIRS.has(parts[i]) && AGENT_CONFIG_FILES.has(parts[i + 1])) return true;
  }
  return false;
}

// The one file of the private run folder a run is meant to read: the channel rules that did not
// fit agy's rules file, which those rules tell the model to read (gateway/agy-run-home.ts
// AGY_RULES_OVERFLOW_FILE; test/agy-tool-policy.test.ts keeps the two names equal).
export const RULES_OVERFLOW_NAME = "rules-overflow.md";

/** Whether a read of `target` reaches the gateway's private run folder (the hook capability's folder). */
export function isPrivateRunFile(target: string, paths: AgyPolicyPaths): boolean {
  if (!paths.hookCapFile) return false;
  const folders = [path.dirname(paths.hookCapFile), realish(path.dirname(paths.hookCapFile))];
  const lexical = path.resolve(paths.cwd || "/", target);
  const real = realish(lexical);
  const overflow = folders.map((folder) => path.join(folder, RULES_OVERFLOW_NAME));
  return [lexical, real].some((candidate) => folders.some((folder) => inside(candidate, folder)))
    && !(overflow.includes(lexical) && overflow.includes(real));
}

/** Whether a write to `target` (relative to the workspace) would change what agy starts. */
export function isManagedPath(target: string, paths: AgyPolicyPaths): boolean {
  const lexical = path.resolve(paths.cwd || "/", target);
  const real = realish(lexical);
  const homes = [paths.runHome, paths.runHome ? realish(paths.runHome) : ""].filter(Boolean);
  const caps = [paths.hookCapFile || "", paths.hookCapFile ? realish(paths.hookCapFile) : ""].filter(Boolean);
  return [lexical, real].some((candidate) => managedByName(candidate)
    || homes.some((home) => inside(candidate, home))
    || caps.includes(candidate));
}

// Whether `target` (relative to the workspace) lies in the run home, lexically or through links.
function isInRunHome(target: string, paths: AgyPolicyPaths): boolean {
  if (!paths.runHome) return false;
  const lexical = path.resolve(paths.cwd || "/", target);
  const homes = [paths.runHome, realish(paths.runHome)];
  return [lexical, realish(lexical)].some((candidate) => homes.some((home) => inside(candidate, home)));
}

// The same names, looked for anywhere in a command or a script (a shell can spell a path many
// ways; this refuses the plain spellings, and the home's own files are 0600 in a folder agy
// snapshots at start, probe P9).
function mentionsManagedPath(text: string, paths: AgyPolicyPaths): boolean {
  if (!text) return false;
  if (paths.runHome && text.includes(paths.runHome)) return true;
  if (paths.hookCapFile && text.includes(paths.hookCapFile)) return true;
  if (text.includes(".gemini")) return true;
  if (text.includes(".claude/settings.json")) return true;
  return /(?:^|[\s/'"=])[._]agents?\/+(?:hooks|mcp_config)\.json/.test(text);
}

// The lockdown's refs, matched structurally: `mcp__<server>` admits the whole server,
// `mcp__<server>__<tool>` exactly one tool. A name never matches by prefix alone.
function mcpAdmitted(server: string, tool: string, refs: readonly string[]): boolean {
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref.startsWith("mcp__")) continue;
    const rest = ref.slice(5);
    if (rest === server) return true;
    const split = rest.indexOf("__");
    if (split > 0 && rest.slice(0, split) === server && rest.slice(split + 2) === tool) return true;
  }
  return false;
}

// Claude's name for the call, and what its card shows.
function describe(tool: string, args: Record<string, unknown>): { rememberKey: string; cardInput: Record<string, unknown> } {
  switch (tool) {
    case "run_command": return { rememberKey: "Bash", cardInput: { command: str(args.CommandLine) } };
    case "run_workflow": return { rememberKey: "Bash", cardInput: { command: str(args.Script) || str(args.ScriptPath) } };
    case "write_file": return { rememberKey: "Write", cardInput: { file_path: str(args.Path) } };
    case "edit_file": return { rememberKey: "Edit", cardInput: { file_path: str(args.Path) } };
    case "search_web": return { rememberKey: "WebSearch", cardInput: { query: str(args.query) } };
    case "read_url":
    case "execute_url": return { rememberKey: "WebFetch", cardInput: { url: str(args.Url) || str(args.url) || str(args.URL) } };
    case "call_mcp_tool": {
      const server = str(args.ServerName), name = str(args.ToolName);
      const input = args.Arguments && typeof args.Arguments === "object" ? args.Arguments : {};
      const rememberKey = `mcp__${server}__${name}`;
      // Masked by the same rule as Claude's permission_prompt, under the same tool name.
      return { rememberKey, cardInput: maskPermissionInput(input, rememberKey) as Record<string, unknown> };
    }
    default: return { rememberKey: tool, cardInput: {} };
  }
}

/** The decision for one agy tool call. Pure apart from resolving links on the paths it is given. */
export function agyToolDecision({ posture, network, tool, args, allowRefs = [], paths }: AgyPolicyInput): AgyPolicyResult {
  const name = str(tool);
  const a = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
  const { rememberKey, cardInput } = describe(name, a);
  const result = (decision: AgyPolicyDecision, reason: string): AgyPolicyResult => {
    if (decision === "ask" && posture.clean) return { decision: "deny", reason: LEAN_REASON, rememberKey, cardInput };
    return { decision, reason, rememberKey, cardInput };
  };

  // 1. Managed paths, in every posture.
  if (WRITE_TOOLS.has(name) && isManagedPath(str(a.Path), paths)) return result("deny", MANAGED_PATH_REASON);
  if (name === "run_command" && mentionsManagedPath(str(a.CommandLine), paths)) return result("deny", MANAGED_PATH_REASON);
  if (name === "run_workflow" && [a.Script, a.ScriptPath, a.Cwd].some((field) => mentionsManagedPath(str(field), paths))) return result("deny", MANAGED_PATH_REASON);
  // The gateway's private run folder (the hook's capability, the MCP secret bundle) is not the
  // run's to read. Everything else is: the personal skills under the home's .gemini, a workspace's
  // own .gemini or .claude files.
  if (name === "read_file" && isPrivateRunFile(str(a.Path), paths)) return result("deny", PRIVATE_RUN_FILE_REASON);

  // 2. The home guard.
  if (posture.homeGuardDeny && (SHELL_TOOLS.has(name) || WRITE_TOOLS.has(name))) return result("deny", HOME_GUARD_REASON);

  // 3. Always denied.
  if (Object.hasOwn(ALWAYS_DENIED, name)) return result("deny", ALWAYS_DENIED[name]);
  if (!KNOWN_TOOLS.has(name)) return result("deny", "this gateway does not recognize this Antigravity tool");
  if (name === "call_mcp_tool" && (!str(a.ServerName) || !str(a.ToolName))) return result("deny", "an MCP call must name its server and its tool");

  // 4. Network off.
  if ((name === "search_web" || URL_TOOLS.has(name)) && !network) return result("deny", NETWORK_OFF_REASON);

  // 5. The admin bypass.
  if (posture.bypass) return result("auto_approve", "the admin author's run in an Admin channel");

  // 6–7. The shell and writes.
  if (SHELL_TOOLS.has(name) || WRITE_TOOLS.has(name)) {
    if (posture.bashy) return result("auto_approve", "this channel runs the shell and file writes without a card");
    if (WRITE_TOOLS.has(name) && posture.memoryWrite && isChannelMemoryFile(str(a.Path), paths)) {
      return result("auto_approve", "the channel's MEMORY.md");
    }
    return result("ask", "this channel asks before the shell or a file write");
  }

  // 8. Reads, bookkeeping, subagents.
  if (ALWAYS_APPROVED.has(name)) return result("auto_approve", "reading and task bookkeeping run without a card");
  if (SUBAGENT_TOOLS.has(name)) return result("auto_approve", "a subagent's own tool calls come back through this hook");

  // 9. MCP tools.
  if (name === "call_mcp_tool") {
    if (mcpAdmitted(str(a.ServerName), str(a.ToolName), allowRefs)) return result("auto_approve", "a connection this channel admits");
    return result("ask", "this MCP tool is not pre-approved in this channel");
  }

  // 10. Web search and URL tools with network on.
  return result("ask", "this channel asks before searching or fetching from the web");
}

// ── The memory reviewer's row set (engines/utility-turn.ts agyUtilityTurn) ──────────────────────
// The post-reply memory reviewer is the gateway's own restricted utility turn: it may read and save
// memory, nothing else. Its run is armed with this row set INSTEAD of the posture rows above, so no
// channel switch (Auto, Admin, the shell grant, an admitted connection) widens it: a read, or the
// one gateway save tool, is auto_approved; every other call — the shell, a write, a subagent, the
// web, any other MCP tool — is denied, never asked (nobody can answer a card for a review, and a
// hook deny lets the turn continue: probe P1/P3). The gateway's private run folder and the rest
// of the run home (the license's sign-in copy) stay unreadable.
export const REVIEWER_DENY_REASON = "the memory reviewer may only read and save memory";
/** The reviewer never needs its run home, which holds the license's sign-in copy (agy-login.ts). */
export const REVIEWER_RUN_HOME_REASON = "the memory reviewer never reads its run home, which holds the license's sign-in";
export const REVIEWER_READ_TOOLS: ReadonlySet<string> = new Set(["read_file", "list_resources", "read_resource"]);
/** The one MCP tool the reviewer may call: the gateway server's memory save. */
export const REVIEWER_MCP_TOOL = Object.freeze({ server: "gateway", tool: "update_channel_memory" });

/** The reviewer's decision for one agy tool call: auto_approve or deny, never ask. */
export function agyReviewerDecision({ tool, args, paths }: Pick<AgyPolicyInput, "tool" | "args" | "paths">): AgyPolicyResult {
  const name = str(tool);
  const a = (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
  const { rememberKey, cardInput } = describe(name, a);
  const result = (decision: AgyDecision, reason: string): AgyPolicyResult => ({ decision, reason, rememberKey, cardInput });
  if (name === "read_file" && isPrivateRunFile(str(a.Path), paths)) return result("deny", PRIVATE_RUN_FILE_REASON);
  if (name === "read_file" && isInRunHome(str(a.Path), paths)) return result("deny", REVIEWER_RUN_HOME_REASON);
  if (REVIEWER_READ_TOOLS.has(name)) return result("auto_approve", "the memory reviewer reads without a card");
  if (name === "call_mcp_tool" && str(a.ServerName) === REVIEWER_MCP_TOOL.server && str(a.ToolName) === REVIEWER_MCP_TOOL.tool) {
    return result("auto_approve", "the memory reviewer saves memory");
  }
  return result("deny", REVIEWER_DENY_REASON);
}

function isChannelMemoryFile(target: string, paths: AgyPolicyPaths): boolean {
  if (!target || !paths.cwd) return false;
  const lexical = path.resolve(paths.cwd, target);
  // The work folder's own MEMORY.md, not a link out of it.
  return lexical === path.join(paths.cwd, "MEMORY.md") && realish(lexical) === path.join(realish(paths.cwd), "MEMORY.md");
}

// ── The daemon's side: the live runs the hook speaks for ────────────────────────────────────────

/** One tool step the engine's own output stream reported (engines/agy-stream.ts AgyToolStep). */
export interface AgyStreamStep { conversationId: string; stepIndex: number; name: string; args?: Record<string, unknown> | null }

export interface AgyHookRun {
  channelId: string;
  slug: string;
  /** "reviewer": the memory reviewer's row set (agyReviewerDecision) replaces the posture rows. */
  role?: "turn" | "reviewer" | "read-only";
  posture: ToolPosture;
  allowRefs: readonly string[];
  paths: AgyPolicyPaths;
}

interface LiveRun extends AgyHookRun {
  steps: Map<string, { name: string; args: Record<string, unknown> }>;
  consumed: Set<string>;
  waiters: Set<() => void>;
  released: boolean;
}

const MAX_STEPS = 512;
const runs = new Map<string, LiveRun>();
const stepKey = (conversationId: unknown, stepIndex: unknown) => `${String(conversationId || "")}:${Number(stepIndex)}`;

/** Register a run under its hook capability's id. Returns the release function. */
export function registerAgyHookRun(capabilityId: string, run: AgyHookRun): () => void {
  if (!capabilityId) throw new Error("an Antigravity hook run needs its capability id");
  runs.set(capabilityId, { ...run, allowRefs: [...run.allowRefs], steps: new Map(), consumed: new Set(), waiters: new Set(), released: false });
  return () => releaseAgyHookRun(capabilityId);
}

export function releaseAgyHookRun(capabilityId: string): void {
  const run = runs.get(capabilityId);
  runs.delete(capabilityId);
  if (!run) return;
  run.released = true;
  for (const wake of [...run.waiters]) wake();
}

/** Record a step the engine's stream reported (the runner's onToolStep). */
export function noteAgyToolStep(capabilityId: string, step: AgyStreamStep | null | undefined): void {
  const run = runs.get(capabilityId);
  if (!run || !step || !step.conversationId || !Number.isInteger(step.stepIndex)) return;
  const key = stepKey(step.conversationId, step.stepIndex);
  if (run.steps.has(key) || run.consumed.has(key)) return;
  if (run.steps.size >= MAX_STEPS) run.steps.delete(run.steps.keys().next().value as string);
  run.steps.set(key, { name: String(step.name || ""), args: step.args && typeof step.args === "object" ? step.args : {} });
  for (const wake of [...run.waiters]) wake();
}

// The stream's parameters are a summary (write_file shows only Path): every value it shows must be
// the value the hook received.
function summaryAgrees(summary: Record<string, unknown>, args: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(summary)) {
    if (!Object.hasOwn(args, key)) return false;
    if (JSON.stringify(args[key]) !== JSON.stringify(value)) return false;
  }
  return true;
}

// A step vouches for at most one request: once asked about, its key is spent whatever the answer,
// so a request that names it later (the model replaying the step's id) is decided once.
function spend(run: LiveRun, key: string): void {
  run.steps.delete(key);
  run.consumed.add(key);
  if (run.consumed.size > MAX_STEPS * 8) run.consumed.delete(run.consumed.values().next().value as string);
}

function takeStep(run: LiveRun, key: string, tool: string, args: Record<string, unknown>): boolean | null {
  const step = run.steps.get(key);
  if (!step) return null;
  spend(run, key);
  return step.name === tool && summaryAgrees(step.args, args);
}

async function waitForStep(run: LiveRun, key: string, tool: string, args: Record<string, unknown>, waitMs: number): Promise<boolean> {
  if (run.consumed.has(key)) return false;
  const now = takeStep(run, key, tool, args);
  if (now !== null) return now;
  return await new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      run.waiters.delete(check);
      resolve(value);
    };
    const check = () => {
      if (run.released || run.consumed.has(key)) return finish(false);
      const got = takeStep(run, key, tool, args);
      if (got !== null) finish(got);
    };
    const timer = setTimeout(() => finish(false), Math.max(0, waitMs));
    run.waiters.add(check);
  });
}

export interface AgyToolCall {
  toolCallId?: string;
  tool: string;
  args?: Record<string, unknown> | null;
  conversationId?: string;
  stepIdx?: number;
}

export interface AgyDecisionDeps {
  /** The channel's current (effective) meta: the network switch is read live. */
  loadMeta: () => Promise<Record<string, unknown> | null>;
  /** requestApproval through the daemon (the signed run posture added by the caller). */
  ask: (request: { toolName: string; toolInput: Record<string, unknown>; modelRequested: boolean }) => Promise<{ allow?: boolean; reason?: string }>;
  /** A request the engine's stream did not vouch for (audit). */
  onUnvouched?: (detail: { tool: string; rememberKey: string; conversationId: string; stepIdx: number | null }) => void;
  /** How long to wait for the stream's step (it normally arrives first). */
  stepWaitMs?: number;
}

export const STEP_WAIT_MS = 2000;

/** Decide one hook request for the run registered under `capabilityId`. Never throws. */
export async function decideAgyToolPermission(
  { capabilityId, channelId, slug, call }: { capabilityId: string; channelId: string; slug: string; call: AgyToolCall },
  deps: AgyDecisionDeps,
): Promise<{ decision: AgyDecision; reason: string }> {
  try {
    const run = runs.get(capabilityId);
    if (!run || run.channelId !== channelId || run.slug !== slug) return { decision: "deny", reason: "this request belongs to no live Antigravity run" };
    const meta = (await deps.loadMeta()) || {};
    const args = (call.args && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : {}) as Record<string, unknown>;
    if (run.role === "read-only" || run.role === "reviewer") {
      // Chat reviews and side answers share the reviewer's private-path checks, never its
      // exception for saving memory. This precedes every channel permission, including Auto.
      if (run.role === "read-only" && !REVIEWER_READ_TOOLS.has(str(call.tool))) {
        return { decision: "deny", reason: "this request can only read project files" };
      }
      const decided = agyReviewerDecision({ tool: call.tool, args, paths: run.paths });
      return { decision: decided.decision === "auto_approve" ? "auto_approve" : "deny", reason: decided.reason };
    }
    const policy = agyToolDecision({ posture: run.posture, network: meta.allowNetwork === true, tool: call.tool, args, allowRefs: run.allowRefs, paths: run.paths });
    if (policy.decision !== "ask") return { decision: policy.decision, reason: policy.reason };
    const stepIdx = Number.isInteger(call.stepIdx) ? Number(call.stepIdx) : null;
    const key = stepKey(call.conversationId, stepIdx);
    const vouched = Boolean(call.conversationId) && stepIdx !== null
      && await waitForStep(run, key, String(call.tool), args, deps.stepWaitMs ?? STEP_WAIT_MS);
    if (call.conversationId && stepIdx !== null) spend(run, key);
    if (!vouched) deps.onUnvouched?.({ tool: String(call.tool), rememberKey: policy.rememberKey, conversationId: String(call.conversationId || ""), stepIdx });
    const answer = await deps.ask({ toolName: policy.rememberKey, toolInput: policy.cardInput, modelRequested: !vouched });
    return answer?.allow === true
      ? { decision: "auto_approve", reason: String(answer.reason || "approved") }
      : { decision: "deny", reason: String(answer?.reason || "denied") };
  } catch (error) {
    return { decision: "deny", reason: `the approval could not be decided: ${(error as Error)?.message || error}` };
  }
}

/** For tests: forget every registered run. */
export function clearAgyHookRuns(): void {
  for (const id of [...runs.keys()]) releaseAgyHookRun(id);
}

// ── Arming one attempt (the agy adapter's run(), before the spawn) ──────────────────────────────

export interface ArmAgyApprovalHookInput {
  /** The run's own signed capability (the attempt's gatewayCapability). */
  runCapability: string;
  secret: string;
  artifactDir: string;
  runHome: string;
  cwd: string;
  /** The attempt's resolved target (its mounts decide the home guard). */
  target: unknown;
  /** The image's hook helper (runtime.helperCommand(target, "agy-pretool-hook")). */
  helper: { command: string; args?: readonly string[] };
  /** The admin author's bypass run (the attempt's dangerouslySkip). */
  bypass: boolean;
  /** Clean. */
  clean: boolean;
  /** The attempt's autoApprove (false whenever the home guard holds). */
  autoApprove: boolean;
  /** The memory reviewer's utility turn: armed with the reviewer row set. */
  reviewer?: boolean;
  /** A side question or a request for a plan, lessons or an instruction audit. */
  readOnly?: boolean;
}

// The run capability's own claims that make a run the memory reviewer's (gateway/memory-review.js
// REVIEW_TOOLSET / REVIEW_ORIGIN). Read off the SIGNED capability, so a reviewer run is armed with
// the reviewer rows even if a caller forgot to say so.
const REVIEWER_TOOLSET = "memory-review";
const REVIEWER_ORIGIN = "memory_review";

/**
 * Mint the hook's capability, write it and the hook entry into the run home, and register the run
 * so its decisions can be made. Throws (the caller refuses the turn before anything is spawned)
 * when any step fails. `onToolStep` feeds the engine stream's steps to the remember guard.
 */
export async function armAgyApprovalHook(input: ArmAgyApprovalHookInput): Promise<{ capabilityId: string; capabilityFile: string; posture: ToolPosture; onToolStep: (step: AgyStreamStep) => void; release: () => void }> {
  // Lazy: the gateway MCP server imports this module for the decision alone.
  const [{ mintApprovalHookCapability }, { installAgyApprovalHook }, { getChannelMeta }, { effectiveMeta }, { lockdownMcpToolRefs, operatorHomeDirectories }, { memoryEnabled }, { toolPosture }] = await Promise.all([
    import("./mcp-capability.js"), import("./agy-run-home.ts"), import("../config/store.js"), import("./effective-meta.js"),
    import("./folders.js"), import("./channel-memory.js"), import("./tool-posture.ts"),
  ]);
  const minted = mintApprovalHookCapability(input.runCapability, { secret: input.secret });
  const claims = minted.claims as { channelId: string; slug: string; toolset?: string; origin?: string; approvalPosture?: { autoMode?: boolean; adminMode?: boolean; allowBash?: boolean } };
  const reviewer = input.reviewer === true || claims.toolset === REVIEWER_TOOLSET || claims.origin === REVIEWER_ORIGIN;
  const meta = effectiveMeta((await getChannelMeta(claims.slug)) || {}) as Record<string, unknown>;
  const clean = input.clean === true;
  // The run's own signed posture (resolved after the admin-unattended upgrade); a token without it
  // reads the stored channel, as requestApproval does.
  const signed = claims.approvalPosture || { autoMode: Boolean(meta.autoMode), adminMode: Boolean(meta.adminMode), allowBash: Boolean(meta.allowBash) };
  const bypass = input.bypass === true;
  // run-stages/posture.ts: a run in a container that mounts the operator home is guarded unless
  // it is the admin author's bypass run (autoApprove is already false for a guarded run).
  const homeGuard = operatorHomeDirectories(input.target).length > 0 && !bypass && input.autoApprove !== true;
  const posture = toolPosture({
    allowBash: signed.allowBash, autoMode: signed.autoMode, adminMode: signed.adminMode,
    allowBypass: bypass, homeGuard, memoryEnabled: Boolean(memoryEnabled({ ...meta, cleanMode: clean })), clean,
  });
  const allowRefs = clean ? [] : await lockdownMcpToolRefs({ ...meta, cleanMode: clean }, { target: input.target });
  const capabilityFile = installAgyApprovalHook({ artifactDir: input.artifactDir, home: input.runHome, helper: input.helper, capability: minted.token });
  const release = registerAgyHookRun(minted.jti, {
    channelId: claims.channelId, slug: claims.slug, role: input.readOnly || claims.origin === "side_question" ? "read-only" : reviewer ? "reviewer" : "turn", posture, allowRefs,
    paths: { cwd: input.cwd, runHome: input.runHome, hookCapFile: capabilityFile },
  });
  return { capabilityId: minted.jti, capabilityFile, posture, onToolStep: (step) => noteAgyToolStep(minted.jti, step), release };
}
