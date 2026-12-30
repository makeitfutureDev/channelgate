// The shared post-turn hooks (src/gateway/turn-hooks.ts): the run audit events and the background
// memory review every chat system's foreground turn reaches the same way. Unit tests of the module,
// then the Teams and Google Chat turn and Slack's refusal driving it for real.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
const hooks = await import("../src/gateway/turn-hooks.ts");
const { readEvents } = await import("../src/util/logger.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { setThreadClean } = await import("../src/gateway/thread-engine.js");
const inbound = await import("../src/platforms/inbound.js");
const ingestModule = await import("../src/platforms/ingest.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");

type Row = Record<string, unknown>;
// The JavaScript factories infer narrow option types from their defaults.
const makeInbound = inbound.makeInbound as (fields: Row) => Row;
const createIngest = ingestModule.createIngest as unknown as (options: Row) => (message: Row) => Promise<{ result?: Row; error?: unknown; skipped?: string }>;
const turn = { channelId: "C_HOOKS", authorId: "U_HOOKS", slug: "hooks" };
const eventsFor = (channel: string, event: string): Row[] =>
  (readEvents({ limit: 2000 }) as Row[]).filter(row => row.event === event && row.channel === channel);
function recorder() {
  const rows: Array<[string, Row]> = [];
  return { rows, log: async (event: string, fields: Row) => { rows.push([event, fields]); } };
}

test("run_start, run_done and run_error keep the field shape the Audit feed reads", async () => {
  const { rows, log } = recorder();
  await hooks.logRunStart(turn, { files: 2 }, log);
  await hooks.logRunStart(turn, { files: 3, carried: 1 }, log);
  await hooks.logRunDone(turn, { costUSD: 0.25, durationMs: 1200, content: "ignored" } as Row, log);
  const failure = Object.assign(new Error("engine died"), { details: { engine: "codex", exitCode: 137, processEnded: true, stdout: "never copied" } });
  await hooks.logRunError(turn, failure, log);

  assert.deepEqual(rows[0], ["run_start", { channel: "C_HOOKS", author: "U_HOOKS", slug: "hooks", files: 2 }]);
  assert.deepEqual(rows[1], ["run_start", { channel: "C_HOOKS", author: "U_HOOKS", slug: "hooks", files: 3, carried: 1 }]);
  assert.deepEqual(rows[2], ["run_done", { channel: "C_HOOKS", author: "U_HOOKS", slug: "hooks", costUSD: 0.25, durationMs: 1200 }]);
  const [name, error] = rows[3];
  assert.equal(name, "run_error");
  assert.deepEqual(Object.keys(error).slice(0, 5), ["channel", "author", "slug", "error", "engine"]);
  assert.equal(error.error, "engine died");
  assert.equal(error.engine, "codex");
  assert.equal(error.exitCode, 137);
  assert.equal(error.processEnded, true);
  assert.equal(JSON.stringify(error).includes("never copied"), false, "only the named outcome facts are kept");
});

test("the events land in the events table under the turn's conversation, person and folder", async () => {
  const where = { channelId: "gchat:spaces/HOOKS_DB", authorId: "ana@example.com", slug: "hooks-db" };
  await hooks.logRunStart(where, { files: 0 });
  await hooks.logRunDone(where, { costUSD: 0.01, durationMs: 5 });
  await hooks.logRunError(where, new Error("boom"));
  await hooks.logUnauthorizedMessage(where, "googlechat");
  const row = (event: string) => eventsFor("gchat:spaces/HOOKS_DB", event)[0];
  assert.partialDeepStrictEqual(row("run_start"), { author: "ana@example.com", slug: "hooks-db", files: 0 });
  assert.equal("carried" in row("run_start"), false);
  assert.partialDeepStrictEqual(row("run_done"), { author: "ana@example.com", costUSD: 0.01, durationMs: 5 });
  assert.partialDeepStrictEqual(row("run_error"), { slug: "hooks-db", error: "boom" });
  assert.partialDeepStrictEqual(row("unauthorized_message"), { author: "ana@example.com", slug: "hooks-db", platform: "googlechat" });
});

test("a delivered turn queues the memory review with Slack's eligibility rules", () => {
  const queued: Row[] = [];
  const queue = (args: Row) => { queued.push(args); return "job"; };
  const fetchTranscript = () => "transcript";
  const base = { ...turn, client: { id: "client" }, threadKey: "100.1", meta: { memory: true }, userText: "always answer in German", savedInTurn: false, fetchTranscript };

  assert.equal(hooks.queueTurnMemoryReview(base, queue), "job");
  assert.deepEqual(queued[0], {
    client: base.client, channelId: "C_HOOKS", slug: "hooks", threadKey: "100.1", authorId: "U_HOOKS",
    meta: { memory: true }, userText: "always answer in German", savedInTurn: false, fetchTranscript,
  });

  // A /clean thread is Clean, and Clean means memory off: the review module then refuses it.
  hooks.queueTurnMemoryReview({ ...base, threadClean: true, savedInTurn: true }, queue);
  assert.deepEqual(queued[1].meta, { memory: true, cleanMode: true });
  assert.equal(queued[1].savedInTurn, true);

  // A code channel has a thread to read back only when the person wrote in one.
  assert.equal(hooks.queueTurnMemoryReview({ ...base, codeChannel: true }, queue), null);
  assert.equal(queued.length, 2);
  hooks.queueTurnMemoryReview({ ...base, codeChannel: true, replyThreadKey: "200.1" }, queue);
  assert.equal(queued.length, 3);

  // The notice thread rides along only when it differs from the session's thread key.
  hooks.queueTurnMemoryReview({ ...base, noticeThreadKey: "100.1" }, queue);
  assert.equal("noticeThreadKey" in queued[3], false);
  hooks.queueTurnMemoryReview({ ...base, threadKey: "flat-session-root", noticeThreadKey: "" }, queue);
  assert.equal(queued[4].noticeThreadKey, "");
});

// ── the Teams and Google Chat turn ────────────────────────────────────────────

function chatConnector() {
  const posted: Row[] = [];
  return {
    platform: "googlechat", posted, capabilities: googleChatAdapter.capabilities,
    async post(payload: Row) { posted.push(payload); return { messageId: `m${posted.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async edit() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
    hydrationScope: (message: Row) => message.threadKey ? { threadKey: message.threadKey, triggerIds: [message.messageId] } : null,
    async readHistory() {
      return [
        { id: "earlier", createTime: "2026-12-01T10:00:00Z", sender: "Bo Lee", text: "we deploy on Fridays" },
        { id: "trigger", createTime: "2026-12-01T10:05:00Z", sender: "Ana Pop", text: "the triggering message" },
      ];
    },
  };
}
const chatMessage = (space: string, over: Row = {}) => makeInbound({
  platform: "googlechat", conversationId: `spaces/${space}`, conversationName: `Hooks ${space}`, kind: "channel",
  userId: "hooks-ana@example.com", userName: "Ana Pop", text: "from now on answer in German", mentionsBot: true,
  messageId: "trigger", threadKey: `spaces/${space}/threads/T`, ...over,
});
const quiet = { info() {}, warn() {}, error() {} };

test("a Google Chat turn logs run_start and run_done and queues the memory review after delivery", async () => {
  await setUser("hooks-ana@example.com", { name: "Ana Pop", approved: true });
  const connector = chatConnector();
  const reviews: Row[] = [];
  const ingest = createIngest({
    connector, log: quiet, queueMemoryReview: (args: Row) => { reviews.push(args); return null; },
    run: async () => ({ content: "Verstanden.", engine: "claude", costUSD: 0.02, durationMs: 40 }),
  });
  const result = await ingest(chatMessage("HOOKS_OK"));
  assert.equal(result.result?.content, "Verstanden.");

  const channel = "gchat:spaces/HOOKS_OK";
  const [start] = eventsFor(channel, "run_start");
  assert.partialDeepStrictEqual(start, { author: "hooks-ana@example.com", files: 0 });
  assert.equal(typeof start.slug, "string");
  assert.partialDeepStrictEqual(eventsFor(channel, "run_done")[0], { author: "hooks-ana@example.com", slug: start.slug, costUSD: 0.02, durationMs: 40 });
  assert.equal(eventsFor(channel, "run_error").length, 0);

  assert.equal(reviews.length, 1);
  const [review] = reviews;
  assert.equal(review.client, connector, "the notice is posted through the platform connector");
  assert.equal(review.channelId, channel);
  assert.equal(review.slug, start.slug);
  assert.equal(review.authorId, "hooks-ana@example.com");
  assert.equal(review.threadKey, "spaces/HOOKS_OK/threads/T");
  assert.equal(review.userText, "from now on answer in German");
  assert.equal(review.savedInTurn, false);
  assert.equal((review.meta as Row).platform, "googlechat");
  assert.equal(Boolean((review.meta as Row).cleanMode), false);
  const transcript = await (review.fetchTranscript as () => Promise<string>)();
  assert.match(transcript, /Bo Lee: we deploy on Fridays/);
  assert.doesNotMatch(transcript, /the triggering message/, "the excerpt holds only what came before this message");
  assert.match(transcript, /Ana Pop: from now on answer in German\n\nAssistant:\nVerstanden\.$/);
});

test("a turn in which the model saved memory says so, and a /clean thread is reviewed as memory off", async () => {
  await setUser("hooks-ana@example.com", { name: "Ana Pop", approved: true });
  const reviews: Row[] = [];
  const ingest = createIngest({
    connector: chatConnector(), log: quiet, queueMemoryReview: (args: Row) => { reviews.push(args); return null; },
    run: async (args: Row) => {
      (args.onEvent as (event: Row) => void)({ kind: "tool_use", name: "mcp__gateway__update_channel_memory" });
      return { content: "Saved.", engine: "claude" };
    },
  });
  await ingest(chatMessage("HOOKS_SAVED"));
  assert.equal(reviews[0].savedInTurn, true);

  const slug = String(reviews[0].slug);
  await setThreadClean(slug, "spaces/HOOKS_SAVED/threads/CLEAN", true);
  await ingest(chatMessage("HOOKS_SAVED", { threadKey: "spaces/HOOKS_SAVED/threads/CLEAN", messageId: "clean-1" }));
  assert.equal((reviews[1].meta as Row).cleanMode, true);
});

test("a failed Google Chat turn logs run_error and queues no review; a refused author runs nothing", async () => {
  await setUser("hooks-ana@example.com", { name: "Ana Pop", approved: true });
  const reviews: Row[] = [];
  const ingest = createIngest({
    connector: chatConnector(), log: quiet, queueMemoryReview: (args: Row) => { reviews.push(args); return null; },
    run: async () => { throw Object.assign(new Error("provider unavailable"), { details: { engine: "claude", providerError: true } }); },
  });
  const result = await ingest(chatMessage("HOOKS_FAIL"));
  assert.match(String(result.error), /provider unavailable/);
  const channel = "gchat:spaces/HOOKS_FAIL";
  assert.equal(eventsFor(channel, "run_start").length, 1);
  assert.equal(eventsFor(channel, "run_done").length, 0);
  assert.partialDeepStrictEqual(eventsFor(channel, "run_error")[0], { author: "hooks-ana@example.com", error: "provider unavailable", engine: "claude", providerError: true });
  assert.equal(reviews.length, 0);

  assert.deepEqual(await ingest(chatMessage("HOOKS_FAIL", { userId: "hooks-stranger@example.com", userName: "Stranger", messageId: "s1" })), { skipped: "unauthorized" });
  assert.partialDeepStrictEqual(eventsFor(channel, "unauthorized_message")[0], { author: "hooks-stranger@example.com", platform: "googlechat" });
  assert.equal(eventsFor(channel, "run_start").length, 1, "a refused message never starts a run");
});

// ── Slack's refusal leaves the same audit event ───────────────────────────────

test("a refused Slack message is audited as unauthorized_message, like Teams and Google Chat", async () => {
  const channel = "DHOOKSDENY1";
  const user = "UHOOKSDENY1";
  const entry = await upsertChannelEntry(channel, { name: "hooks-deny", type: "im" });
  await saveChannelMeta(entry.slug, { ...await getChannelMeta(entry.slug), isDM: true, allowedUsers: [] });
  await setUser(user, { name: "Hooks stranger", approved: false });
  const sent: Row[] = [];
  const client = {
    chat: { postMessage: async (message: Row) => { sent.push(message); return { ok: true, ts: "900.1" }; } },
    conversations: { members: async () => ({ members: [user], response_metadata: {} }), replies: async () => ({ messages: [] }), history: async () => ({ messages: [] }) },
    users: { info: async () => ({ user: { real_name: "Hooks stranger" } }) },
  };
  await processMessageEvent({ channel, channel_type: "im", user, ts: "500.1", text: "please summarize the deploy notes" }, client, { botUserId: "BHOOKS" });

  assert.equal(sent.length, 1);
  assert.match(String(sent[0].text), new RegExp(`^Sorry <@${user}>`));
  const rows = eventsFor(channel, "unauthorized_message");
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], ts: "" }, { ts: "", event: "unauthorized_message", platform: "slack", channel, author: user, slug: entry.slug });
  assert.equal(eventsFor(channel, "run_start").length, 0);
});
