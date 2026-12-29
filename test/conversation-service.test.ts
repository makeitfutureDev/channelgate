// The conversation service: one person's own conversations, worked from somewhere else. A voice
// call, the direct-message conversation tools and the Activity page share this one implementation,
// so its access rule and its request path are proven here once, with no chat transport.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { beforeEach } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { createConversationService, conversationService, MAX_LISTED_CONVERSATIONS, MAX_READ_MESSAGES } = await import("../src/gateway/conversations.ts");
const { conversationPlatforms, conversationSurface, hasConversationSurface, registerConversationSurface } = await import("../src/platforms/conversation-surface.ts");
const { VOICE_CALL_ORIGIN, DELEGATED_ORIGINS, isDelegatedOrigin, reserveDelegatedTurn } = await import("../src/gateway/delegated-turn.ts");

const WORDS = Object.freeze({ icon: "🎙️", via: "voice call", request: "spoken request", task: "voice-call task", queued: "voice request", who: "caller", intermediary: "call" });
const ROWS = [
  { channel_id: "C_WORK", thread_ts: "55.000001", title: "Build the voice page", channelName: "#c_work", status: "working", last_message_ms: 3_000 },
  { channel_id: "C_SALES", thread_ts: "44.000001", title: "Pipeline review", channelName: "#c_sales", status: "waiting", last_message_ms: 2_000 },
  { channel_id: "D_MINE", thread_ts: "33.000001", title: "Private notes", channelName: "Direct message", status: "done", last_message_ms: 4_000, isDM: true },
];

async function channel(id = "C_WORK", { type = "channel", access = "approved" } = {}) {
  await upsertChannelEntry(id, { name: `#${id.toLowerCase()}`, type, isDM: type === "im" });
  const entry = await getChannelEntry(id);
  await saveChannelMeta(entry.slug, { access, isDM: type === "im" });
  return entry;
}

type Overrides = Record<string, unknown>;
function fixture(overrides: Overrides = {}) {
  const posted: any[] = [], records: any[] = [], delivered: any[] = [], runs: any[] = [], snapshots: any[] = [], recorded: any[] = [], indexed: any[] = [], done: any[] = [];
  const allowedThreads = new Set(["C_WORK:55.000001", "C_WORK:", "C_SALES:44.000001", "C_SALES:"]);
  const service = createConversationService({
    runner: async (args: any) => { runs.push(args); await delay(5); return { content: "Done.", engine: "claude" }; },
    queue: createRunQueue(), record: async (row: any) => { records.push(row); },
    post: async (_client: unknown, message: any) => { posted.push(message); return { messageId: `${posted.length}00.000100` }; },
    progress: () => null, directory: async () => null,
    deliver: async (_client: unknown, args: any) => { delivered.push(args); },
    access: async (_client: unknown, userId: string) => ({
      user: { approved: userId === "U_MINE", isAdmin: false },
      allows: (entry: any, threadKey = "") => allowedThreads.has(`${entry.channelId}:${threadKey}`),
    }),
    readThread: async (_client: unknown, _channel: string, _thread: string, { limit = 40 }: { limit?: number } = {}) =>
      [{ ts: "1", from: "U_MINE", text: "Earlier message" }, { ts: "2", from: "agent", text: "Earlier reply" }, { ts: "3", from: "U_GHOST", text: "Hi" }].slice(-limit),
    snapshot: async (_client: unknown, _owner: string, requested: any) => {
      snapshots.push(requested);
      const needle = String(requested.search || "").toLowerCase();
      return { rows: ROWS.filter((row) => requested.filter === "all-statuses" || (requested.filter === "all" ? row.status !== "done" : row.status === requested.filter))
        .filter((row) => !needle || row.title.toLowerCase().includes(needle)) };
    },
    recordRequest: async (_client: unknown, args: any) => { recorded.push(args); return true; },
    indexOpenedThread: async (_client: unknown, args: any) => { indexed.push(args); },
    markDone: async (_client: unknown, args: any) => { done.push(args); return { done: true, title: "Build the voice page" }; },
    ...overrides,
  });
  const me = { client: {}, userId: "U_MINE", name: "Tiberiu", workspaceId: "T_WORK", botUserId: "U_BOT" };
  const stranger = { client: {}, userId: "U_NOPE", name: "Stranger" };
  return { service, me, stranger, posted, records, delivered, runs, snapshots, recorded, indexed, done, allowedThreads };
}

function reserve(f: ReturnType<typeof fixture>, request: Parameters<ReturnType<typeof fixture>["service"]["reserve"]>[1]) {
  const reservation = f.service.reserve(f.me, request);
  if (!reservation.accepted) throw new Error("the request was not accepted");
  return reservation;
}

beforeEach(async () => {
  for (const table of ["channels", "channel_meta", "active_runs", "turn_answers"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu" });
  await setUser("U_NOPE", { approved: false, isAdmin: false, name: "Stranger" });
});

test("list is the person's own Activity list: status and search mapped, channel narrowed, newest first, capped", async () => {
  const f = fixture();
  const open = await f.service.list(f.me);
  assert.deepEqual(f.snapshots[0], { filter: "all", search: "", pageSize: 1000 }, "open means every status but done");
  assert.deepEqual(open.conversations.map((row: any) => row.id), ["C_WORK:55.000001", "C_SALES:44.000001"]);
  assert.deepEqual(open.conversations[0], { id: "C_WORK:55.000001", title: "Build the voice page", channel: "#c_work", status: "working", lastActivity: "1970-01-01 00:00" });
  assert.equal(open.total, 2); assert.equal(open.more, false); assert.equal(open.unavailable, false);

  const all = await f.service.list(f.me, { status: "all" });
  assert.equal(f.snapshots[1].filter, "all-statuses");
  assert.deepEqual(all.conversations.map((row: any) => row.id), ["D_MINE:33.000001", "C_WORK:55.000001", "C_SALES:44.000001"]);
  assert.equal(all.conversations[0].channel, "Direct message", "a direct message keeps its own label");

  await f.service.list(f.me, { status: "nonsense", query: "  Pipeline  " });
  assert.deepEqual(f.snapshots[2], { filter: "all", search: "Pipeline", pageSize: 1000 }, "an unknown status falls back to open");

  const narrowed = await f.service.list(f.me, { channel: "#sales" });
  assert.deepEqual(narrowed.conversations.map((row: any) => row.id), ["C_SALES:44.000001"]);
  const one = await f.service.list(f.me, { limit: 1 });
  assert.equal(one.conversations.length, 1); assert.equal(one.more, true); assert.equal(one.total, 2);

  const many = fixture({ snapshot: async () => ({ rows: Array.from({ length: 30 }, (_, i) => ({ channel_id: "C_WORK", thread_ts: `${i + 1}.000001`, title: `T${i}`, channelName: "c_work", last_message_ms: i })), unavailable: true }) });
  const capped = await many.service.list(many.me, { limit: 500 });
  assert.equal(capped.conversations.length, MAX_LISTED_CONVERSATIONS); assert.equal(capped.unavailable, true);
  // An exact thread is narrowed to before the page is cut: the oldest of 30 is found, and only it.
  const exact = await many.service.list(many.me, { status: "all", thread: "C_WORK:1.000001", limit: 1 });
  assert.deepEqual(exact.conversations.map((c) => [c.id, c.title]), [["C_WORK:1.000001", "T0"]]);
  assert.equal(exact.total, 1);
  assert.equal((await many.service.list(many.me, { status: "all", thread: "C_OTHER:1.000001" })).conversations.length, 0, "a thread not in the person's list is not found");
});

test("admit asks the Activity rule: unknown conversation 404, not the person's 403, never wider", async () => {
  await channel(); await channel("C_SECRET");
  const f = fixture();
  await assert.rejects(f.service.admit(f.me, "C_NOWHERE", "1.000001"), (error: any) => error.status === 404 && /not registered/.test(error.message));
  await assert.rejects(f.service.admit(f.me, "C_SECRET", "1.000001"), (error: any) => error.status === 403);
  await assert.rejects(f.service.admit(f.me, "C_WORK", "99.000001"), (error: any) => error.status === 403, "another thread in an allowed channel is still refused");
  await assert.rejects(f.service.admit(f.stranger, "C_WORK", "55.000001", "Not for you."), (error: any) => error.status === 403 && error.message === "Not for you.");
  const admitted = await f.service.admit(f.me, "C_WORK", "55.000001");
  assert.equal(admitted.channelName, "#c_work"); assert.equal(admitted.isDM, false); assert.equal(admitted.entry.name, "#c_work");
});

test("read admits first, names people, and bounds the size", async () => {
  await channel();
  const f = fixture();
  await assert.rejects(f.service.read(f.stranger, "C_WORK", "55.000001"), (error: any) => error.status === 403);
  const read = await f.service.read(f.me, "C_WORK", "55.000001", { limit: 2 });
  assert.equal(read.conversation, "#c_work");
  assert.deepEqual(read.messages, [{ from: "Agent", text: "Earlier reply" }, { from: "Member", text: "Hi" }], "an unknown person is a Member, never a raw id");
  assert.equal(read.text, "Agent: Earlier reply\nMember: Hi");
  const limits: number[] = [];
  const bounded = fixture({ readThread: async (_c: unknown, _ch: string, _t: string, { limit }: { limit: number }) => { limits.push(limit); return []; } });
  await bounded.service.read(bounded.me, "C_WORK", "55.000001", { limit: 9_999 });
  assert.deepEqual(limits, [MAX_READ_MESSAGES]);
  const full = await f.service.read(f.me, "C_WORK", "55.000001");
  assert.equal(full.messages[0].from, "Tiberiu");
});

test("a request is posted under the person's name, recorded as theirs, run as them and answered in the thread", async () => {
  const entry = await channel();
  const f = fixture();
  const request = { runId: "run-1", origin: VOICE_CALL_ORIGIN, channelId: "C_WORK", slug: entry.slug, isDM: false, threadKey: "55.000001",
    shown: "Run the **tests**", text: () => "Run the tests\n\n[note]", taskKind: "voice-task", answerAccess: "voice" as const, words: WORDS };
  const reservation = reserve(f, request);
  const saved = JSON.parse(getDb().prepare("SELECT data FROM active_runs WHERE id=?").get("run-1").data);
  assert.equal(saved.origin, VOICE_CALL_ORIGIN); assert.equal(saved.authorId, "U_MINE"); assert.equal(saved.voiceExecutionStarted, false); assert.equal(saved.text, "Run the **tests**");
  const events: string[] = [];
  const outcome = await f.service.run(f.me, request, reservation, { onRunning: () => events.push("running"), onSettled: () => events.push("settled") });
  await f.service.release(reservation, "run-1");
  assert.deepEqual(outcome, { result: { content: "Done.", engine: "claude" }, failure: "" });
  assert.deepEqual(events, ["running", "settled"]);
  assert.equal(f.posted[0].conversationId, "C_WORK"); assert.equal(f.posted[0].threadKey, "55.000001");
  assert.equal(f.posted[0].text, "🎙️ *Tiberiu (voice call):* Run the *tests*", "the request is the thread's own markup");
  assert.deepEqual({ ...f.recorded[0], assertCurrent: undefined }, { channelId: "C_WORK", threadKey: "55.000001", messageId: "100.000100", userId: "U_MINE", slug: entry.slug, text: "Run the **tests**", assertCurrent: undefined });
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].authorId, "U_MINE"); assert.equal(f.runs[0].origin, VOICE_CALL_ORIGIN); assert.equal(f.runs[0].workspaceId, "T_WORK");
  // The thread never had a session, so its earlier messages lead (src/gateway/delegated-thread-context.ts).
  assert.match(f.runs[0].text, /^\[Thread context — the earlier messages of this EXISTING Slack thread[\s\S]*Tiberiu: Earlier message\n[\s\S]*Agent: Earlier reply\n/);
  assert.ok(f.runs[0].text.endsWith("[End of earlier thread context.]\n\nRun the tests\n\n[note]"), "the engine text is resolved when the request leaves the queue");
  assert.equal(f.delivered.length, 1); assert.equal(f.delivered[0].threadKey, "55.000001"); assert.equal(f.delivered[0].footer, true);
  assert.equal(f.records[0].taskKind, "voice-task"); assert.equal(f.records[0].authorId, "U_MINE");
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM active_runs WHERE id=?").get("run-1").n, 0, "release finishes the durable row");
});

test("access lost while the request waited: nothing runs, the thread is told, no answer is invented", async () => {
  const entry = await channel();
  const f = fixture();
  const request = { runId: "run-2", origin: VOICE_CALL_ORIGIN, channelId: "C_WORK", slug: entry.slug, isDM: false, threadKey: "55.000001",
    shown: "Deploy", text: "Deploy", taskKind: "voice-task", answerAccess: "voice" as const, words: WORDS };
  const reservation = reserve(f, request);
  f.allowedThreads.delete("C_WORK:55.000001");
  const outcome: any = await f.service.run(f.me, request, reservation);
  await f.service.release(reservation, "run-2");
  assert.equal(outcome.result, null); assert.match(outcome.failure, /caller no longer has access/);
  assert.equal(f.runs.length, 0); assert.equal(f.delivered.length, 0);
  assert.match(f.posted.at(-1).text, /^⚠️ The voice-call task could not run: The caller no longer has access/);
});

test("an engine failure and a gone intermediary are outcomes, never thrown", async () => {
  const entry = await channel();
  const failing = fixture({ runner: async () => { throw new Error("engine exploded"); } });
  const base = { origin: VOICE_CALL_ORIGIN, channelId: "C_WORK", slug: entry.slug, isDM: false, threadKey: "55.000001", shown: "Go", text: "Go", taskKind: "voice-task", answerAccess: "voice" as const, words: WORDS };
  const first = reserve(failing, { ...base, runId: "run-3" });
  assert.deepEqual(await failing.service.run(failing.me, { ...base, runId: "run-3" }, first), { result: null, failure: "engine exploded" });
  await failing.service.release(first, "run-3");
  assert.match(failing.posted.at(-1).text, /could not run: engine exploded/);

  const gone = fixture();
  const second = reserve(gone, { ...base, runId: "run-4" });
  const outcome: any = await gone.service.run(gone.me, { ...base, runId: "run-4" }, second, { gone: () => true });
  await gone.service.release(second, "run-4");
  assert.equal(outcome.result, null); assert.match(outcome.failure, /call ended before the task started/);
  assert.equal(gone.runs.length, 0);
});

test("a new thread opens with the request as its first message and its starter remembered; Done goes through the surface", async () => {
  const entry = await channel();
  const f = fixture();
  const threadKey = await f.service.openThread(f.me, { channelId: "C_WORK", slug: entry.slug, shown: "Start the audit", words: WORDS });
  assert.equal(threadKey, "100.000100");
  assert.equal(f.posted[0].threadKey, undefined, "posted at the channel's top level");
  assert.deepEqual(f.indexed[0], { channelId: "C_WORK", slug: entry.slug, threadKey: "100.000100", creatorId: "U_MINE", botUserId: "U_BOT", title: "Start the audit", posted: { messageId: "100.000100" } });
  const silent = fixture({ post: async () => null });
  await assert.rejects(silent.service.openThread(silent.me, { channelId: "C_WORK", slug: entry.slug, shown: "x", words: WORDS }), (error: any) => error.status === 502);
  assert.deepEqual(await f.service.markDone(f.me, { channelId: "C_WORK", threadKey: "55.000001" }), { done: true, title: "Build the voice page" });
  assert.deepEqual({ ...f.done[0], assertCurrent: undefined }, { channelId: "C_WORK", threadKey: "55.000001", userId: "U_MINE", assertCurrent: undefined });
});

test("channels resolve by exact name first, and an ambiguous or unknown name is refused in words", async () => {
  await channel("C_WORK"); await channel("C_WORKSHOP"); await channel("D_MINE", { type: "im" });
  const f = fixture();
  assert.equal((await f.service.resolveChannel("c_work")).channelId, "C_WORK");
  assert.equal((await f.service.resolveChannel("#c_workshop")).channelId, "C_WORKSHOP");
  await assert.rejects(f.service.resolveChannel("work"), /Several channels match "work"/);
  await assert.rejects(f.service.resolveChannel("d_mine"), /No channel named/, "a direct message is never a channel to open a thread in");
  await assert.rejects(f.service.resolveChannel("  "), /Give a conversation id or a channel name/);
  assert.deepEqual(f.service.parseId("C_WORK:55.000001"), { channelId: "C_WORK", threadKey: "55.000001" });
  assert.equal(f.service.parseId("C_WORK"), null); assert.equal(f.service.parseId("../../etc:1.1"), null);
});

test("spoken channel names match a whole name, prefer literal matches and refuse collisions", async () => {
  const entries = [
    { channelId: "C_RACK", name: "#lab-rack4" },
    { channelId: "C_EXTENDED", name: "#lab-rack-four-east" },
  ];
  const f = fixture({ channels: async () => entries });
  const resolve = (name: string) => f.service.resolveChannel(name, f.me, { spoken: true });
  assert.equal((await resolve("lab-rack-four")).channelId, "C_RACK");
  assert.equal((await resolve("lab rack 4")).channelId, "C_RACK");
  await assert.rejects(resolve("rack 4"), /No channel named/);
  await assert.rejects(f.service.resolveChannel("lab rack four", f.me), /No channel named/);
  assert.equal((await resolve("four east")).channelId, "C_EXTENDED");
  entries.push({ channelId: "C_WORD", name: "#lab-rack-four" });
  assert.equal((await resolve("lab-rack-four")).channelId, "C_WORD");
  await assert.rejects(resolve("lab rack four"), /Several channels match/);
});

test("\"direct messages\" opens the person's OWN direct message, never another's, and a real channel of that name keeps it", async () => {
  const { isDirectRequest } = await import("../src/gateway/conversations.ts");
  for (const said of ["direct messages", "my direct messages", "your direct messages", "my DM", "DMs", "private messages", "personal",
    "Personal conversation with Tiberiu", "messages with you", "mesajele directe", "conversația personală", "#dm"]) assert.equal(isDirectRequest(said), true, said);
  for (const said of ["c_work", "sales", "personal finance", "direct sales", "", "general"]) assert.equal(isDirectRequest(said), false, said);

  await channel("C_WORK");
  await upsertChannelEntry("D_THEIRS", { name: "D_THEIRS", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("D_THEIRS")).slug, { isDM: true, dmUserId: "U_NOPE" });
  const f = fixture();
  await assert.rejects(f.service.resolveChannel("direct messages", f.me), /no direct message with the agent yet/, "another person's direct message is never theirs");
  await upsertChannelEntry("D_MINE", { name: "D_MINE", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("D_MINE")).slug, { isDM: true, dmUserId: "U_MINE" });
  for (const said of ["direct messages", "my DM", "mesajele directe", "Personal conversation with Tiberiu"]) assert.equal((await f.service.resolveChannel(said, f.me)).channelId, "D_MINE", said);
  await assert.rejects(f.service.resolveChannel("direct messages"), /Give a conversation id or a channel name/, "without a person there is no own direct message");
  await assert.rejects(f.service.resolveChannel("d_mine", f.me), /No channel named/, "a direct message is still not a channel name");
  // A real channel called "personal" is that channel.
  await channel("C_PERSONAL"); await upsertChannelEntry("C_PERSONAL", { name: "personal", type: "channel" });
  assert.equal((await f.service.resolveChannel("personal", f.me)).channelId, "C_PERSONAL");
  assert.equal((await f.service.resolveChannel("my DM", f.me)).channelId, "D_MINE");
  // The list narrowed to the direct message shows its threads.
  const listed = await f.service.list(f.me, { status: "all", channel: "direct messages" });
  assert.deepEqual(listed.conversations.map((row) => row.id), ["D_MINE:33.000001"]);
});

test("a person with a direct message on two chat systems names the one they mean", async () => {
  await upsertChannelEntry("D_MINE", { name: "D_MINE", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("D_MINE")).slug, { isDM: true, dmUserId: "U_MINE" });
  await upsertChannelEntry("teams:a:dm-me", { name: "Tiberiu", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("teams:a:dm-me")).slug, { isDM: true, dmUserId: "29:me" });
  const f = linked();
  await assert.rejects(f.service.resolveChannel("direct messages", f.me), /on Slack and Microsoft Teams\. Name the chat system too\./);
  assert.equal((await f.service.resolveChannel("direct messages on teams", f.me)).channelId, "teams:a:dm-me");
  assert.equal((await f.service.resolveChannel("my DM (slack)", f.me)).channelId, "D_MINE");
});

test("a chat system without a registered surface is refused in words, and only delegated origins are admitted", async () => {
  for (const platform of ["slack", "googlechat", "msteams"]) assert.equal(hasConversationSurface(platform), true, platform);
  assert.deepEqual(conversationPlatforms(), ["slack", "googlechat", "msteams"], "every chat system the gateway speaks has a surface");
  assert.equal(hasConversationSurface("irc"), false);
  assert.throws(() => conversationSurface("irc"), (error: any) => error.status === 501 && error.code === "surface_unavailable" && /not available on irc yet/.test(error.message));
  assert.throws(() => registerConversationSurface("broken", { access: async () => ({}) } as any), /missing connection\(\)/);
  // A conversation on a chat system the person has no account on is not theirs to open.
  const f = fixture({ access: undefined, readThread: undefined });
  await upsertChannelEntry("teams:19:abc@thread.tacv2", { name: "Teams channel", type: "channel" });
  await assert.rejects(f.service.admit(f.me, "teams:19:abc@thread.tacv2", "1"), (error: any) => error.status === 403);
  assert.equal(conversationService(), conversationService(), "the daemon has one shared service");

  assert.equal(isDelegatedOrigin(VOICE_CALL_ORIGIN), true); assert.equal(isDelegatedOrigin("slack"), false); assert.equal(isDelegatedOrigin(""), false);
  assert.ok(DELEGATED_ORIGINS.includes(VOICE_CALL_ORIGIN));
  assert.throws(() => reserveDelegatedTurn(createRunQueue(), { id: "run-x", channelId: "C_WORK", threadKey: "1.000001", authorId: "U_MINE", slug: "c-work", workspaceId: "", isDM: false, text: "x", origin: "schedule" }), /not a delegated request origin/);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM active_runs WHERE id=?").get("run-x").n, 0);
});

// One person with an account on two chat systems, linked by an administrator.
const TEAMS = "teams:19:abc@thread.tacv2";
const TEAMS_ROWS = [{ channel_id: TEAMS, thread_ts: "1700000000001", title: "Quarter close", channelName: "finance", status: "waiting", last_message_ms: 3_500 }];
function linked(overrides: Overrides = {}) {
  const live: Record<string, boolean> = { slack: true, msteams: true };
  const asked: Array<[string, string]> = [];
  const f = fixture({
    identities: async (userId: string) => userId === "U_MINE" ? [{ userId: "U_MINE", platform: "slack" }, { userId: "29:me", platform: "msteams" }]
      : userId === "29:me" ? [{ userId: "29:me", platform: "msteams" }, { userId: "U_MINE", platform: "slack" }] : [{ userId, platform: "slack" }],
    connection: (platform: string) => live[platform] ? { client: { via: platform }, workspaceId: platform === "slack" ? "T_WORK" : "", botUserId: platform === "slack" ? "U_BOT" : "" } : null,
    access: async (client: any, userId: string) => {
      asked.push([String(client?.via || "own"), userId]);
      return { user: { approved: ["U_MINE", "29:me"].includes(userId), isAdmin: false },
        // Each account is asked about its own chat system's conversations only.
        allows: (entry: any, threadKey = "") => (String(entry.channelId).startsWith("teams:") ? userId === "29:me" : userId === "U_MINE") && f.allowedThreads.has(`${entry.channelId}:${threadKey}`) };
    },
    snapshot: async (_client: unknown, owner: string) => ({ rows: owner === "U_MINE" ? ROWS.filter((row) => row.status !== "done") : owner === "29:me" ? TEAMS_ROWS : [] }),
    ...overrides,
  });
  f.allowedThreads.add(`${TEAMS}:1700000000001`); f.allowedThreads.add(`${TEAMS}:`);
  return { ...f, live, asked };
}

test("a person's list is their conversations on every chat system they have an account on, each named with its chat system", async () => {
  const f = linked();
  const listed = await f.service.list(f.me);
  assert.deepEqual(listed.conversations.map((row) => [row.id, row.channel]), [
    [`${TEAMS}:1700000000001`, "#finance · Microsoft Teams"], ["C_WORK:55.000001", "#c_work · Slack"], ["C_SALES:44.000001", "#c_sales · Slack"]]);
  assert.equal(listed.unavailable, false);
  // Asked from the other side of the link, the same person has the same conversations.
  const fromTeams = await f.service.list({ client: { via: "msteams" }, userId: "29:me", name: "Tiberiu" });
  assert.deepEqual(fromTeams.conversations.map((row) => row.id).sort(), listed.conversations.map((row) => row.id).sort());
  // A channel may be named with its chat system; an unlinked person sees no chat-system names.
  assert.deepEqual((await f.service.list(f.me, { channel: "finance · Microsoft Teams" })).conversations.map((row) => row.id), [`${TEAMS}:1700000000001`]);
  assert.deepEqual((await f.service.list(f.me, { channel: "c_work (slack)" })).conversations.map((row) => row.id), ["C_WORK:55.000001"]);
  assert.equal((await fixture().service.list(fixture().me)).conversations[0].channel, "#c_work");

  // A chat system that is down hides only its own conversations, and the list says so.
  f.live.msteams = false;
  const partial = await f.service.list(f.me);
  assert.deepEqual(partial.conversations.map((row) => row.id), ["C_WORK:55.000001", "C_SALES:44.000001"]);
  assert.equal(partial.unavailable, true);
  // One failing chat system never hides the others; when every one fails, the failure is the answer.
  f.live.msteams = true;
  const flaky = linked({ snapshot: async (_client: unknown, owner: string) => { if (owner === "29:me") throw new Error("roster down"); return { rows: ROWS.slice(0, 1) }; } });
  const kept = await flaky.service.list(flaky.me);
  assert.deepEqual([kept.conversations.length, kept.unavailable], [1, true]);
  await assert.rejects(linked({ snapshot: async () => { throw new Error("all down"); } }).service.list(f.me), /all down/);
});

test("a conversation on another chat system is opened as the account the person holds there, through that system's connection", async () => {
  await upsertChannelEntry(TEAMS, { name: "finance", type: "channel" });
  const entry = await channel();
  const f = linked();
  const admitted = await f.service.admit(f.me, TEAMS, "1700000000001");
  assert.deepEqual({ userId: admitted.actor.userId, client: admitted.actor.client, name: admitted.actor.name }, { userId: "29:me", client: { via: "msteams" }, name: "Tiberiu" });
  assert.deepEqual(f.asked.at(-1), ["msteams", "29:me"], "the Slack account is never asked about a Teams conversation");
  // In their own chat system the person acts as themselves, with their own client.
  assert.equal((await f.service.admit(f.me, "C_WORK", "55.000001")).actor, f.me);
  // From the Teams side, a Slack conversation is opened as the linked Slack account.
  const reverse = await f.service.admit({ client: { via: "msteams" }, userId: "29:me", name: "Tiberiu" }, "C_WORK", "55.000001");
  assert.deepEqual({ userId: reverse.actor.userId, client: reverse.actor.client, workspaceId: reverse.actor.workspaceId, botUserId: reverse.actor.botUserId },
    { userId: "U_MINE", client: { via: "slack" }, workspaceId: "T_WORK", botUserId: "U_BOT" });

  // The request is posted, queued and run as the admitted account.
  const request = { runId: "run-x1", origin: VOICE_CALL_ORIGIN, channelId: "C_WORK", slug: entry.slug, isDM: false, threadKey: "55.000001",
    shown: "Ship it", text: "Ship it", taskKind: "voice-task", answerAccess: "voice" as const, words: WORDS };
  const reservation = f.service.reserve(reverse.actor, request);
  assert.equal(reservation.accepted, true);
  const outcome = await f.service.run(reverse.actor, request, reservation as any);
  await f.service.release(reservation as any, "run-x1");
  assert.equal((outcome as { failure?: string }).failure, "");
  assert.equal(f.runs[0].authorId, "U_MINE"); assert.equal(f.runs[0].workspaceId, "T_WORK");
  assert.equal(f.recorded[0].userId, "U_MINE");

  // The linked account must itself be allowed in: a link is reach, never access.
  f.allowedThreads.delete(`${TEAMS}:1700000000001`);
  await assert.rejects(f.service.admit(f.me, TEAMS, "1700000000001", "Not yours."), (error: any) => error.status === 403 && error.message === "Not yours.");
  // While the conversation's chat system is down the refusal says so instead of "not authorized".
  f.allowedThreads.add(`${TEAMS}:1700000000001`); f.live.msteams = false;
  await assert.rejects(f.service.admit(f.me, TEAMS, "1700000000001"), (error: any) => error.status === 503 && /Microsoft Teams is not connected right now/.test(error.message));
  // An unlinked person has no account there at all.
  await assert.rejects(fixture().service.admit(fixture().me, TEAMS, "1700000000001"), (error: any) => error.status === 403);
});

test("a link is asked again at every step: removed, the linked account stops reading and running at once", async () => {
  const entry = await channel();
  let stands = true;
  const f = linked({ identities: async (userId: string) => userId === "29:me" && stands ? [{ userId: "29:me", platform: "msteams" }, { userId: "U_MINE", platform: "slack" }]
    : [{ userId, platform: userId === "29:me" ? "msteams" : "slack" }] });
  const asker = { client: { via: "msteams" }, userId: "29:me", name: "Tiberiu" };
  const { actor } = await f.service.admit(asker, "C_WORK", "55.000001");
  assert.deepEqual([actor.userId, actor.requestedBy], ["U_MINE", "29:me"], "the acting account remembers who asked through it");

  // What a restart needs is saved with the request: who asked, and what the engine was to receive.
  const request = { runId: "run-l1", origin: VOICE_CALL_ORIGIN, channelId: "C_WORK", slug: entry.slug, isDM: false, threadKey: "55.000001",
    shown: "Ship it", text: "Ship it\n\n[note for the engine]", taskKind: "voice-task", answerAccess: "voice" as const, words: WORDS };
  const reservation = f.service.reserve(actor, request);
  assert.equal(reservation.accepted, true);
  const saved = JSON.parse(getDb().prepare("SELECT data FROM active_runs WHERE id=?").get("run-l1").data);
  assert.deepEqual([saved.authorId, saved.requestedBy, saved.text, saved.engineText], ["U_MINE", "29:me", "Ship it", "Ship it\n\n[note for the engine]"]);
  assert.equal((await f.service.messages(actor, "C_WORK", "55.000001")).messages.length, 3);

  // An administrator removes the link while the request waits and a call is still open.
  stands = false;
  await assert.rejects(f.service.messages(actor, "C_WORK", "55.000001"), (error: any) => error.status === 403);
  assert.equal(await f.service.allowed(actor, entry, "C_WORK", "55.000001"), false);
  const outcome: any = await f.service.run(actor, request, reservation as any);
  await f.service.release(reservation as any, "run-l1");
  assert.equal(outcome.result, null); assert.match(outcome.failure, /caller no longer has access to this thread/);
  assert.equal(f.runs.length, 0, "nothing runs as an account the person is no longer linked to");
  await assert.rejects(f.service.admit(asker, "C_WORK", "55.000001"), (error: any) => error.status === 403);
  // The person's own account is untouched by a link they do not act through.
  assert.equal((await f.service.admit(f.me, "C_WORK", "55.000001")).actor.requestedBy, undefined);
  const own = f.service.reserve(f.me, { ...request, runId: "run-l2", text: () => "built later" });
  const plain = JSON.parse(getDb().prepare("SELECT data FROM active_runs WHERE id=?").get("run-l2").data);
  assert.deepEqual([plain.requestedBy, plain.engineText], [undefined, undefined]);
  await f.service.release(own as any, "run-l2");
});

test("access that cannot be checked is neither a yes nor a refusal: the person is told to try again and a waiting request says why", async () => {
  const entry = await channel();
  let readable = false;
  const f = fixture({ access: async (_client: unknown, userId: string) => ({ user: { approved: userId === "U_MINE", isAdmin: false },
    allows: () => readable, unavailable: !readable }) });
  await assert.rejects(f.service.admit(f.me, "C_WORK", "55.000001"), (error: any) => error.status === 503 && /Slack could not confirm your access right now\. Try again in a moment\./.test(error.message));
  await assert.rejects(f.service.read(f.me, "C_WORK", "55.000001"), (error: any) => error.status === 503);
  assert.equal(await f.service.allowed(f.me, entry, "C_WORK", "55.000001"), false, "never admitted on an unanswered question");
  const request = { runId: "run-u1", origin: VOICE_CALL_ORIGIN, channelId: "C_WORK", slug: entry.slug, isDM: false, threadKey: "55.000001",
    shown: "Deploy", text: "Deploy", taskKind: "voice-task", answerAccess: "voice" as const, words: WORDS };
  const reservation = reserve(f, request);
  const outcome: any = await f.service.run(f.me, request, reservation);
  await f.service.release(reservation, "run-u1");
  assert.match(outcome.failure, /caller's access to this thread could not be confirmed right now/);
  assert.equal(f.runs.length, 0);
  readable = true;
  assert.equal((await f.service.admit(f.me, "C_WORK", "55.000001")).actor, f.me);
});

test("a channel is searched only on the person's chat systems, and the same name on two of them asks which", async () => {
  await channel("C_GENERAL"); await upsertChannelEntry("teams:19:gen@thread.tacv2", { name: "c_general", type: "channel" });
  await upsertChannelEntry("gchat:spaces/AAA", { name: "launch", type: "channel" });
  const f = linked();
  await assert.rejects(f.service.resolveChannel("c_general", f.me), /Several channels match "c_general": #c_general · Slack, #c_general · Microsoft Teams\. Name the chat system too\./);
  assert.equal((await f.service.resolveChannel("c_general · Microsoft Teams", f.me)).channelId, "teams:19:gen@thread.tacv2");
  assert.equal((await f.service.resolveChannel("c_general on slack", f.me)).channelId, "C_GENERAL");
  assert.equal((await f.service.resolveChannel("#c_general (teams)", f.me)).channelId, "teams:19:gen@thread.tacv2");
  await assert.rejects(f.service.resolveChannel("launch", f.me), /No channel named "launch"/, "a chat system the person has no account on is not searched");
  assert.equal((await f.service.resolveChannel("launch")).channelId, "gchat:spaces/AAA");
  // A person on one chat system is never asked to name it.
  assert.equal((await fixture().service.resolveChannel("c_general", fixture().me)).channelId, "C_GENERAL");
});

test("posts in a conversation are written as Markdown and sent in its own markup", async () => {
  const f = fixture();
  await f.service.say(f.me, "C_WORK", "55.000001", "📞 **Tiberiu** joined this thread by voice call.");
  assert.deepEqual(f.posted[0], { conversationId: "C_WORK", threadKey: "55.000001", text: "📞 *Tiberiu* joined this thread by voice call." });
  assert.equal(f.service.format("teams:19:abc@thread.tacv2", "**bold**").includes("bold"), true);
  assert.notEqual(f.service.format("teams:19:abc@thread.tacv2", "**bold**"), f.service.format("C_WORK", "**bold**"), "each chat system has its own markup");
});

test("the gateway core reaches conversations only through the surface: no Slack import in the service, the admission or voice", () => {
  const root = path.resolve(import.meta.dirname, "..", "src", "gateway");
  const files = ["conversations.ts", "delegated-turn.ts", ...fs.readdirSync(path.join(root, "voice")).map((name) => path.join("voice", name))];
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.doesNotMatch(source, /from\s+["'](?:\.\.\/)+slack\//, `${file} imports a Slack module`);
  }
});

test("a channel named in full lists that channel alone, not the channels whose names contain it", async () => {
  const rows = [
    { channel_id: "C_BASH", thread_ts: "1.000001", title: "In bash", channelName: "qa-bash", status: "idle", last_message_ms: 3 },
    { channel_id: "C_BASHX", thread_ts: "2.000001", title: "In bash-x", channelName: "qa-bash-x", status: "idle", last_message_ms: 2 },
    { channel_id: "C_OTHER", thread_ts: "3.000001", title: "Elsewhere", channelName: "notes", status: "idle", last_message_ms: 1 },
  ];
  const f = fixture({ snapshot: async () => ({ rows }) });
  assert.deepEqual((await f.service.list(f.me, { channel: "#qa-bash" })).conversations.map((row: any) => row.id), ["C_BASH:1.000001"], "the full name is that channel only");
  assert.deepEqual((await f.service.list(f.me, { channel: "qa-bash-x" })).conversations.map((row: any) => row.id), ["C_BASHX:2.000001"]);
  assert.deepEqual((await f.service.list(f.me, { channel: "C_BASH" })).conversations.map((row: any) => row.id), ["C_BASH:1.000001"], "an id is exact too");
  assert.deepEqual((await f.service.list(f.me, { channel: "bash" })).conversations.map((row: any) => row.id), ["C_BASH:1.000001", "C_BASHX:2.000001"], "part of a name still finds every channel holding it");
});
