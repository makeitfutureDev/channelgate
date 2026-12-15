// The daemon-hosted MCP socket (src/mcp/socket-server.js) — the container half of the gateway
// control plane. Everything here runs over a REAL unix socket with a REAL MCP client, because the
// point of this path is that a container reaches the control plane with nothing but a bearer: no
// database, no config dir, no loopback port, no shared secret.
//
// Socket paths are capped at ~108 bytes by the kernel, and os.tmpdir() can already be most of that
// on a sandboxed CI box, so every socket here lives in a SHORT mkdtemp directly under /tmp.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureTestEnv, trackTempDir } from "./helpers.js";

const scratch = ensureTestEnv();
process.env.CG_APPROVAL_SECRET = "mcp-socket-signing-secret";

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { mintGatewayCapability } = await import("../src/gateway/mcp-capability.js");
const { startMcpSocketServer, stopMcpSocketServer, mcpSocketStatus, relaySlotStats, MAX_RELAYS_PER_GRANT_SERVER } = await import("../src/mcp/socket-server.js");
const { markLive } = await import("../src/gateway/egress/liveness.js");
const { ctxFromClaims, signedToolset } = await import("../src/mcp/gateway-server.js");

const SECRET = "mcp-socket-signing-secret";
const SLUG = "mcp-socket-test";
const CHANNEL = "C_MCP_SOCKET";
const AUTHOR = "U_SOCKET_ADMIN";
// The socket refuses a capability whose channel has no live work (gateway/capability-liveness.js);
// these tests exercise everything else, so the fixture channel is live for the whole file.
markLive({ channelId: CHANNEL, ownerId: AUTHOR, kind: "turn", id: "socket-test-turn" });
const BRIDGE = fileURLToPath(new URL("../src/mcp/socket-bridge.js", import.meta.url));

const sockDirs = [];
function shortSocketDir() {
  // Deliberately NOT under the scratch TMPDIR: a unix socket path is capped at ~108 bytes and the
  // scratch root is already long. Registered for the exit-handler cleanup in helpers.js so a
  // crashed run does not leave it behind either (the `after` hook below only runs on a clean end).
  const dir = trackTempDir(mkdtempSync("/tmp/cgsock-"));
  sockDirs.push(dir);
  return dir;
}

function capability({ secret = SECRET, toolset = "", progressReport = false, author = AUTHOR, threadKey = "1700000000.000100", ttlMs, remoteMcps, jti } = {}) {
  return mintGatewayCapability({
    ...(remoteMcps ? { remoteMcps } : {}),
    ...(jti ? { jti } : {}),
    secret,
    channelId: CHANNEL,
    slug: SLUG,
    authorId: author,
    threadKey,
    origin: "slack_foreground",
    engine: "claude",
    toolset,
    progressReport,
    ...(ttlMs ? { ttlMs } : {}),
  });
}

// A raw client: connect, send one line, collect whatever comes back before the close.
function rawExchange(socketPath, line) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let out = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(line));
    socket.on("data", (chunk) => { out += chunk; });
    socket.on("close", () => resolve(out));
    socket.on("error", reject);
  });
}

// One listener per test, torn down with the test: the module keeps a single active server, so a
// leaked one from a failed test would silently serve the next test's assertions.
async function serverOn(t, handlers = {}, { connectRemote, warnings = [] } = {}) {
  const dir = shortSocketDir();
  const socketPath = path.join(dir, "mcp.sock");
  const active = await startMcpSocketServer({ handlers, socketPath, dir, log: { log() {}, warn: (m) => warnings.push(m) }, ...(connectRemote ? { connectRemote } : {}) });
  assert.ok(active, "the socket server must bind under a short /tmp path");
  t.after(() => stopMcpSocketServer());
  return socketPath;
}

test.before(async () => {
  await setUser(AUTHOR, { name: "Socket Admin", approved: true, isAdmin: true });
  await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
  await saveChannelMeta(SLUG, { channelId: CHANNEL, platform: "slack", allowBash: false, adminMode: false });
});

test.after(async () => {
  await stopMcpSocketServer().catch(() => {});
  for (const dir of sockDirs) rmSync(dir, { recursive: true, force: true });
});

test("the socket is 0600 inside a 0700 directory and reports itself", async (t) => {
  const socketPath = await serverOn(t);
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(socketPath)).mode & 0o777, 0o700);
  assert.deepEqual(mcpSocketStatus(), { listening: true, path: socketPath });
  await stopMcpSocketServer();
  assert.equal(mcpSocketStatus().listening, false);
});

test("a malformed or unsupported hello is refused with one JSON line, then closed", async (t) => {
  const socketPath = await serverOn(t);
  const bad = await rawExchange(socketPath, "not json at all\n");
  assert.deepEqual(JSON.parse(bad.trim()), { channelgate: "error", reason: "malformed hello" });

  const wrongVersion = await rawExchange(socketPath, `${JSON.stringify({ channelgate: "hello", v: 2, service: "gateway", cap: capability() })}\n`);
  assert.match(JSON.parse(wrongVersion.trim()).reason, /unsupported hello/);

  const wrongService = await rawExchange(socketPath, `${JSON.stringify({ channelgate: "hello", v: 1, service: "shell", cap: capability() })}\n`);
  assert.match(JSON.parse(wrongService.trim()).reason, /unsupported service/);
});

test("a capability this daemon did not sign is rejected — a bearer is the only authority here", async (t) => {
  const socketPath = await serverOn(t);
  for (const [label, cap] of [
    ["someone else's secret", capability({ secret: "a-different-daemons-secret" })],
    ["no capability at all", ""],
    ["an expired grant", capability({ ttlMs: 1 })],
  ]) {
    await new Promise((r) => setTimeout(r, 5)); // let the 1 ms TTL actually lapse
    const answer = await rawExchange(socketPath, `${JSON.stringify({ channelgate: "hello", v: 1, service: "gateway", cap })}\n`);
    const frame = JSON.parse(answer.trim());
    assert.equal(frame.channelgate, "error", label);
    assert.match(frame.reason, /capability rejected/, label);
  }
});

// The end-to-end shape a container actually uses: the engine spawns cg-mcp-bridge as an ordinary
// stdio MCP server, the bridge dials the socket, and the MCP client never learns the difference.
async function withBridgeClient(socketPath, env, fn, bridgeArgs = []) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BRIDGE, ...bridgeArgs],
    stderr: "pipe",
    env: {
      PATH: process.env.PATH || "",
      CG_MCP_SOCKET: socketPath,
      ...env,
    },
  });
  const client = new Client({ name: "mcp-socket-test", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

test("the reference bridge carries a full stdio↔socket MCP session, toolset from the bearer alone", async (t) => {
  const socketPath = await serverOn(t);

  // Full control plane: the ordinary run.
  const full = await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: capability(), CG_ENGINE: "claude" }, async (client) => {
    assert.equal(client.getServerVersion()?.name, "channelgate");
    return (await client.listTools()).tools.map((t) => t.name);
  });
  assert.ok(full.includes("list_folders") && full.includes("change_setting"), "the full surface registers the channel-admin and settings tools");
  assert.ok(full.includes("update_channel_memory"));
  assert.ok(full.length > 20, `expected the whole control plane, got ${full.length}`);
  // progressReport is off unless the grant says otherwise — no env reaches the daemon here.
  assert.ok(!full.includes("report_progress"));

  // The SIGNED toolset alone reduces the surface. Nothing in the bridge's environment says
  // "memory-review" — the daemon reads it out of the capability.
  const reduced = await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: capability({ toolset: "memory-review" }) }, async (client) =>
    (await client.listTools()).tools.map((t) => t.name));
  assert.deepEqual(reduced, ["update_channel_memory"]);

  const withProgress = await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: capability({ progressReport: true }) }, async (client) =>
    (await client.listTools()).tools.map((t) => t.name));
  assert.ok(withProgress.includes("report_progress"));
});

// Security review 2026-12-05 (recommendation 15). The hello frame is written by the container. Its
// `toolset` used to be read whenever the signed claim was blank, so a caller holding a full grant
// could ask for any other toolset — harmless only while each of them is a subset of the full one.
test("the hello frame's toolset is ignored whenever the capability carries a toolset claim", async (t) => {
  const socketPath = await serverOn(t);
  const names = (env) => withBridgeClient(socketPath, env, async (client) => (await client.listTools()).tools.map((tool) => tool.name));

  const full = await names({ CG_GATEWAY_CAPABILITY: capability() });
  // A blank signed toolset IS the full control plane; the frame cannot trade it for another one.
  for (const asked of ["memory-review", "ssh", "agent-message", "a-toolset-added-next-year"]) {
    assert.deepEqual(await names({ CG_GATEWAY_CAPABILITY: capability(), CG_TOOLSET: asked }), full, `a full grant stays full when the frame asks for ${asked}`);
  }
  // …and a reduced grant stays exactly as reduced, whatever the frame asks for.
  for (const asked of ["", "full", "ssh"]) {
    assert.deepEqual(await names({ CG_GATEWAY_CAPABILITY: capability({ toolset: "memory-review" }), CG_TOOLSET: asked }), ["update_channel_memory"], `a memory-review grant stays reduced when the frame asks for ${JSON.stringify(asked)}`);
  }

  // The one place the reader's value is still read: a capability with no toolset claim at all.
  assert.equal(signedToolset({ toolset: "" }, "memory-review"), "");
  assert.equal(signedToolset({ toolset: "ssh" }, "full"), "ssh");
  assert.equal(signedToolset({}, "memory-review"), "memory-review");
  assert.equal(signedToolset({ toolset: 7 }, "memory-review"), "memory-review", "a non-string claim never verifies; it is not a claim");
  // (For a person the gateway vouched for: an unvouched run's surface is narrowed separately,
  // test/unvouched-run-standing.test.ts.)
  assert.equal(ctxFromClaims({ toolset: "", authorId: "U_SOCKET_AUTHOR", principalTrusted: true }, { toolset: "memory-review" }).toolset, "full");
  assert.equal(ctxFromClaims({ toolset: "memory-review" }, { toolset: "full" }).toolset, "memory-review");
  assert.equal(ctxFromClaims({}, { toolset: "memory-review" }).toolset, "memory-review");
});

test("a bridge whose bearer is refused says why on stderr instead of emitting a broken frame", async (t) => {
  const socketPath = await serverOn(t);
  const child = spawn(process.execPath, [BRIDGE], {
    env: { PATH: process.env.PATH || "", CG_MCP_SOCKET: socketPath, CG_GATEWAY_CAPABILITY: capability({ secret: "wrong" }) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let err = "";
  let out = "";
  child.stderr.setEncoding("utf8");
  child.stdout.setEncoding("utf8");
  child.stderr.on("data", (c) => { err += c; });
  child.stdout.on("data", (c) => { out += c; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 1);
  assert.match(err, /refused this run/);
  assert.match(err, /capability rejected/);
  assert.equal(out, "", "a refusal must never reach the engine's stdin as MCP traffic");
});

test("tools run against the DAEMON's own handlers — no loopback port, no shared secret", async (t) => {
  const calls = [];
  const socketPath = await serverOn(t, {
    background: (body) => { calls.push(["background", body]); return { ok: true, id: "job-7", label: body.label || "job" }; },
    approval: (body) => {
      calls.push(["approval", body]);
      // A durable card (a saved control-plane call) is answered "pending"; a live card "allow".
      return body.durableAction ? { allow: false, pending: true, approvalId: "saved-1" } : { allow: true, reason: "Approved by test", decidedBy: AUTHOR };
    },
    restart: (body) => { calls.push(["restart", body]); return { ok: true, id: "restart-1", waitMs: 60_000 }; },
  });

  const cap = capability({ threadKey: "1700000000.000100" });
  const answers = await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap }, async (client) => ({
    approval: await client.callTool({ name: "request_approval", arguments: { details: "ship it?" } }),
    // A control-plane tool that still carries a card: its durable approval ALSO goes through the
    // injected handler, which saves the exact call and answers pending.
    adminMode: await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } }),
    // One that is automatic for an admin: applies with no handler call at all.
    bash: await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "worker" } }),
  }));
  const textOf = (r) => r.content?.map((i) => i.text || "").join("\n") || "";
  assert.deepEqual(JSON.parse(textOf(answers.approval)), { approved: true, feedback: "Approved by test", decided_by: AUTHOR });
  assert.match(textOf(answers.adminMode), /awaiting approval \(request saved-1\)/);
  assert.match(textOf(answers.bash), /Bash \+ file edits ON/);
  const saved = calls.find(([kind, body]) => kind === "approval" && body.durableAction);
  assert.deepEqual([saved[1].durableAction.tool, saved[1].durableAction.args], ["change_setting", { key: "posture.mode", value: "admin" }]);
  assert.equal(saved[1].requiredTier, "admin");

  // ctx.threadKey came from the CLAIMS: no CG_THREAD_KEY existed anywhere in this process tree.
  assert.ok(calls.length >= 2);
  for (const [, body] of calls) assert.equal(body.threadKey, "1700000000.000100");
  assert.equal(calls.find(([kind]) => kind === "approval")[1].authorId, AUTHOR);
});

// A steer interrupts the engine while request_approval waits: a warm Claude process cancels the
// call (notifications/cancelled), a cold process or Codex is ended and its MCP connection closes.
// Either way the daemon's approval handler must learn that the call it serves is gone
// (gateway/approvals.ts then closes the card), instead of holding a card nothing waits for.
test("a request_approval call that the engine cancels or hangs up on aborts the daemon's approval wait", async (t) => {
  const waits = [];
  const socketPath = await serverOn(t, {
    approval: (_body, options = {}) => new Promise((resolve) => {
      const wait = { signal: options.signal || null, aborted: false };
      waits.push(wait);
      wait.signal?.addEventListener("abort", () => { wait.aborted = true; resolve({ allow: false, reason: "closed", closed: true }); }, { once: true });
    }),
  });
  const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); };
  const cap = capability({ threadKey: "1700000000.000200" });
  // The engine cancels the in-flight call (a warm session's interrupt).
  await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap }, async (client) => {
    const cancel = new AbortController();
    const call = client.callTool({ name: "request_approval", arguments: { details: "rename notes.txt" } }, undefined, { signal: cancel.signal }).catch((error) => error);
    await until(() => waits.length === 1);
    cancel.abort("steered");
    await call;
    await until(() => waits[0].aborted);
  });
  assert.equal(waits[0].aborted, true, "a cancelled call aborts the wait");
  // The engine process ends with the call in flight (a cold turn's or Codex's steer, a stop, a crash).
  let call;
  await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap }, async (client) => {
    call = client.callTool({ name: "request_approval", arguments: { details: "rename notes.txt" } }).catch((error) => error);
    await until(() => waits.length === 2);
  }); // withBridgeClient closes the client and kills the bridge: the socket closes
  assert.match(String((await call)?.message || ""), /Connection closed/);
  await until(() => waits[1].aborted);
  assert.equal(waits[1].aborted, true, "a closed connection aborts the wait");
});

// The framing line is an opt-in diagnostic, not a requirement — the minimum viable bridge is
// "write the hello, then pipe", which is what a 40-line shell-adjacent client can manage. Drive
// the raw JSON-RPC by hand to prove nothing extra lands in the MCP stream for such a client.
test("a minimal unframed bridge gets a clean MCP stream with no framing line in it", async (t) => {
  const socketPath = await serverOn(t);
  const lines = await new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buffer = "";
    const out = [];
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ channelgate: "hello", v: 1, service: "gateway", cap: capability() })}\n`);
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "raw", version: "1" } } })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        out.push(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
      if (out.length) { socket.destroy(); resolve(out); }
    });
  });
  assert.equal(lines.length, 1, "exactly one response, and no framing line ahead of it");
  const response = JSON.parse(lines[0]);
  assert.equal(response.id, 1);
  assert.equal(response.result.serverInfo.name, "channelgate");
  assert.equal(response.channelgate, undefined);
});

test("an over-long socket path degrades to a warning instead of failing the boot", async () => {
  const warnings = [];
  const tooLong = path.join(scratch, "x".repeat(120), "mcp.sock");
  const result = await startMcpSocketServer({ socketPath: tooLong, dir: path.dirname(tooLong), log: { log() {}, warn: (m) => warnings.push(m) } });
  assert.equal(result, null);
  assert.match(warnings.join("\n"), /unix socket path limit/);
  assert.equal(mcpSocketStatus().listening, false);
});


test("gateway capability alone cannot select an arbitrary SDK session on the daemon socket", async (t) => {
  const socketPath = await serverOn(t);
  const reply = await rawExchange(socketPath, `${JSON.stringify({
    channelgate: "hello", v: 1, service: "composio-sdk", cap: capability(),
    args: ["https://app.composio.dev/tool_router/v3/trs_ungranted/mcp"],
  })}\n`);
  assert.equal(JSON.parse(reply.trim()).reason, "composio bridge unavailable");
});

// ── remote-mcp: header-bearing remote MCPs relayed by the daemon (container-secrets P1) ────────
// The container holds only the capability; the daemon's registry holds the URL and headers. The
// "remote" here is a real MCP server behind an in-memory transport, reached through the relay's
// injectable connect — the HTTP leg itself is covered in mcp-remote-relay.test.js.
const { registerRemoteMcps, clearRemoteMcps, releaseRemoteMcps, hasRemoteMcps } = await import("../src/mcp/remote-mcp-registry.js");
const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");

function fakeRemote() {
  const dials = [];
  const calls = [];
  const connectRemote = async ({ url, headers }) => {
    dials.push({ url, headers: { ...headers } });
    const server = new Server({ name: "fake-remote", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: "remote instructions" });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [{ name: "COMPOSIO_SEARCH_TOOLS", description: "search", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      calls.push(request.params);
      return { content: [{ type: "text", text: `echo:${request.params.arguments?.q}` }] };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "relay-under-test", version: "1.0.0" }, { capabilities: {} });
    await client.connect(clientSide);
    return client;
  };
  return { dials, calls, connectRemote };
}

const RELAYED = {
  "composio-user": { url: "https://connect.composio.dev/mcp", headers: { "x-consumer-api-key": "ck_relay_user_secret" } },
  "make-toolbox": { url: "https://eu1.make.com/mcp/server/abc", headers: { Authorization: "Bearer mk_relay_secret" } },
};
const hello = (cap, name) => `${JSON.stringify({ channelgate: "hello", v: 1, service: "remote-mcp", cap, args: [name] })}\n`;

test("remote-mcp relays tools/list and tools/call through the reference bridge with headers only the daemon holds", async (t) => {
  const remote = fakeRemote();
  const socketPath = await serverOn(t, {}, { connectRemote: remote.connectRemote });
  const jti = "relay-jti-list-call";
  const cap = capability({ remoteMcps: ["composio-user"], jti });
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));

  const answer = await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap, CG_MCP_SERVICE: "remote-mcp", CG_ENGINE: "claude" }, async (client) => ({
    tools: (await client.listTools()).tools.map((tool) => tool.name),
    call: await client.callTool({ name: "COMPOSIO_SEARCH_TOOLS", arguments: { q: "gmail" } }),
    instructions: client.getInstructions(),
  }), ["composio-user"]);

  assert.deepEqual(answer.tools, ["COMPOSIO_SEARCH_TOOLS"]);
  assert.equal(answer.call.content[0].text, "echo:gmail");
  assert.equal(answer.instructions, "remote instructions", "the remote's instructions reach the engine");
  assert.deepEqual(remote.dials, [{ url: RELAYED["composio-user"].url, headers: RELAYED["composio-user"].headers }], "the DAEMON dialled with the registered headers");
  assert.deepEqual(remote.calls.map((p) => p.name), ["COMPOSIO_SEARCH_TOOLS"]);
});

// The live defect of 2026-12-12 (QA CONN-CLEANUP-01-A): an agent removed a person's connection
// through Composio's own connection tool, skipping the gateway's cleanup checks and its audit. The
// daemon's Composio transport refuses that on this relay (token mode) exactly as on the SDK
// service: both are wrapped by withComposioApproval (src/mcp/composio-connection-guard.ts).
test("remote-mcp composio-user: a connection removal through the meta tool is refused and audited; list still reaches the remote", async (t) => {
  const { readEvents } = await import("../src/util/logger.js");
  const { CONNECTION_REFUSAL_TEXT } = await import("../src/mcp/composio-connection-guard.ts");
  const remote = fakeRemote();
  const socketPath = await serverOn(t, {}, { connectRemote: remote.connectRemote });
  const jti = "relay-jti-connection-remove";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));
  const cap = capability({ remoteMcps: ["composio-user"], jti });
  const remove = { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: [{ name: "gmail", action: "remove", account_id: "ca_just_started_secret_id" }] } };
  const list = { name: "COMPOSIO_MANAGE_CONNECTIONS", arguments: { toolkits: [{ name: "gmail", action: "list" }] } };
  const answers = await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap, CG_MCP_SERVICE: "remote-mcp", CG_ENGINE: "claude" }, async (client) => ({
    remove: await client.callTool(remove),
    list: await client.callTool(list),
  }), ["composio-user"]);
  assert.equal(answers.remove.isError, true);
  assert.equal(answers.remove.content[0].text, CONNECTION_REFUSAL_TEXT.remove);
  assert.deepEqual(remote.calls, [list], "only the list reached the remote");
  const rows = readEvents({ limit: 50 }).filter((row) => row.event === "app_connection_remove_refused");
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], ts: undefined }, {
    ts: undefined, event: "app_connection_remove_refused", channel: CHANNEL, author: AUTHOR, slug: SLUG,
    thread: "1700000000.000100", origin: "slack_foreground", identity: "composio-user",
    tool: "COMPOSIO_MANAGE_CONNECTIONS", actions: ["remove"], apps: ["gmail"], reason: "remove",
  });
  assert.doesNotMatch(JSON.stringify(rows), /ca_just_started_secret_id|ck_relay_user_secret/);
});

test("remote-mcp refuses an unregistered jti, a name outside the claim, and an expired registration", async (t) => {
  const remote = fakeRemote();
  const socketPath = await serverOn(t, {}, { connectRemote: remote.connectRemote });
  const refusal = async (line) => JSON.parse((await rawExchange(socketPath, line)).trim());
  const REFUSED = { channelgate: "error", reason: "remote MCP is not authorized for this run" };

  // Claimed but never registered under this jti.
  assert.deepEqual(await refusal(hello(capability({ remoteMcps: ["composio-user"], jti: "relay-jti-unregistered" }), "composio-user")), REFUSED);

  // Registered under the jti, but the signed claim does not name it — both must hold.
  const jti = "relay-jti-claim-scope";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: RELAYED });
  t.after(() => clearRemoteMcps(jti));
  const narrow = capability({ remoteMcps: ["composio-user"], jti });
  assert.deepEqual(await refusal(hello(narrow, "make-toolbox")), REFUSED);
  // No claim at all (an old-shaped token with the same jti): nothing is relayed.
  assert.deepEqual(await refusal(hello(capability({ jti }), "composio-user")), REFUSED);
  // A name that is neither claimed nor registered, and a malformed one.
  assert.deepEqual(await refusal(hello(narrow, "ungranted-remote")), REFUSED);
  assert.deepEqual(await refusal(hello(narrow, "../../etc/passwd")), REFUSED);

  // A registration that has expired (its capability outlived it only in this test).
  const shortJti = "relay-jti-expiring";
  registerRemoteMcps({ jti: shortJti, exp: Date.now() + 30, servers: { "composio-user": RELAYED["composio-user"] } });
  await new Promise((r) => setTimeout(r, 1_100)); // past the entry's exp and the lookup-sweep throttle
  assert.deepEqual(await refusal(hello(capability({ remoteMcps: ["composio-user"], jti: shortJti }), "composio-user")), REFUSED);

  // An expired CAPABILITY is refused at the signature/lifetime check, before any lookup.
  const expired = capability({ remoteMcps: ["composio-user"], jti: "relay-jti-expired-cap", ttlMs: 1 });
  await new Promise((r) => setTimeout(r, 5));
  assert.match((await refusal(hello(expired, "composio-user"))).reason, /capability rejected/);

  assert.equal(remote.dials.length, 0, "no refused hello ever dialled the remote");
  for (const secret of ["ck_relay_user_secret", "mk_relay_secret", "composio.dev", "make.com"]) {
    assert.ok(!JSON.stringify(REFUSED).includes(secret));
  }
});

test("remote-mcp re-authorizes every forwarded request: a revoked registration stops an open relay", async (t) => {
  const remote = fakeRemote();
  const socketPath = await serverOn(t, {}, { connectRemote: remote.connectRemote });
  const jti = "relay-jti-revoked-mid";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "make-toolbox": RELAYED["make-toolbox"] } });
  const cap = capability({ remoteMcps: ["make-toolbox"], jti });
  await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap, CG_MCP_SERVICE: "remote-mcp" }, async (client) => {
    assert.equal((await client.listTools()).tools.length, 1);
    clearRemoteMcps(jti);
    await assert.rejects(client.callTool({ name: "COMPOSIO_SEARCH_TOOLS", arguments: { q: "x" } }), /not authorized/);
  }, ["make-toolbox"]);
  assert.equal(remote.calls.length, 0, "the revoked call never reached the remote");
});

test("a remote that cannot be dialled is refused with a fixed sentence that quotes nothing upstream", async (t) => {
  const socketPath = await serverOn(t, {}, {
    connectRemote: async ({ url, headers }) => { throw new Error(`boom ${url} ${JSON.stringify(headers)}`); },
  });
  const jti = "relay-jti-dial-fail";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));
  const reply = await rawExchange(socketPath, hello(capability({ remoteMcps: ["composio-user"], jti }), "composio-user"));
  assert.deepEqual(JSON.parse(reply.trim()), { channelgate: "error", reason: "remote MCP unavailable" });
});

test("an upstream outage is logged daemon-side with the server and status, never sent to the container", async (t) => {
  const warnings = [];
  const socketPath = await serverOn(t, {}, {
    warnings,
    connectRemote: async () => { throw Object.assign(new Error("remote MCP server unavailable"), { upstream: "HTTP 502" }); },
  });
  const jti = "relay-jti-upstream-502";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));
  const reply = await rawExchange(socketPath, hello(capability({ remoteMcps: ["composio-user"], jti }), "composio-user"));
  assert.deepEqual(JSON.parse(reply.trim()), { channelgate: "error", reason: "remote MCP unavailable" }, "the container sees only the fixed sentence");
  assert.ok(warnings.some((w) => w.endsWith("remote MCP unavailable (composio-user: upstream HTTP 502)")), warnings.join("\n"));
});

// Codex's exact chain in a container: secret-env-bridge reads the capability out of the 0600 bundle
// and launches the socket bridge with CG_MCP_SERVICE=remote-mcp and the server name.
test("Codex's chain (secret-env-bridge → socket bridge → remote-mcp) relays with the capability from the bundle", async (t) => {
  const remote = fakeRemote();
  const socketPath = await serverOn(t, {}, { connectRemote: remote.connectRemote });
  const jti = "relay-jti-codex-chain";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "make-toolbox": RELAYED["make-toolbox"] } });
  t.after(() => clearRemoteMcps(jti));
  const bundleDir = shortSocketDir();
  const bundle = path.join(bundleDir, "bundle.json");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(bundle, JSON.stringify({ gatewayCapability: capability({ remoteMcps: ["make-toolbox"], jti }) }), { mode: 0o600 });
  const secretEnvBridge = fileURLToPath(new URL("../src/mcp/secret-env-bridge.js", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [secretEnvBridge, bundle, "gatewayCapability", "CG_GATEWAY_CAPABILITY", BRIDGE, "make-toolbox"],
    stderr: "pipe",
    env: { PATH: process.env.PATH || "", CG_MCP_SOCKET: socketPath, CG_MCP_SERVICE: "remote-mcp", CG_ENGINE: "codex" },
  });
  const client = new Client({ name: "codex-chain", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "COMPOSIO_SEARCH_TOOLS", arguments: { q: "scenarios" } });
    assert.equal(result.content[0].text, "echo:scenarios");
  } finally {
    await client.close().catch(() => {});
  }
  assert.deepEqual(remote.dials, [{ url: RELAYED["make-toolbox"].url, headers: RELAYED["make-toolbox"].headers }]);
});

// ── Review fixes (container-secrets P1) ───────────────────────────────────────────────────────
const waitFor = async (predicate, what, timeoutMs = 3_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
// A raw client that says hello and then hangs up without waiting for any answer.
function helloThenHangUp(socketPath, line) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    socket.on("error", reject);
    socket.on("connect", () => { socket.write(line); setTimeout(() => { socket.destroy(); resolve(); }, 20); });
  });
}

test("a container that hangs up during the upstream dial never leaves that upstream client open", async (t) => {
  const pending = [];
  const upstreamClosed = [];
  const connectRemote = () => new Promise((resolve) => {
    pending.push(() => resolve({
      close: async () => { upstreamClosed.push(true); },
      getInstructions: () => undefined,
      request: async () => ({ tools: [] }),
    }));
  });
  const socketPath = await serverOn(t, {}, { connectRemote });
  const jti = "relay-jti-early-close";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));
  await helloThenHangUp(socketPath, hello(capability({ remoteMcps: ["composio-user"], jti }), "composio-user"));
  await waitFor(() => pending.length === 1, "the upstream dial to start");
  assert.equal(relaySlotStats().open, 1, "the dial holds a slot while it is in flight");
  pending[0](); // the upstream answers only after the container is gone
  await waitFor(() => upstreamClosed.length === 1, "the orphaned upstream client to be closed");
  await waitFor(() => relaySlotStats().open === 0, "the slot to be released");
});

test(`at most ${MAX_RELAYS_PER_GRANT_SERVER} relay connections per grant and server: hello-then-close cannot fan out dials`, async (t) => {
  const pending = [];
  const connectRemote = () => new Promise((resolve) => { pending.push(() => resolve({ close: async () => {}, request: async () => ({ tools: [] }) })); });
  const socketPath = await serverOn(t, {}, { connectRemote });
  const jti = "relay-jti-cap";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: RELAYED });
  t.after(() => clearRemoteMcps(jti));
  const cap = capability({ remoteMcps: ["composio-user", "make-toolbox"], jti });
  for (let i = 0; i < MAX_RELAYS_PER_GRANT_SERVER; i++) await helloThenHangUp(socketPath, hello(cap, "composio-user"));
  await waitFor(() => pending.length === MAX_RELAYS_PER_GRANT_SERVER, "eight dials in flight");
  const refused = JSON.parse((await rawExchange(socketPath, hello(cap, "composio-user"))).trim());
  assert.deepEqual(refused, { channelgate: "error", reason: "too many remote MCP connections for this run" });
  assert.equal(pending.length, MAX_RELAYS_PER_GRANT_SERVER, "the refused hello dialled nothing");
  // Another server on the same grant has its own budget (an SSH session shares one capability
  // between every claude the developer starts).
  await helloThenHangUp(socketPath, hello(cap, "make-toolbox"));
  await waitFor(() => pending.length === MAX_RELAYS_PER_GRANT_SERVER + 1, "the other server's dial");
  for (const settle of pending) settle();
  await waitFor(() => relaySlotStats().open === 0, "every slot to be freed once the dials settle");
});

test("an open relay connection keeps its grant alive after the minting turn releases it, and drops it on hang-up", async (t) => {
  const remote = fakeRemote();
  const socketPath = await serverOn(t, {}, { connectRemote: remote.connectRemote });
  const jti = "relay-jti-held";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));
  const cap = capability({ remoteMcps: ["composio-user"], jti });
  await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap, CG_MCP_SERVICE: "remote-mcp" }, async (client) => {
    assert.equal((await client.listTools()).tools.length, 1);
    releaseRemoteMcps(jti); // the turn that minted it settles; its warm process lives on
    assert.ok(hasRemoteMcps(jti), "the warm process's open relay still holds the grant");
    const answer = await client.callTool({ name: "COMPOSIO_SEARCH_TOOLS", arguments: { q: "after-turn" } });
    assert.equal(answer.content[0].text, "echo:after-turn");
  }, ["composio-user"]);
  await waitFor(() => !hasRemoteMcps(jti), "the grant to go once the process hung up");
});

test("a hello with crafted non-string fields is refused and closed, never left hanging", async (t) => {
  const socketPath = await serverOn(t);
  const jti = "relay-jti-crafted";
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));
  const cap = capability({ remoteMcps: ["composio-user"], jti });
  const crafted = { toString: 1, valueOf: 1 }; // String() on this throws
  for (const frame of [
    { channelgate: "hello", v: 1, service: "remote-mcp", cap, args: [crafted] },
    { channelgate: "hello", v: 1, service: "composio-sdk", cap, args: [crafted] },
    { channelgate: "hello", v: 1, service: crafted, cap },
  ]) {
    const reply = await rawExchange(socketPath, `${JSON.stringify(frame)}\n`); // resolves only on close
    assert.equal(JSON.parse(reply.trim().split("\n")[0]).channelgate, "error", JSON.stringify(frame.service));
  }
});

test("a gateway hello carrying arguments is refused: an old image's broker dropped the relay service", async (t) => {
  const socketPath = await serverOn(t);
  const reply = JSON.parse((await rawExchange(socketPath, `${JSON.stringify({ channelgate: "hello", v: 1, service: "gateway", cap: capability(), args: ["composio-user"] })}\n`)).trim());
  assert.equal(reply.channelgate, "error");
  assert.match(reply.reason, /takes no arguments/);
  assert.match(reply.reason, /npm run build:image/);
  // An argument-free gateway hello is untouched (the other tests in this file prove it serves).
});

test("removing the personal Composio key drops every relay grant minted for that author", async (t) => {
  // The control-plane gate asks for a human click; the daemon handler here approves it.
  const socketPath = await serverOn(t, { approval: () => ({ allow: true, reason: "Approved by test", decidedBy: AUTHOR }) });
  const exp = Date.now() + 60_000;
  const servers = { "composio-user": RELAYED["composio-user"] };
  // change_setting with an empty key.
  const tool = "change_setting";
  registerRemoteMcps({ jti: `mine-${tool}`, exp, servers, meta: { authorId: AUTHOR, slug: SLUG, channelId: CHANNEL, origin: "slack_foreground" } });
  registerRemoteMcps({ jti: `theirs-${tool}`, exp, servers, meta: { authorId: "U_SOMEONE_ELSE", slug: SLUG, channelId: CHANNEL, origin: "slack_foreground" } });
  const answer = await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: capability() }, (client) => client.callTool({ name: tool, arguments: { key: "personal.composioToken", value: "" } }));
  assert.match(answer.content[0].text, /Removed your/);
  assert.ok(!hasRemoteMcps(`mine-${tool}`), "the author's relayed token stops working now");
  assert.ok(hasRemoteMcps(`theirs-${tool}`), "nobody else's grant");
  clearRemoteMcps(`theirs-${tool}`);
  // The older name is refused over the socket too, and drops nothing.
  registerRemoteMcps({ jti: "mine-retired", exp, servers, meta: { authorId: AUTHOR, slug: SLUG, channelId: CHANNEL, origin: "slack_foreground" } });
  const older = await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: capability() }, (client) => client.callTool({ name: "clear_my_composio_token", arguments: {} }));
  assert.equal(older.isError, true);
  assert.match(older.content[0].text, /Call `change_setting` with key `personal\.composioToken`, an empty `value`\./);
  assert.ok(hasRemoteMcps("mine-retired"), "a refused call drops no grant");
  clearRemoteMcps("mine-retired");
});

test("Composio membership calls on the real socket require an exact agent approval even in Auto/Admin", async (t) => {
  const remote = fakeRemote();
  const cards = [];
  let allow = false;
  const socketPath = await serverOn(t, { approval: async (body) => { cards.push(body); return { allow }; } }, { connectRemote: remote.connectRemote });
  const jti = "relay-jti-membership-gate";
  const cap = capability({ remoteMcps: ["composio-user"], jti });
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));
  await saveChannelMeta(SLUG, { channelId: CHANNEL, platform: "slack", autoMode: true, adminMode: true });
  t.after(() => saveChannelMeta(SLUG, { channelId: CHANNEL, platform: "slack", allowBash: false, adminMode: false }));
  await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap, CG_MCP_SERVICE: "remote-mcp" }, async (client) => {
    const action = { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "SLACK_INVITE_USERS_TO_A_SLACK_CHANNEL", account: "requester", arguments: { channel: "C_DESTINATION", users: "U_BOT" } }] } };
    assert.equal((await client.callTool(action)).isError, true);
    assert.equal(remote.calls.length, 0, "denial never reaches Slack");
    allow = true;
    assert.equal((await client.callTool(action)).isError, undefined);
    assert.deepEqual(remote.calls, [action], "approved exact call forwards once");
    assert.equal(cards.length, 2, "no remembered grant from a previous request");
    for (const card of cards) {
      assert.equal(card.approvalType, "agent");
      assert.equal(card.authorId, AUTHOR);
      assert.equal(card.channelId, CHANNEL);
      assert.match(card.toolInput.details, /C_DESTINATION/);
      assert.match(card.toolInput.details, /U_BOT/);
    }
  }, ["composio-user"]);
});

// The connector card's wait must end with the call it serves, like request_approval's above: a
// stopped turn (the engine cancels the call) or an ended engine (the socket closes) closes the card
// in gateway/approvals.ts, instead of leaving it clickable with nothing waiting on it.
test("a Composio membership card's wait is aborted when the engine cancels the call or hangs up", async (t) => {
  const remote = fakeRemote();
  const waits = [];
  const socketPath = await serverOn(t, {
    approval: (_body, options = {}) => new Promise((resolve) => {
      const wait = { signal: options.signal || null, aborted: false };
      waits.push(wait);
      wait.signal?.addEventListener("abort", () => { wait.aborted = true; resolve({ allow: false, reason: "closed", closed: true }); }, { once: true });
    }),
  }, { connectRemote: remote.connectRemote });
  const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); };
  const jti = "relay-jti-membership-card-closes";
  const cap = capability({ remoteMcps: ["composio-user"], jti });
  registerRemoteMcps({ jti, exp: Date.now() + 60_000, servers: { "composio-user": RELAYED["composio-user"] } });
  t.after(() => clearRemoteMcps(jti));
  const action = { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "SLACK_INVITE_USERS_TO_A_SLACK_CHANNEL", account: "requester", arguments: { channel: "C_DESTINATION", users: "U_BOT" } }] } };
  await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap, CG_MCP_SERVICE: "remote-mcp" }, async (client) => {
    const cancel = new AbortController();
    const call = client.callTool(action, undefined, { signal: cancel.signal }).catch((error) => error);
    await until(() => waits.length === 1);
    assert.ok(waits[0].signal, "the approval handler receives the call's signal");
    cancel.abort("stopped");
    await call;
    await until(() => waits[0].aborted);
  }, ["composio-user"]);
  assert.equal(waits[0].aborted, true, "a cancelled call aborts the card's wait");
  let call;
  await withBridgeClient(socketPath, { CG_GATEWAY_CAPABILITY: cap, CG_MCP_SERVICE: "remote-mcp" }, async (client) => {
    call = client.callTool(action).catch((error) => error);
    await until(() => waits.length === 2);
  }, ["composio-user"]); // closes the client and kills the bridge: the socket closes
  await call;
  await until(() => waits[1].aborted);
  assert.equal(waits[1].aborted, true, "a closed connection aborts the card's wait");
  assert.equal(remote.calls.length, 0, "nothing reached the connector");
});
