// The gateway MCP license tool, `gateway_license` (actions `status`, `set`, `clear`; merged in 0.7.3
// from get_license_status, set_license_key and clear_license_key), over the real stdio server.
//
// Two separate checks have to hold, and this file proves both:
//   * the CONTROL-PLANE gate — `set` and `clear` are an admin's: anyone else is refused in words
//     before the handler, with no approval card; an admin's call applies with no card either
//     (operator decision 2026-10-07, below);
//   * the HANDLER's own authz — only a gateway admin may set or clear the key.
// `status` is read-only and deliberately open to any allowed user. The key is never in any answer:
// not the reply, not a refusal, not the answer to a call by an older name.
import path from "node:path";
import http from "node:http";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { clearTestLicense, ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scratch = ensureTestEnv();
// This file asserts on the STORED key, so the scratch environment's bootstrap key and offline
// payload have to be out of the way — the MCP child is spawned with neither.
clearTestLicense();
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { mintGatewayCapability } = await import("../src/gateway/mcp-capability.js");
const { saveSettings, getLicenseKey } = await import("../src/config/settings.js");

const approvals = [];
let approvalResponse = { allow: true };
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    // The stdio server's per-call liveness question (security audit batch 5): this channel is live.
    if (req.url === "/internal/capability") { res.setHeader("Content-Type", "application/json"); return res.end('{"ok":true}'); }
    approvals.push({ url: req.url, body: JSON.parse(body || "{}") });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(approvalResponse));
  });
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubPort = stub.address().port;
after(() => stub.close());

const SLUG = "mcp-license-test";
const CHANNEL = "C_MCP_LICENSE";
const ISOLATED_HOME = path.join(scratch, "license-engine-home");
mkdirSync(ISOLATED_HOME, { recursive: true });

function gatewayClient({ author = "U_LIC_ADMIN" } = {}) {
  const secret = "license-test-secret";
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
      CG_GATEWAY_CAPABILITY: mintGatewayCapability({ secret, channelId: CHANNEL, slug: SLUG, authorId: author, threadKey: "1.000", origin: "slack_foreground", engine: "claude" }),
      CG_APPROVAL_SECRET: secret,
      CG_PORT: String(stubPort),
      CG_FS_ROOT: scratch,
      CG_WORKSPACE_DIR: path.join(scratch, "license-workspaces"),
      // An unroutable platform: the tool must still answer, from the cached state.
      CHANNELGATE_PLATFORM_URL: "http://127.0.0.1:9/channelgate/api",
      HOME: ISOLATED_HOME,
    },
  });
  const client = new Client({ name: "mcp-license-test", version: "1.0.0" }, { capabilities: {} });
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

const resultText = (r) => r.content?.map((i) => i.text || "").join("\n") || "";

test.before(async () => {
  await setUser("U_LIC_ADMIN", { name: "License Admin", approved: true, isAdmin: true });
  await setUser("U_LIC_MEMBER", { name: "License Member", approved: true, isAdmin: false });
  await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
  await saveChannelMeta(SLUG, { channelId: CHANNEL, allowBash: false, adminMode: false });
  saveSettings({ licenseKey: "" });
});

const LICENSE = "gateway_license";
const OLD = { get_license_status: "status", set_license_key: "set", clear_license_key: "clear" };

test("gateway_license is offered to everyone, with set and clear for admins only, and no older name is listed", async () => {
  for (const [author, actions] of [["U_LIC_ADMIN", ["status", "set", "clear"]], ["U_LIC_MEMBER", ["status"]]]) {
    await withGateway({ author }, async (client) => {
      const tools = (await client.listTools()).tools;
      const tool = tools.find((t) => t.name === LICENSE);
      assert.ok(tool, `${author}: ${LICENSE} should be registered`);
      assert.deepEqual(tool.inputSchema.properties.action.enum, actions, author);
      for (const old of Object.keys(OLD)) assert.ok(!tools.some((t) => t.name === old), `${old} is never listed`);
    });
  }
});

test("the description keeps every statement of the three tools it replaces", async () => {
  await withGateway({}, async (client) => {
    const { description } = (await client.listTools()).tools.find((t) => t.name === LICENSE);
    assert.match(description, /^- `status`: Show this ChannelGate deployment's license state: tier, registered-channel\/user, per-channel conversation-thread and monthly-message limits, when the key was last verified, and this month's usage\. Use it to explain why a conversation was refused or is near its limit\. Never reveals the key itself\.$/m);
    assert.match(description, /^- `set`: Set this deployment's ChannelGate license key \(ADMINS ONLY\)\. Send it in a DM with the bot, never in a shared channel, and DELETE the message containing the key immediately after — it stays readable in chat history until you do\. The key is verified against the ChannelGate platform right away; the new tier applies to the next run\.$/m);
    assert.match(description, /^- `clear`: Remove this deployment's ChannelGate license key \(ADMINS ONLY\)\. The deployment falls back to the no-key limits: one active channel per UTC month, 100 conversation threads in it, 500 AI messages\/channel\/month, and 10 registered channels\/users\.$/m);
    assert.doesNotMatch(description, /Replaces:/, "the description names no older tool");
  });
});

test("status is readable by a non-admin and never shows the key", async () => {
  saveSettings({ licenseKey: "cg_live_mcp_key_ABCD9876" });
  approvals.length = 0;
  await withGateway({ author: "U_LIC_MEMBER" }, async (client) => {
    const text = resultText(await client.callTool({ name: LICENSE, arguments: { action: "status" } }));
    assert.match(text, /ChannelGate license/);
    assert.match(text, /state:/);
    assert.match(text, /…9876/, "the last four identify which key is installed");
    assert.match(text, /or with gateway_license action `set` \(admins only\)/);
    assert.ok(!text.includes("cg_live_mcp_key_ABCD9876"), "the key value is never echoed");
  });
  assert.equal(approvals.length, 0, "a read-only action must not raise an approval card");
});

test("a non-admin cannot set or clear the key, and gets the refusal rather than an approval card", async () => {
  saveSettings({ licenseKey: "cg_live_mcp_key_ABCD9876" });
  approvals.length = 0;
  await withGateway({ author: "U_LIC_MEMBER" }, async (client) => {
    const set = resultText(await client.callTool({ name: LICENSE, arguments: { action: "set", key: "cg_live_stolen_key_0000" } }));
    assert.equal(set, "🚫 Only admins can run `gateway_license` with action `set`. Nothing was changed.");
    const cleared = resultText(await client.callTool({ name: LICENSE, arguments: { action: "clear" } }));
    assert.equal(cleared, "🚫 Only admins can run `gateway_license` with action `clear`. Nothing was changed.");
  });
  assert.equal(getLicenseKey(), "cg_live_mcp_key_ABCD9876", "nothing was changed");
  assert.equal(approvals.length, 0, "no approval spam for a caller who could never pass authz");
});

// Operator decision 2026-10-07 (minimum second-approval cards): the key is in the admin's own
// message, the admin UI sets it with no second step, and the worst unasked outcome (the no-key
// limits) is undone by setting it again — so an admin's call applies at once, with no card.
test("an admin's call sets the key at once — no card, and the key never rides any payload or reply", async () => {
  saveSettings({ licenseKey: "" });
  approvals.length = 0;
  approvalResponse = { allow: false, reason: "no card may be posted" };
  await withGateway({ author: "U_LIC_ADMIN" }, async (client) => {
    const text = resultText(await client.callTool({ name: LICENSE, arguments: { action: "set", key: "cg_live_new_key_2222" } }));
    assert.match(text, /Saved the license key \(…2222\)/);
    // The platform is unroutable here — the tool still answers, with the honest outcome.
    assert.match(text, /verified it: `unreachable`/);
    assert.match(text, /DELETE the message/);
    assert.ok(!text.includes("cg_live_new_key_2222"), "not even the successful reply echoes the key");
  });
  assert.equal(getLicenseKey(), "cg_live_new_key_2222");

  approvals.length = 0;
  await withGateway({ author: "U_LIC_ADMIN" }, async (client) => {
    const text = resultText(await client.callTool({ name: LICENSE, arguments: { action: "clear" } }));
    assert.match(text, /Removed the license key/);
  });
  assert.equal(getLicenseKey(), "");
  assert.equal(approvals.length, 0, "neither setting nor clearing posts a card for an admin");
});

test("an obviously wrong key is refused before anything is saved", async () => {
  saveSettings({ licenseKey: "" });
  approvalResponse = { allow: true };
  await withGateway({ author: "U_LIC_ADMIN" }, async (client) => {
    const text = resultText(await client.callTool({ name: LICENSE, arguments: { action: "set", key: "short" } }));
    assert.match(text, /doesn't look like a ChannelGate license key/);
  });
  assert.equal(getLicenseKey(), "");
});

test("a call by an older name runs nothing, names the new call, and never repeats the key", async () => {
  saveSettings({ licenseKey: "cg_live_mcp_key_ABCD9876" });
  approvals.length = 0;
  for (const author of ["U_LIC_ADMIN", "U_LIC_MEMBER"]) {
    await withGateway({ author }, async (client) => {
      for (const [old, action] of Object.entries(OLD)) {
        const args = old === "set_license_key" ? { key: "cg_live_retired_key_7777" } : {};
        const result = await client.callTool({ name: old, arguments: args });
        assert.equal(result.isError, true, old);
        const text = resultText(result);
        assert.equal(text, `\`${old}\` is not a gateway tool any more (renamed in 0.7.3); nothing was run. Call \`gateway_license\` with action \`${action}\`. Keep your other arguments.`, `${author}: ${old}`);
        assert.ok(!text.includes("cg_live_retired_key_7777") && !text.includes("7777"), "the key is never repeated");
        assert.ok(!text.includes("ABCD9876"), "nor the installed key");
      }
    });
  }
  assert.equal(getLicenseKey(), "cg_live_mcp_key_ABCD9876", "nothing was changed");
  assert.equal(approvals.length, 0, "no card");
});
