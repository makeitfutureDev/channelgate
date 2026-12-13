// The chat conversation tool `my_conversations`, model side: what a turn sees and what crosses to
// the daemon. Each action carries the verified run identity and nothing the model supplies about
// who is asking. The person's own message is the approval: action `send` posts no card. The four
// older names (list_my_conversations, read_my_conversation, send_to_my_conversation,
// mark_my_conversation_done) are retired: a call by one runs nothing and names the action.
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
const TOOL = "my_conversations";
const RETIRED = { list_my_conversations: "list", read_my_conversation: "read", send_to_my_conversation: "send", mark_my_conversation_done: "done" } as const;
const call = (action: string, args: Record<string, unknown> = {}) => ({ name: TOOL, arguments: { action, ...args } });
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

const identity = { channelId: channel, createdBy: actor, threadKey: thread, principalTrusted: true, origin: "slack_foreground" };

for (const engine of ["claude", "codex"]) {
  test(`${engine}: list, read and mark-done carry the verified identity and render the daemon's answer`, async () => {
    const calls: any[] = [];
    await withClient(engine, async (client) => {
      const names = (await client.listTools()).tools.map((tool: any) => tool.name);
      assert.ok(names.includes(TOOL), `${TOOL} is offered`);
      for (const old of Object.keys(RETIRED)) assert.ok(!names.includes(old), `${old} is not listed`);

      const listed = bodyText(await client.callTool(call("list", { status: "waiting", channel: "#sales", query: "pipeline", limit: 3, createdBy: "U_FORGED", channelId: "C_FORGED", threadKey: "9.9", principalTrusted: false })));
      assert.match(listed, /1 of your conversation:/);
      assert.match(listed, /Pipeline review — #sales — waiting — last activity 2026-11-29 10:00 UTC — id `C_SALES:44\.000001`/);
      assert.match(listed, /^7 waiting in total\.\n1 of your conversation:/, "the total comes first, before the page");
      assert.match(listed, /Only the 1 most recent are listed; narrow with/);
      assert.deepEqual(calls[0], { status: "waiting", channel: "#sales", query: "pipeline", limit: 3, everything: false, action: "list", ...identity, slug });

      const everything = bodyText(await client.callTool(call("list", { channel: "#sales", everything: true })));
      assert.match(everything, /1 of the channel's conversation:/);
      assert.equal(calls.at(-1).everything, true);
      calls.pop();

      const read = bodyText(await client.callTool(call("read", { id: "C_SALES:44.000001", limit: 2 })));
      assert.match(read, /Latest 2 messages of the conversation in #sales \(oldest first\):\n\nRequester: What is the pipeline\?\n\nAgent: 42 open deals\./);
      assert.deepEqual(calls[1], { id: "C_SALES:44.000001", limit: 2, action: "read", ...identity, slug });

      const done = await client.callTool(call("done", { id: "C_SALES:44.000001" }));
      assert.match(bodyText(done), /Marked the conversation `C_SALES:44\.000001` Done/);
      assert.deepEqual(calls[2], { id: "C_SALES:44.000001", action: "done", ...identity, slug });
      assert.ok(!done.isError);
    }, { handlers: { [CONVERSATIONS_IPC]: (body) => {
      calls.push(body);
      if (body.action === "list") return { ok: true, total: 7, more: true, everything: body.everything === true, conversations: [{ id: "C_SALES:44.000001", title: "Pipeline review", channel: "#sales", status: "waiting", lastActivity: "2026-11-29 10:00" }] };
      if (body.action === "read") return { ok: true, conversation: "#sales", messages: [{ from: "Requester", text: "What is the pipeline?" }, { from: "Agent", text: "42 open deals." }] };
      return { ok: true, id: body.id, done: true };
    } } });
  });

  test(`${engine}: a request is sent at once, with no card — the person's message is the approval`, async () => {
    const calls: any[] = [], approvals: any[] = [];
    await withClient(engine, async (client) => {
      const result = bodyText(await client.callTool(call("send", { id: "C_SALES:44.000001", request: "Also include last quarter.", createdBy: "U_FORGED" })));
      assert.match(result, /Sent the request into the conversation in #sales \(id `C_SALES:44\.000001`, https:\/\/chat\.example\/C_SALES\/44\.000001\)/);
      assert.match(result, /collected in the channel's hub thread \(https:\/\/chat\.example\/C_SALES\/90\.000001\)/);
      assert.equal(approvals.length, 0, "no approval card is posted");
      assert.deepEqual(calls, [{ id: "C_SALES:44.000001", channel: undefined, request: "Also include last quarter.", action: "send", ...identity, slug }]);

      const opened = bodyText(await client.callTool(call("send", { channel: "#sales", request: "Start a forecast." })));
      assert.match(opened, /Started a new conversation in #sales/);
      assert.equal(calls[calls.length - 1].channel, "#sales");
      const tool = (await client.listTools()).tools.find((entry: any) => entry.name === TOOL)!;
      assert.match(tool.description, /their message is the approval/);
      assert.doesNotMatch(tool.description, /Replaces:/, "the description names no older tool");
      assert.match(tool.description, /in a thread of a channel \(that channel's conversations only\)/);
    }, { handlers: {
      approval: (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: "dm-card" }; },
      [CONVERSATIONS_IPC]: (body) => { calls.push(body); return { ok: true, status: "started", id: "C_SALES:44.000001", conversation: "#sales", opened: Boolean(body.channel),
        link: "https://chat.example/C_SALES/44.000001", hub: "https://chat.example/C_SALES/90.000001" }; },
    } });
  });
}

test("every refusal is an error result, and no card is ever posted", async () => {
  const approvals: any[] = [];
  const refusal = "These tools work in your own direct message with the agent, or in a thread of a channel (for that channel's conversations).";
  await withClient("claude", async (client) => {
    const sent = await client.callTool(call("send", { id: "C_SALES:44.000001", request: "Hello" }));
    assert.equal(sent.isError, true);
    assert.match(bodyText(sent), /🚫 Request not sent: These tools work in your own direct message/);
    assert.equal(approvals.length, 0);
    for (const [action, args] of [["list", {}], ["read", { id: "C_SALES:44.000001" }], ["done", { id: "C_SALES:44.000001" }]] as const) {
      const out = await client.callTool(call(action, args));
      assert.equal(out.isError, true, action);
      assert.match(bodyText(out), /🚫 These tools work in your own direct message/);
    }
  }, { handlers: { approval: (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: "x" }; }, [CONVERSATIONS_IPC]: () => ({ ok: false, status: 403, error: refusal }) } });

  // No daemon service at all: said in words.
  await withClient("claude", async (client) => {
    const out = await client.callTool(call("list"));
    assert.equal(out.isError, true);
    assert.match(bodyText(out), /conversation service is not available to this run/);
    assert.match(bodyText(await client.callTool(call("send", { id: "C_SALES:44.000001", request: "Hello" }))), /conversation service is not available to this run/);
  });
});

test("only the verified person reaches the daemon: API runs, unverified principals and agent messages are refused in the tool", async () => {
  const calls: any[] = [];
  const handlers: Handlers = { approval: () => ({ allow: true }), [CONVERSATIONS_IPC]: (body) => { calls.push(body); return { ok: true, conversations: [] }; } };
  for (const claims of [{ authorId: "api" }]) {
    await withClient("claude", async (client) => {
      const out = await client.callTool(call("list"));
      assert.equal(out.isError, true);
      assert.match(bodyText(out), /only by the authenticated person chatting here/);
      const sent = await client.callTool(call("send", { id: "C_SALES:44.000001", request: "Hello" }));
      assert.match(bodyText(sent), /only by the authenticated person/);
    }, { claims, handlers });
  }
  assert.equal(calls.length, 0);
  // Reduced toolsets never see the tools at all, and neither does a run the gateway did not vouch
  // for (a named person with `principalTrusted: false`), whose surface is the agent message's.
  for (const claims of [{ toolset: "memory-review" }, { authorId: "agent:sales", principalTrusted: false, origin: "agent_message", toolset: AGENT_MESSAGE_TOOLSET }, { principalTrusted: false }]) {
    await withClient("claude", async (client) => {
      const names = (await client.listTools()).tools.map((tool: any) => tool.name);
      assert.ok(!names.includes(TOOL), `${TOOL} withheld from ${JSON.stringify(claims)}`);
    }, { claims, handlers });
  }
  assert.equal(calls.length, 0);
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

test("each older name is refused, names my_conversations and its action, and reaches neither the daemon nor a card", async () => {
  const calls: any[] = [], approvals: any[] = [];
  const handlers: Handlers = { approval: (body) => { approvals.push(body); return { allow: true }; }, [CONVERSATIONS_IPC]: (body) => { calls.push(body); return { ok: true, conversations: [], id: "x" }; } };
  for (const engine of ["claude", "codex"]) {
    await withClient(engine, async (client) => {
      for (const [old, action] of Object.entries(RETIRED)) {
        const out = await client.callTool({ name: old, arguments: { id: "C_SALES:44.000001", request: "Hello", channel: "#sales" } });
        assert.equal(out.isError, true, old);
        const said = bodyText(out);
        assert.match(said, new RegExp(`\\\`${old}\\\` is not a gateway tool any more \\(renamed in 0\\.7\\.3\\); nothing was run\\.`), old);
        assert.ok(said.includes(`Call \`my_conversations\` with action \`${action}\`.`), `${old}: ${said}`);
        assert.doesNotMatch(said, /Hello|#sales|C_SALES/, `${old}: the answer never repeats an argument`);
      }
    }, { handlers });
  }
  assert.deepEqual(calls, [], "nothing reached the daemon");
  assert.deepEqual(approvals, [], "no card was posted");
});

test("an action's arguments are checked before the daemon is asked", async () => {
  const calls: any[] = [];
  await withClient("codex", async (client) => {
    const missing = await client.callTool(call("read", {}));
    assert.equal(missing.isError, true);
    assert.match(bodyText(missing), /`my_conversations` with action `read`: `id`/);
    const foreign = await client.callTool(call("done", { id: "C_SALES:44.000001", request: "Hello" }));
    assert.equal(foreign.isError, true);
    assert.match(bodyText(foreign), /`request` is not an argument of this action/);
    const tooMany = await client.callTool(call("list", { limit: 30 }));
    assert.equal(tooMany.isError, true, "list keeps its own bound of 20 rows");
  }, { handlers: { [CONVERSATIONS_IPC]: (body) => { calls.push(body); return { ok: true }; } } });
  assert.deepEqual(calls, []);
});
