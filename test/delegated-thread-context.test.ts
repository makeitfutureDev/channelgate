// A delegated request (a voice call's task, a request sent from a person's direct message) is a
// turn in someone's thread that nobody typed there. Its session may be new for its author — the
// thread never had one, or it belongs to another lane (an admin's thread asked into by a member),
// another harness — and then it must be handed the thread's earlier messages exactly as a typed
// message's turn is: the excerpt up front when the thread never had a session, otherwise a lazy
// fetcher the run core calls when it does not resume. Proven on the conversation service for
// Slack's row shape and for the surface Microsoft Teams and Google Chat share.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { saveSession } = await load("../src/gateway/sessions.js");
const { setThreadClean } = await load("../src/gateway/thread-engine.js");
const { createConversationService } = await import("../src/gateway/conversations.ts");
const { createThreadConversationSurface } = await import("../src/platforms/thread-conversation-surface.ts");
const { delegatedExcerpt, delegatedThreadContext } = await import("../src/gateway/delegated-thread-context.ts");
const { DM_REQUEST_ORIGIN, VOICE_CALL_ORIGIN } = await import("../src/gateway/delegated-turn.ts");

const WORDS = Object.freeze({ icon: "💬", via: "via direct message", request: "request", task: "request from a direct message", queued: "request", who: "requester", intermediary: "request" });
const THREAD = "1797107044.422629";
const REQUEST_TS = "1797107300.000100";

async function channel(id = "C_HOST") {
  await upsertChannelEntry(id, { name: `#${id.toLowerCase()}`, type: "channel" });
  const entry = await getChannelEntry(id);
  await saveChannelMeta(entry.slug, { access: "approved" });
  return entry;
}

// Slack's rows: the admin's question, the agent's answer, then the request the service posts, then
// a later message someone wrote while the request waited. Only the first two are "earlier".
const SLACK_ROWS = [
  { ts: THREAD, id: THREAD, at: 1797107044_423, from: "U_ADMIN", text: "Which shell does this channel use?" },
  { ts: "1797107060.000200", id: "1797107060.000200", at: 1797107060_000, from: "agent", text: "It runs bash 5.2 in the container." },
  { ts: REQUEST_TS, id: REQUEST_TS, at: 1797107300_000, from: "U_MEMBER", text: "Summarize this thread" },
  { ts: "1797107310.000300", id: "1797107310.000300", at: 1797107310_000, from: "U_ADMIN", text: "Posted after the request" },
];

function fixture(overrides: Record<string, unknown> = {}) {
  const runs: any[] = [], reads: number[] = [];
  const service = createConversationService({
    runner: async (args: any) => { runs.push(args); return { content: "Done.", engine: "claude" }; },
    queue: createRunQueue(), record: async () => {},
    post: async () => ({ messageId: REQUEST_TS }),
    progress: () => null, directory: async () => null, deliver: async () => {},
    access: async (_client: unknown, userId: string) => ({ user: { approved: userId === "U_MEMBER", isAdmin: false }, allows: () => true }),
    readThread: async (_client: unknown, _channel: string, _thread: string, { limit = 40 }: { limit?: number } = {}) => { reads.push(limit); return SLACK_ROWS.slice(-limit); },
    recordRequest: async () => true,
    now: () => 1797107299_000,
    ...overrides,
  });
  const member = { client: {}, userId: "U_MEMBER", name: "Member", workspaceId: "T1", botUserId: "U_BOT" };
  return { service, member, runs, reads };
}

async function send(f: ReturnType<typeof fixture>, entry: any, extra: Record<string, unknown> = {}) {
  const request = { runId: `dm:${Math.random()}`, origin: DM_REQUEST_ORIGIN, channelId: "C_HOST", slug: entry.slug, isDM: false, threadKey: THREAD,
    shown: "Summarize this thread", text: "Summarize this thread\n\n[note]", taskKind: "dm-request", answerAccess: "delegated" as const, words: WORDS, ...extra };
  const reservation = f.service.reserve(f.member, request);
  if (!reservation.accepted) throw new Error("not accepted");
  const outcome = await f.service.run(f.member, request, reservation);
  await f.service.release(reservation, request.runId);
  return outcome;
}

beforeEach(async () => {
  for (const table of ["channels", "channel_meta", "active_runs", "turn_answers", "sessions", "thread_overrides"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("U_MEMBER", { approved: true, isAdmin: false, name: "Member" });
  await setUser("U_ADMIN", { approved: true, isAdmin: true, name: "Admin" });
});

test("a delegated request into a thread that never had a session starts with the thread's earlier messages, cut at the request", async () => {
  const entry = await channel();
  const f = fixture();
  const outcome: any = await send(f, entry);
  assert.equal(outcome.failure, "");
  assert.equal(f.runs.length, 1);
  const text = String(f.runs[0].text);
  assert.match(text, /^\[Thread context — the earlier messages of this EXISTING Slack thread/);
  assert.match(text, /Admin: Which shell does this channel use\?/, "a person is named from the gateway's own record");
  assert.match(text, /Agent: It runs bash 5\.2 in the container\./);
  assert.doesNotMatch(text, /Posted after the request/, "nothing posted after the request is earlier");
  assert.equal(text.match(/Summarize this thread/g)?.length, 1, "the request itself is not replayed");
  assert.ok(text.endsWith("[End of earlier thread context.]\n\nSummarize this thread\n\n[note]"), "the request follows the excerpt");
  assert.equal(f.runs[0].getFallbackContext, null, "carried up front, so never a second time");
});

test("a thread with a session gets no excerpt up front, only the lazy fetcher the run core calls for a fresh session", async () => {
  const entry = await channel();
  // The thread was answered before (in the admin lane, say): its session row exists.
  await saveSession(entry.slug, THREAD, "admin-session", "claude", null, JSON.stringify({ backend: "container", scope: "admin" }));
  const f = fixture();
  await send(f, entry);
  assert.equal(f.runs[0].text, "Summarize this thread\n\n[note]", "a resumed session already holds the thread: nothing is added twice");
  assert.deepEqual(f.reads, [], "nothing is read unless the run core asks");
  assert.equal(typeof f.runs[0].getFallbackContext, "function");
  const replay = await f.runs[0].getFallbackContext();
  assert.match(replay, /Admin: Which shell does this channel use\?/);
  assert.match(replay, /Agent: It runs bash 5\.2/);
  assert.doesNotMatch(replay, /Posted after the request|Summarize this thread/);
});

test("a /clean session, a thread the request opened, and a failed read add nothing", async () => {
  const entry = await channel();
  await setThreadClean(entry.slug, THREAD, true);
  const clean = fixture();
  await send(clean, entry);
  assert.equal(clean.runs[0].text, "Summarize this thread\n\n[note]");
  assert.equal(clean.runs[0].getFallbackContext, null);
  await setThreadClean(entry.slug, THREAD, false);

  const opened = fixture();
  await send(opened, entry, { posted: true });
  assert.equal(opened.runs[0].text, "Summarize this thread\n\n[note]", "the request is the thread's first message");
  assert.equal(opened.runs[0].getFallbackContext, null);
  assert.deepEqual(opened.reads, []);

  const failing = fixture({ readThread: async () => { throw Object.assign(new Error("missing scope"), { status: 403 }); } });
  const outcome: any = await send(failing, entry);
  assert.equal(outcome.failure, "", "a read that fails never fails the request");
  assert.equal(failing.runs[0].text, "Summarize this thread\n\n[note]");
});

test("a request posted before a restart is cut at the time it was accepted", async () => {
  const entry = await channel();
  const f = fixture();
  await send(f, entry, { posted: true, requestedAt: 1797107299_000, origin: VOICE_CALL_ORIGIN, taskKind: "voice-task", answerAccess: "voice" });
  const text = String(f.runs[0].text);
  assert.match(text, /Agent: It runs bash 5\.2/);
  assert.doesNotMatch(text, /Posted after the request/);
  assert.equal(text.match(/Summarize this thread/g)?.length, 1);
});

test("the excerpt cuts at the request's own message first, else at the time it was posted", () => {
  const rows = [{ id: "a", at: 1_000, sender: "Ann", text: "one" }, { id: "req", at: 5_000, sender: "Bob", text: "request" }, { id: "b", at: 4_000, sender: "Ann", text: "late but out of order" }];
  const byId = delegatedExcerpt(rows, { label: "Slack", cut: { messageId: "req", atMs: 9_999 } });
  assert.match(byId, /Ann: one/); assert.doesNotMatch(byId, /Bob: request|late but/);
  const byTime = delegatedExcerpt(rows, { label: "Slack", cut: { messageId: "unknown", atMs: 4_500 } });
  assert.match(byTime, /Ann: one/); assert.match(byTime, /late but out of order/); assert.doesNotMatch(byTime, /Bob: request/);
  assert.equal(delegatedExcerpt(rows.slice(1, 2), { label: "Slack", cut: { messageId: "req" } }), "");
});

test("a slow read is bounded and leaves the turn as it was", async () => {
  const warnings: string[] = [];
  const context = await delegatedThreadContext({ slug: "s", threadKey: "t", label: "Slack", cut: { atMs: 1 }, timeoutMs: 20,
    read: () => new Promise(() => {}), hasSession: () => false, isClean: () => false, log: { warn: (line: string) => { warnings.push(line); } } });
  assert.equal(context.text, "");
  assert.equal(typeof context.fallback, "function", "an empty excerpt still leaves the run core its fetcher");
  assert.match(warnings[0], /delegated request skipped on Slack \(timeout\)/);
});

const SYSTEMS = [
  { platform: "msteams", label: "Microsoft Teams", channel: "teams:19:abc@thread.tacv2", thread: "1700000000001", me: "29:me", native: (key: string) => /^\d+$/.test(key) ? key : "" },
  { platform: "googlechat", label: "Google Chat", channel: "gchat:spaces/AAA", thread: "spaces/AAA/threads/t1", me: "users/111", native: (key: string) => key.includes("/threads/") ? key : "" },
];

for (const system of SYSTEMS) {
  test(`${system.label}: the shared surface's rows give a delegated request the same earlier messages, cut at its own message`, async () => {
    const entry = await channel(system.channel);
    await setUser(system.me, { approved: true, isAdmin: false, name: "Member", platform: system.platform });
    const requestId = system.platform === "googlechat" ? "spaces/AAA/messages/req" : "1700000000500";
    const history = [
      { id: "r1", createTime: "2026-12-12T20:24:00Z", sender: "Admin", text: "Which shell does this channel use?" },
      { id: "r2", createTime: "2026-12-12T20:24:10Z", sender: "Agent [app]", fromApp: true, text: "It runs bash 5.2 in the container." },
      { id: requestId, createTime: "2026-12-12T20:28:40Z", sender: "Member", text: "Summarize this thread" },
      { id: "r4", createTime: "2026-12-12T20:28:45Z", sender: "Admin", text: "Posted after the request" },
    ];
    const asked: any[] = [];
    const connector = { platform: system.platform, ready: () => true, threadFor: system.native, supportsThreads: () => true,
      post: async () => ({ messageId: requestId, conversationId: system.channel, threadKey: system.thread }),
      readHistory: async (args: any) => { asked.push(args); return history; } };
    const surface = createThreadConversationSurface({ platform: system.platform, connector: () => connector, workspaceContext: async () => ({ userIsAdmin: false }) });
    const runs: any[] = [];
    const service = createConversationService({
      runner: async (args: any) => { runs.push(args); return { content: "Done.", engine: "codex" }; },
      queue: createRunQueue(), record: async () => {}, post: async () => ({ messageId: requestId }),
      progress: () => null, directory: async () => null, deliver: async () => {}, recordRequest: async () => true,
      access: async () => ({ user: { approved: true, isAdmin: false }, allows: () => true }),
      readThread: surface.readThread, now: () => Date.parse("2026-12-12T20:28:39Z"),
    });
    const member = { client: connector, userId: system.me, name: "Member" };
    const request = { runId: `dm:${system.platform}`, origin: DM_REQUEST_ORIGIN, channelId: system.channel, slug: entry.slug, isDM: false, threadKey: system.thread,
      shown: "Summarize this thread", text: "Summarize this thread", taskKind: "dm-request", answerAccess: "delegated" as const, words: WORDS };
    const reservation = service.reserve(member, request);
    assert.ok(reservation.accepted);
    await service.run(member, request, reservation);
    await service.release(reservation, request.runId);
    const text = String(runs[0].text);
    assert.match(text, new RegExp(`^\\[Thread context — the earlier messages of this EXISTING ${system.label} thread`));
    assert.match(text, /Admin: Which shell does this channel use\?/);
    assert.match(text, /Agent: It runs bash 5\.2 in the container\./, "the app's own messages are the agent's");
    assert.doesNotMatch(text, /Posted after the request/);
    assert.equal(text.match(/Summarize this thread/g)?.length, 1);
    assert.equal(asked[0].threadKey, system.thread, "the thread is read through the chat system's own reader");
  });
}
