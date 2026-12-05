// Replies under the bot's own unattended posts on Teams and Google Chat (`ownPostReplies`):
// admitted without a mention, still authorized per person, and a reply under a schedule result
// continues that run's session for the person it ran as. Bounded, per conversation, never Slack.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const ownPosts = await import("../src/platforms/own-posts.ts");
const { postNotice } = await import("../src/platforms/notify.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { setUser, getChannelEntry } = await import("../src/config/store.js");
const { getSession, saveSession } = await import("../src/gateway/sessions.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const scheduler = await import("../src/gateway/scheduler.js");
const schedules = await import("../src/config/schedules.js");
const { platformSupports } = await import("../src/platforms/registry.js");

await setUser("29:op-owner", { name: "Owner", approved: true, platform: "msteams" });
await setUser("29:op-member", { name: "Member", approved: true, platform: "msteams" });
await setUser("29:op-stranger", { name: "Stranger", platform: "msteams" });
const log = { warn() {}, error() {}, info() {} };

function teamsConnector() {
  const posts = [];
  let n = 0;
  return { posts, platform: "msteams", capabilities: teamsAdapter.capabilities, botId: "28:op-bot", ready: () => true,
    async post(payload) { posts.push(payload); n++; return { messageId: `9${n}${Date.now() % 1000}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { posts.push(payload); n++; return { messageId: `8${n}${Date.now() % 1000}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async edit() {}, async remove() {}, async openDm(id) { return `dm-${id}`; },
    threadFor: (key) => (/^[0-9]+$/.test(String(key || "")) ? String(key) : null), supportsThreads: () => true,
    async directory() { return { map: new Map(), maxWords: 1 }; } };
}
const channelMessage = (nativeId, extra = {}) => ({ platform: "msteams", conversationId: `teams:${nativeId}`, rawConversationId: nativeId,
  kind: "channel", isDM: false, threadKey: "", messageId: String(Math.floor(Math.random() * 1e9)), replyToId: "", userId: "29:op-member",
  userName: "Member", text: "ok", mentionsBot: false, trigger: "message", attachments: [], raw: null, ...extra });

test("the capability is declared once: Teams and Google Chat remember own posts, Slack never does", async () => {
  assert.equal(platformSupports("msteams", "ownPostReplies"), true);
  assert.equal(platformSupports("googlechat", "ownPostReplies"), true);
  assert.equal(platformSupports("slack", "ownPostReplies"), false);
  assert.equal(ownPosts.rememberOwnPost({ conversationId: "C_SLACK_OWN", messageId: "1.2" }), false);
  const slackClient = { chat: { postMessage: async () => ({ ts: "1700000000.000009" }) } };
  await postNotice(slackClient, { conversationId: "C_SLACK_OWN", text: "hi" });
  assert.deepEqual(ownPosts.listOwnPosts("C_SLACK_OWN"), []);
});

test("the registry is bounded per conversation, ages out and keeps a later session binding", () => {
  const conversationId = `teams:19:${randomUUID()}@thread.tacv2`;
  const start = 1_000_000;
  for (let i = 0; i < ownPosts.OWN_POST_LIMIT + 25; i++) ownPosts.rememberOwnPost({ conversationId, messageId: `${i + 1}`, now: start + i });
  const list = ownPosts.listOwnPosts(conversationId);
  assert.equal(list.length, ownPosts.OWN_POST_LIMIT);
  assert.equal(list[0].id, "26", "the oldest posts are dropped first");
  ownPosts.rememberOwnPost({ conversationId, messageId: "300", sessionKey: "sched-x-1", ownerId: "29:op-owner", kind: "schedule", now: start + 500 });
  ownPosts.rememberOwnPost({ conversationId, messageId: "300", now: start + 501 });
  const bound = ownPosts.listOwnPosts(conversationId).find(item => item.id === "300");
  assert.equal(bound.session, "sched-x-1", "a generic re-record never drops the binding");
  assert.equal(bound.kind, "schedule");
  assert.equal(ownPosts.ownPostFor({ conversationId, threadKey: "300" }, start + 600)?.id, "300");
  assert.equal(ownPosts.ownPostFor({ conversationId, threadKey: "300" }, start + 501 + ownPosts.OWN_POST_TTL_MS + 1), null, "expired posts no longer admit replies");
  ownPosts.forgetOwnPosts(conversationId);
});

test("an unmentioned reply in our post's thread is admitted for an approved person and refused to others", async () => {
  const connector = teamsConnector();
  const runs = [];
  const ingest = createIngest({ connector, log, run: async (args) => { runs.push(args); return { content: "continuing", engine: "claude" }; } });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  // Register the conversation the way a first mention does.
  await ingest(channelMessage(nativeId, { threadKey: "5000", messageId: "5000", mentionsBot: true, text: "hello" }));
  const before = runs.length;
  assert.deepEqual(await ingest(channelMessage(nativeId, { threadKey: "6000", messageId: "6001" })), { skipped: "not-mentioned" }, "an ordinary thread still needs a mention");
  const posted = await postNotice(connector, { conversationId: nativeId, text: "⏰ Running: nightly report" });
  assert.equal(ownPosts.listOwnPosts(`teams:${nativeId}`).at(-1).id, posted.messageId);
  const reply = await ingest(channelMessage(nativeId, { threadKey: posted.messageId, text: "and include the totals" }));
  assert.ok(reply.result, "the reply under our own post runs without a mention");
  assert.equal(runs.length, before + 1);
  assert.equal(runs.at(-1).threadKey, posted.messageId);
  assert.deepEqual(await ingest(channelMessage(nativeId, { threadKey: posted.messageId, userId: "29:op-stranger", userName: "Stranger" })), { skipped: "unauthorized" });
  assert.deepEqual(await ingest(channelMessage(nativeId, { threadKey: posted.messageId, trigger: "edit" })), { skipped: "not-mentioned" }, "only new messages, never edits");
  // A nudge inside a person's thread: that thread still needs a mention.
  await postNotice(connector, { conversationId: nativeId, threadKey: "5000", text: "👋 Just checking in", ownPost: { kind: "nudge" } });
  assert.deepEqual(await ingest(channelMessage(nativeId, { threadKey: "5000", text: "carry on" })), { skipped: "not-mentioned" });
  // A flat group chat: quoting our post is the reply.
  const groupId = `19:${randomUUID()}@thread.v2`;
  await ingest({ ...channelMessage(groupId, { mentionsBot: true }), kind: "group" });
  const groupPost = await postNotice(connector, { conversationId: groupId, text: "digest" });
  const quoted = await ingest({ ...channelMessage(groupId, { replyToId: groupPost.messageId }), kind: "group" });
  assert.ok(quoted.result);
  assert.deepEqual(await ingest({ ...channelMessage(groupId), kind: "group" }), { skipped: "not-mentioned" });
});

test("a 1:1 notice is never remembered: a DM needs no mention", async () => {
  const connector = teamsConnector();
  const { postDirectMessage } = await import("../src/platforms/notify.js");
  await postDirectMessage(connector, { userId: "29:op-owner", text: "private" });
  assert.deepEqual(ownPosts.listOwnPosts("teams:dm-29:op-owner"), []);
});

test("a reply under a Teams schedule result continues that fire's session for its creator only", async () => {
  const connector = teamsConnector();
  registerTransport("msteams", { getConnector: () => connector });
  const timer = scheduler.startScheduler({ immediate: false, slack: { snapshot: () => ({ connected: false }) } });
  const ingestRuns = [];
  const ingest = createIngest({ connector, log, run: async (args) => { ingestRuns.push(args); return { content: "more", engine: "claude" }; } });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  try {
    await ingest(channelMessage(nativeId, { threadKey: "7000", messageId: "7000", mentionsBot: true, userId: "29:op-owner", text: "set it up" }));
    const entry = await getChannelEntry(`teams:${nativeId}`);
    let fireKey = "", questionThreadKey;
    const sched = schedules.addSchedule({ channelId: `teams:${nativeId}`, slug: entry.slug, createdBy: "29:op-owner", prompt: "report", once: true, runAt: new Date().toISOString() });
    await scheduler.runSchedule(sched, { runner: async (args) => {
      fireKey = args.threadKey;
      questionThreadKey = args.questionThreadKey;
      await saveSession(entry.slug, args.threadKey, "engine-session-of-the-fire", "claude");
      return { engine: "claude", content: "nightly totals: 42" };
    } });
    assert.match(fireKey, /^sched-/);
    const list = ownPosts.listOwnPosts(`teams:${nativeId}`);
    const result = list.find(item => item.kind === "schedule" && item.thread);
    assert.ok(result, "the delivered result is remembered with its thread");
    assert.equal(result.session, fireKey);
    assert.equal(result.owner, "29:op-owner");
    const root = result.thread;
    // A question form this run asked would be shown in that same announcement thread.
    assert.equal(questionThreadKey, root);
    assert.equal(list.find(item => item.id === root)?.session, fireKey, "the announcement roots the same session");

    // Someone else answering under it starts the thread's own session (no access to the run's history).
    await ingest(channelMessage(nativeId, { threadKey: root, userId: "29:op-member", text: "who ran this?" }));
    assert.equal(await getSession(entry.slug, root), null);
    // The creator's reply continues the fire's engine session.
    await ingest(channelMessage(nativeId, { threadKey: root, userId: "29:op-owner", text: "break it down by region" }));
    assert.equal(await getSession(entry.slug, root), "engine-session-of-the-fire");
    assert.equal(ingestRuns.at(-1).threadKey, root, "delivery keeps the native thread");
  } finally { clearInterval(timer); scheduler.resetSchedulerState(); unregisterTransport("msteams"); }
});

test("Google Chat matches replies by the thread our post created", async () => {
  const conversationId = "gchat:spaces/OWNPOSTS";
  ownPosts.rememberOwnPost({ conversationId, messageId: "spaces/OWNPOSTS/messages/a1", threadKey: "spaces/OWNPOSTS/threads/t1", root: true, kind: "reminder" });
  // A notice the bot posted inside a person's thread does not make that thread a reply to the bot.
  ownPosts.rememberOwnPost({ conversationId, messageId: "spaces/OWNPOSTS/messages/n1", threadKey: "spaces/OWNPOSTS/threads/t3", kind: "nudge" });
  const message = { platform: "googlechat", conversationId, isDM: false, trigger: "message", threadKey: "spaces/OWNPOSTS/threads/t1" };
  assert.equal(ownPosts.admitsOwnPostReply(message), true);
  assert.equal(ownPosts.admitsOwnPostReply({ ...message, threadKey: "spaces/OWNPOSTS/threads/t3" }), false);
  assert.equal(ownPosts.admitsOwnPostReply({ ...message, threadKey: "spaces/OWNPOSTS/threads/t2" }), false);
  assert.equal(ownPosts.admitsOwnPostReply({ ...message, isDM: true }), false);
  assert.equal(googleChatAdapter.capabilities.ownPostReplies, true);
});
