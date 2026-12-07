// Antigravity's PreToolUse hook: one process per tool call, started by `agy` itself through
// `sh -c` with the hook entry the gateway wrote into the run's private HOME
// (gateway/agy-run-home.ts installAgyApprovalHook). It decides NOTHING. It forwards the call to the
// daemon over the channel's read-only control socket, bearing the run's hook capability (whose
// signed toolset exposes only `tool_permission_decision`), and prints the daemon's answer:
//   {"decision":"auto_approve"|"deny","reason":"…"}
// Every other outcome — no capability, no socket, a refused hello, a malformed or late answer, an
// answer that is neither of the two — prints a deny. agy reads an empty answer as a deny and
// `allow` as "ask the CLI's own check", which headless ends the turn (probe P1), so neither is
// ever printed.
//
// No dependencies and no gateway imports: this file is staged into the channel image verbatim with
// its (empty) import closure, and runs inside the container as the engine's child.
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { pathToFileURL } from "node:url";

export const HOOK_TOOL = "tool_permission_decision";
const DEFAULT_SOCKET = "/run/channelgate/mcp.sock";
// agy waits for the hook at most the entry's timeout (300 s); an approval card waits 4 minutes.
// Answer a deny of our own before agy gives up on us.
export const HOOK_DEADLINE_MS = 295_000;
const MAX_STDIN = 4 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;

export interface HookAnswer { decision: "auto_approve" | "deny"; reason: string }

const deny = (reason: string): HookAnswer => ({ decision: "deny", reason: `ChannelGate: ${reason}` });

function parseArgs(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch { /* not JSON: no arguments */ }
  }
  return {};
}

/** The decision request built from agy's stdin, or null when it names no tool. */
export function requestFromStdin(raw: string): Record<string, unknown> | null {
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(raw);
  } catch {
    return null;
  }
  const call = input && typeof input.toolCall === "object" && input.toolCall ? input.toolCall as Record<string, unknown> : null;
  const tool = typeof call?.name === "string" ? call.name : "";
  if (!tool) return null;
  return {
    toolCallId: typeof call?.id === "string" ? call.id : "",
    tool,
    args: parseArgs(call?.args),
    conversationId: typeof input.conversationId === "string" ? input.conversationId : "",
    ...(Number.isInteger(input.stepIdx) ? { stepIdx: input.stepIdx } : {}),
  };
}

/** Ask the daemon over the control socket. Resolves with its answer or a deny; never rejects. */
export function askDaemon({ capability, socketPath, request, timeoutMs = HOOK_DEADLINE_MS }: { capability: string; socketPath: string; request: Record<string, unknown>; timeoutMs?: number }): Promise<HookAnswer> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    let ready = false;
    const socket = createConnection(socketPath);
    const finish = (answer: HookAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const timer = setTimeout(() => finish(deny("the approval was not decided in time")), Math.max(0, timeoutMs));
    const send = (message: unknown) => socket.write(`${JSON.stringify(message)}\n`);
    const onMessage = (message: Record<string, unknown>) => {
      if (!ready) {
        if (message.channelgate === "ready") {
          ready = true;
          send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "channelgate-agy-hook", version: "1" } } });
          return;
        }
        return finish(deny(`the control socket refused the hook (${String(message.reason || "no reason given")})`));
      }
      if (message.id === 1) {
        if (message.error) return finish(deny("the control socket did not start a session"));
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: HOOK_TOOL, arguments: request } });
        return;
      }
      if (message.id !== 2) return;
      const result = message.result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | undefined;
      if (message.error || !result || result.isError) return finish(deny("the gateway refused the decision request"));
      try {
        const answer = JSON.parse(String(result.content?.find((part) => part?.type === "text")?.text || ""));
        if ((answer?.decision === "auto_approve" || answer?.decision === "deny") && typeof answer.reason === "string") {
          return finish({ decision: answer.decision, reason: answer.reason });
        }
      } catch { /* fall through */ }
      finish(deny("the gateway's answer was malformed"));
    };
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      send({ channelgate: "hello", v: 1, service: "gateway", cap: capability, engine: "", toolset: "", progressReport: false, framed: true });
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return finish(deny("the gateway's answer was too large"));
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return finish(deny("the gateway's answer was malformed"));
        }
        if (message && typeof message === "object") onMessage(message);
        if (settled) return;
      }
    });
    socket.on("error", (error: Error) => finish(deny(`the control socket is unreachable (${error.message})`)));
    socket.on("close", () => finish(deny("the control socket closed before deciding")));
  });
}

/** The whole hook: agy's stdin in, the answer out. Never rejects. */
export async function runHook({ stdin, capabilityPath, socketPath = DEFAULT_SOCKET, timeoutMs = HOOK_DEADLINE_MS }: { stdin: string; capabilityPath: string; socketPath?: string; timeoutMs?: number }): Promise<HookAnswer> {
  const request = requestFromStdin(stdin);
  if (!request) return deny("the tool call could not be read");
  let capability = "";
  try {
    capability = capabilityPath ? readFileSync(capabilityPath, "utf8").trim() : "";
  } catch {
    capability = "";
  }
  if (!capability) return deny("this run has no approval capability");
  return askDaemon({ capability, socketPath, request, timeoutMs });
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
      if (data.length > MAX_STDIN) {
        data = "";
        process.stdin.destroy();
        resolve("");
      }
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

async function main(): Promise<void> {
  let printed = false;
  const print = (answer: HookAnswer) => {
    if (printed) return;
    printed = true;
    process.stdout.write(`${JSON.stringify(answer)}\n`, () => process.exit(0));
  };
  const deadline = setTimeout(() => print(deny("the approval was not decided in time")), HOOK_DEADLINE_MS + 1000);
  deadline.unref();
  try {
    const stdin = await readStdin();
    print(await runHook({ stdin, capabilityPath: process.argv[2] || process.env.CG_AGY_HOOK_CAP || "", socketPath: process.env.CG_MCP_SOCKET || DEFAULT_SOCKET }));
  } catch (error) {
    print(deny(`the hook failed (${(error as Error)?.message || error})`));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
