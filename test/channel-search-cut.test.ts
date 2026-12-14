// CONV-SERVICE-ACTIVITY-01 (2026-12-14), the channel-wide half: "search everything in this
// channel" (`my_conversations` / a voice call's `search_conversations` with `everything: true`)
// read a conversation's newest 500 agent threads (the stores' `LIMIT 500`) and called that page's
// length the total. Nothing said the list was cut, and a thread older than the newest 500 could be
// neither found by its title nor opened as one of the channel's threads.
//
// The read now follows the rule of a person's own list (src/gateway/conversation-counts.ts): it
// lists at most the bound, counts every match past it, applies search and an exact thread before
// the bound, and the conversation service says the real total and that the list was cut, in the
// words of `cutSentence`. A viewer who may not open the conversation gets neither rows nor a count,
// and a `/sudo` thread is neither listed nor counted for a non-admin.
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
const { setThreadSudo } = await load("../src/gateway/thread-engine.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await load("../src/mcp/gateway-server.js");
const { storedConversationInfo, storedPublicListing } = await import("./fixtures/slack-stored-privacy.ts");
const { conversationSurface } = await import("../src/platforms/conversation-surface.ts");
const { createConversationService } = await import("../src/gateway/conversations.ts");
const { CONVERSATIONS_IPC } = await import("../src/mcp/tools/my-conversations.ts");
const { cutSentence, THREAD_INDEX_BOUND } = await import("../src/gateway/conversation-counts.ts");

const MANY = 1028;
const OLD_TITLE = "Quarterly otter budget";
const OLD = 3; // the fourth-oldest thread: far past the newest 500, and past the bound of 1,000
const HOW = "search with a word from the title to find older ones";

beforeEach(() => {
  for (const table of ["platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "channels", "channel_meta", "thread_overrides", "active_runs", "bg_jobs", "question_requests", "approval_requests", "followup_threads"]) getDb().exec(`DELETE FROM ${table}`);
});

// ── The gateway's own index (Microsoft Teams and Google Chat) ──────────────────────────────────

const SPACE = "gchat:spaces/WIDE", STARTER = "users/WIDESTARTER", VIEWER = "users/WIDEVIEWER", ADMIN = "users/WIDEADMIN", OUTSIDER = "users/WIDEOUTSIDER";
const spaceThread = (n: number) => `spaces/WIDE/threads/T${n}`;
async function seedSpace(t: any) {
  for (const id of [STARTER, VIEWER, OUTSIDER]) await setUser(id, { approved: true, isAdmin: false, platform: "googlechat", activityIdentities: [] });
  await setUser(ADMIN, { approved: true, isAdmin: true, platform: "googlechat", activityIdentities: [] });
  await upsertChannelEntry(SPACE, { name: "wide-space", type: "channel", platform: "googlechat" });
  const entry = await getChannelEntry(SPACE);
  await saveChannelMeta(entry.slug, { access: "approved", isDM: false });
  // Every thread was started by someone else: the viewer's own list holds none of them.
  const thread = getDb().prepare("INSERT INTO platform_threads(channel_id,thread_ts,platform,slug,starter_id,title,updated_ms,last_message_ms) VALUES(?,?,?,?,?,?,?,?)");
  for (let n = 0; n < MANY; n++) thread.run(SPACE, spaceThread(n), "googlechat", entry.slug, STARTER, n === OLD ? OLD_TITLE : `Task ${n}`, 10_000 + n, 10_000 + n);
  registerTransport("googlechat", { getConnector: () => ({ platform: "googlechat", ready: () => true, post: async () => ({ messageId: "1" }),
    api: { listMembers: async () => [{ id: STARTER }, { id: VIEWER }, { id: ADMIN }] } }) });
  t.after(() => unregisterTransport("googlechat"));
  return entry;
}

test("the gateway's own index: a channel-wide read counts every thread past its bound, and its search and exact thread reach the oldest", async (t) => {
  await seedSpace(t);
  const surface: any = conversationSurface("googlechat");
  const all = await surface.channelThreads(null, VIEWER, SPACE, { filter: "all" });
  assert.equal(all.rows.length, THREAD_INDEX_BOUND);
  assert.equal(all.total, MANY, "the total is every thread of the channel, not the page listed");
  assert.equal(all.truncated, true);
  assert.equal(all.beyondTotal, MANY - THREAD_INDEX_BOUND);
  assert.deepEqual(all.beyond.map((place: any) => [place.channel_id, place.channelName, place.total, place.counts.open, place.counts.idle]), [[SPACE, "wide-space", 28, 28, 28]]);
  assert.equal(all.rows.some((row: any) => row.title === OLD_TITLE), false, "the oldest thread is past the bound");

  const found = await surface.channelThreads(null, VIEWER, SPACE, { filter: "all", search: "otter budget" });
  assert.deepEqual(found.rows.map((row: any) => row.title), [OLD_TITLE]);
  assert.equal(found.total, 1); assert.equal(found.truncated, false);
  const exact = await surface.channelThreads(null, VIEWER, SPACE, { filter: "all-statuses", threadKey: spaceThread(OLD), pageSize: 1 });
  assert.deepEqual(exact.rows.map((row: any) => row.title), [OLD_TITLE], "an old thread is one of the channel's (the channel-wide rule a request into it asks)");
});

test("the gateway's own index: a /sudo thread is neither listed nor counted for a non-admin, and a non-member gets no rows and no count", async (t) => {
  const entry = await seedSpace(t);
  // One listed thread and three past the bound are /sudo threads.
  for (const n of [MANY - 1, 0, 1, 2]) await setThreadSudo(entry.slug, spaceThread(n), true);
  const surface: any = conversationSurface("googlechat");
  const member = await surface.channelThreads(null, VIEWER, SPACE, { filter: "all" });
  assert.equal(member.total, MANY - 4, "a /sudo thread is not counted for a non-admin");
  assert.equal(member.beyondTotal, MANY - 4 - THREAD_INDEX_BOUND);
  assert.equal(member.rows.some((row: any) => row.thread_ts === spaceThread(MANY - 1)), false);
  const admin = await surface.channelThreads(null, ADMIN, SPACE, { filter: "all" });
  assert.equal(admin.total, MANY, "an organization admin sees /sudo threads, as everywhere else");

  const outside = await surface.channelThreads(null, OUTSIDER, SPACE, { filter: "all" });
  assert.deepEqual(outside.rows, []);
  assert.equal(outside.total, undefined); assert.equal(outside.beyond, undefined, "a viewer who may not open the conversation learns no count");
});

// ── The default chat system, through the conversation service and `my_conversations` ──────────

const ME = "U_WIDEME", STARTED_BY = "U_WIDEOTHER", LOCKED_OUT = "U_WIDELOCKED", WORK = "C_WIDEWORK", ELSEWHERE = "C_WIDEELSE";
function slackClient() {
  return { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, users: { conversations: storedPublicListing },
    conversations: { replies: async () => ({ messages: [] }), members: async () => ({ members: [ME, STARTED_BY, LOCKED_OUT] }), info: storedConversationInfo },
    chat: { getPermalink: async () => ({ permalink: "https://example.slack.com/x" }) } };
}
async function seedSlack() {
  for (const id of [ME, STARTED_BY, LOCKED_OUT]) await setUser(id, { approved: true, isAdmin: false, name: id });
  const slugs: Record<string, string> = {};
  for (const id of [WORK, ELSEWHERE]) {
    await upsertChannelEntry(id, { name: `#${id.toLowerCase()}`, type: "channel" });
    slugs[id] = (await getChannelEntry(id)).slug;
    await saveChannelMeta(slugs[id], { access: "approved" });
  }
  const insert = getDb().prepare("INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms,last_message_ms,agent_engaged) VALUES(?,?,?,?,?,?,?,1)");
  for (let n = 0; n < MANY; n++) insert.run(WORK, `${100 + n}.000001`, slugs[WORK], STARTED_BY, n === OLD ? OLD_TITLE : `Task ${n}`, 10_000 + n, 10_000 + n);
  // Another channel's threads never join this channel's count.
  for (let n = 0; n < 40; n++) insert.run(ELSEWHERE, `${5000 + n}.000001`, slugs[ELSEWHERE], STARTED_BY, `Elsewhere ${n}`, 1_000 + n, 1_000 + n);
  return slugs;
}
function service(client: any): any {
  return createConversationService({
    runner: async () => ({ content: "", engine: "claude" }), queue: createRunQueue(), record: async () => {},
    post: async () => ({ messageId: "1.1" }), progress: () => null, directory: async () => null, deliver: async () => {},
    identities: async (userId: string) => [{ userId, platform: "slack" }],
  } as any);
}
const person = (client: any, userId = ME) => ({ client, userId, name: userId, workspaceId: "T_WIDE", botUserId: "B_GATEWAY" });

test("the default chat system: a channel-wide read counts past its bound, and an exact thread past the newest 500 is one of the channel's", async () => {
  await seedSlack();
  const client = slackClient();
  const surface: any = conversationSurface("slack");
  const all = await surface.channelThreads(client, ME, WORK, { filter: "all" });
  assert.equal(all.rows.length, THREAD_INDEX_BOUND);
  assert.equal(all.total, MANY);
  assert.equal(all.beyondTotal, 28);
  assert.deepEqual(all.beyond.map((place: any) => [place.channel_id, place.total]), [[WORK, 28]]);
  const exact = await surface.channelThreads(client, ME, WORK, { filter: "all-statuses", threadKey: `${100 + OLD}.000001`, pageSize: 1 });
  assert.deepEqual(exact.rows.map((row: any) => row.title), [OLD_TITLE]);
});

test("the conversation service says the channel's real total, that the list was cut and how to find older ones; search reaches the oldest", async () => {
  const slugs = await seedSlack();
  const client = slackClient();
  const listed = await service(client).list(person(client), { everything: true, channelId: WORK, limit: 8 });
  assert.equal(listed.everything, true);
  assert.equal(listed.conversations.length, 8);
  assert.equal(listed.total, MANY, "the total is every open thread of the channel, not the page read");
  assert.equal(listed.counts.open, MANY); assert.equal(listed.counts.idle, MANY);
  assert.equal(listed.more, true);
  assert.deepEqual(listed.cut, { read: THREAD_INDEX_BOUND, total: MANY, say: cutSentence(THREAD_INDEX_BOUND, MANY, HOW) });
  assert.equal(listed.cut.say, "showing the newest 1,000 of 1,028; search with a word from the title to find older ones");

  const searched = await service(client).list(person(client), { everything: true, channelId: WORK, status: "all", query: "otter" });
  assert.deepEqual(searched.conversations.map((row: any) => row.title), [OLD_TITLE]);
  assert.equal(searched.total, 1); assert.equal(searched.cut, undefined);

  // /sudo threads past the bound are not counted for a non-admin.
  for (const n of [0, 1]) await setThreadSudo(slugs[WORK], `${100 + n}.000001`, true);
  const withSudo = await service(client).list(person(client), { everything: true, channelId: WORK });
  assert.equal(withSudo.total, MANY - 2);
  assert.equal(withSudo.cut.total, MANY - 2);

  // A viewer the channel does not admit gets a refusal, never a count.
  await saveChannelMeta(slugs[WORK], { access: "admins" });
  await assert.rejects(service(client).list(person(client, LOCKED_OUT), { everything: true, channelId: WORK }), (error: any) => error.status === 403);
});

test("my_conversations with everything: true says the channel's real total and that only the newest were read", async () => {
  await seedSlack();
  const client = slackClient();
  const svc = service(client);
  const entry = await getChannelEntry(WORK);
  const ctx = ctxFromClaims({ channelId: WORK, slug: entry.slug, authorId: ME, threadKey: "1700000000.000900", engine: "claude", origin: "slack_foreground", principalTrusted: true, toolset: "full" },
    { daemon: createDirectDaemonIpc({ [CONVERSATIONS_IPC]: async (body: any) => ({ ok: true, ...(await svc.listChannel(person(client), WORK, { status: body.status, query: body.query, limit: body.limit })) }) }) });
  const server = createGatewayMcpServer(ctx);
  const mcp = new Client({ name: "wide", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await mcp.connect(a);
  try {
    const result: any = await mcp.callTool({ name: "my_conversations", arguments: { action: "list", limit: 3, everything: true } });
    const text = result.content.map((part: any) => part.text || "").join("\n");
    assert.match(text, /^1028 open in total: 1028 idle\.\n3 of the channel's conversations:/);
    assert.match(text, /\nShowing the newest 1,000 of 1,028; search with a word from the title to find older ones\.$/);
  } finally { await mcp.close(); await server.close(); }
});
