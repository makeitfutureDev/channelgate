// Google's Workspace MCP wire protocol is stateless (2026-07-28). Keep it behind the daemon's
// ordinary relay so neither OAuth credentials nor approval continuation state reach an engine.
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { readBoundedBytes } from "../util/bounded-bytes.js";

const PROTOCOL = "2026-07-28";
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_APPROVAL_ROUNDS = 8;
const GOOGLE_HOSTS = new Set([
  "gmailmcp.googleapis.com", "drivemcp.googleapis.com", "docsmcp.googleapis.com",
  "sheetsmcp.googleapis.com", "slidesmcp.googleapis.com", "calendarmcp.googleapis.com",
  "chatmcp.googleapis.com", "tasksmcp.googleapis.com", "people.googleapis.com",
]);
const FAILURE = "Google Workspace MCP request failed.";
export class GoogleWorkspaceMcpError extends McpError {
  status?: number;
  constructor(status?: number) {
    super(ErrorCode.InternalError, FAILURE);
    this.status = status;
  }
}
type ObjectValue = Record<string, unknown>;
export type GoogleElicitationResponse = { action: "accept" | "decline" | "cancel"; content?: ObjectValue };
export type GoogleElicitation = { message: string; requestedSchema: ObjectValue };
export interface GoogleWorkspaceClientOptions {
  url: string;
  accessToken: () => Promise<string>;
  // The token of the failed HTTP request, never a later request's or a refreshed credential.
  // The owner compares it to its current stored token before marking a connection for sign-in.
  onUnauthorized?: (token: string) => void;
  authorize: () => void;
  elicit: (params: GoogleElicitation, signal?: AbortSignal) => Promise<GoogleElicitationResponse>;
  fetch?: typeof globalThis.fetch;
}
type RequestOptions = { signal?: AbortSignal; timeout?: number };
type ResultSchema = { parse: (value: unknown) => unknown };
const object = (value: unknown): value is ObjectValue => Boolean(value && typeof value === "object" && !Array.isArray(value));
const fail = (status?: number): never => {
  throw new GoogleWorkspaceMcpError(status);
};

function endpoint(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { return fail(); }
  if (url.protocol !== "https:" || !GOOGLE_HOSTS.has(url.hostname) || url.port || url.username || url.password
      || url.pathname !== "/mcp/v1" || url.search || url.hash) return fail();
  return url;
}

function metadata(): ObjectValue {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL,
    "io.modelcontextprotocol/clientInfo": { name: "ChannelGate", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  };
}

function rpcResult(value: unknown, id: number): ObjectValue | null {
  if (!object(value) || value.jsonrpc !== "2.0" || value.id !== id) return null;
  // Upstream errors can quote authorization headers, request URLs, or echoed request state.
  if (value.error || !object(value.result)) return fail();
  return value.result;
}

// SSE can remain open after its JSON-RPC result. Stop and cancel the reader as soon as our result
// arrives; a whole-body read would leave an otherwise completed tool hanging until timeout.
async function sseResult(response: Response, id: number, signal: AbortSignal): Promise<ObjectValue> {
  if (!response.body) return fail();
  const reader = response.body.getReader(), decoder = new TextDecoder();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "", bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (value) bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return fail();
      buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const payload = event.split("\n").filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (!payload || payload === "[DONE]") continue;
        let parsed: unknown;
        try { parsed = JSON.parse(payload); } catch { return fail(); }
        const result = rpcResult(parsed, id);
        if (result) return result;
      }
      if (done) return fail();
    }
  } finally { signal.removeEventListener("abort", cancel); await reader.cancel().catch(() => {}); }
}

async function parseResponse(response: Response, id: number, signal: AbortSignal): Promise<ObjectValue> {
  if (!response.ok) { await response.body?.cancel().catch(() => {}); return fail(response.status); }
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {}); return fail();
  }
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType === "text/event-stream") return sseResult(response, id, signal);
  if (contentType !== "application/json") { await response.body?.cancel().catch(() => {}); return fail(); }
  const bytes = await readBoundedBytes(response, MAX_RESPONSE_BYTES);
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { return fail(); }
  return rpcResult(parsed, id) ?? fail();
}

function safeParams(method: string, value: unknown): ObjectValue {
  const params = object(value) ? value : {};
  if (method === "tools/list") return typeof params.cursor === "string" ? { cursor: params.cursor } : {};
  if (method !== "tools/call" || typeof params.name !== "string" || !params.name || !object(params.arguments ?? {})) {
    throw new McpError(ErrorCode.InvalidParams, "Google Workspace MCP accepts tool discovery and tool calls only.");
  }
  // Copy only the tool's actual inputs. Approval continuations and client metadata are host facts.
  return { name: params.name, arguments: structuredClone(params.arguments ?? {}) };
}

function elicitation(value: unknown): GoogleElicitation {
  if (!object(value) || value.method !== "elicitation/create" || !object(value.params)) return fail();
  const params = value.params;
  if (params.mode !== "form" || typeof params.message !== "string" || params.message.length > 64_000
      || !object(params.requestedSchema)) return fail();
  return { message: params.message, requestedSchema: structuredClone(params.requestedSchema) };
}

function userResponse(value: unknown): GoogleElicitationResponse {
  if (!object(value) || !["accept", "decline", "cancel"].includes(String(value.action))) return fail();
  if (value.action === "accept") {
    if (!object(value.content)) return fail();
    return { action: "accept", content: structuredClone(value.content) };
  }
  return { action: value.action as "decline" | "cancel" };
}

export async function connectGoogleWorkspaceClient(options: GoogleWorkspaceClientOptions) {
  const url = endpoint(options.url), fetcher = options.fetch ?? globalThis.fetch;
  const lifetime = new AbortController();
  let closed = false, nextId = 0;
  const client = {
    onclose: undefined as (() => void) | undefined,
    getInstructions: () => "This is the requester's own Google account. Google may request their approval in Dashboard → Settings → Connections before completing a tool.",
    close: async () => {
      if (closed) return;
      closed = true; lifetime.abort(); client.onclose?.();
    },
    request: async (request: { method: string; params?: unknown }, schema: ResultSchema, config: RequestOptions = {}) => {
      const params = safeParams(request.method, request.params);
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(config.timeout ?? 15 * 60_000), ...(config.signal ? [config.signal] : [])]);
      try {
        let continuation: ObjectValue = {}, responses: ObjectValue = {}, inputCount = 0;
        for (let round = 0; round <= MAX_APPROVAL_ROUNDS; round++) {
          const result = await send(request.method, { ...structuredClone(params), ...continuation, _meta: metadata() }, signal);
          if (result.resultType !== "input_required") {
            if (result.resultType !== undefined && result.resultType !== "complete") return fail();
            const { requestState: _state, inputResponses: _responses, inputRequests: _requests, resultType: _type, ...completed } = result;
            return schema.parse(completed);
          }
          if (round === MAX_APPROVAL_ROUNDS || request.method !== "tools/call" || !object(result.inputRequests)
              || typeof result.requestState !== "string" || result.requestState.length > 64_000) return fail();
          const entries = Object.entries(result.inputRequests);
          inputCount += entries.length;
          if (!entries.length || inputCount > MAX_APPROVAL_ROUNDS) return fail();
          for (const [key, input] of entries) {
            if (["__proto__", "constructor", "prototype"].includes(key)) return fail();
            signal.throwIfAborted(); options.authorize();
            responses = { ...responses, [key]: userResponse(await options.elicit(elicitation(input), signal)) };
          }
          continuation = { requestState: result.requestState, inputResponses: structuredClone(responses) };
        }
        return fail();
      } catch (error) {
        if (error instanceof GoogleWorkspaceMcpError) throw error;
        return fail();
      }
    },
  };

  async function send(method: string, params: ObjectValue, signal: AbortSignal): Promise<ObjectValue> {
    signal.throwIfAborted(); options.authorize();
    const token = await options.accessToken();
    signal.throwIfAborted(); options.authorize();
    if (!token || /[\r\n\0]/.test(token)) return fail();
    const id = ++nextId;
    const response = await fetcher(url, { method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL, "Accept-Language": "en-US" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    try { return await parseResponse(response, id, signal); }
    catch (error) {
      if (error instanceof GoogleWorkspaceMcpError && error.status === 401) {
        // A health update may itself fail; preserve the original value-free HTTP failure.
        try { options.onUnauthorized?.(token); } catch { /* No credential or callback error leaves the daemon. */ }
      }
      throw error;
    }
  }

  try {
    await send("server/discover", {}, AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]));
    return client;
  } catch (error) {
    await client.close();
    if (error instanceof GoogleWorkspaceMcpError) throw error;
    return fail();
  }
}
