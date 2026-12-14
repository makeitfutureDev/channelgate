// Who a message is from when a person's thread is read for them (my_conversations `read`, a
// voice call's read). "agent" is this gateway's own bot only, on every chat system. QA: a person's
// file posted through an app acting with that person's token (Slack gives it the app's `bot_id`
// AND the person's `user`) was reported as the agent's, while conversation_history named the
// person for the same message; another app's message was the agent's too.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { slackConversationSurface } = await import("../src/slack/conversation-surface.ts");
const { rememberSlackBot } = await import("../src/gateway/slack-own-posts.ts");
const { PERSON_REQUEST_EVENT } = await import("../src/slack/person-requests.ts");
const { shapeMessages } = await import("../src/slack/read.js");
const { createThreadConversationSurface } = await import("../src/platforms/thread-conversation-surface.ts");
const { createTeamsHistory } = await import("../src/platforms/msteams/history.js") as any;
const { createGoogleChatConnector } = await import("../src/platforms/googlechat/connector.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");

const BOT = { ok: true, user_id: "U0ATTRBOT01", bot_id: "B0ATTRBOT01" };
const PERSON = "U0ATTRPER01";
const ownReply = { ts: "1.2", user: BOT.user_id, bot_id: BOT.bot_id, bot_profile: { id: BOT.bot_id, user_id: BOT.user_id }, text: "Here is the summary." };
const requestUnderName = { ts: "1.3", subtype: "bot_message", bot_id: BOT.bot_id, username: "Ana", text: "What is the number?",
  metadata: { event_type: PERSON_REQUEST_EVENT, event_payload: { user_id: PERSON } } };
const viaUserTokenApp = { ts: "1.4", user: PERSON, bot_id: "B0QAHELPER1", app_id: "A0QAHELPER1", files: [{ id: "F1", name: "notes.txt" }], text: "" };
const otherApp = { ts: "1.5", subtype: "bot_message", bot_id: "B0DEPLOYBOT", username: "Deploy Bot", text: "Build 12 is green." };
const thread = () => [{ ts: "1.1", user: PERSON, text: "Plan the budget" }, ownReply, requestUnderName, viaUserTokenApp, otherApp];
const client = (messages: object[]) => ({ conversations: { replies: async () => ({ ok: true, messages }) } });
const senders = (rows: any[]) => rows.map((row) => [row.from, row.name ?? null]);

test("Slack: only this gateway's bot is the agent; people and other apps keep their own names", async () => {
  // The bot id is learned from the bot's own reply in the page, without auth.test.
  const rows = await slackConversationSurface.readThread(client(thread()), "C1", "1.1", { botUserId: BOT.user_id });
  assert.deepEqual(senders(rows), [
    [PERSON, null],              // a person's own message
    ["agent", null],             // the gateway's own reply
    [PERSON, null],              // a request the gateway posted under the person's name
    [PERSON, null],              // the person's file posted through an app with their own token
    ["app:B0DEPLOYBOT", "Deploy Bot"], // another app's message: never the agent
  ]);
  assert.deepEqual(rows[3].files, ["notes.txt"]);
});

test("Slack: another app is named exactly as conversation_history names it", async () => {
  const rows = await slackConversationSurface.readThread(client([ownReply, otherApp, { ...otherApp, ts: "1.6", username: undefined }]), "C1", "1.1", { botUserId: BOT.user_id });
  const history = shapeMessages([otherApp, { ...otherApp, username: undefined }], (id: string) => id);
  assert.deepEqual(rows.slice(1).map((row: any) => row.name), history.map((row: any) => row.name));
  assert.deepEqual(history.map((row: any) => row.name), ["Deploy Bot", "bot"]);
});

test("Slack: when the bot cannot be identified, a message with a bot id stays the agent's", async () => {
  // No bot user id at all: today's fail-safe, so the bot's own replies are never someone else's.
  const blind = await slackConversationSurface.readThread(client(thread()), "C1", "1.1", {});
  assert.deepEqual(blind.map((row: any) => row.from), [PERSON, "agent", "agent", "agent", "agent"]);
  // A bot user id with no bot id known (no auth.test, no reply of its own in the page): a message
  // with no user may be its own request, so it is not given to another app.
  const unknownBotId = await slackConversationSurface.readThread(client([requestUnderName, otherApp, viaUserTokenApp]), "C1", "1.1", { botUserId: "U0NEVERSEEN" });
  assert.deepEqual(unknownBotId.map((row: any) => row.from), ["agent", "agent", PERSON]);
  // Once auth.test is remembered, the same page is attributed exactly.
  rememberSlackBot(BOT);
  const known = await slackConversationSurface.readThread(client([requestUnderName, otherApp, viaUserTokenApp]), "C1", "1.1", { botUserId: BOT.user_id });
  assert.deepEqual(known.map((row: any) => row.from), [PERSON, "app:B0DEPLOYBOT", PERSON]);
});

function threadSurface(platform: string, history: object[]) {
  const connector = { platform, ready: () => true, readHistory: async () => history, threadFor: (key: string) => key, supportsThreads: () => true };
  return createThreadConversationSurface({ platform, connector: () => connector, workspaceContext: async () => ({ userIsAdmin: false }) } as any);
}

test("Teams and Google Chat: another app's message is not the agent's once the reader knows its own app", async () => {
  for (const platform of ["msteams", "googlechat"]) {
    const surface = threadSurface(platform, [
      { createTime: "2026-12-14T10:00:00Z", sender: "Ana", text: "Plan the budget" },
      { createTime: "2026-12-14T10:01:00Z", sender: "ChannelGate [app]", fromApp: true, ownApp: true, text: "Here is the summary." },
      { createTime: "2026-12-14T10:02:00Z", sender: "Deploy Bot [app]", fromApp: true, ownApp: false, text: "Build 12 is green." },
      // A reader that does not know its own app: an app's message stays the agent's (fail-safe).
      { createTime: "2026-12-14T10:03:00Z", sender: "ChannelGate [app]", fromApp: true, text: "Done." },
    ]);
    const rows = await surface.readThread({}, "x", "t");
    assert.deepEqual(rows.map((row: any) => row.from), ["Ana", "agent", "Deploy Bot [app]", "agent"], platform);
  }
});

test("Teams history marks its own app's messages when it knows its app id", async () => {
  const CHAT = "teams:19:group@thread.v2";
  const store = { list: async () => [{ conversationId: CHAT, resource: "/chats/19%3Agroup%40thread.v2/messages" }] };
  const msg = (id: string, from: object) => ({ id, messageType: "message", createdDateTime: `2026-12-14T10:0${id}:00Z`, from, body: { contentType: "text", content: id }, attachments: [] });
  const body = { value: [msg("3", { application: { id: "other-app", displayName: "Deploy Bot" } }), msg("2", { application: { id: "own-app", displayName: "ChannelGate" } }), msg("1", { user: { displayName: "Ana" } })] };
  const fetchImpl = async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const auth = { token: async () => "t" };
  const known = await createTeamsHistory({ auth, store, fetchImpl, appId: "own-app" }).readHistory({ conversationId: CHAT });
  assert.deepEqual(known.map((row: any) => [row.sender, row.fromApp ?? false, row.ownApp ?? null]), [["Ana", false, null], ["ChannelGate [app]", true, true], ["Deploy Bot [app]", true, false]]);
  const blind = await createTeamsHistory({ auth, store, fetchImpl }).readHistory({ conversationId: CHAT });
  assert.deepEqual(blind.map((row: any) => row.ownApp ?? null), [null, null, null], "no app id, no claim either way");
});

test("Google Chat history marks its own app's messages by the app's current user id", async () => {
  let self = "";
  const connector = createGoogleChatConnector({ auth: { token: async () => "t", reset() {} }, capabilities: googleChatAdapter.capabilities,
    selfUserId: () => self, api: { async listMembers() { return []; } },
    historyApi: () => ({ async listMessages() { return [
      { name: "spaces/A/messages/1", createTime: "2026-12-14T10:01:00Z", sender: { name: "users/own", type: "BOT", displayName: "ChannelGate" }, text: "summary" },
      { name: "spaces/A/messages/2", createTime: "2026-12-14T10:02:00Z", sender: { name: "users/other", type: "BOT", displayName: "Deploy Bot" }, text: "green" },
      { name: "spaces/A/messages/3", createTime: "2026-12-14T10:03:00Z", sender: { name: "users/9", type: "HUMAN", displayName: "Ana" }, text: "thanks" },
    ]; } }) } as any);
  const blind = await connector.readHistory({ conversationId: "gchat:spaces/A" });
  assert.deepEqual(blind.map((row: any) => row.ownApp ?? null), [null, null, null], "before the app knows its own id");
  self = "users/own";
  const known = await connector.readHistory({ conversationId: "gchat:spaces/A" });
  assert.deepEqual(known.map((row: any) => row.ownApp ?? null), [true, false, null]);
});
