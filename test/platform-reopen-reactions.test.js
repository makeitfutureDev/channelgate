// A removed ✅ reopens what that ✅ dismissed, on every Teams and Google Chat event path. Only the
// ✅ intent counts: removing a robot or Stop reaction undoes nothing, and an ambiguous provider
// transition is never read as a removal.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { normalizeGraphEvents } = await import("../src/platforms/msteams/graph-activity.js");
const { REACTION_CREATED, REACTION_DELETED } = await import("../src/platforms/googlechat/reactions.js");
const { startGoogleChat } = await import("../src/platforms/googlechat/transport.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { setUser } = await import("../src/config/store.js");
const threads = await import("../src/gateway/platform-threads.js");

const quiet = { info() {}, warn() {}, error() {} };
const iso = ms => new Date(ms).toISOString();

test("Graph history: a pure ✅ removal emits reopen with its own identity; robot/Stop removals and ambiguous flags do not", async () => {
  const row = { conversationId: "teams:19:reopen-graph@thread.v2", startedAt: "2026-10-07T10:00:00Z",
    context: { conversation: { id: "19:reopen-graph@thread.v2", conversationType: "groupchat" } } };
  const reaction = type => ({ reactionType: type, user: { user: { id: "owner-aad" } } });
  const opts = { botId: "28:reopen-bot", now: () => Date.parse("2026-10-07T11:00:00Z"), resolveMember: async () => ({ id: "29:reopen-owner" }) };
  const message = { id: "target", messageType: "message", from: { application: { id: "reopen-bot" } }, body: { content: "digest" }, reactions: [],
    messageHistory: [
      { actions: "reactionAdded", modifiedDateTime: "2026-10-07T10:01:00Z", reaction: reaction("2705_whiteheavycheckmark") },
      { actions: "reactionRemoved", modifiedDateTime: "2026-10-07T10:02:00Z", reaction: reaction("2705_whiteheavycheckmark") },
      { actions: "reactionAdded", modifiedDateTime: "2026-10-07T10:01:00Z", reaction: reaction("stopsign") },
      { actions: "reactionRemoved", modifiedDateTime: "2026-10-07T10:02:00Z", reaction: reaction("stopsign") },
    ] };
  const events = await normalizeGraphEvents(message, row, opts);
  assert.deepEqual(events.map(e => [e.reactionAction, e.replyToId, e.userId]), [["reopen", "target", "29:reopen-owner"]]);
  const added = await normalizeGraphEvents({ ...message, reactions: [reaction("2705_whiteheavycheckmark")], messageHistory: message.messageHistory.slice(0, 1) }, row, opts);
  assert.equal(added[0].reactionAction, "ack");
  assert.notEqual(added[0].raw.eventId, events[0].raw.eventId);
  // Still showing a ✅ (re-added in the current snapshot) is not a removal.
  assert.deepEqual(await normalizeGraphEvents({ ...message, reactions: [reaction("2705_whiteheavycheckmark")], messageHistory: message.messageHistory.slice(0, 2) }, row, opts), []);
  const ambiguous = { ...message, messageHistory: [{ actions: "reactionAdded, unknownFutureValue", modifiedDateTime: "2026-10-07T10:03:00Z", reaction: reaction("2705_whiteheavycheckmark") }] };
  assert.deepEqual(await normalizeGraphEvents(ambiguous, row, opts), []);
});

test("Google Chat: a deleted ✅ reaches ingest as reopen and brings the Activity entry back; other removals stay inert", async () => {
  const space = "spaces/REOPEN1";
  await setUser("reopen-owner@rx.test", { approved: true, name: "Owner", googleChatUserName: "users/reopen-owner" });
  const posts = [];
  const delivered = [];
  const connector = { platform: "googlechat", capabilities: googleChatAdapter.capabilities, async post(p) {
    posts.push(p); return { messageId: `${space}/messages/bot-${posts.length}`, conversationId: p.conversationId, threadKey: p.threadKey };
  }, async edit(p) { posts.push(p); }, async directory() { return null; } };
  const ingest = createIngest({ connector, run: async () => ({ content: "done", engine: "claude" }), log: quiet });
  const store = new Map();
  const api = {
    getMessage: async name => { if (!store.has(name)) { const e = new Error("nf"); e.status = 404; throw e; } return store.get(name); },
    getSpace: async name => ({ name, spaceType: "SPACE", displayName: "Room" }),
    listSpaces: async () => [],
  };
  const transport = await startGoogleChat({
    subscription: "projects/cg-test/subscriptions/reopen-1", reactionTopic: "projects/cg-test/topics/chat-events", botUserId: "users/app",
    capabilities: googleChatAdapter.capabilities, log: quiet,
    onMessage: async (m, opts) => { delivered.push(m); return ingest(m, opts); },
    deps: { auth: { token: async () => "t" }, api, eventsApi: api, connector, puller: { start() {}, async stop() {} },
      reactionSubscriptions: { start() {}, stop() {}, reconcile() {}, status: { state: "active", active: 1, spaces: 1 } } },
  });
  const settle = async (predicate, label) => { for (let i = 0; i < 2000 && !predicate(); i++) await new Promise(r => setTimeout(r, 2)); assert.ok(predicate(), label); };
  const react = (id, unicode, type, time = iso(Date.now())) => transport.onEvent({ reaction: { name: `${space}/messages/req/reactions/${id}`, user: { name: "users/reopen-owner", type: "HUMAN" }, emoji: { unicode } } },
    { "ce-type": type, "ce-time": time, "ce-id": `ce-${Math.random()}` });
  try {
    const request = { name: `${space}/messages/req`, text: "@app plan it", argumentText: "plan it", sender: { name: "users/reopen-owner", email: "reopen-owner@rx.test", displayName: "Owner", type: "HUMAN" },
      thread: { name: `${space}/threads/T1` }, threadReply: false, annotations: [{ type: "USER_MENTION", userMention: { user: { name: "users/app", type: "BOT" } } }] };
    store.set(request.name, request);
    await transport.onEvent({ chat: { messagePayload: { message: request, space: { name: space, spaceType: "SPACE", displayName: "Room" } } } }, { "ce-type": "google.workspace.chat.message.v1.created" });
    await settle(() => posts.some(p => /done/.test(p.text || "")), "answered");
    await react("tick", "✅", REACTION_CREATED, iso(Date.now() - 1000));
    await settle(() => posts.some(p => /Marked done in your Activity/.test(p.text || "")), "marked done");
    assert.ok(threads.getPlatformThread(`gchat:${space}`, `${space}/threads/T1`).done_ms > 0);
    await react("stop", "🛑", REACTION_DELETED);
    await react("tick", "✅", REACTION_DELETED);
    await settle(() => posts.some(p => /Reopened in your Activity/.test(p.text || "")), "reopened");
    assert.equal(threads.getPlatformThread(`gchat:${space}`, `${space}/threads/T1`).done_ms, 0);
    assert.deepEqual(delivered.filter(m => m.trigger === "reaction").map(m => m.reactionAction), ["ack", "reopen"]);
  } finally { await transport.stop(); }
});
