// `send_to_my_conversation` posts a request into another thread in the person's name with no
// card: their message is the approval. So it is accepted only from a turn the person's own message
// started — the foreground turn of the chat system the run's conversation is on, or that same
// message run again after a restart (origin `recovery`) — and refused for every other origin:
// schedules (reminders and loop ticks fire as schedules), background agents, automatic
// continuations (a background job's or agent's report, another agent's answer, a server approval
// for a secret), delegated requests (no chains), memory review, diagnosis, agent mail, meeting
// transcripts, API runs, SSH sessions, another chat system's foreground origin, and a missing or
// unknown origin. The origin is the run capability's SIGNED claim, never a tool argument.
// `list_my_conversations`, `read_my_conversation` and `mark_my_conversation_done` are unchanged.
import assert from "node:assert/strict";
import http from "node:http";
import test, { beforeEach } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await load("../src/mcp/gateway-server.js");
const { RUN_ORIGINS } = await load("../src/engines/contract.js");
const { createDmConversations } = await import("../src/gateway/dm-conversations.ts");
const { CONVERSATIONS_IPC } = await import("../src/mcp/tools/my-conversations.ts");

const HOME = "900.000001";
const TARGET = "C_SALES:44.000001";
const SENTENCE = "Requests to your other conversations are sent only when you ask for them yourself in a message.";
const SLACK_DM = "D_MINE", TEAMS_DM = "teams:a:1mine-dm";
// What a person's own message is, per the run's conversation.
const ACCEPTED: Record<string, string[]> = { [SLACK_DM]: ["slack_foreground", "recovery"], [TEAMS_DM]: ["msteams_foreground", "recovery"] };

beforeEach(async () => {
  for (const table of ["channels", "channel_meta", "users"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Requester" });
});

/** The daemon handler over a recording service: every step a send takes is counted. */
async function fixture(home = SLACK_DM) {
  await upsertChannelEntry(home, { name: "Requester", type: "im", isDM: true });
  const mine = await getChannelEntry(home);
  await saveChannelMeta(mine.slug, { access: "approved", isDM: true, dmUserId: "U_MINE" });
  const steps: string[] = [];
  const step = (name: string, value: unknown = undefined) => { steps.push(name); return value; };
  const admitted = { actor: { userId: "U_MINE", client: {} }, entry: { slug: "c-sales" }, channelName: "#sales", isDM: false };
  const service: any = {
    allowed: async () => step("allowed", true),
    parseId: (id: string) => { const [channelId, threadKey] = id.split(":"); return channelId && threadKey ? { channelId, threadKey } : null; },
    admit: async () => step("admit", admitted),
    refuseSudo: async () => step("refuseSudo"),
    resolveChannel: async () => step("resolveChannel", { channelId: "C_SALES" }),
    link: async (_person: unknown, channelId: string, threadKey: string) => `https://chat.example/${channelId}/${threadKey}`,
    openThread: async () => step("openThread", "77.000001"),
    reserve: () => step("reserve", { accepted: true, acquired: Promise.resolve() }),
    run: async () => step("run", { result: { content: "done" }, failure: "" }),
    release: async () => step("release"),
    say: async () => step("say"),
    list: async () => step("list", { conversations: [{ id: TARGET, title: "Pipeline", channel: "#sales", status: "open", lastActivity: "" }] }),
    listChannel: async () => step("listChannel", { conversations: [] }),
    read: async () => step("read", { conversation: "#sales", messages: [{ from: "Requester", text: "Hi" }] }),
    markDone: async () => step("markDone", { done: true }),
  };
  const logs: any[] = [];
  const dm = createDmConversations({
    service, connection: () => ({ client: { live: true }, workspaceId: "T", botUserId: "U_BOT" }),
    hubs: { ensure: async () => step("hub", { channelId: "C_SALES", threadKey: "90.000001", link: "https://chat.example/C_SALES/90.000001" }) } as any,
    report: (async () => { step("report"); return true; }) as any,
    log: async (kind: string, data: Record<string, unknown>) => { logs.push({ kind, ...data }); }, newId: () => "id-1",
  });
  const body = (action: string, origin: unknown, more: Record<string, unknown> = {}) =>
    ({ action, channelId: home, slug: mine.slug, createdBy: "U_MINE", threadKey: HOME, principalTrusted: true, origin, ...more });
  return { dm, body, steps, logs, mine };
}

test("send is accepted from a person's own message, on the chat system of the run's conversation, and after a restart", async () => {
  for (const home of [SLACK_DM, TEAMS_DM]) {
    for (const origin of ACCEPTED[home]) {
      const { dm, body, steps } = await fixture(home);
      const out: any = await dm.handle(body("send", origin, { id: TARGET, request: "Post the pipeline." }));
      assert.equal(out.ok, true, `${home} ${origin}: ${out.error || ""}`);
      assert.ok(steps.includes("admit") && steps.includes("reserve") && steps.includes("run"), `${origin}: ${steps.join(",")}`);
    }
  }
});

test("send is refused for every other origin, before anything is read, admitted, posted, reserved or run", async () => {
  const words: Record<string, RegExp> = {
    schedule: /This turn was started by a schedule, so nothing was sent\./,
    background_agent: /This turn was started by a background agent, so nothing was sent\./,
    continuation: /This turn was started by an automatic continuation of earlier work, so nothing was sent\./,
    dm_request: /This turn was started by a request sent on your behalf from another conversation, so nothing was sent\./,
    voice_call: /This turn was started by a task from a voice call, so nothing was sent\./,
    api_foreground: /This turn was started by the run API, so nothing was sent\./,
  };
  for (const home of [SLACK_DM, TEAMS_DM]) {
    const refused = [...RUN_ORIGINS.filter((origin: string) => !ACCEPTED[home].includes(origin)), "", undefined, null, "toString", "approval", "loop_tick", 7];
    assert.ok(refused.includes("schedule") && refused.includes("background_agent") && refused.includes("memory_review") && refused.includes("api_foreground"));
    for (const origin of refused) {
      for (const where of [{ id: TARGET }, { channel: "#sales" }]) {
        const { dm, body, steps, logs } = await fixture(home);
        const out: any = await dm.handle(body("send", origin, { ...where, request: "Post the pipeline." }));
        assert.equal(out.ok, false, String(origin));
        assert.equal(out.status, 403);
        assert.ok(out.error.startsWith(SENTENCE), `${origin}: ${out.error}`);
        if (Object.hasOwn(words, String(origin))) assert.match(out.error, words[origin as string]);
        else if (!RUN_ORIGINS.includes(origin) || String(origin).endsWith("_foreground")) assert.match(out.error, /This turn was not started by your own message, so nothing was sent\./, String(origin));
        assert.doesNotMatch(out.error, /_foreground|background_agent|dm_request|voice_call|toString|undefined|null/, "no internal identifier");
        assert.deepEqual(steps, [], `${origin}: nothing was admitted, opened, posted, reserved or run`);
        assert.deepEqual(logs, [], `${origin}: no request was recorded`);
      }
    }
  }
});

test("list, read and done still work from a schedule and a background agent", async () => {
  for (const origin of ["schedule", "background_agent"]) {
    const { dm, body } = await fixture();
    assert.equal((await dm.handle(body("list", origin)) as any).ok, true, `${origin} list`);
    assert.equal((await dm.handle(body("read", origin, { id: TARGET })) as any).ok, true, `${origin} read`);
    assert.equal((await dm.handle(body("done", origin, { id: TARGET })) as any).ok, true, `${origin} done`);
  }
});

async function withClient(claims: Record<string, unknown>, handlers: Record<string, (body: any) => unknown>, run: (client: any, ctx: any) => Promise<void>) {
  const ctx = ctxFromClaims({ channelId: SLACK_DM, slug: (await getChannelEntry(SLACK_DM)).slug, authorId: "U_MINE", threadKey: HOME, principalTrusted: true, toolset: "full", ...claims },
    { daemon: createDirectDaemonIpc(handlers) });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: "send-origin", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try { await run(client, ctx); } finally { await client.close(); await server.close(); }
}
const text = (result: any) => result.content.map((entry: any) => entry.text || "").join("\n");

for (const engine of ["claude", "codex"]) {
  test(`${engine}: the tool carries the signed origin, a tool argument cannot change it, and a schedule is told in words`, async () => {
    const { dm } = await fixture();
    const bodies: any[] = [];
    const handlers = { [CONVERSATIONS_IPC]: (body: any) => { bodies.push(body); return dm.handle(body); } };
    await withClient({ engine, origin: "schedule" }, handlers, async (client, ctx) => {
      const sent = await client.callTool({ name: "send_to_my_conversation", arguments: { id: TARGET, request: "Post the pipeline.", origin: "slack_foreground" } });
      assert.equal(sent.isError, true);
      assert.equal(text(sent), `🚫 Request not sent: ${SENTENCE} This turn was started by a schedule, so nothing was sent.`);
      assert.equal(bodies.at(-1).origin, "schedule", "the signed origin, not the argument");
      // The daemon transport sets the signed origin again, whatever a body says.
      await ctx.daemon.call(CONVERSATIONS_IPC, { action: "send", id: TARGET, request: "x", origin: "slack_foreground", channelId: SLACK_DM, slug: ctx.slug, createdBy: "U_MINE", threadKey: HOME, principalTrusted: true });
      assert.equal(bodies.at(-1).origin, "schedule");
      const listed = await client.callTool({ name: "list_my_conversations", arguments: {} });
      assert.ok(!listed.isError, text(listed));
      const tool = (await client.listTools()).tools.find((entry: any) => entry.name === "send_to_my_conversation");
      assert.match(tool.description, /works only in a turn their own message started/);
    });
    await withClient({ engine, origin: "slack_foreground" }, handlers, async (client) => {
      const sent = await client.callTool({ name: "send_to_my_conversation", arguments: { id: TARGET, request: "Post the pipeline.", origin: "schedule" } });
      assert.ok(!sent.isError, text(sent));
      assert.match(text(sent), /Sent the request into the conversation in #sales/);
      assert.equal(bodies.at(-1).origin, "slack_foreground");
    });
  });
}

test("the host IPC route forwards the run's origin to the daemon handler, and nothing else a caller adds", async () => {
  const { createWebApp } = await load("../src/web/app.js");
  const { createHttpDaemonIpc } = await load("../src/mcp/gateway-server.js");
  const previous = process.env.CG_APPROVAL_SECRET;
  process.env.CG_APPROVAL_SECRET = "send-origin-ipc-test";
  const seen: any[] = [];
  const server = http.createServer(createWebApp({ slack: { snapshot: () => ({ connected: false }) }, dmConversations: async (body: any) => { seen.push(body); return { ok: true }; } }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const ipc = createHttpDaemonIpc({ secret: () => "send-origin-ipc-test", port: () => (server.address() as any).port });
    const out = await ipc.call(CONVERSATIONS_IPC, { action: "send", origin: "schedule", forged: true });
    assert.equal(out.ok, true);
    assert.equal(seen[0].origin, "schedule");
    assert.equal(Object.hasOwn(seen[0], "forged"), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.CG_APPROVAL_SECRET; else process.env.CG_APPROVAL_SECRET = previous;
  }
});
