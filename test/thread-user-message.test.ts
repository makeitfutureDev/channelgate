// Activity's "Last message" column, at its source: the one-line preview of the newest message a
// person sent the agent in a thread (src/gateway/thread-user-message-store.ts), the plain words of
// a Slack message (src/slack/message-words.ts), and the two thread indexes that keep it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Json = Record<string, any>;
const load = (name: string): Promise<Json> => import(name);
const { getDb } = await load("../src/db/index.js");
const { indexSlackThread, getSlackThread } = await load("../src/gateway/slack-threads.js");
const platform = await load("../src/gateway/platform-threads.js");
const { onThreadChanged } = await load("../src/gateway/thread-changes.js");
const { slackMessageWords } = await import("../src/slack/message-words.ts");
const { ATTACHMENTS_ONLY_PREVIEW, USER_MESSAGE_PREVIEW_CHARS, forgetSlackThreadUserMessage, recordPlatformThreadUserMessage,
  recordSlackThreadUserMessage, reviseSlackThreadUserMessage, userMessagePreview } = await import("../src/gateway/thread-user-message-store.ts");

test("a preview is one bounded line, and nothing when there is nothing to show", () => {
  assert.equal(userMessagePreview("  first line\n\tsecond\u0000 line\u2028third  "), "first line second line third");
  assert.equal(userMessagePreview(""), "");
  assert.equal(userMessagePreview("   \n "), "");
  assert.equal(userMessagePreview(undefined), "");
  assert.equal(userMessagePreview({ text: "object" }), "");
  assert.equal(userMessagePreview("", { attachments: true }), ATTACHMENTS_ONLY_PREVIEW);
  assert.equal(userMessagePreview("with words", { attachments: true }), "with words");
  const exact = "x".repeat(USER_MESSAGE_PREVIEW_CHARS);
  assert.equal(userMessagePreview(exact), exact, "a message of exactly the limit is whole");
  const cut = userMessagePreview("word ".repeat(100));
  assert.equal([...cut].length <= USER_MESSAGE_PREVIEW_CHARS, true);
  assert.equal(cut.endsWith("…"), true);
  assert.equal(cut.endsWith(" …"), false, "no space before the ellipsis");
  // Counted in characters, never cut inside one.
  const emoji = userMessagePreview("😀".repeat(USER_MESSAGE_PREVIEW_CHARS + 5));
  assert.equal([...emoji].length, USER_MESSAGE_PREVIEW_CHARS);
  assert.equal(emoji, "😀".repeat(USER_MESSAGE_PREVIEW_CHARS - 1) + "…");
});

test("a Slack message reads as the person's own words", () => {
  assert.equal(slackMessageWords("<@UGATEWAY> can you check <https://cal.com|cal.com> &amp; <https://example.com/a?b=1&amp;c=2>"),
    " can you check cal.com & https://example.com/a?b=1&c=2");
  assert.equal(slackMessageWords("ask <@U123|ana> in <#C999|dev-team> about a &lt;div&gt;"), "ask  in #dev-team about a <div>");
  assert.equal(slackMessageWords("mail <mailto:ana@example.com|ana@example.com> or <mailto:bob@example.com>"), "mail ana@example.com or mailto:bob@example.com");
  assert.equal(slackMessageWords("<https://example.com/x|  >"), "https://example.com/x", "an empty label falls back to the address");
  assert.equal(slackMessageWords("a < b and c > d"), "a < b and c > d", "text that is not markup stays");
  for (const none of [undefined, null, "", 7, {}]) assert.equal(slackMessageWords(none), "");
});

test("the default chat system's index keeps the newest message, follows its edit and forgets its deletion", () => {
  const channelId = "C_LASTMSG", threadTs = "500.000001";
  indexSlackThread({ channelId, slug: "last-message", root: { ts: threadTs, user: "U_OWNER", text: "Opening request" }, agentEngaged: true });
  const row = () => getSlackThread(channelId, threadTs);
  assert.equal(row().last_user_text, "", "indexing a root records no message of its own");
  const seen: string[] = [];
  const stop = onThreadChanged(({ channelId: id, threadTs: ts }: Json) => { if (id === channelId) seen.push(ts); });
  try {
    assert.equal(recordSlackThreadUserMessage(channelId, threadTs, "500.000001", "Opening request"), true);
    assert.equal(recordSlackThreadUserMessage(channelId, threadTs, "501.000001", "And a second\nquestion"), true);
    assert.deepEqual([row().last_user_text, row().last_user_ts], ["And a second question", "501.000001"]);
    assert.deepEqual(seen, [threadTs, threadTs], "each change is announced to the live feed");
    // A redelivery, an older message and a message with nothing to show change nothing.
    assert.equal(recordSlackThreadUserMessage(channelId, threadTs, "501.000001", "And a second\nquestion"), false);
    assert.equal(recordSlackThreadUserMessage(channelId, threadTs, "500.500000", "Late delivery of an older one"), false);
    assert.equal(recordSlackThreadUserMessage(channelId, threadTs, "502.000001", "  "), false);
    assert.equal(recordSlackThreadUserMessage(channelId, threadTs, "not-a-ts", "bad timestamp"), false);
    assert.equal(recordSlackThreadUserMessage(channelId, "999.000001", "999.000002", "a thread nobody indexed"), false);
    assert.equal(row().last_user_text, "And a second question");
    assert.equal(seen.length, 2);
    // Only the recorded message's edit rewrites the preview.
    assert.equal(reviseSlackThreadUserMessage(channelId, threadTs, "500.000001", "Opening request, edited"), false);
    assert.equal(reviseSlackThreadUserMessage(channelId, threadTs, "501.000001", "And a second question, edited"), true);
    assert.equal(reviseSlackThreadUserMessage(channelId, threadTs, "501.000001", "And a second question, edited"), false, "the same words are no change");
    assert.equal(row().last_user_text, "And a second question, edited");
    // Deleting another message keeps it; deleting the recorded one clears the words and keeps its
    // place in time, so the older message is never shown as the newest.
    assert.equal(forgetSlackThreadUserMessage(channelId, threadTs, "500.000001"), false);
    assert.equal(forgetSlackThreadUserMessage(channelId, threadTs, "501.000001"), true);
    assert.deepEqual([row().last_user_text, row().last_user_ts], ["", "501.000001"]);
    assert.equal(recordSlackThreadUserMessage(channelId, threadTs, "500.000001", "Opening request"), false);
    assert.equal(recordSlackThreadUserMessage(channelId, threadTs, "503.000001", "", { attachments: true }), true);
    assert.equal(row().last_user_text, ATTACHMENTS_ONLY_PREVIEW);
  } finally { stop(); }
});

test("the gateway's own index keeps the newest admitted message and never a root the gateway posted", () => {
  const base = { platform: "googlechat", conversationId: "gchat:spaces/LASTMSG", rawConversationId: "spaces/LASTMSG",
    threadKey: "spaces/LASTMSG/threads/root", trigger: "message", kind: "channel" };
  const key = base.threadKey, channel = base.conversationId;
  const say = (id: string, at: number, text: string, extra: Json = {}) => platform.recordPlatformThreadMessage({
    message: { ...base, messageId: id, userId: "ana@example.com", text, raw: { message: { createTime: new Date(at).toISOString(), threadReply: id !== "root" } } },
    slug: "last-message-chat", threadKey: key, ...extra });
  const row = () => platform.getPlatformThread(channel, key);
  say("root", 1000, "Please prepare\nthe report");
  assert.deepEqual([row().title, row().last_user_text, row().last_user_ms], ["Please prepare the report", "Please prepare the report", 1000]);
  say("reply", 3000, "Add last quarter too");
  say("late", 2000, "An older message delivered late");
  say("reply", 4000, "A redelivered id with other words");
  assert.deepEqual([row().last_user_text, row().last_user_ms], ["Add last quarter too", 3000]);
  say("files", 5000, "");
  assert.equal(row().last_user_text, ATTACHMENTS_ONLY_PREVIEW, "a message that reached the turn without words carried attachments");
  // A request the gateway posts for the person (a voice call, their direct message) is their message.
  platform.recordPlatformThreadRequest({ channelId: channel, slug: "last-message-chat", threadKey: key, messageId: "request", userId: "ana@example.com", title: "Send it to finance", at: 6000 });
  assert.equal(row().last_user_text, "Send it to finance");
  assert.equal(platform.listPlatformThreadsForUser("ana@example.com").find((item: Json) => item.thread_ts === key).last_user_text, "Send it to finance");
  // A fork's heading opens the thread for its author without being their message.
  const forkKey = "spaces/LASTMSG/threads/fork";
  platform.recordPlatformThreadMessage({ slug: "last-message-chat", threadKey: forkKey, userMessage: false,
    message: { ...base, threadKey: forkKey, messageId: "fork-root", userId: "ana@example.com", text: "↪️ Ana Fork: the report",
      raw: { message: { createTime: new Date(7000).toISOString(), threadReply: false } } } });
  const fork = platform.getPlatformThread(channel, forkKey);
  assert.deepEqual([fork.title, fork.last_user_text, fork.last_user_ms], ["↪️ Ana Fork: the report", "", 0]);
  // The store alone: a bad time or an unknown thread writes nothing.
  assert.equal(recordPlatformThreadUserMessage(getDb(), channel, key, 0, "no time"), false);
  assert.equal(recordPlatformThreadUserMessage(getDb(), channel, "spaces/LASTMSG/threads/none", 9000, "unknown thread"), false);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM platform_threads WHERE channel_id=? AND last_user_text!=''").get(channel).n, 1);
});
