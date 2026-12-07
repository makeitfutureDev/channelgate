// `/home` on Slack: the typed command (in a DM with the bot, or `@bot /home` in a channel thread)
// answered by the builder Teams and Google Chat use (src/gateway/chat-home.ts), privately — a
// normal reply in the DM, an ephemeral one in a channel thread that never falls back to the
// shared thread. No engine starts; App Home is a separate surface and is not touched.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();

const { defaultChannelMeta, saveChannelMeta, upsertChannelEntry, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");
const { HELP_TEXT } = await import("../src/slack/help.js");
const { platformSupports, requirePlatform } = await import("../src/platforms/registry.js");
const { homeOverviewText, dispatchPersonalCommand } = await import("../src/gateway/chat-home.ts");

const BOT = "BHOME";
const ANA = "U_HOME_ANA";
const STRANGER = "U_HOME_STRANGER";
await setUser(ANA, { name: "Ana Home", approved: true });
await setUser(STRANGER, { name: "Stranger", approved: false });
saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });

let seq = 0;
async function conversation({ dm = false, name = "" } = {}) {
  const channelId = `${dm ? "D" : "C"}_HOME_${++seq}`;
  const info = { name: name || (dm ? `dm-${seq}` : `home-room-${seq}`), type: dm ? "im" : "channel", isDM: dm };
  const entry = await upsertChannelEntry(channelId, info);
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, ...info }), engine: "claude", ...(dm ? { dmUserId: ANA } : {}) });
  return { channelId, entry };
}

function slackClient({ channelId, name = "", dm = false, ephemeral = true } = {}) {
  const posts = [], ephemerals = [];
  const client = {
    chat: {
      postMessage: async (message) => { posts.push(message); return { ok: true, ts: `bot.${posts.length}`, channel: message.channel }; },
      postEphemeral: async (message) => { if (!ephemeral) throw new Error("ephemeral refused"); ephemerals.push(message); return { ok: true, message_ts: "eph.1" }; },
      update: async () => ({ ok: true }),
      getPermalink: async ({ channel, message_ts }) => ({ ok: true, permalink: `https://example.slack.com/archives/${channel}/p${String(message_ts).replace(".", "")}` }),
    },
    apiCall: async () => ({ ok: true }),
    auth: { test: async () => ({ ok: true, user_id: BOT, bot_id: "B1" }) },
    users: { info: async ({ user }) => ({ user: { id: user, real_name: "Home Person" } }), list: async () => ({ members: [] }) },
    conversations: {
      info: async () => ({ channel: { id: channelId, name, is_channel: !dm, is_im: dm, is_member: true, user: dm ? ANA : undefined } }),
      replies: async () => ({ messages: [] }), history: async () => ({ messages: [] }),
      members: async () => ({ members: [ANA], response_metadata: {} }),
      open: async () => ({ ok: true, channel: { id: "D_OPENED" } }),
    },
  };
  return { client, posts, ephemerals };
}

const say = (client, { channelId, dm = false, user = ANA, text, ts }) => processMessageEvent({
  type: "message", channel: channelId, channel_type: dm ? "im" : "channel", user,
  text: dm ? text : `<@${BOT}> ${text}`, ts, thread_ts: ts,
}, client, { botUserId: BOT });

test("Slack declares the typed /home; its own /pending and the App Home tab stay as they were", () => {
  assert.equal(platformSupports("slack", "homeOverview"), "command");
  assert.equal(platformSupports("slack", "followupDigests"), "history", "Slack's /pending is still its own");
  assert.equal(platformSupports("slack", "privateReplies"), "ephemeral");
  assert.match(HELP_TEXT, /`\/home`/);
});

test("Slack /home in a channel thread: the overview is ephemeral to the asker, nothing lands in the thread, no engine starts", async () => {
  const room = await conversation({ name: "home-sales" });
  const { client, posts, ephemerals } = slackClient({ channelId: room.channelId, name: "home-sales" });
  const spawned = runtime.calls.spawn.length;
  await say(client, { channelId: room.channelId, text: "/home", ts: "2100.001" });
  assert.equal(ephemerals.length, 1, "one private answer");
  assert.equal(ephemerals[0].user, ANA);
  assert.equal(ephemerals[0].channel, room.channelId);
  assert.equal(ephemerals[0].thread_ts, "2100.001", "shown in the thread it was asked in");
  assert.match(ephemerals[0].text, /Your ChannelGate home\* · Slack/, "Slack mrkdwn, not Markdown");
  assert.match(ephemerals[0].text, /Conversations you can talk in/);
  assert.match(ephemerals[0].text, /home-sales/);
  assert.match(ephemerals[0].text, /Your open conversations/);
  assert.match(ephemerals[0].text, /Activity/);
  assert.equal(posts.length, 0, "nothing is posted where others can read it");
  assert.equal(runtime.calls.spawn.length, spawned, "a personal command starts no engine");
});

test("Slack /home: a refused ephemeral never falls back to the shared thread", async () => {
  const room = await conversation({ name: "home-secret-room" });
  const { client, posts, ephemerals } = slackClient({ channelId: room.channelId, name: "home-secret-room", ephemeral: false });
  await say(client, { channelId: room.channelId, text: "/home", ts: "2100.002" });
  assert.equal(ephemerals.length, 0);
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /couldn’t reach you privately/);
  assert.doesNotMatch(posts[0].text, /home-secret-room|ChannelGate home/);
});

test("Slack /home in the DM with the bot is a normal reply there", async () => {
  await conversation({ name: "home-visible" });
  const dm = await conversation({ dm: true });
  const { client, posts, ephemerals } = slackClient({ channelId: dm.channelId, dm: true });
  await say(client, { channelId: dm.channelId, dm: true, text: "/home", ts: "2100.003" });
  assert.equal(ephemerals.length, 0);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, dm.channelId);
  assert.equal(posts[0].thread_ts, "2100.003");
  assert.match(posts[0].text, /Your ChannelGate home/);
  assert.match(posts[0].text, /home-visible/);
  assert.doesNotMatch(posts[0].text, /dm-\d/, "the DM itself is never listed");
});

test("Slack /home from an unapproved person is refused by the normal gate, never answered", async () => {
  const room = await conversation({ name: "home-closed" });
  const { client, posts, ephemerals } = slackClient({ channelId: room.channelId });
  await say(client, { channelId: room.channelId, user: STRANGER, text: "/home", ts: "2100.004" });
  assert.equal(ephemerals.length, 0);
  assert.ok(posts.every((post) => !/ChannelGate home|home-closed/.test(post.text)), "no overview for someone the conversation does not admit");
});

test("the shared builder on Slack: the 10-minute Activity link renders as a Slack link", async () => {
  const deps = {
    loadUser: async () => ({ approved: true }),
    channels: async () => [{ channelId: "C_HOME_X", slug: "x", name: "general", type: "channel", meta: {} }, { channelId: "teams:19:t@thread.tacv2", slug: "t", name: "Teams room", type: "channel", meta: {} }],
    access: async () => ({ allows: () => true }),
    openConversations: async () => ({ rows: [{ title: "Budget", channel: "#general", status: "waiting", link: "https://example.slack.com/archives/C_HOME_X/p1" }], more: false, unavailable: false }),
    activityUrl: async () => "https://gw.example.com/activity/open#grant",
    now: Date.now,
  };
  const text = await homeOverviewText({ platform: "slack", userId: ANA }, deps);
  assert.match(text, /\*\*general\*\*/);
  assert.doesNotMatch(text, /Teams room/, "only Slack's own conversations");
  assert.match(text, /expires in 10 minutes/);
  const sent = [];
  await dispatchPersonalCommand({ platform: "slack", actor: ANA, text: "/home",
    privately: { where: "in-place", send: async (markdown) => { sent.push(requirePlatform("slack").formatOutbound(markdown).text); return { where: "in-place", conversationId: "C", messageId: "e", text: "" }; } } },
  async () => assert.fail("an in-place answer needs no pointer"), deps);
  assert.match(sent[0], /<https:\/\/gw\.example\.com\/activity\/open#grant\|Open your Activity page>/);
  assert.match(sent[0], /<https:\/\/example\.slack\.com\/archives\/C_HOME_X\/p1\|Budget>/);
});

test("the registered /home slash command: ephemeral responses only, and only where the conversation admits the person", async () => {
  const { answerHomeSlashCommand, HOME_NOT_HERE } = await import("../src/slack/home-command.ts");
  const deps = {
    loadUser: async () => ({ approved: true }),
    channels: async () => [{ channelId: "C_HOME_SLASH", slug: "slash", name: "slash-room", type: "channel", meta: {} }],
    access: async () => ({ allows: () => true }),
    openConversations: async () => ({ rows: [], more: false, unavailable: false }),
    activityUrl: async () => "https://gw.example.com/activity/open#g",
    now: Date.now,
  };
  const responses = [];
  const respond = async (message) => { responses.push(message); };
  await answerHomeSlashCommand({ userId: ANA, channelId: "C_HOME_SLASH", client: {}, respond, admitted: true, deps });
  assert.equal(responses.length, 1);
  assert.equal(responses[0].response_type, "ephemeral");
  assert.match(responses[0].text, /\*slash-room\*/);
  assert.match(responses[0].text, /<https:\/\/gw\.example\.com\/activity\/open#g\|Open your Activity page>/);

  responses.length = 0;
  await answerHomeSlashCommand({ userId: STRANGER, channelId: "C_ELSEWHERE", client: {}, respond, admitted: false, deps: { ...deps, channels: async () => assert.fail("nothing is read for a refused person") } });
  assert.deepEqual(responses, [{ response_type: "ephemeral", text: HOME_NOT_HERE }]);

  // A failed ephemeral response is not retried anywhere public.
  let calls = 0;
  await answerHomeSlashCommand({ userId: ANA, channelId: "C_HOME_SLASH", client: {}, admitted: true, deps,
    respond: async (message) => { calls++; if (calls === 1) throw new Error("expired response_url"); responses.push(message); } });
  assert.match(responses.at(-1).text, /couldn’t reach you privately/);
  assert.equal(responses.at(-1).response_type, "ephemeral");

  const app = (await import("node:fs")).readFileSync(new URL("../src/slack/handlers/commands.ts", import.meta.url), "utf8");
  assert.ok(app.includes('app.command("/home"'), "the manifest's /home has a handler");
});
