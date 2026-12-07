// `my_conversations` action `send` posts a request into another thread in the person's name with
// no card: their message is the approval. So it is accepted only from a turn the person's own
// message started — a chat system's foreground turn, that same message run again after a restart
// (origin `recovery`; the automatic resume after a process death keeps the turn's own origin),
// what the developer types in their own SSH session (`ssh_session`, owner decision 2026-12-07),
// and the continuation of such a turn after a server approval for a secret
// (`approved_continuation`, chosen only when the daemon recorded a person-message origin for the
// paused turn) — and refused for every other origin: schedules (loop ticks fire as schedules),
// background agents, other automatic continuations (a background job's or agent's report, the
// continuation of an automated turn or of an approval saved before the origin was recorded),
// delegated requests (no chains), memory review, diagnosis, agent mail, meeting transcripts, API
// runs, and a missing or unknown origin. The origin is the run capability's SIGNED claim, never a
// tool argument. `list`, `read` and `done` are unchanged; a `/sudo` thread is refused whoever asks.
import assert from "node:assert/strict";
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
const { PERSON_MESSAGE_ORIGINS, originFacts } = await import("../src/gateway/origins.ts");
const { SSH_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { runQueue } = await import("../src/gateway/thread-turn-owner.ts");
const liveness = await load("../src/gateway/egress/liveness.js");
const approvals = await load("../src/gateway/secret-host-approvals.js");
const { createSecretHostContinuation, continuationOrigin } = await load("../src/gateway/secret-host-continuation.js");
const scoped = await load("../src/config/scoped-env.js");

const HOME = "900.000001";
const TARGET = "C_SALES:44.000001";
const SENTENCE = "Requests to your other conversations are sent only when you ask for them yourself in a message.";
const ACCEPTED = ["slack_foreground", "googlechat_foreground", "msteams_foreground", "ssh_session", "approved_continuation", "recovery"];

beforeEach(async () => {
  for (const table of ["channels", "channel_meta", "users"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Requester" });
});

/** The daemon handler over a recording service: every step a send takes is counted. */
async function fixture() {
  await upsertChannelEntry("D_MINE", { name: "Requester", type: "im", isDM: true });
  const mine = await getChannelEntry("D_MINE");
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
    ({ action, channelId: "D_MINE", slug: mine.slug, createdBy: "U_MINE", threadKey: HOME, principalTrusted: true, origin, ...more });
  return { dm, body, steps, logs, mine };
}

test("the person-message origins: each chat system's foreground turn, the re-run after a restart, an SSH session, an approved continuation", () => {
  assert.deepEqual([...PERSON_MESSAGE_ORIGINS].sort(), [...ACCEPTED].sort());
  for (const origin of RUN_ORIGINS) {
    const facts = originFacts(origin)!;
    assert.ok(facts.startedBy && !facts.startedBy.includes("_"), `${origin} is described in words, with no internal id`);
    if (facts.foregroundOf) assert.equal(facts.personMessage, true, `${origin} is a person's own message`);
  }
});

test("send is accepted from a person's own message on every chat system and after a restart", async () => {
  for (const origin of ACCEPTED) {
    const { dm, body, steps } = await fixture();
    const out: any = await dm.handle(body("send", origin, { id: TARGET, request: "Post the pipeline." }));
    assert.equal(out.ok, true, `${origin}: ${out.error || ""}`);
    assert.ok(steps.includes("admit") && steps.includes("reserve") && steps.includes("run"), `${origin}: ${steps.join(",")}`);
  }
});

test("send is refused for every other origin, before anything is read, admitted, posted, reserved or run", async () => {
  const words: Record<string, RegExp> = {
    schedule: /This turn was started by a schedule, so nothing was sent\./,
    background_agent: /This turn was started by a background agent, so nothing was sent\./,
    continuation: /This turn was started by an automatic continuation of earlier work, so nothing was sent\./,
    dm_request: /This turn was started by a request sent on your behalf from another conversation, so nothing was sent\./,
    voice_call: /This turn was started by a task from a voice call, so nothing was sent\./,
  };
  const refused = [...RUN_ORIGINS.filter((origin: string) => !ACCEPTED.includes(origin)), "", undefined, null, "toString", "approval", "loop_tick"];
  assert.ok(refused.includes("schedule") && refused.includes("background_agent") && refused.includes("memory_review") && refused.includes("api_foreground"));
  for (const origin of refused) {
    for (const where of [{ id: TARGET }, { channel: "#sales" }]) {
      const { dm, body, steps, logs } = await fixture();
      const out: any = await dm.handle(body("send", origin, { ...where, request: "Post the pipeline." }));
      assert.equal(out.ok, false, String(origin));
      assert.equal(out.status, 403);
      assert.ok(out.error.startsWith(SENTENCE), `${origin}: ${out.error}`);
      if (Object.hasOwn(words, String(origin))) assert.match(out.error, words[origin as string]);
      if (!originFacts(origin)) assert.match(out.error, /This turn was not started by your own message, so nothing was sent\./);
      assert.doesNotMatch(out.error, /_foreground|background_agent|dm_request|voice_call/, "no internal identifier");
      assert.deepEqual(steps, [], `${origin}: nothing was admitted, opened, posted, reserved or run`);
      assert.deepEqual(logs, [], `${origin}: no request was recorded`);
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
  const ctx = ctxFromClaims({ channelId: "D_MINE", slug: (await getChannelEntry("D_MINE")).slug, authorId: "U_MINE", threadKey: HOME, principalTrusted: true, toolset: "full", ...claims },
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
      const sent = await client.callTool({ name: "my_conversations", arguments: { action: "send", id: TARGET, request: "Post the pipeline.", origin: "slack_foreground" } });
      assert.equal(sent.isError, true);
      assert.equal(text(sent), `🚫 Request not sent: ${SENTENCE} This turn was started by a schedule, so nothing was sent.`);
      assert.equal(bodies.at(-1).origin, "schedule", "the signed origin, not the argument");
      // The daemon transport sets the signed origin again, whatever a body says.
      await ctx.daemon.call(CONVERSATIONS_IPC, { action: "send", id: TARGET, request: "x", origin: "slack_foreground", channelId: "D_MINE", slug: ctx.slug, createdBy: "U_MINE", threadKey: HOME, principalTrusted: true });
      assert.equal(bodies.at(-1).origin, "schedule");
      const listed = await client.callTool({ name: "my_conversations", arguments: { action: "list" } });
      assert.ok(!listed.isError, text(listed));
      const tool = (await client.listTools()).tools.find((entry: any) => entry.name === "my_conversations");
      assert.match(tool.description, /works only in a turn their own message started/);
    });
    await withClient({ engine, origin: "slack_foreground" }, handlers, async (client) => {
      const sent = await client.callTool({ name: "my_conversations", arguments: { action: "send", id: TARGET, request: "Post the pipeline.", origin: "schedule" } });
      assert.ok(!sent.isError, text(sent));
      assert.match(text(sent), /Sent the request into the conversation in #sales/);
      assert.equal(bodies.at(-1).origin, "slack_foreground");
    });
  });
}

test("an approved continuation is a continuation in every fact but the person's message", () => {
  const plain = originFacts("continuation")!, approved = originFacts("approved_continuation")!;
  assert.deepEqual({ ...approved, personMessage: false, startedBy: "" }, { ...plain, personMessage: false, startedBy: "" });
  assert.equal(plain.personMessage, false);
  assert.equal(approved.personMessage, true);
  assert.equal(approved.startedBy, "your own message, continued after an approval");
  // An SSH session changes only the one fact too: still not interactive, escalatable or delegated.
  const ssh = originFacts("ssh_session")!;
  assert.deepEqual([ssh.personMessage, ssh.interactive, ssh.escalatable, ssh.delegated, ssh.principalKind], [true, false, false, false, "user"]);
});

test("an SSH session in the person's own direct message sends; the outcome goes to the channel's hub, not to the session", async () => {
  const { dm, body, steps, logs } = await fixture();
  const out: any = await dm.handle(body("send", "ssh_session", { threadKey: "ssh:U_MINE", id: TARGET, request: "Post the pipeline." }));
  assert.equal(out.ok, true, out.error);
  assert.equal(out.reportedHere, false, "nothing is reported into the session's placeholder thread");
  assert.equal(out.hub, "https://chat.example/C_SALES/90.000001");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(steps.filter((name) => name === "report"), ["report"], "one report: the hub's, none for the session");
  assert.ok(steps.includes("refuseSudo") && steps.includes("run"));
  assert.equal(logs.find((row) => row.kind === "dm_request")?.from, "dm");
  // A foreground turn is told in its own thread as before: two reports (the chat and the hub).
  const again = await fixture();
  assert.equal((await again.dm.handle(again.body("send", "slack_foreground", { id: TARGET, request: "Post the pipeline." })) as any).reportedHere, undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(again.steps.filter((name) => name === "report"), ["report", "report"]);
});

test("an SSH session in a channel container lists, reads and marks Done, but sends nothing", async () => {
  const { dm, steps } = await fixture();
  await upsertChannelEntry("C_TEAM", { name: "team", type: "channel" });
  const team = await getChannelEntry("C_TEAM");
  await saveChannelMeta(team.slug, { access: "approved" });
  const body = (action: string, more: Record<string, unknown> = {}) =>
    ({ action, channelId: "C_TEAM", slug: team.slug, createdBy: "U_MINE", threadKey: "ssh:U_MINE", principalTrusted: true, origin: "ssh_session", ...more });
  for (const where of [{ id: "C_TEAM:5.000001" }, { channel: "#team" }]) {
    const out: any = await dm.handle(body("send", { ...where, request: "Post the pipeline." }));
    assert.equal(out.ok, false);
    assert.equal(out.status, 403);
    assert.match(out.error, /^From an SSH session, requests are sent only in the session of your own direct message's conversation/);
  }
  assert.deepEqual(steps.filter((name) => name !== "allowed"), [], "nothing was admitted, posted, reserved or run");
  assert.equal((await dm.handle(body("list")) as any).ok, true);
  assert.equal((await dm.handle(body("read", { id: "C_TEAM:5.000001" })) as any).ok, true);
  assert.equal((await dm.handle(body("done", { id: "C_TEAM:5.000001" })) as any).ok, true);
});

test("a /sudo thread is refused for an SSH session and an approved continuation as for anyone", async () => {
  for (const origin of ["ssh_session", "approved_continuation"]) {
    const { body } = await fixture();
    const steps: string[] = [];
    // The conversation service refuses a /sudo thread (delegated-sudo.ts) before anything is posted.
    const sudo = createDmConversations({
      service: await sudoService(steps) as any,
      connection: () => ({ client: { live: true }, workspaceId: "T", botUserId: "U_BOT" }),
      hubs: { ensure: async () => { steps.push("hub"); return { channelId: "C_SALES", threadKey: "90.000001", link: "" }; } } as any,
      report: (async () => true) as any, log: async () => {}, newId: () => "id-2",
    });
    const out: any = await sudo.handle(body("send", origin, { id: TARGET, request: "Restart it." }));
    assert.equal(out.ok, false, origin);
    assert.equal(out.status, 403);
    assert.match(out.error, /sudo/);
    assert.deepEqual(steps, ["admit", "refuseSudo"], origin);
  }
});

async function sudoService(steps: string[]) {
  const admitted = { actor: { userId: "U_MINE", client: {} }, entry: { slug: "c-sales" }, channelName: "#sales", isDM: false };
  return {
    allowed: async () => true,
    parseId: (id: string) => { const [channelId, threadKey] = id.split(":"); return channelId && threadKey ? { channelId, threadKey } : null; },
    admit: async () => { steps.push("admit"); return admitted; },
    refuseSudo: async () => { steps.push("refuseSudo"); throw Object.assign(new Error("That thread is a /sudo thread: requests from another conversation are not run there."), { status: 403 }); },
    link: async () => "",
    reserve: () => { steps.push("reserve"); return { accepted: true, acquired: Promise.resolve() }; },
    run: async () => { steps.push("run"); return { result: null, failure: "" }; },
    release: async () => {}, say: async () => {},
  };
}

test(`an SSH session is offered my_conversations and sends with its signed origin`, async () => {
  const { dm } = await fixture();
  const bodies: any[] = [];
  const handlers = { [CONVERSATIONS_IPC]: (body: any) => { bodies.push(body); return dm.handle(body); } };
  await withClient({ toolset: SSH_TOOLSET, origin: "ssh_session", threadKey: "ssh:U_MINE" }, handlers, async (client) => {
    assert.ok((await client.listTools()).tools.some((entry: any) => entry.name === "my_conversations"));
    const sent = await client.callTool({ name: "my_conversations", arguments: { action: "send", id: TARGET, request: "Post the pipeline.", origin: "schedule" } });
    assert.ok(!sent.isError, text(sent));
    assert.match(text(sent), /the outcome is collected in the channel's hub thread \(https:\/\/chat\.example\/C_SALES\/90\.000001\)\. Read it there, or with action `read`\./);
    assert.equal(bodies.at(-1).origin, "ssh_session");
  });
});

// ── The continuation after a server approval for a secret ──────────────────────────────────

const SECRET = "SEND_ORIGIN_TOKEN";
const REFUSAL = { secretName: SECRET, reason: "approval-required", denied: true, scope: "organization", owner: null, host: "api.send-origin.example" };

/** Ask for a card while `holder` (if any) holds the turn's thread in the run queue; → the saved action. */
async function cardFor(holder: Record<string, unknown> | null, refusal: Record<string, unknown> = REFUSAL) {
  approvals.__resetSecretHostApprovals();
  scoped.patchOrgEnv({ set: { name: SECRET, value: "org-send-origin-value-12345" } });
  const cards: any[] = [];
  approvals.setSecretHostApprovalRequester(async (req: any) => { cards.push(req); return { allow: false, pending: true }; });
  const thread = "1795000000.000100", slug = "send-origin";
  const release = liveness.markLive({ channelId: "C_SO", ownerId: "U_MINE", kind: "turn", id: thread });
  const handle = holder ? { aborted: false, controller: new AbortController(), channelId: "C_SO", threadKey: thread, ...holder } : null;
  if (handle) await runQueue.acquire(`${slug}::${thread}`, handle);
  try {
    await approvals.requestSecretHostApprovals([refusal], { channelId: "C_SO", slug, hostname: "api.send-origin.example" });
  } finally {
    if (handle) runQueue.release(`${slug}::${thread}`, handle);
    release();
    approvals.__resetSecretHostApprovals();
    scoped.patchOrgEnv({ remove: SECRET });
  }
  assert.equal(cards.length, 1, "one card");
  return cards[0].durableAction;
}

test("the card records the paused turn's origin from the daemon's own run queue, never from the request", async () => {
  for (const origin of ["slack_foreground", "recovery", "approved_continuation"]) {
    const action = await cardFor({ authorId: "U_MINE", origin });
    assert.equal(action.origin, origin);
    assert.equal(continuationOrigin(action), "approved_continuation", origin);
  }
  for (const origin of ["schedule", "background_agent", "dm_request", "voice_call", "agent_message", "continuation", "api_foreground", "loop_tick", ""]) {
    const action = await cardFor({ authorId: "U_MINE", origin });
    assert.equal(action.origin, origin === "loop_tick" ? "" : origin, `${origin}: only a declared origin is kept`);
    assert.equal(continuationOrigin(action), "continuation", origin);
  }
  // No holder (a schedule or background agent runs on its own synthetic key), or another
  // person's turn holding the thread: nothing recorded, a plain continuation.
  assert.equal((await cardFor(null)).origin, "");
  assert.equal((await cardFor({ authorId: "U_OTHER", origin: "slack_foreground" })).origin, "");
  // What the refused request carries changes nothing.
  const forged = await cardFor({ authorId: "U_MINE", origin: "schedule" }, { ...REFUSAL, origin: "slack_foreground", personMessage: true });
  assert.equal(forged.origin, "schedule");
  assert.equal(continuationOrigin(forged), "continuation");
});

test("the continuation runs as approved_continuation only for a recorded person-message origin", async () => {
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Requester" });
  for (const [recorded, expected] of [["slack_foreground", "approved_continuation"], ["msteams_foreground", "approved_continuation"], ["recovery", "approved_continuation"],
    ["schedule", "continuation"], ["background_agent", "continuation"], ["dm_request", "continuation"], ["voice_call", "continuation"], ["continuation", "continuation"],
    [undefined, "continuation"], ["", "continuation"], ["toString", "continuation"]] as const) {
    const channelId = `C_SOC_${expected}_${String(recorded)}`.replace(/[^A-Za-z0-9_]/g, "_");
    const entry = await upsertChannelEntry(channelId, { name: channelId.toLowerCase(), type: "channel", platform: "slack" });
    await saveChannelMeta(entry.slug, { access: "open" });
    // An approval saved before the origin was recorded has no `origin` key at all.
    const action: Record<string, unknown> = { kind: "secret_host", channelId, slug: entry.slug, authorId: "U_MINE", threadKey: "7100.1", secretName: SECRET, host: "api.send-origin.example" };
    if (recorded !== undefined) action.origin = recorded;
    const calls: any[] = [];
    const inbox = createSecretHostContinuation({ target: () => ({}), runner: async (args: any) => { calls.push(args); return { engine: "claude", content: "ok" }; }, deliver: async () => {}, bank: async () => {} });
    inbox.start();
    try {
      assert.equal(inbox.enqueue({ id: `soc-${channelId}`, action }), true);
      for (let i = 0; i < 200 && !calls.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(calls[0]?.origin, expected, `recorded ${String(recorded)}`);
    } finally { inbox.stop(); }
  }
});
