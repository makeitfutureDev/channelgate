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
const { conversationSurface, hasConversationSurface, registerConversationSurface } = await import("../src/platforms/conversation-surface.ts");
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
  for (const table of ["channels", "channel_meta", "active_runs"]) getDb().exec(`DELETE FROM ${table}`);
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
  assert.deepEqual({ ...f.recorded[0], assertCurrent: undefined }, { channelId: "C_WORK", threadKey: "55.000001", messageId: "100.000100", userId: "U_MINE", assertCurrent: undefined });
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].authorId, "U_MINE"); assert.equal(f.runs[0].origin, VOICE_CALL_ORIGIN); assert.equal(f.runs[0].workspaceId, "T_WORK");
  assert.equal(f.runs[0].text, "Run the tests\n\n[note]", "the engine text is resolved when the request leaves the queue");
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
  assert.deepEqual(f.indexed[0], { channelId: "C_WORK", slug: entry.slug, threadKey: "100.000100", creatorId: "U_MINE", botUserId: "U_BOT", title: "Start the audit" });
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

test("a chat system without a registered surface is refused in words, and only delegated origins are admitted", async () => {
  assert.equal(hasConversationSurface("slack"), true);
  assert.equal(hasConversationSurface("msteams"), false);
  assert.throws(() => conversationSurface("msteams"), (error: any) => error.status === 501 && error.code === "surface_unavailable" && /not available on msteams yet/.test(error.message));
  assert.throws(() => registerConversationSurface("broken", { access: async () => ({}) } as any), /missing snapshot\(\)/);
  const f = fixture({ access: undefined, readThread: undefined });
  await upsertChannelEntry("teams:19:abc@thread.tacv2", { name: "Teams channel", type: "channel" });
  await assert.rejects(f.service.admit(f.me, "teams:19:abc@thread.tacv2", "1"), (error: any) => error.code === "surface_unavailable");
  assert.equal(conversationService(), conversationService(), "the daemon has one shared service");

  assert.equal(isDelegatedOrigin(VOICE_CALL_ORIGIN), true); assert.equal(isDelegatedOrigin("slack"), false); assert.equal(isDelegatedOrigin(""), false);
  assert.ok(DELEGATED_ORIGINS.includes(VOICE_CALL_ORIGIN));
  assert.throws(() => reserveDelegatedTurn(createRunQueue(), { id: "run-x", channelId: "C_WORK", threadKey: "1.000001", authorId: "U_MINE", slug: "c-work", workspaceId: "", isDM: false, text: "x", origin: "schedule" }), /not a delegated request origin/);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM active_runs WHERE id=?").get("run-x").n, 0);
});

test("the gateway core reaches conversations only through the surface: no Slack import in the service, the admission or voice", () => {
  const root = path.resolve(import.meta.dirname, "..", "src", "gateway");
  const files = ["conversations.ts", "delegated-turn.ts", ...fs.readdirSync(path.join(root, "voice")).map((name) => path.join("voice", name))];
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.doesNotMatch(source, /from\s+["'](?:\.\.\/)+slack\//, `${file} imports a Slack module`);
  }
});
