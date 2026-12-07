// Permission requests the MODEL asked for itself, and why they are told apart.
//
// `permission_prompt` (src/mcp/tools/background.js) is Claude Code's `--permission-prompt-tool`
// target: the harness calls it when a tool the model tried to run needs a person's decision, and
// names that tool in `tool_name`. It is also an ordinary tool of the gateway's control server, so
// the model can call it directly and write any `tool_name` it likes. A direct call gates nothing —
// its answer is only text handed back to the model — but its card looks like any other permission
// card, and "Approve forever" on it used to store that name in the channel's approved-tools list
// (and "Approve for this thread" in the thread's), where the harness's later, real requests for
// that tool are answered without a card.
//
// Two facts identify a direct call without trusting the caller:
//   1. Only Claude Code has a permission-prompt target. A run whose daemon-SIGNED engine is another
//      CLI (Codex) never has its harness call the tool, so every call from it is the model's own
//      (`permissionPromptIsModelOnly`, read by the tool from the verified capability).
//   2. In a Claude Code run the daemon reads the engine's output stream, and a direct call is the
//      one case where a tool-use block NAMES the permission tool (src/engines/stream.js). The run
//      orchestrator records it here; the approval path looks it up when the request arrives and
//      again when a remembered scope is about to be written, so the order in which the stream and
//      the control socket deliver is irrelevant.
// An approval so marked can be approved once or denied; it is never remembered.

import { harnessCallsPermissionPrompt } from "../engines/license-state.js";

export const PERMISSION_PROMPT_TOOL = "permission_prompt";
const GATEWAY_PERMISSION_PROMPT_REF = `mcp__gateway__${PERMISSION_PROMPT_TOOL}`;

// Longer than an approval card lives (4 minutes), short enough that a later, genuine request for
// the same tool in the same thread is remembered normally again.
export const DIRECT_REQUEST_TTL_MS = 15 * 60 * 1000;
const MAX_RUNS = 500;
const MAX_TOOLS_PER_RUN = 50;

/** Is this tool-use name the gateway's permission tool (as an engine names it, or bare)? */
export function isPermissionPromptTool(name: unknown): boolean {
  return name === GATEWAY_PERMISSION_PROMPT_REF || name === PERMISSION_PROMPT_TOOL;
}

/** The tool a permission request names — the tool handler's own reading of its arguments. */
export function requestedToolName(input: unknown): string {
  const name = input && typeof input === "object" ? (input as Record<string, unknown>).tool_name : undefined;
  return typeof name === "string" && name ? name : "a tool";
}

/**
 * Does the harness of this signed engine id ever call the permission tool itself? `cli` is the
 * harness the id resolves to ("" when it resolves to none): only a known CLI other than Claude
 * Code makes every call the model's own. An unknown engine is left to the stream.
 */
export function permissionPromptIsModelOnly(cli: unknown): boolean {
  return typeof cli === "string" && cli !== "" && !harnessCallsPermissionPrompt(cli);
}

const runs = new Map<string, Map<string, number>>(); // "<slug>::<threadKey>" → tool name → expiry
const keyOf = (slug: unknown, threadKey: unknown): string => `${String(slug || "")}::${String(threadKey || "")}`;

function prune(now: number): void {
  for (const [key, tools] of runs) {
    for (const [tool, expires] of tools) if (expires <= now) tools.delete(tool);
    if (!tools.size) runs.delete(key);
  }
  while (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value as string);
}

interface DirectRequest {
  slug?: unknown;
  threadKey?: unknown;
  toolName?: unknown;
  now?: number;
}

/** Record that the model of this run called the permission tool itself, naming `toolName`. */
export function noteDirectPermissionRequest({ slug, threadKey, toolName, now = Date.now() }: DirectRequest = {}): void {
  if (!slug || !threadKey) return;
  prune(now);
  const key = keyOf(slug, threadKey);
  const tools = runs.get(key) || new Map<string, number>();
  runs.delete(key); // re-inserted last: the bound above drops the least recently marked run
  tools.delete(String(toolName || ""));
  tools.set(String(toolName || ""), now + DIRECT_REQUEST_TTL_MS);
  while (tools.size > MAX_TOOLS_PER_RUN) tools.delete(tools.keys().next().value as string);
  runs.set(key, tools);
}

/** Did the model of this run ask for `toolName` itself within the last DIRECT_REQUEST_TTL_MS? */
export function permissionRequestedDirectly({ slug, threadKey, toolName, now = Date.now() }: DirectRequest = {}): boolean {
  const expires = runs.get(keyOf(slug, threadKey))?.get(String(toolName || ""));
  return typeof expires === "number" && expires > now;
}

/** Test seam. */
export function clearDirectPermissionRequests(): void {
  runs.clear();
}
