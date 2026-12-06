// The copy of a tool request that permission_prompt sends to the daemon is what an approval card
// shows and what may be logged: a secret in it is masked, whether its own argument name says so
// or it is the `value` of a pair whose key names a secret (change_setting's personal Composio key,
// set_secret). The engine still receives the real value once the request is allowed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await import("../src/mcp/gateway-server.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");

const KEY = "ck_live_0123456789abcdef";

async function ask(toolName: string, input: Record<string, unknown>) {
  const actor = "U_MASK", channel = "C_MASK";
  await setUser(actor, { approved: true });
  const entry = await upsertChannelEntry(channel, { name: "mask", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId: channel, type: "channel", isDM: false, mode: "worker" });
  const seen: { toolInput: Record<string, unknown> }[] = [];
  const ctx = ctxFromClaims({ channelId: channel, slug: entry.slug, authorId: actor, threadKey: "1700000000.000009", engine: "claude",
    principalTrusted: true, toolset: "full" }, { daemon: createDirectDaemonIpc({ approval: async (value: { toolInput: Record<string, unknown> }) => {
      seen.push(value); return { allow: true };
    } }) });
  const server = createGatewayMcpServer(ctx), client = new Client({ name: "mask-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(b); await client.connect(a);
  try {
    const result = await client.callTool({ name: "permission_prompt", arguments: { tool_name: toolName, input } });
    const decision = JSON.parse((result.content as { text: string }[])[0].text);
    return { sent: seen[0]?.toolInput, decision };
  } finally { await client.close(); await server.close(); }
}

test("a personal Composio key passed to change_setting is masked on the card and kept for the call", async () => {
  const input = { key: "personal.composioToken", value: KEY };
  const { sent, decision } = await ask("mcp__gateway__change_setting", input);
  assert.deepEqual(sent, { key: "personal.composioToken", value: "(redacted)" });
  assert.equal(decision.behavior, "allow");
  assert.deepEqual(decision.updatedInput, input);
});

test("set_secret's value is masked whatever the secret is called", async () => {
  const { sent } = await ask("mcp__gateway__set_secret", { name: "DATABASE_URL", value: "postgres://u:p@h/db" });
  assert.deepEqual(sent, { name: "DATABASE_URL", value: "(redacted)" });
});

test("an ordinary setting and a token-named argument keep their usual handling", async () => {
  assert.deepEqual((await ask("mcp__gateway__change_setting", { key: "runtime.model", value: "opus" })).sent, { key: "runtime.model", value: "opus" });
  assert.deepEqual((await ask("mcp__other__connect", { api_key: KEY, region: "eu" })).sent, { api_key: "(redacted)", region: "eu" });
});
