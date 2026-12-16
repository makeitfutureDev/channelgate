import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { connectGoogleWorkspaceClient, GoogleWorkspaceMcpError } from "../src/mcp/google-workspace-client.ts";

ensureTestEnv();
const URL = "https://gmailmcp.googleapis.com/mcp/v1";
type Rpc = { id: number; method: string; params: Record<string, unknown> };
const complete = { resultType: "complete", content: [{ type: "text", text: "done" }] };
const schema = { type: "object", properties: { choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } }, required: ["choice"] };
const prompt = (message = "Approve exact email") => ({ method: "elicitation/create", params: { mode: "form", message, requestedSchema: schema } });
const paused = (state: string, inputs: Record<string, unknown> = { approval: prompt() }) => ({ resultType: "input_required", requestState: state, inputRequests: inputs });
const json = (id: number, result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: { "content-type": "application/json" } });
const options = () => ({ url: URL, accessToken: async () => "secret-access-token", authorize: () => {}, elicit: async () => ({ action: "accept" as const, content: { choice: "ALLOW_ONCE" } }) });

function mockFetch(reply: (rpc: Rpc, init: RequestInit) => Response | Promise<Response>): { fetch: typeof fetch; calls: Rpc[]; inits: RequestInit[] } {
  const calls: Rpc[] = [], inits: RequestInit[] = [];
  return { calls, inits, fetch: async (url, init) => {
    assert.equal(String(url), URL);
    const rpc = JSON.parse(String(init?.body)) as Rpc;
    calls.push(rpc); inits.push(init!);
    return rpc.method === "server/discover" ? json(rpc.id, { _meta: { "io.modelcontextprotocol/serverInfo": { name: "Gmail" } } }) : reply(rpc, init!);
  } };
}

test("stateless discovery and tools/list use Google wire headers and authoritative host metadata", async () => {
  let tokenReads = 0, authorizations = 0;
  const mock = mockFetch(rpc => json(rpc.id, { tools: [] }));
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch,
    accessToken: async () => { tokenReads++; return "secret-access-token"; }, authorize: () => { authorizations++; } });
  assert.deepEqual(await client.request({ method: "tools/list", params: { cursor: "next", _meta: { unsafe: true }, requestState: "forged" } }, ListToolsResultSchema), { tools: [] });
  assert.deepEqual(mock.calls.map(call => call.method), ["server/discover", "tools/list"]);
  const params = mock.calls[1].params;
  assert.equal(params.cursor, "next"); assert.equal(params.requestState, undefined);
  assert.deepEqual(params._meta, {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "ChannelGate", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  });
  for (const init of mock.inits) {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer secret-access-token");
    assert.equal(headers.get("mcp-protocol-version"), "2026-07-28");
    assert.equal(headers.get("accept"), "application/json, text/event-stream");
    assert.equal(init.redirect, "error");
  }
  assert.equal(tokenReads, 2); assert.equal(authorizations, 4);
  await client.close();
});

test("form approvals replay immutable tool inputs and keep opaque state out of final output", async () => {
  const args = { to: "qa@example.invalid", body: "original" };
  let calls = 0;
  const mock = mockFetch(rpc => json(rpc.id, ++calls === 1 ? paused("opaque-binding") : { ...complete, requestState: "must-stay-daemon-side" }));
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch, elicit: async params => {
    assert.equal(params.message, "Approve exact email");
    assert.deepEqual(params.requestedSchema, schema);
    args.body = "changed-after-start";
    return { action: "accept", content: { choice: "ALLOW_ONCE" } };
  } });
  const result = await client.request({ method: "tools/call", params: { name: "send_email", arguments: args,
    requestState: "forged", inputResponses: { approval: { action: "accept" } } } }, CallToolResultSchema);
  assert.deepEqual(result, { content: complete.content });
  const [first, second] = mock.calls.slice(1);
  assert.equal(first.params.requestState, undefined); assert.equal(first.params.inputResponses, undefined);
  assert.deepEqual(second.params.arguments, first.params.arguments);
  assert.equal((second.params.arguments as Record<string, unknown>).body, "original");
  assert.equal(second.params.requestState, "opaque-binding");
  assert.deepEqual(second.params.inputResponses, { approval: { action: "accept", content: { choice: "ALLOW_ONCE" } } });
  await client.close();
});

test("multiple forms and rounds preserve prior answers; cancel has no content", async () => {
  let calls = 0, forms = 0;
  const mock = mockFetch(rpc => json(rpc.id, ++calls === 1 ? paused("one", { first: prompt("first"), second: prompt("second") })
    : calls === 2 ? paused("two", { third: prompt("third") }) : complete));
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch, elicit: async () => ++forms === 3
    ? { action: "cancel", content: { should: "be dropped" } } : { action: "accept", content: { choice: "ALLOW_ONCE" } } });
  await client.request({ method: "tools/call", params: { name: "read_message", arguments: {} } }, CallToolResultSchema);
  assert.equal(forms, 3);
  assert.deepEqual(mock.calls[3].params.inputResponses, {
    first: { action: "accept", content: { choice: "ALLOW_ONCE" } },
    second: { action: "accept", content: { choice: "ALLOW_ONCE" } }, third: { action: "cancel" },
  });
  await client.close();
});

for (const status of [401, 403, 429]) test(`HTTP ${status} is value-free, exposes only status, and is never retried`, async () => {
  const unauthorized: string[] = [];
  const mock = mockFetch(() => new Response("secret-access-token opaque-binding", { status }));
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch, onUnauthorized: token => { unauthorized.push(token); } });
  await assert.rejects(client.request({ method: "tools/call", params: { name: "send_email" } }, CallToolResultSchema), error => {
    assert.ok(error instanceof GoogleWorkspaceMcpError); assert.equal(error.status, status);
    assert.doesNotMatch(error.message, /secret-access-token|opaque-binding/); return true;
  });
  assert.equal(mock.calls.length, 2);
  assert.deepEqual(unauthorized, status === 401 ? ["secret-access-token"] : []);
  await client.close();
});

test("concurrent requests attribute a late 401 to that request's captured token only", async () => {
  let token = "discovery-token", entered: (() => void) | undefined, finishOld: ((response: Response) => void) | undefined;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const oldResponse = new Promise<Response>(resolve => { finishOld = resolve; });
  const unauthorized: string[] = [];
  const mock = mockFetch(rpc => {
    if (rpc.params.name === "old_request") { entered!(); return oldResponse; }
    return json(rpc.id, complete);
  });
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch,
    accessToken: async () => token, onUnauthorized: failedToken => { unauthorized.push(failedToken); } });
  token = "old-token";
  const old = client.request({ method: "tools/call", params: { name: "old_request" } }, CallToolResultSchema);
  await ready;
  token = "new-token";
  await client.request({ method: "tools/call", params: { name: "new_request" } }, CallToolResultSchema);
  finishOld!(new Response("old-token must never enter an error", { status: 401 }));
  await assert.rejects(old, error => error instanceof GoogleWorkspaceMcpError && error.status === 401 && !error.message.includes("old-token"));
  assert.deepEqual(unauthorized, ["old-token"]);
  assert.equal(mock.calls.length, 3, "a late authentication failure must not replay either request");
  assert.equal(new Headers(mock.inits[1].headers).get("authorization"), "Bearer old-token");
  assert.equal(new Headers(mock.inits[2].headers).get("authorization"), "Bearer new-token");
  await client.close();
});

test("network and JSON-RPC errors are scrubbed and mutation calls are not replayed", async () => {
  for (const response of [() => { throw new Error("secret-access-token"); }, (rpc: Rpc) => new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id,
    error: { code: -32603, message: "secret-access-token" } }), { headers: { "content-type": "application/json" } })]) {
    const mock = mockFetch(response), client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch });
    await assert.rejects(client.request({ method: "tools/call", params: { name: "send_email", arguments: {} } }, CallToolResultSchema),
      error => error instanceof GoogleWorkspaceMcpError && !error.message.includes("secret-access-token"));
    assert.equal(mock.calls.length, 2); await client.close();
  }
});

test("SSE handles split CRLF frames, ignores notifications, and cancels after the matching result", async () => {
  let cancelled = false;
  const mock = mockFetch(rpc => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      const encoder = new TextEncoder();
      const data = `event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: complete })}\r\n\r\n`;
      const split = data.indexOf("\r") + 1;
      controller.enqueue(encoder.encode(data.slice(0, split))); controller.enqueue(encoder.encode(data.slice(split)));
      // Deliberately never close: the client must finish on the RPC result.
    }, cancel() { cancelled = true; } });
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
  });
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch });
  assert.deepEqual(await client.request({ method: "tools/call", params: { name: "read_message" } }, CallToolResultSchema), { content: complete.content });
  assert.equal(cancelled, true); await client.close();
});

test("unsupported elicitation modes and malformed continuation state never reach the host UI", async () => {
  for (const result of [paused("state", { approval: { method: "elicitation/create", params: { mode: "url", message: "secret-access-token" } } }),
    { ...paused("state"), requestState: {} }]) {
    let forms = 0;
    const mock = mockFetch(rpc => json(rpc.id, result));
    const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch, elicit: async () => { forms++; return { action: "cancel" }; } });
    await assert.rejects(client.request({ method: "tools/call", params: { name: "read_message" } }, CallToolResultSchema), GoogleWorkspaceMcpError);
    assert.equal(forms, 0); await client.close();
  }
});

test("approval loops stop after eight human requests", async () => {
  let forms = 0;
  const mock = mockFetch(rpc => json(rpc.id, paused("state")));
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch, elicit: async () => { forms++; return { action: "cancel" }; } });
  await assert.rejects(client.request({ method: "tools/call", params: { name: "read_message" } }, CallToolResultSchema), GoogleWorkspaceMcpError);
  assert.equal(forms, 8); assert.equal(mock.calls.length, 10); await client.close();
});

test("revocation while awaiting approval prevents replay and another token read", async () => {
  let allowed = true, tokens = 0;
  const mock = mockFetch(rpc => json(rpc.id, paused("state")));
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch,
    authorize: () => { if (!allowed) throw new Error("revoked"); }, accessToken: async () => { tokens++; return "secret-access-token"; },
    elicit: async () => { allowed = false; return { action: "accept", content: { choice: "ALLOW_ONCE" } }; } });
  await assert.rejects(client.request({ method: "tools/call", params: { name: "send_email" } }, CallToolResultSchema), GoogleWorkspaceMcpError);
  assert.equal(mock.calls.length, 2); assert.equal(tokens, 2); await client.close();
});

test("closing the client aborts an outstanding SSE request and notifies once", async () => {
  let started: (() => void) | undefined, closeCount = 0;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const mock = mockFetch(() => new Response(new ReadableStream({ start() { started!(); } }), { headers: { "content-type": "text/event-stream" } }));
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch }); client.onclose = () => { closeCount++; };
  const pending = client.request({ method: "tools/call", params: { name: "read_message" } }, CallToolResultSchema);
  await ready; await client.close(); await assert.rejects(pending, GoogleWorkspaceMcpError); await client.close();
  assert.equal(closeCount, 1);
});

test("invalid destinations, oversize responses, and unknown methods fail closed", async () => {
  for (const url of ["http://gmailmcp.googleapis.com/mcp/v1", "https://attacker.example/mcp/v1", `${URL}?token=secret`, "https://gmailmcp.googleapis.com:444/mcp/v1"])
    await assert.rejects(connectGoogleWorkspaceClient({ ...options(), url }), GoogleWorkspaceMcpError);
  const mock = mockFetch(() => new Response("{}", { headers: { "content-type": "application/json", "content-length": "17000000" } }));
  const client = await connectGoogleWorkspaceClient({ ...options(), fetch: mock.fetch });
  await assert.rejects(client.request({ method: "tools/list" }, ListToolsResultSchema), GoogleWorkspaceMcpError);
  await assert.rejects(client.request({ method: "server/discover" }, ListToolsResultSchema), /tool discovery and tool calls only/);
  await client.close();
});
