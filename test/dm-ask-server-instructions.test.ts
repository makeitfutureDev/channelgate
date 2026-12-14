// DMCONV-NEW-01 (Claude): in the person's OWN direct message, "Ask the <channel> channel …" must go
// through my_conversations with action `send` (send_to_my_conversation before 0.7.3). Claude Code defers the gateway's tools, so before a ToolSearch
// the model sees only their NAMES; it picked `select:…search_agents,…send_agent_message` by name
// and never loaded the own-conversation tool, whose description carries the routing rule. The rule
// must therefore also ride the MCP server instructions, which Claude Code puts in the system prompt
// of every turn. This test reads the instructions the way an engine does: over a real MCP client.
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc, gatewayServerInstructions, DM_ASK_ROUTING, NAMESPACE_LINE_WINDOW, SSH_TOOLSET } =
  await load("../src/mcp/gateway-server.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");

const actor = "U_DM_ASK_INSTR", dm = "D_DM_ASK_INSTR", thread = "1700000000.000950";
let slug = "";

test.before(async () => {
  await setUser(actor, { approved: true, isAdmin: false, name: "Requester" });
  const entry = await upsertChannelEntry(dm, { name: "Requester", type: "im", isDM: true });
  slug = entry.slug;
  await saveChannelMeta(slug, { channelId: dm, type: "im", isDM: true, dmUserId: actor });
});

async function payload(engine: string, toolset: string): Promise<{ instructions: string; tools: string[] }> {
  const ctx = ctxFromClaims({ channelId: dm, slug, authorId: actor, threadKey: thread, engine, origin: "slack_foreground", principalTrusted: true, toolset },
    { daemon: createDirectDaemonIpc({}) });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: `dm-ask-${engine}`, version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const tools = ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name);
    return { instructions: client.getInstructions() || "", tools };
  } finally { await client.close(); await server.close(); }
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: a DM turn's server instructions route "ask the <channel> channel …" to my_conversations send`, async () => {
    const { instructions, tools } = await payload(engine, "full");
    assert.ok(tools.includes("my_conversations") && tools.includes("send_agent_message"), "both tools are offered in the person's DM");
    assert.ok(instructions.includes(DM_ASK_ROUTING), "the routing rule is in the instructions every turn receives");
    assert.match(instructions, /OWN direct message, their "ask #sales …", "ask the <channel> channel …" or "tell #dev to …" is their request: call my_conversations with action `send` and `channel`/);
    assert.doesNotMatch(instructions, /send_to_my_conversation/, "the retired name is never advertised");
    assert.match(instructions, /there, send_agent_message \(agent mail, approval card\) is only for an answer YOUR task needs or an explicit "check with the agent in #sales and tell me"/);
    // THREAD-REPLAY-FILES-01: reading one of their threads and sending into it is the same tool,
    // and a Composio post as the person is not a request to the agent there.
    assert.match(instructions, /Reading one of their threads \("the planning thread in #sales"\) and sending a request into it is also my_conversations \(`list` with `query`, `read`, `send`\): a message posted with their chat account through Composio is not a request to the agent there and brings no answer back, so use Composio's chat tools only when they ask to post as themselves or for messages outside their conversations with the agent, and then say the agent there was not asked\./);
    assert.doesNotMatch(instructions, /\n/, "one line");
    // The rule is appended after the critical clauses, so Codex's namespace-line window is untouched.
    const search = "search this namespace by name before calling one unavailable.";
    assert.ok(instructions.indexOf(search) + search.length <= NAMESPACE_LINE_WINDOW);
    assert.ok(instructions.indexOf(DM_ASK_ROUTING) > instructions.indexOf(search));
  });
}

test("the same instructions keep a channel thread on agent mail for another conversation, and on my_conversations for its own threads", () => {
  // A full-toolset turn in a channel thread receives the same text (the instructions cannot tell a
  // DM from a channel). It must not send that thread's "ask #sales …" to a tool the daemon refuses
  // there, and must not read "only agent mail" as "my_conversations is not for a channel thread":
  // from a channel thread it lists, reads and sends into that channel's own threads.
  const text = gatewayServerInstructions({ toolset: "full" });
  assert.match(text, /in the person's OWN direct message, their "ask #sales …"/, "the my_conversations rule is scoped to the DM");
  assert.match(text, /From a channel thread, my_conversations still works on that channel's own threads \(`list`, `read`, `send` into another thread here\); only another conversation is reached with send_agent_message\./);
  assert.doesNotMatch(text, /another channel is reached only with/);
  assert.doesNotMatch(text.split("From a channel thread")[0], /\bin a channel\b/i);
});

test("toolsets without my_conversations never advertise it", async () => {
  // An SSH session lists the tool (owner decision 2026-12-07) and reads its own description; the
  // chat routing rule is a chat turn's and stays out of the session's instructions.
  const ssh = await payload("claude", SSH_TOOLSET);
  assert.ok(ssh.tools.includes("my_conversations"));
  assert.doesNotMatch(ssh.instructions, /my_conversations/);
  for (const toolset of ["agent-message", "memory-review"]) {
    assert.doesNotMatch(gatewayServerInstructions({ toolset }), /my_conversations|send_agent_message/, toolset);
  }
});
