import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { beginDirectOAuth, completeDirectOAuth, directInventory, removeDirectConnection } = await import("../src/gateway/direct-connections.ts");
const { connectDirectMcp } = await import("../src/mcp/direct-mcp-client.ts");
const { directRow, updateDirect } = await import("../src/gateway/direct-connections-store.ts");
const { openDirect, sealDirect } = await import("../src/gateway/direct-oauth-crypto.ts");
const { ListToolsResultSchema, CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
async function connected(permissions = "read") {
  saveSettings({ googleWorkspaceOAuthClientId: "fixture-client", googleWorkspaceOAuthClientSecret: "fixture-secret" });
  const ownerId = `fixture:${randomUUID()}`, sessionId = randomUUID(), origin = "https://gateway.example";
  await setUser(ownerId, { approved: true });
  const services = { fetch: (async url => String(url).includes("userinfo") ? json({ sub: "fixture-sub", email: "fixture@example.test", email_verified: true })
    : json({ access_token: "fixture-access-only", refresh_token: "fixture-refresh", expires_in: 3600 })) as typeof fetch };
  const begun = await beginDirectOAuth({ ownerId, sessionId, origin, provider: "gmail", alias: "Work", permissions });
  await completeDirectOAuth({ ownerId, sessionId, origin, state: new URL(begun.authorizationUrl).searchParams.get("state")!, code: "fixture-code", authorize: async () => {} }, services);
  const account = (await directInventory(ownerId, origin)).connections[0];
  return { ref: { id: account.id, ownerId, provider: "gmail" }, claims: { authorId: ownerId, origin: "slack_foreground", channelId: "C_FIXTURE" } };
}
test("read-only Gmail filters discovery and blocks mutating calls before Google", async t => {
  const f = await connected();
  let calls = 0;
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = (async (_url, init) => {
    calls++;
    const rpc = JSON.parse(String(init?.body));
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture-access-only");
    return json({ jsonrpc: "2.0", id: rpc.id, result: rpc.method === "server/discover" ? {} : { tools: [
      { name: "search_threads", inputSchema: { type: "object" } }, { name: "send_message", inputSchema: { type: "object" } },
    ] } });
  }) as typeof fetch;
  const client = await connectDirectMcp(f.ref, f.claims, () => {}); t.after(() => client.close());
  const tools = await client.request({ method: "tools/list" }, ListToolsResultSchema) as { tools: { name: string }[] };
  assert.deepEqual(tools.tools.map(tool => tool.name), ["search_threads"]);
  assert.ok(client.getInstructions().includes('"alias":"Work"'));
  assert.ok(!client.getInstructions().includes("fixture-refresh"));
  await assert.rejects(client.request({ method: "tools/call", params: { name: "gmail.send_message", arguments: {} } }, CallToolResultSchema), /read tools only/);
  assert.equal(calls, 2);
});
test("read-mode run narrows a write account and 401 marks reconnect without retry", async t => {
  const f = await connected("write");
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = (async (_url, init) => {
    calls++; const rpc = JSON.parse(String(init?.body));
    return rpc.method === "server/discover" ? json({ jsonrpc: "2.0", id: rpc.id, result: {} }) : json({ secret: "not-for-the-model" }, 401);
  }) as typeof fetch;
  const client = await connectDirectMcp(f.ref, { ...f.claims, approvalPosture: { allowBash: false } }, () => {}); t.after(() => client.close());
  await assert.rejects(client.request({ method: "tools/call", params: { name: "send_message", arguments: {} } }, CallToolResultSchema), /read tools only/);
  assert.equal(calls, 1);
  await assert.rejects(client.request({ method: "tools/call", params: { name: "search_threads", arguments: {} } }, CallToolResultSchema), /Google Workspace MCP request failed/);
  assert.equal(calls, 2);
  assert.equal((await directInventory(f.ref.ownerId, "https://gateway.example")).connections[0].status, "reconnect");
});
test("disconnect or a different requester stops the upstream before any credential is used", async t => {
  const f = await connected(), original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let calls = 0;
  globalThis.fetch = (async (_url, init) => { calls++; const rpc = JSON.parse(String(init?.body)); return json({ jsonrpc: "2.0", id: rpc.id, result: {} }); }) as typeof fetch;
  await assert.rejects(connectDirectMcp(f.ref, { ...f.claims, authorId: "other" }, () => {}));
  assert.equal(calls, 0);
  const client = await connectDirectMcp(f.ref, f.claims, () => {}); t.after(() => client.close());
  await removeDirectConnection(f.ref.ownerId, f.ref.id);
  await assert.rejects(client.request({ method: "tools/list" }, ListToolsResultSchema), /no longer available/);
  assert.equal(calls, 1);
});
test("an old in-flight 401 cannot invalidate a newer sign-in", async t => {
  const f = await connected(), original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = (async (_url, init) => {
    const rpc = JSON.parse(String(init?.body));
    if (rpc.method === "server/discover") return json({ jsonrpc: "2.0", id: rpc.id, result: {} });
    // Completing a new consent changes the row revision while an earlier network call waits.
    const row = directRow(f.ref.ownerId, f.ref.id)!;
    const binding = JSON.stringify(["connection", row.id, row.owner_id, row.provider]);
    const data = openDirect<Record<string, unknown>>(row.data, binding);
    assert.equal(updateDirect({ ...row, data: sealDirect({ ...data, accessToken: "fixture-new-sign-in" }, binding) }, row.revision), true);
    return json({}, 401);
  }) as typeof fetch;
  const client = await connectDirectMcp(f.ref, f.claims, () => {}); t.after(() => client.close());
  await assert.rejects(client.request({ method: "tools/list" }, ListToolsResultSchema));
  assert.equal((await directInventory(f.ref.ownerId, "https://gateway.example")).connections[0].status, "connected");
});
