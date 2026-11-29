// The direct message's conversation tools, model side: what a turn sees and what crosses to the
// daemon. The tools carry the verified run identity and nothing the model supplies about who is
// asking; the request tool is saved behind the person's own confirmation card.
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc, createHttpDaemonIpc, DAEMON_IPC_KINDS, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { createWebApp } = await load("../src/web/app.js");
const { CONVERSATIONS_IPC } = await import("../src/mcp/tools/my-conversations.ts");

const actor = "U_DM_TOOLS", channel = "D_DM_TOOLS", thread = "1700000000.000700";
const TOOLS = ["list_my_conversations", "read_my_conversation", "send_to_my_conversation", "mark_my_conversation_done"];
let slug = "";
const bodyText = (result: any) => result.content.map((entry: any) => entry.text || "").join("\n");
type Handlers = Record<string, (body: any) => unknown>;

test.before(async () => {
  await setUser(actor, { approved: true, isAdmin: false, name: "Requester" });
  const entry = await upsertChannelEntry(channel, { name: "Requester", type: "im", isDM: true });
  slug = entry.slug;
  await saveChannelMeta(slug, { channelId: channel, type: "im", isDM: true, dmUserId: actor });
});

async function withClient(engine: string, run: (client: any, server: any) => Promise<void>, { claims = {}, handlers = {} as Handlers } = {}) {
  const ctx = ctxFromClaims({ channelId: channel, slug, authorId: actor, threadKey: thread, engine, origin: "slack_foreground", principalTrusted: true, toolset: "full", ...claims },
    { daemon: createDirectDaemonIpc(handlers) });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: `dm-tools-${engine}`, version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try { await run(client, server); }
  finally { await client.close(); await server.close(); }
}

const identity = { channelId: channel, createdBy: actor, threadKey: thread, principalTrusted: true };

for (const engine of ["claude", "codex"]) {
  test(`${engine}: list, read and mark-done carry the verified identity and render the daemon's answer`, async () => {
    const calls: any[] = [];
    await withClient(engine, async (client) => {
      const names = (await client.listTools()).tools.map((tool: any) => tool.name);
      for (const tool of TOOLS) assert.ok(names.includes(tool), `${tool} is offered`);

      const listed = bodyText(await client.callTool({ name: "list_my_conversations", arguments: { status: "waiting", channel: "#sales", query: "pipeline", limit: 3, createdBy: "U_FORGED", channelId: "C_FORGED", threadKey: "9.9", principalTrusted: false } }));
      assert.match(listed, /1 of your conversation:/);
      assert.match(listed, /Pipeline review — #sales — waiting — last activity 2026-11-29 10:00 UTC — id `C_SALES:44\.000001`/);
      assert.match(listed, /7 match in total/);
      assert.deepEqual(calls[0], { status: "waiting", channel: "#sales", query: "pipeline", limit: 3, action: "list", ...identity, slug });

      const read = bodyText(await client.callTool({ name: "read_my_conversation", arguments: { id: "C_SALES:44.000001", limit: 2 } }));
      assert.match(read, /Latest 2 messages of the conversation in #sales \(oldest first\):\n\nRequester: What is the pipeline\?\n\nAgent: 42 open deals\./);
      assert.deepEqual(calls[1], { id: "C_SALES:44.000001", limit: 2, action: "read", ...identity, slug });

      const done = await client.callTool({ name: "mark_my_conversation_done", arguments: { id: "C_SALES:44.000001" } });
      assert.match(bodyText(done), /Marked the conversation `C_SALES:44\.000001` Done/);
      assert.deepEqual(calls[2], { id: "C_SALES:44.000001", action: "done", ...identity, slug });
      assert.ok(!done.isError);
    }, { handlers: { [CONVERSATIONS_IPC]: (body) => {
      calls.push(body);
      if (body.action === "list") return { ok: true, total: 7, more: true, conversations: [{ id: "C_SALES:44.000001", title: "Pipeline review", channel: "#sales", status: "waiting", lastActivity: "2026-11-29 10:00" }] };
      if (body.action === "read") return { ok: true, conversation: "#sales", messages: [{ from: "Requester", text: "What is the pipeline?" }, { from: "Agent", text: "42 open deals." }] };
      return { ok: true, id: body.id, done: true };
    } } });
  });

  test(`${engine}: a request is checked first, saved behind the person's card, and sent only on their click`, async () => {
    const calls: any[] = [], approvals: any[] = [];
    await withClient(engine, async (client, server) => {
      const result = bodyText(await client.callTool({ name: "send_to_my_conversation", arguments: { id: "C_SALES:44.000001", request: "Also include last quarter.", createdBy: "U_FORGED" } }));
      assert.match(result, /awaiting approval \(request dm-card\)/);
      assert.deepEqual(calls.map((call) => call.action), ["check"], "the daemon is asked whether it would accept the request; nothing is sent");
      assert.deepEqual(calls[0], { id: "C_SALES:44.000001", channel: undefined, request: "Also include last quarter.", action: "check", ...identity, slug });
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].toolName, "send_to_my_conversation");
      assert.equal(approvals[0].approvalType, "agent", "never auto-approved, in Auto mode too");
      assert.equal(approvals[0].requiredTier, "owner", "only the requester confirms");
      assert.equal(approvals[0].durableAction.kind, "control_plane");
      assert.equal(approvals[0].durableAction.authorId, actor);
      assert.deepEqual(approvals[0].durableAction.args, { id: "C_SALES:44.000001", request: "Also include last quarter." });
      assert.match(approvals[0].toolInput.details, /Send this request into your conversation C_SALES:44\.000001, under your name:\nAlso include last quarter\./);
      assert.match(approvals[0].toolInput.details, /outcome is posted back into this direct message/);

      const applied = await server.invokeApproved("send_to_my_conversation", approvals[0].durableAction.args);
      assert.equal(applied.ok, true);
      assert.match(applied.text, /Sent the request into the conversation in #sales \(id `C_SALES:44\.000001`\)/);
      assert.equal(calls.at(-1).action, "send");
      assert.equal(calls.at(-1).createdBy, actor);
      assert.equal(calls.at(-1).request, "Also include last quarter.");

      const opened = bodyText(await client.callTool({ name: "send_to_my_conversation", arguments: { channel: "#sales", request: "Start a forecast." } }));
      assert.match(opened, /awaiting approval/);
      assert.match(approvals[1].toolInput.details, /Start a new conversation in #sales with this request, under your name:\nStart a forecast\./);
    }, { handlers: {
      approval: (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: "dm-card" }; },
      [CONVERSATIONS_IPC]: (body) => { calls.push(body); return body.action === "check" ? { ok: true } : { ok: true, status: "started", id: "C_SALES:44.000001", conversation: "#sales", opened: false }; },
    } });
  });
}

test("a request the daemon would refuse posts no card, and every refusal is an error result", async () => {
  const approvals: any[] = [];
  const refusal = "These tools work only in your own direct message with the agent.";
  await withClient("claude", async (client, server) => {
    const sent = await client.callTool({ name: "send_to_my_conversation", arguments: { id: "C_SALES:44.000001", request: "Hello" } });
    assert.equal(sent.isError, true);
    assert.match(bodyText(sent), /Couldn't request `send_to_my_conversation`: These tools work only in your own direct message/);
    assert.match(bodyText(sent), /No approval card was posted/);
    assert.equal(approvals.length, 0);
    for (const [name, args] of [["list_my_conversations", {}], ["read_my_conversation", { id: "C_SALES:44.000001" }], ["mark_my_conversation_done", { id: "C_SALES:44.000001" }]] as const) {
      const out = await client.callTool({ name, arguments: args });
      assert.equal(out.isError, true, name);
      assert.match(bodyText(out), /🚫 These tools work only in your own direct message/);
    }
    // A saved call whose answer changed by the time of the click reports the refusal, never "sent".
    const late = await server.invokeApproved("send_to_my_conversation", { id: "C_SALES:44.000001", request: "Hello" });
    assert.equal(late.ok, false);
    assert.match(late.text, /Request not sent: These tools work only in your own direct message/);
  }, { handlers: { approval: (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: "x" }; }, [CONVERSATIONS_IPC]: () => ({ ok: false, status: 403, error: refusal }) } });

  // No daemon service at all: said in words, with no card.
  await withClient("claude", async (client) => {
    const out = await client.callTool({ name: "list_my_conversations", arguments: {} });
    assert.equal(out.isError, true);
    assert.match(bodyText(out), /conversation service is not available to this run/);
    assert.match(bodyText(await client.callTool({ name: "send_to_my_conversation", arguments: { id: "C_SALES:44.000001", request: "Hello" } })), /No approval card was posted/);
  });
});

test("only the verified person reaches the daemon: API runs, unverified principals and agent messages are refused in the tool", async () => {
  const calls: any[] = [];
  const handlers: Handlers = { approval: () => ({ allow: true }), [CONVERSATIONS_IPC]: (body) => { calls.push(body); return { ok: true, conversations: [] }; } };
  for (const claims of [{ principalTrusted: false }, { authorId: "api" }]) {
    await withClient("claude", async (client, server) => {
      const out = await client.callTool({ name: "list_my_conversations", arguments: {} });
      assert.equal(out.isError, true);
      assert.match(bodyText(out), /only by the authenticated person this direct message belongs to/);
      const late = await server.invokeApproved("send_to_my_conversation", { id: "C_SALES:44.000001", request: "Hello" });
      assert.match(late.text, /only by the authenticated person/);
    }, { claims, handlers });
  }
  assert.equal(calls.length, 0);
  // Reduced toolsets never see the tools at all.
  for (const claims of [{ toolset: "memory-review" }, { authorId: "agent:sales", principalTrusted: false, origin: "agent_message", toolset: AGENT_MESSAGE_TOOLSET }]) {
    await withClient("claude", async (client) => {
      const names = (await client.listTools()).tools.map((tool: any) => tool.name);
      for (const tool of TOOLS) assert.ok(!names.includes(tool), `${tool} withheld from ${claims.toolset}`);
    }, { claims, handlers });
  }
});

test("the host transport reaches the same handler behind the internal secret, with only the named fields", async () => {
  assert.ok(DAEMON_IPC_KINDS.includes(CONVERSATIONS_IPC));
  const previous = process.env.CG_APPROVAL_SECRET;
  process.env.CG_APPROVAL_SECRET = "dm-conversations-ipc-test";
  const calls: any[] = [];
  const server = http.createServer(createWebApp({ slack: { snapshot: () => ({ connected: false }) }, dmConversations: async (body: any) => { calls.push(body); return { ok: true, conversations: [] }; } }));
  const bare = http.createServer(createWebApp({ slack: { snapshot: () => ({ connected: false }) } }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => bare.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port, barePort = (bare.address() as any).port;
  try {
    const forbidden = await fetch(`http://127.0.0.1:${port}/internal/conversations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(forbidden.status, 403);
    const ipc = createHttpDaemonIpc({ secret: () => "dm-conversations-ipc-test", port: () => port });
    const listed = await ipc.call(CONVERSATIONS_IPC, { action: "list", ...identity, slug, status: "open", forged: true, isAdmin: true });
    assert.equal(listed.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { action: "list", ...identity, slug, status: "open" });
    const unwired = await createHttpDaemonIpc({ secret: () => "dm-conversations-ipc-test", port: () => barePort }).call(CONVERSATIONS_IPC, { action: "list" });
    assert.equal(unwired.ok, false);
    assert.match(unwired.error, /cannot be reached right now/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => bare.close(resolve));
    if (previous === undefined) delete process.env.CG_APPROVAL_SECRET; else process.env.CG_APPROVAL_SECRET = previous;
  }
});
