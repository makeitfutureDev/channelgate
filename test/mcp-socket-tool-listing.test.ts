// The tool list a container reads over the REAL control socket follows the bearer's author, not
// the connection. test/gateway-tool-audience.test.ts proves the audience rule on an in-memory
// connection; this proves the daemon's socket server applies it: two connections to one socket,
// one bearing a member's capability and one an admin's, read different `tools/list` answers, and
// a member who calls a hidden admin tool by name over the socket is still refused by its gate.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureTestEnv, trackTempDir } from "./helpers.js";

ensureTestEnv();
const SECRET = "mcp-socket-listing-secret";
process.env.CG_APPROVAL_SECRET = SECRET;

const load = (name: string) => import(name);
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { mintGatewayCapability } = await load("../src/gateway/mcp-capability.js");
const { startMcpSocketServer, stopMcpSocketServer } = await load("../src/mcp/socket-server.js");
const { markLive } = await load("../src/gateway/egress/liveness.js");

const CHANNEL = "C_SOCKET_LISTING", SLUG = "socket-listing";
const ADMIN = "U_SOCKET_LISTING_ADMIN", MEMBER = "U_SOCKET_LISTING_MEMBER";
const BRIDGE = fileURLToPath(new URL("../src/mcp/socket-bridge.js", import.meta.url));
// The socket refuses a capability whose channel has no live work (gateway/capability-liveness.js).
markLive({ channelId: CHANNEL, ownerId: ADMIN, kind: "turn", id: "socket-listing-turn" });

// A unix socket path is capped at ~108 bytes and the scratch root is already long.
const dir = trackTempDir(mkdtempSync("/tmp/cgsock-"));
const socketPath = path.join(dir, "mcp.sock");
const restarts: unknown[] = [];

test.before(async () => {
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  await setUser(MEMBER, { name: "Member", approved: true });
  await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
  // Admins manage it: the member is an approved user who may talk here and manages nothing.
  await saveChannelMeta(SLUG, { channelId: CHANNEL, platform: "slack", access: "approved", manageAccess: "admins" });
  assert.ok(await startMcpSocketServer({ handlers: { restart: async (body: unknown) => { restarts.push(body); return { ok: true }; } }, socketPath, dir, log: { log() {}, warn() {} } }), "the socket server binds under a short /tmp path");
});
test.after(async () => {
  await stopMcpSocketServer().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

const capability = (authorId: string) => mintGatewayCapability({
  secret: SECRET, channelId: CHANNEL, slug: SLUG, authorId, threadKey: "1700000000.000100", origin: "slack_foreground", engine: "claude", principalTrusted: true, toolset: "",
});

// What a container runs: the engine spawns the bridge as a stdio MCP server, the bridge dials the socket.
async function overSocket<T>(authorId: string, use: (client: any) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [BRIDGE], stderr: "pipe",
    env: { PATH: process.env.PATH || "", CG_MCP_SOCKET: socketPath, CG_GATEWAY_CAPABILITY: capability(authorId), CG_ENGINE: "claude" } });
  const client = new Client({ name: "socket-listing", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    return await use(client);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}
const names = async (client: any) => ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name);
const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");

test("over the real socket a member's connection is not offered restart_gateway, an admin's second connection is, and the gate still refuses the member by name", async () => {
  // Both connections are open at once: the answer belongs to the bearer, not to the listener.
  await overSocket(MEMBER, async (member) => {
    await overSocket(ADMIN, async (admin) => {
      const [memberTools, adminTools] = [await names(member), await names(admin)];
      assert.ok(adminTools.includes("restart_gateway"), "an admin is offered the restart");
      assert.ok(!memberTools.includes("restart_gateway"), "a member is not");
      // The rule, not one name: nothing the member reads is missing from the admin's list, and
      // the admin's list is strictly longer.
      assert.deepEqual(memberTools.filter((name) => !adminTools.includes(name)), []);
      assert.ok(adminTools.length > memberTools.length, `${adminTools.length} admin tools, ${memberTools.length} member tools`);
      for (const everyone of ["update_channel_memory", "search_channel_memory"]) assert.ok(memberTools.includes(everyone), everyone);
      for (const adminOnly of ["restart_gateway", "update_gateway", "update_gateway_guide", "reset_gateway_guide"]) {
        assert.ok(adminTools.includes(adminOnly), `${adminOnly} is offered to an admin`);
        assert.ok(!memberTools.includes(adminOnly), `${adminOnly} is hidden from a member`);
      }

      // Hiding is not the control. The member's engine calls the tool by name anyway.
      const refused = await member.callTool({ name: "restart_gateway", arguments: {} });
      assert.match(bodyText(refused), /Only admins can run `restart_gateway`\. Nothing was changed\./);
      assert.deepEqual(restarts, [], "nothing reached the daemon's restart handler");
    });
    // The admin's connection is gone; the member's list is what it was.
    assert.ok(!(await names(member)).includes("restart_gateway"));
  });
});
