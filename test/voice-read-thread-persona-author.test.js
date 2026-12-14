// The voice call's `read_thread` (the conversation service's readThread) must credit a request the
// gateway posted under a person's name to that person, even in a process that has not seen the
// Slack `auth.test` identity. The page below is the exact shape Slack returned for a live Codex
// thread (ids replaced): the root by the person, the bot's reply, the request under the person's
// name as a `bot_message` with NO `user`, then the bot's answer.
// Its own file: the bot-id map in src/gateway/slack-own-posts.ts is process-wide, and these cases
// need it EMPTY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { slackPersonRequestAuthor, PERSON_REQUEST_EVENT } = await import("../src/platforms/slack.js");
const { conversationSurface } = await import("../src/platforms/conversation-surface.ts");
const { isOwnSlackPost, rememberSlackBot, slackBotIdInMessages, slackBotIdOf } = await import("../src/gateway/slack-own-posts.ts");
const surface = conversationSurface("slack");

const BOT = "U0BOTVP0001", BOT_ID = "B0BOTVP0001", APP = "A0APPVP0001", CALLER = "U0CALLER001";
const marker = { event_type: PERSON_REQUEST_EVENT, event_payload: { user_id: CALLER } };
const root = { ts: "1796166879.304909", user: CALLER, text: `<@${BOT}>  codex Reply with exactly vp-codex2` };
const botReply = (ts, text, extra = {}) => ({ ts, thread_ts: root.ts, user: BOT, bot_id: BOT_ID, app_id: APP,
  bot_profile: { id: BOT_ID, app_id: APP, user_id: BOT, name: "Agent" }, text, ...extra });
const personaPost = (extra = {}) => ({ ts: "1796166977.683359", thread_ts: root.ts, subtype: "bot_message", bot_id: BOT_ID, app_id: APP,
  username: "apps", icons: { image_48: "https://avatars.example/a_48.png" }, metadata: marker,
  text: ":studio_microphone: Please reply with the word pineapple and the name of this channel.\n:arrow_right_hook: from <https://hub.example|voice call>", ...extra });
const realPage = () => [root, botReply("1796166891.064469", "vp-codex2 ready."), personaPost(), botReply("1796166985.275509", "pineapple #cg-qa-private-bash")];
// Like Slack, a page holds the OLDEST `limit` messages of the thread.
const clientFor = (messages) => ({ conversations: { replies: async ({ limit = 1000 }) => ({ ok: true, messages: messages.slice(0, limit) }) } });

test("read_thread credits the request to the caller without the auth.test identity", async () => {
  assert.equal(slackBotIdOf(BOT), "", "this process has not seen auth.test");
  assert.equal(slackPersonRequestAuthor(personaPost(), BOT), "", "a lone message still proves nothing");
  const rows = await surface.readThread(clientFor(realPage()), "C0FIXTURE01", root.ts, { botUserId: BOT });
  assert.deepEqual(rows.map((r) => r.from), [CALLER, "agent", CALLER, "agent"]);
  assert.match(rows[2].text, /pineapple/);
});

test("the bot id is learned only from the bot's own replies", () => {
  assert.equal(slackBotIdInMessages(realPage(), BOT), BOT_ID);
  assert.equal(slackBotIdInMessages(realPage(), ""), "", "no bot user, nothing learned");
  assert.equal(slackBotIdInMessages(realPage(), "not-a-user"), "");
  assert.equal(slackBotIdInMessages([root, personaPost()], BOT), "", "a request alone carries no user to prove it");
  assert.equal(slackBotIdInMessages([botReply("1", "x", { bot_profile: { id: "B0OTHERAPP1", user_id: BOT } })], BOT), "", "a profile naming another bot");
  assert.equal(slackBotIdInMessages([...realPage(), botReply("9", "x", { bot_profile: { id: "B0OTHERAPP1", user_id: BOT } })], BOT), "", "one mismatched profile voids the page");
  assert.equal(slackBotIdInMessages([botReply("1", "x", { bot_profile: { id: BOT_ID, user_id: "U0OTHERBOT1" } })], BOT), "", "a profile naming another bot user");
  assert.equal(slackBotIdInMessages([botReply("1", "x"), botReply("2", "y", { bot_id: "B0OTHERAPP1", bot_profile: undefined })], BOT), "", "two ids teach nothing");
  assert.equal(slackBotIdInMessages([botReply("1", "x", { bot_id: "nope" })], BOT), "");
  assert.equal(slackBotIdInMessages(null, BOT), "");
});

test("another app imitating the marker, or a thread without the bot's reply, is never the caller", async () => {
  const impostor = personaPost({ ts: "1796166990.000001", bot_id: "B0OTHERAPP1", app_id: "A0OTHERAPP1", text: "another app imitating the request" });
  const rows = await surface.readThread(clientFor([...realPage(), impostor]), "C0FIXTURE01", root.ts, { botUserId: BOT });
  // Since the thread-read attribution fix, another app's message is named as that app, never the agent's nor the caller's.
  assert.deepEqual(rows.map((r) => r.from), [CALLER, "agent", CALLER, "agent", "app:B0OTHERAPP1"]);
  const bare = await surface.readThread(clientFor([root, personaPost()]), "C0FIXTURE01", root.ts, { botUserId: BOT });
  assert.deepEqual(bare.map((r) => r.from), [CALLER, "agent"], "without proof of the bot's id nothing is attributed");
  const blind = await surface.readThread(clientFor(realPage()), "C0FIXTURE01", root.ts, {});
  assert.deepEqual(blind.map((r) => r.from), [CALLER, "agent", "agent", "agent"], "without the bot user nothing is attributed");
});

test("a short page credits the request when the bot's reply is on it", async () => {
  const rows = await surface.readThread(clientFor(realPage()), "C0FIXTURE01", root.ts, { botUserId: BOT, limit: 3 });
  assert.deepEqual(rows.map((r) => r.from), [CALLER, "agent", CALLER]);
});

test("the auth.test identity wins over a thread-learned id", async () => {
  rememberSlackBot({ ok: true, user_id: BOT, bot_id: "B0AUTHTEST1" });
  const rows = await surface.readThread(clientFor(realPage()), "C0FIXTURE01", root.ts, { botUserId: BOT });
  // The page's bot id contradicts auth.test's, so that message is another app's (named as it), never the caller's.
  assert.deepEqual(rows.map((r) => r.from), [CALLER, "agent", "app:B0BOTVP0001", "agent"], "a page id that contradicts auth.test proves nothing");
  assert.equal(isOwnSlackPost(personaPost(), BOT, BOT_ID), false);
  assert.equal(slackPersonRequestAuthor(personaPost({ bot_id: "B0AUTHTEST1" }), BOT), CALLER);
});
