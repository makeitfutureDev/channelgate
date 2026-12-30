// SETTINGS-CONV-KEYS-04, SETTINGS-FOLD-01 and SETTINGS-FOLD-06 (Claude Code, 2026-12-14): Claude Code
// defers the gateway's MCP tools, so before a tool search the model sees only their NAMES, the MCP
// server instructions and the managed CLAUDE.md block. That text never said that a conversation's
// settings are read and changed with list_settings / change_setting, and the block's switch list
// and its "channel-wide rule → update_channel_instructions" note pointed elsewhere: the run answered
// "which settings does this conversation have?" from the switch list, ran a `cd` for "work in
// <folder> from now on" and saved "describe this channel's agent as …" as a channel instruction.
// The route must ride both always-present texts, for every harness and every chat system alike.
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc, gatewayServerInstructions, SETTINGS_ROUTING, NAMESPACE_LINE_WINDOW, SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } =
  await load("../src/mcp/gateway-server.js");
const { gatewayInstructionsBlock } = await load("../src/gateway/folders.js");
const { WORKSPACE_WORK_DIR } = await load("../src/gateway/settings/workspace.ts");
const { DIRECTORY_DESCRIPTION } = await load("../src/gateway/settings/directory.ts");
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");

const member = "U_SETTINGS_ROUTE", channel = "C_SETTINGS_ROUTE", thread = "1700000000.000970";
let slug = "";

test.before(async () => {
  await setUser(member, { approved: true, isAdmin: false, name: "Member" });
  const entry = await upsertChannelEntry(channel, { name: "settings-route", type: "channel" });
  slug = entry.slug;
  await saveChannelMeta(slug, { channelId: channel, type: "channel" });
});

async function payload(engine: string, toolset: string): Promise<{ instructions: string; tools: string[] }> {
  const ctx = ctxFromClaims({ channelId: channel, slug, authorId: member, threadKey: thread, engine, origin: "slack_foreground", principalTrusted: true, toolset },
    { daemon: createDirectDaemonIpc({}) });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: `settings-route-${engine}`, version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const tools = ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name);
    return { instructions: client.getInstructions() || "", tools };
  } finally { await client.close(); await server.close(); }
}

for (const engine of ["claude", "codex"]) {
  test(`${engine}: a chat turn's server instructions route settings questions and changes to list_settings / change_setting`, async () => {
    const { instructions, tools } = await payload(engine, "full");
    assert.ok(tools.includes("list_settings") && tools.includes("change_setting"), "a member is offered both tools the route names");
    assert.ok(instructions.includes(SETTINGS_ROUTING), "the route is in the instructions every turn receives");
    assert.match(instructions, /this conversation's settings \(mode, Auto, Clean, network, work folder, additional folders, Drive, VPN, agent directory profile\), this thread's harness, license, model or effort, or the requester's own, call list_settings or change_setting/);
    assert.match(instructions, /the switches in the instructions are not the full list/);
    // SETTINGS-FOLD-01: another folder is the work-folder setting, never a shell `cd`.
    // Only a lasting move: "work in src/ for this task" must not rewrite the conversation's work folder.
    assert.ok(instructions.includes("to another folder for good"), "scopes the route to a lasting move");
    assert.ok(instructions.includes(`("work in <folder> from now on") is change_setting \`${WORKSPACE_WORK_DIR}\`, never a \`cd\``), "names the work-folder key the layer declares");
    // SETTINGS-FOLD-06: what this agent is for is its directory profile, never a channel instruction.
    assert.ok(instructions.includes(`describing what this agent handles is \`${DIRECTORY_DESCRIPTION}\`, never a channel instruction`), "names the profile key the layer declares");
    assert.doesNotMatch(instructions, /\n/, "one line");
    // Appended after the critical clauses: Codex's namespace-line window is untouched.
    const search = "search this namespace by name before calling one unavailable.";
    assert.ok(instructions.indexOf(search) + search.length <= NAMESPACE_LINE_WINDOW);
    assert.ok(instructions.indexOf(SETTINGS_ROUTING) > instructions.indexOf(search));
  });
}

test("toolsets that cannot change a setting never carry the route", async () => {
  // An SSH session only reads settings (its own list_settings says so); the reduced toolsets have neither tool.
  const ssh = await payload("claude", SSH_TOOLSET);
  assert.ok(!ssh.tools.includes("change_setting"));
  assert.doesNotMatch(ssh.instructions, /change_setting/);
  for (const toolset of [AGENT_MESSAGE_TOOLSET, "memory-review"]) {
    assert.doesNotMatch(gatewayServerInstructions({ toolset }), /list_settings|change_setting/, toolset);
  }
});

test("the managed block points settings at list_settings / change_setting, Clean included", () => {
  for (const meta of [{}, { allowBash: true }, { cleanMode: true }, { adminMode: true, autoMode: true }, { isDM: true }]) {
    const block = gatewayInstructionsBlock(meta);
    // SETTINGS-CONV-KEYS-04: the switch list is not the answer to "which settings does this conversation have?".
    assert.match(block, /\*\*This conversation's switches\*\* \(from next message; every setting, who may change it: `list_settings`\):/);
    assert.doesNotMatch(block, /an admin sets them/, "who may change a setting is list_settings' answer, not a blanket claim");
    // SETTINGS-FOLD-01 / -06: an ongoing "work in X" or "describe this agent as …" is a setting,
    // classified BEFORE the channel-instructions route the run took.
    const route = block.indexOf("a setting (work folder, agent profile) → `change_setting`, not `cd`;");
    assert.ok(route > 0, "the classify rule routes a setting to change_setting");
    assert.ok(route < block.indexOf("channel-wide behavior → channel instructions"), "before the channel-instructions route");
  }
});
