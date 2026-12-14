// CONV-SERVICE-ACTIVITY-01 (2026-12-14): a person with 1,028 open threads of their own saw exactly
// 1,000 on the Activity page; the page, their direct message's `my_conversations` list and a voice
// call all said "1,000 total", and the 28 oldest were reachable nowhere. Every read of a person's
// thread index listed at most 1,000 and stopped counting there, and searched only what it kept.
//
// A read may still list a bounded number; it never calls that number the total, says when it was
// cut, and its search (and an exact lookup) reads every thread. Checked here for the gateway's own
// index (Google Chat's surface and the Activity page's read of it), the conversation service over
// the default chat system's real read, and the `my_conversations` tool's words. The default chat
// system's read and the Activity page's routes are in home-threads.test.js and activity.test.js;
// the voice's words in voice-calls.test.js.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string): Promise<Record<string, any>> => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { activityThreadSnapshot } = await load("../src/slack/home-threads.js");
const { platformActivitySnapshot } = await load("../src/web/activity-platforms.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await load("../src/mcp/gateway-server.js");
const { storedConversationInfo, storedPublicListing } = await import("./fixtures/slack-stored-privacy.ts");
const { conversationSurface } = await import("../src/platforms/conversation-surface.ts");
const { createConversationService } = await import("../src/gateway/conversations.ts");
const { CONVERSATIONS_IPC } = await import("../src/mcp/tools/my-conversations.ts");
const { cutSentence, THREAD_INDEX_BOUND, threadIndexBound } = await import("../src/gateway/conversation-counts.ts");

const MANY = 1028;
const OLD_TITLE = "Quarterly otter budget";

beforeEach(() => {
  for (const table of ["platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "channels", "channel_meta", "active_runs", "bg_jobs", "question_requests", "approval_requests", "followup_threads"]) getDb().exec(`DELETE FROM ${table}`);
});

// ── The gateway's own index (Microsoft Teams and Google Chat) ──────────────────────────────────

const SPACE = "gchat:spaces/CUT", OWNER = "users/CUTOWNER";
async function seedSpace(t: any) {
  await setUser(OWNER, { approved: true, isAdmin: false, platform: "googlechat", activityIdentities: [] });
  await upsertChannelEntry(SPACE, { name: "cut-space", type: "channel", platform: "googlechat" });
  const entry = await getChannelEntry(SPACE);
  await saveChannelMeta(entry.slug, { access: "approved", isDM: false });
  const thread = getDb().prepare("INSERT INTO platform_threads(channel_id,thread_ts,platform,slug,starter_id,title,updated_ms,last_message_ms) VALUES(?,?,?,?,?,?,?,?)");
  const person = getDb().prepare("INSERT INTO platform_thread_participants(channel_id,thread_ts,user_id,last_own_message_ms) VALUES(?,?,?,?)");
  for (let n = 0; n < MANY; n++) {
    const key = `spaces/CUT/threads/T${n}`;
    thread.run(SPACE, key, "googlechat", entry.slug, OWNER, n === 3 ? OLD_TITLE : `Task ${n}`, 10_000 + n, 10_000 + n);
    person.run(SPACE, key, OWNER, 10_000 + n);
  }
  registerTransport("googlechat", { getConnector: () => ({ platform: "googlechat", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => [{ id: OWNER }] } }) });
  t.after(() => unregisterTransport("googlechat"));
}

test("the gateway's own index: the chat system's read counts every thread past its bound and its search and exact lookup reach the oldest", async (t) => {
  await seedSpace(t);
  const surface: any = conversationSurface("googlechat");
  const open = await surface.snapshot(null, OWNER, { filter: "all" });
  assert.equal(open.rows.length, THREAD_INDEX_BOUND);
  assert.equal(open.total, MANY, "the total is every open thread, not the 1,000 listed");
  assert.equal(open.truncated, true);
  assert.equal(open.beyondTotal, MANY - THREAD_INDEX_BOUND);
  assert.deepEqual(open.beyond.map((place: any) => [place.channel_id, place.channelName, place.total, place.counts.open]), [[SPACE, "cut-space", 28, 28]]);
  assert.equal(open.rows.some((row: any) => row.title === OLD_TITLE), false, "the oldest thread is past the bound");

  const found = await surface.snapshot(null, OWNER, { filter: "all", search: "otter budget" });
  assert.deepEqual(found.rows.map((row: any) => row.title), [OLD_TITLE]);
  assert.equal(found.total, 1); assert.equal(found.truncated, false);
  const exact = await surface.snapshot(null, OWNER, { filter: "all-statuses", thread: `${SPACE}:spaces/CUT/threads/T3` });
  assert.deepEqual(exact.rows.map((row: any) => row.title), [OLD_TITLE]);
});

test("the Activity page's read of the gateway's own index counts past its bound, searches every thread and lists more when asked", async (t) => {
  await seedSpace(t);
  const feed = await platformActivitySnapshot(OWNER);
  assert.equal(feed.rows.length, THREAD_INDEX_BOUND);
  assert.equal(feed.truncated, true);
  assert.equal(feed.beyondTotal, 28);
  assert.equal(feed.beyond[0].counts.idle, 28);
  const found = await platformActivitySnapshot(OWNER, { search: "OTTER" });
  assert.deepEqual(found.rows.map((row: any) => row.title), [OLD_TITLE]);
  const wider = await platformActivitySnapshot(OWNER, { bound: 1100 });
  assert.equal(wider.rows.length, MANY); assert.equal(wider.truncated, false);
  // A bound is never below the default nor above the maximum.
  assert.equal(threadIndexBound(5), THREAD_INDEX_BOUND);
  assert.equal(threadIndexBound(10_000_000) <= 50_000, true);
});

// ── The conversation service and `my_conversations`, over the default chat system's real read ──

const ME = "U_CUTME";
function slackClient() {
  return { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, users: { conversations: storedPublicListing },
    conversations: { replies: async () => ({ messages: [] }), members: async () => ({ members: [ME] }), info: storedConversationInfo },
    chat: { getPermalink: async () => ({ permalink: "https://example.slack.com/x" }) } };
}
async function seedSlack() {
  await setUser(ME, { approved: true, isAdmin: false, name: "Cut Tester" });
  const insert = getDb().prepare("INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms,last_message_ms,agent_engaged) VALUES(?,?,?,?,?,?,?,1)");
  const slugs: Record<string, string> = {};
  for (const id of ["C_CUTWORK", "C_CUTSALES"]) {
    await upsertChannelEntry(id, { name: `#${id.toLowerCase()}`, type: "channel" });
    slugs[id] = (await getChannelEntry(id)).slug;
    await saveChannelMeta(slugs[id], { access: "approved" });
  }
  // 1,020 in #c_cutwork, the oldest 8 of them in #c_cutsales: every #c_cutsales thread is past the bound.
  for (let n = 0; n < MANY; n++) {
    const id = n < 8 ? "C_CUTSALES" : "C_CUTWORK";
    insert.run(id, `${100 + n}.000001`, slugs[id], ME, n === 3 ? OLD_TITLE : `Task ${n}`, 10_000 + n, 10_000 + n);
  }
  getDb().exec("INSERT INTO slack_thread_participants(channel_id,thread_ts,user_id,last_own_message_ts) SELECT channel_id,thread_ts,starter_id,thread_ts FROM slack_threads");
}
function service(client: any): any {
  return createConversationService({
    runner: async () => ({ content: "", engine: "claude" }), queue: createRunQueue(), record: async () => {},
    post: async () => ({ messageId: "1.1" }), progress: () => null, directory: async () => null, deliver: async () => {},
    identities: async (userId: string) => [{ userId, platform: "slack" }],
    snapshot: (c: unknown, userId: string, requested: any) => activityThreadSnapshot(c ?? client, userId, requested),
  } as any);
}
const me = (client: any) => ({ client, userId: ME, name: "Cut Tester", workspaceId: "T_CUT", botUserId: "B_GATEWAY" });

test("the conversation service says the real total, that the list was cut and how to reach the rest; search and a channel reach the oldest", async () => {
  await seedSlack();
  const client = slackClient();
  const listed = await service(client).list(me(client), { limit: 8, places: true });
  assert.equal(listed.conversations.length, 8);
  assert.equal(listed.total, MANY, "the total is every open thread, not the 1,000 read");
  assert.equal(listed.counts.open, MANY); assert.equal(listed.counts.idle, MANY);
  assert.equal(listed.more, true);
  assert.deepEqual(listed.cut, { read: THREAD_INDEX_BOUND, total: MANY, say: cutSentence(THREAD_INDEX_BOUND, MANY, "search with a word from the title, or name the channel, to find older ones") });
  assert.match(listed.cut.say, /^showing the newest 1,000 of 1,028; search/);
  // A place whose threads are all past the bound is still named, with its count.
  assert.deepEqual(listed.places.find((place: any) => place.channel === "#c_cutsales"), { channel: "#c_cutsales", direct: false, threads: 8, listed: 0 });

  const searched = await service(client).list(me(client), { status: "all", query: "otter" });
  assert.deepEqual(searched.conversations.map((row: any) => row.title), [OLD_TITLE]);
  assert.equal(searched.total, 1); assert.equal(searched.cut, undefined);

  // Narrowed to a channel, only that channel's threads past the bound count.
  const sales = await service(client).list(me(client), { channel: "#c_cutsales", limit: 20 });
  assert.equal(sales.total, 8, "the channel's own threads, all past the bound, are counted");
  assert.equal(sales.counts.open, 8);
  const work = await service(client).list(me(client), { channel: "#c_cutwork" });
  assert.equal(work.total, 1020);

  // An exact lookup of the oldest thread finds it.
  const exact = await service(client).list(me(client), { status: "all", channel: "C_CUTSALES", thread: "C_CUTSALES:103.000001", limit: 1 });
  assert.deepEqual(exact.conversations.map((row: any) => row.title), [OLD_TITLE]);
});

test("my_conversations says the real total and that only the newest were read, with how to find older ones", async () => {
  await seedSlack();
  const client = slackClient();
  const svc = service(client);
  const dm = "D_CUTME";
  const entry = await upsertChannelEntry(dm, { name: "Cut Tester", type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: dm, type: "im", isDM: true, dmUserId: ME });
  const ctx = ctxFromClaims({ channelId: dm, slug: entry.slug, authorId: ME, threadKey: "1700000000.000900", engine: "claude", origin: "slack_foreground", principalTrusted: true, toolset: "full" },
    { daemon: createDirectDaemonIpc({ [CONVERSATIONS_IPC]: async (body: any) => ({ ok: true, ...(await svc.list(me(client), { status: body.status, query: body.query, limit: body.limit })) }) }) });
  const server = createGatewayMcpServer(ctx);
  const mcp = new Client({ name: "cut", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await mcp.connect(a);
  try {
    const result: any = await mcp.callTool({ name: "my_conversations", arguments: { action: "list", limit: 3 } });
    const text = result.content.map((entry: any) => entry.text || "").join("\n");
    assert.match(text, /^1028 open in total: 1028 idle\.\n3 of your conversations:/);
    assert.match(text, /\nShowing the newest 1,000 of 1,028; search with a word from the title, or name the channel, to find older ones\.$/);
  } finally { await mcp.close(); await server.close(); }
});
