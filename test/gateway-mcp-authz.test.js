import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scratch = ensureTestEnv();
const { getUser, setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { mintGatewayCapability } = await import("../src/gateway/mcp-capability.js");

// Allow-all approval stub: this file tests per-tool AUTHZ, not the A3 control-plane approval gate
// (that has its own suite in mcp-control-plane-approval.test.js) — so approvals always pass here.
// It records what each daemon IPC call carried, so a test can see WHO a tool asked on behalf of.
const ipcCalls = [];
const approvalStub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    // The stdio server's per-call liveness question (security audit batch 5): this channel is live.
    if (req.url === "/internal/capability") { res.setHeader("Content-Type", "application/json"); return res.end('{"ok":true}'); }
    try { ipcCalls.push({ path: req.url, body: JSON.parse(body || "{}") }); } catch { /* not JSON */ }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ allow: true, reason: "auto-approved by test stub" }));
  });
});
await new Promise((resolve) => approvalStub.listen(0, "127.0.0.1", resolve));
after(() => approvalStub.close());

function gatewayClient({ author = "U_MCP_CALLER", channel = "C_MCP_CURRENT", capability = null } = {}) {
  const secret = "authz-test-secret";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/mcp/gateway-server.js"],
    cwd: projectRoot,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH || "",
      NODE_ENV: "test",
      CG_TEST_SCRATCH: scratch,
      CHANNELGATE_DIR: scratch,
      CHANNELGATE_DB: path.join(scratch, "gateway.db"),
      CHANNELGATE_SSH_DIR: process.env.CHANNELGATE_SSH_DIR, // never the host's own SSH access directory
      CG_GATEWAY_CAPABILITY: capability ?? mintGatewayCapability({ secret, channelId: channel, slug: "mcp-authz-test", authorId: author, threadKey: "1.000", origin: "slack_foreground", engine: "claude" }),
      CG_APPROVAL_SECRET: secret,
      CG_PORT: String(approvalStub.address().port),
    },
  });
  const client = new Client({ name: "gateway-mcp-authz-test", version: "1.0.0" }, { capabilities: {} });
  return { client, transport };
}

async function withGateway(options, fn) {
  const { client, transport } = gatewayClient(options);
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

// A person's own settings change through the settings layer's tool door: in a conversation the
// person may use, and a key only in their own direct message (src/gateway/settings/personal.ts).
async function ownDirectMessage(author = "U_MCP_CALLER") {
  const channelId = `D_MCP_${author}`, slug = `mcp-authz-dm-${author.toLowerCase()}`;
  await setUser(author, { approved: true });
  await upsertChannelEntry(channelId, { name: slug, type: "im", isDM: true });
  await saveChannelMeta(slug, { channelId, name: slug, type: "im", isDM: true, dmUserId: author });
  return mintGatewayCapability({ secret: "authz-test-secret", channelId, slug, authorId: author, threadKey: "1.000", origin: "slack_foreground", engine: "claude" });
}

function resultText(result) {
  return result.content?.map((item) => item.text || "").join("\n") || "";
}

test("every gateway tool call fails closed without an authentic capability", async () => {
  await withGateway({ capability: "forged.payload" }, async (client) => {
    const result = await client.callTool({ name: "conversation_history", arguments: { limit: 1 } });
    assert.match(resultText(result), /Gateway capability rejected/i);
  });
});

// The signed conversation, with the caller allowed in it: the history and file tools re-check
// that the requester may still use the conversation before they read anything.
async function currentChannel(author = "U_MCP_CALLER") {
  await setUser(author, { approved: true });
  const entry = await upsertChannelEntry("C_MCP_CURRENT", { name: "mcp-authz-test", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId: "C_MCP_CURRENT", name: "mcp-authz-test", type: "channel", isDM: false, access: "approved" });
  assert.equal(entry.slug, "mcp-authz-test");
}

test("Slack history MCP exposes no foreign-channel input and remains pinned to the signed channel", async () => {
  await currentChannel();
  await withGateway({}, async (client) => {
    const tools = await client.listTools();
    const history = tools.tools.find((tool) => tool.name === "conversation_history");
    assert.ok(history);
    assert.deepEqual(Object.keys(history.inputSchema.properties), ["thread", "limit"]);

    const result = await client.callTool({ name: "conversation_history", arguments: { channel_id: "C_FOREIGN", limit: 1 } });
    assert.match(resultText(result), /Slack bot token isn't configured/i);
    assert.doesNotMatch(resultText(result), /C_FOREIGN/);
    // The older name is refused with the call to use now, and reads nothing.
    const older = await client.callTool({ name: "slack_channel_history", arguments: { channel_id: "C_FOREIGN", limit: 1 } });
    assert.equal(older.isError, true);
    assert.match(resultText(older), /^`slack_channel_history` is not a gateway tool any more .* Call `conversation_history`\./);
    assert.doesNotMatch(resultText(older), /C_FOREIGN/);
  });
});

test("conversation_download_file on Slack takes only a file reference, stays pinned to the signed channel, and never leaks a URL", async () => {
  await currentChannel();
  await withGateway({}, async (client) => {
    const tools = await client.listTools();
    const tool = tools.tools.find((entry) => entry.name === "conversation_download_file");
    assert.ok(tool, "the on-demand download tool is registered in the full toolset");
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ["file", "message", "thread"]);
    assert.match(tool.description, /THIS Slack conversation/);

    // No bot token in the test scratch: the refusal names the remedy and nothing else — no
    // channel id from the arguments, no private Slack URL.
    const result = await client.callTool({ name: "conversation_download_file", arguments: { file: "F0BV4TU6T5L", channel_id: "C_FOREIGN" } });
    assert.match(resultText(result), /Slack bot token isn't configured/i);
    assert.doesNotMatch(resultText(result), /C_FOREIGN|files\.slack\.com|url_private/);
    // The older name is refused with the call to use now, and fetches nothing.
    const older = await client.callTool({ name: "slack_download_file", arguments: { file_id: "F0BV4TU6T5L", channel_id: "C_FOREIGN" } });
    assert.equal(older.isError, true);
    assert.match(resultText(older), /Call `conversation_download_file`\. Pass `file_id` as `file`\./);
    assert.doesNotMatch(resultText(older), /C_FOREIGN|F0BV4TU6T5L|files\.slack\.com|url_private/);
  });
});

test("admin-only MCP tools refuse a non-admin signed principal", async () => {
  await setUser("U_MCP_NONADMIN", { approved: true, isAdmin: false });
  await withGateway({ author: "U_MCP_NONADMIN" }, async (client) => {
    const result = await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } });
    // The gate refuses; the words are the settings layer's (src/gateway/settings/authority.ts).
    assert.equal(resultText(result), "🚫 Only organization admins can change that. Nothing was changed.");
  });
});

// An HTTP run API capability: the key is an admin credential, so the run gets the channel's
// gateway tools like an admin's message — but it acts as the fixed API principal, which is the
// author the daemon signs (gateway/api-runs.js); the `author` a request names is attribution only
// and never reaches the capability. No person stands behind it: never anybody's personal scope.
function apiCapability(author = "api") {
  return mintGatewayCapability({
    secret: "authz-test-secret",
    channelId: "C_MCP_CURRENT",
    slug: "mcp-authz-test",
    authorId: author,
    threadKey: "1.000",
    origin: "api_foreground",
    engine: "claude",
    principalTrusted: false,
  });
}

// Only that principal has that standing. A capability that names a PERSON without the gateway
// vouching for them (a turn nobody typed, such as a meeting-transcript summary) used to be read as
// the API principal and so as an admin; it is nobody (test/unvouched-run-standing.test.ts).
test("a capability naming an admin the gateway did not vouch for gets neither the API principal's standing nor that admin's", async () => {
  await setUser("U_MCP_API_SPOOF", { approved: true, isAdmin: true, composioToken: "spoofed-unchanged" });
  ipcCalls.length = 0;
  await withGateway({ capability: apiCapability("U_MCP_API_SPOOF") }, async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ["list_folders", "set_channel_admin_mode", "set_channel_network", "set_my_composio_token", "skill_grants", "schedules", "run_agent_in_background"]) {
      assert.ok(!names.includes(name), `${name} is not offered`);
      const result = await client.callTool({ name, arguments: {} }).catch((error) => ({ isError: true, content: [{ type: "text", text: String(error?.message || error) }] }));
      assert.equal(result.isError, true, name);
      // A retired name is answered with its new name, which this session does not offer either.
      assert.match(resultText(result), /not found|which this session does not offer/i, name);
    }
    assert.ok(names.includes("update_channel_memory") && names.includes("permission_prompt"), "the channel's own tools stay");
  });
  assert.equal(ipcCalls.length, 0, "no approval card was asked for");
  assert.equal((await getUser("U_MCP_API_SPOOF")).composioToken, "spoofed-unchanged");
});

test("an API run ranks as the admin API principal and has no personal scope", async () => {
  await setUser("U_MCP_API_SPOOF", { approved: true, isAdmin: true, composioToken: "spoofed-unchanged" });
  ipcCalls.length = 0;
  await withGateway({ capability: apiCapability() }, async (client) => {
    // Admin tools work: the run API key is an admin credential.
    const folders = await client.callTool({ name: "list_folders", arguments: {} });
    assert.doesNotMatch(resultText(folders), /Only admins/i);

    // Control-plane changes still ask a human first, crediting the API principal.
    await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } });
    const asked = ipcCalls.find((call) => call.path === "/internal/approval");
    assert.ok(asked, "an admin-tier change still goes through its approval card");
    assert.equal(asked.body.authorId, "api");

    // No personal scope: nobody's tokens or skills can be written, including the named admin's.
    const token = await client.callTool({ name: "change_setting", arguments: { key: "personal.composioToken", value: "api-planted-token" } });
    assert.match(resultText(token), /No verified user context/i);
    assert.doesNotMatch(resultText(token), /api-planted-token/);
    // The older name is refused with the call to use now, saves nothing and never repeats the key.
    const older = await client.callTool({ name: "set_my_composio_token", arguments: { token: "api-planted-token" } });
    assert.equal(older.isError, true);
    assert.match(resultText(older), /Call `change_setting` with key `personal\.composioToken`\. Pass `token` as `value`\./);
    assert.doesNotMatch(resultText(older), /api-planted-token/);
    const mySkills = await client.callTool({ name: "skill_grants", arguments: { action: "add", scope: "personal", slugs: ["anything"] } });
    assert.match(resultText(mySkills), /Only approved members have personal skill grants/i);
  });
  const spoofed = await getUser("U_MCP_API_SPOOF");
  assert.equal(spoofed.composioToken, "spoofed-unchanged");
  assert.equal(await getUser("api"), null, "no personal record is ever created for the API principal");
});

test("an API run's gateway tools work like a member's (no blanket refusal)", async () => {
  await withGateway({ capability: apiCapability() }, async (client) => {
    const tools = await client.listTools();
    for (const name of ["search_channel_memory", "read_channel_memory", "update_channel_memory", "permission_prompt", "schedules", "run_agent_in_background", "skill_catalog"]) {
      assert.ok(tools.tools.some((tool) => tool.name === name), `${name} is exposed to an API run`);
    }
    const memory = await client.callTool({ name: "search_channel_memory", arguments: { query: "anything" } });
    assert.doesNotMatch(resultText(memory), /trusted Slack principal|capability rejected/i);
  });
});

test("an API run's permission prompt asks on behalf of the API principal", async () => {
  ipcCalls.length = 0;
  await withGateway({ capability: apiCapability() }, async (client) => {
    const result = await client.callTool({ name: "permission_prompt", arguments: { tool_name: "Bash", input: { command: "true" } } });
    const decision = JSON.parse(resultText(result));
    assert.equal(decision.behavior, "allow", "the stub's decision is returned in the shape Claude Code parses");
  });
  const asked = ipcCalls.find((call) => call.path === "/internal/approval");
  assert.ok(asked, "the permission prompt reached the daemon's approval path");
  assert.equal(asked.body.authorId, "api");
});

test("change_setting's personal Composio key writes only the signed principal's record", async () => {
  await setUser("U_MCP_CALLER", { name: "Caller", composioToken: "caller-old" });
  await setUser("U_MCP_OTHER", { name: "Other", composioToken: "other-unchanged" });

  await withGateway({ capability: await ownDirectMessage() }, async (client) => {
    const result = await client.callTool({
      name: "change_setting",
      arguments: { key: "personal.composioToken", value: "caller-new-secret" },
    });
    assert.match(resultText(result), /Saved your Composio token/i);
    assert.doesNotMatch(resultText(result), /caller-new-secret/);
  });

  assert.equal((await getUser("U_MCP_CALLER")).composioToken, "caller-new-secret");
  assert.equal((await getUser("U_MCP_OTHER")).composioToken, "other-unchanged");
  // In a conversation others read, the key is refused and the person told to delete the message.
  await setUser("U_MCP_CALLER", { approved: true, composioToken: "" });
  await withGateway({ author: "U_MCP_CALLER" }, async (client) => {
    const result = await client.callTool({ name: "change_setting", arguments: { key: "personal.composioToken", value: "caller-shared-secret" } });
    assert.match(resultText(result), /DELETE the message that contained the token/);
    assert.doesNotMatch(resultText(result), /caller-shared-secret/);
  });
  assert.equal((await getUser("U_MCP_CALLER")).composioToken, "");
});

test("reply mentions self-service only changes the verified person's preference", async () => {
  await setUser("U_MCP_CALLER", { replyMentions: false });
  await setUser("U_MCP_OTHER", { replyMentions: false });
  const own = await ownDirectMessage();
  await withGateway({ capability: own }, async (client) => {
    const result = await client.callTool({ name: "change_setting", arguments: { key: "personal.replyMentions", value: "on" } });
    assert.match(resultText(result), /now on for you/);
    const invalid = await client.callTool({ name: "change_setting", arguments: { key: "personal.replyMentions", value: "maybe" } });
    assert.equal(invalid.isError, true);
    // The older name is refused and changes nothing.
    const older = await client.callTool({ name: "set_my_reply_mentions", arguments: { enabled: false } });
    assert.equal(older.isError, true);
    assert.match(resultText(older), /Call `change_setting` with key `personal\.replyMentions`, value `off`\./);
  });
  assert.equal((await getUser("U_MCP_CALLER")).replyMentions, true);
  assert.equal((await getUser("U_MCP_OTHER")).replyMentions, false);
  await withGateway({ capability: own }, async (client) => {
    assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "personal.replyMentions", value: "off" } })), /now off for you/);
  });
  assert.equal((await getUser("U_MCP_CALLER")).replyMentions, false);
});

test("voice auto-start self-service only changes the verified person's preference", async () => {
  await setUser("U_MCP_CALLER", { voiceAutoStart: false });
  await setUser("U_MCP_OTHER", { voiceAutoStart: false });
  await withGateway({ capability: await ownDirectMessage() }, async (client) => {
    const result = await client.callTool({ name: "change_setting", arguments: { key: "personal.voiceAutoStart", value: "on" } });
    assert.match(resultText(result), /now on for you/);
    const invalid = await client.callTool({ name: "change_setting", arguments: { key: "personal.voiceAutoStart", value: "maybe" } });
    assert.equal(invalid.isError, true);
  });
  assert.equal((await getUser("U_MCP_CALLER")).voiceAutoStart, true);
  assert.equal((await getUser("U_MCP_OTHER")).voiceAutoStart, false);
  for (const [authorId, principalTrusted] of [["U_MCP_OTHER", false], ["agent:source-channel", true]]) {
    const capability = mintGatewayCapability({ secret: "authz-test-secret", channelId: "C_MCP_CURRENT", slug: "mcp-authz-test",
      authorId, principalTrusted, threadKey: "1.000", origin: "slack_foreground", engine: "claude" });
    await withGateway({ capability }, async (client) => {
      const result = await client.callTool({ name: "change_setting", arguments: { key: "personal.voiceAutoStart", value: "on" } });
      // The settings layer refuses; a named person the gateway did not vouch for is not offered the tool.
      assert.match(resultText(result), /No verified user context|not available|not allowed|denied|not found/i);
    });
  }
  assert.equal((await getUser("U_MCP_OTHER")).voiceAutoStart, false);
});

test("unvouched authors and agent principals cannot change personal reply mentions", async () => {
  await setUser("U_MCP_OTHER", { replyMentions: false });
  for (const [authorId, principalTrusted] of [["U_MCP_OTHER", false], ["agent:source-channel", true]]) {
    const capability = mintGatewayCapability({ secret: "authz-test-secret", channelId: "C_MCP_CURRENT", slug: "mcp-authz-test",
      authorId, principalTrusted, threadKey: "1.000", origin: "slack_foreground", engine: "claude" });
    await withGateway({ capability }, async (client) => {
      const result = await client.callTool({ name: "change_setting", arguments: { key: "personal.replyMentions", value: "on" } });
      assert.match(resultText(result), /No verified user context|not available|not allowed|denied|not found/i);
      // The older name is refused before anything reads who is asking.
      const older = await client.callTool({ name: "set_my_reply_mentions", arguments: { enabled: true } });
      assert.equal(older.isError, true);
      assert.match(resultText(older), /^`set_my_reply_mentions` is not a gateway tool any more/);
    });
  }
  assert.equal((await getUser("U_MCP_OTHER")).replyMentions, false);
  assert.equal(await getUser("agent:source-channel"), null);
});

// Security review 2026-12-05 (recommendation 16). Only Claude Code's harness calls permission_prompt
// on its own; a run the daemon signed as another CLI can only reach it through the model, which
// writes any tool name it likes. The tool says so, and the daemon then never remembers the answer.
test("permission_prompt tells the daemon when only the model can have called it", async () => {
  const mint = (engine) => mintGatewayCapability({ secret: "authz-test-secret", channelId: "C_MCP_CURRENT", slug: "mcp-authz-test", authorId: "U_MCP_CALLER", threadKey: "1.000", origin: "slack_foreground", engine });
  const ask = async (engine) => {
    ipcCalls.length = 0;
    await withGateway({ capability: mint(engine) }, async (client) => {
      await client.callTool({ name: "permission_prompt", arguments: { tool_name: "Bash", input: { command: "true" } } });
    });
    return ipcCalls.find((call) => call.path === "/internal/approval")?.body;
  };
  // Claude Code and every license of it: the harness may be the caller, so the tool claims nothing.
  for (const engine of ["claude", "claude-lic-0a1b2c3d", "claude-api-0a1b2c3d"]) {
    const body = await ask(engine);
    assert.equal(body.toolName, "Bash");
    assert.equal("modelRequested" in body, false, `${engine}: left to the daemon's reading of the stream`);
  }
  // Codex and every license of it: no harness call exists, so the request is the model's own.
  for (const engine of ["codex", "codex-lic-0a1b2c3d", "codex-api-0a1b2c3d"]) {
    assert.equal((await ask(engine)).modelRequested, true, engine);
  }
});
