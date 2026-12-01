// A request the gateway posts FOR a person (voice call, direct message, Activity) shows under that
// person's own name and picture on Slack, falls back to the plain line that names them wherever
// that is not possible, and is read back as theirs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { createSlackConnector, slackAdapter, slackPersonaPayload, slackPersonRequestAuthor, PERSON_REQUEST_EVENT } = await import("../src/platforms/slack.js");
const { postNotice } = await import("../src/platforms/notify.js");
const { platformSupports } = await import("../src/platforms/registry.js");
// Through the registry, as the gateway core reaches it (the Slack module is not an entry point).
const { conversationSurface } = await import("../src/platforms/conversation-surface.ts");
const slackConversationSurface = conversationSurface("slack");

const PERSONA = { username: "Tiberiu Socaci", iconUrl: "https://avatars.example/t.png", userId: "U04MC5JQ51B", fallbackText: "🎙️ *Tiberiu (voice call):* Hi" };

test("only Slack declares persona posts", () => {
  assert.equal(platformSupports("slack", "personaPosts"), true);
  assert.equal(platformSupports("msteams", "personaPosts"), false);
  assert.equal(platformSupports("googlechat", "personaPosts"), false);
});

test("the Slack post carries the person's name, picture and an attribution marker", async () => {
  const sent = [];
  const client = { chat: { postMessage: async (payload) => { sent.push(payload); return { ts: "9.1", channel: "C1" }; } } };
  const connector = createSlackConnector(client, { capabilities: slackAdapter.capabilities });
  const posted = await connector.post({ conversationId: "C1", threadKey: "5.000001", text: "🎙️ Hi", persona: PERSONA });
  assert.equal(posted.persona, true);
  assert.deepEqual(sent, [{ channel: "C1", thread_ts: "5.000001", text: "🎙️ Hi", username: "Tiberiu Socaci", icon_url: "https://avatars.example/t.png",
    metadata: { event_type: PERSON_REQUEST_EVENT, event_payload: { user_id: "U04MC5JQ51B" } } }]);
});

test("a refused customization posts the plain line once; any other failure is not retried", async () => {
  const sent = [];
  const refusing = { chat: { postMessage: async (payload) => {
    sent.push(payload);
    if (payload.username) throw Object.assign(new Error("missing_scope"), { data: { error: "missing_scope" } });
    return { ts: "9.2" };
  } } };
  const posted = await createSlackConnector(refusing, { capabilities: slackAdapter.capabilities }).post({ conversationId: "C1", threadKey: "5.000001", text: "🎙️ Hi", persona: PERSONA });
  assert.equal(posted.messageId, "9.2");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], { channel: "C1", thread_ts: "5.000001", text: PERSONA.fallbackText });
  const calls = [];
  const broken = { chat: { postMessage: async (payload) => { calls.push(payload); throw Object.assign(new Error("channel_not_found"), { data: { error: "channel_not_found" } }); } } };
  await assert.rejects(createSlackConnector(broken, { capabilities: slackAdapter.capabilities }).post({ conversationId: "C1", text: "🎙️ Hi", persona: PERSONA }), /channel_not_found/);
  assert.equal(calls.length, 1);
});

test("persona fields are bounded: control characters, non-https pictures and non-user ids are dropped", () => {
  assert.equal(slackPersonaPayload({ username: "  " }), null);
  assert.deepEqual(slackPersonaPayload({ username: "Ana\nBot", iconUrl: "http://insecure.example/a.png", userId: "B123" }), { username: "Ana Bot" });
});

test("postNotice uses the plain line where the surface cannot post under a person's name", async () => {
  const sent = [];
  const teams = { platform: "msteams", capabilities: { personaPosts: false }, post: async (payload) => { sent.push(payload); return { messageId: "m1" }; } };
  await postNotice(teams, { conversationId: "msteams:19:abc", threadKey: "t", text: "🎙️ Hi", persona: PERSONA, ownPost: false });
  assert.equal(sent[0].text, PERSONA.fallbackText);
  assert.equal(sent[0].persona, undefined);
  const slackSent = [];
  const slack = { chat: { postMessage: async (payload) => { slackSent.push(payload); return { ts: "1.2" }; } } };
  await postNotice(slack, { conversationId: "C1", threadKey: "5.000001", text: "🎙️ Hi", persona: PERSONA });
  assert.equal(slackSent[0].username, "Tiberiu Socaci");
  assert.equal(slackSent[0].text, "🎙️ Hi");
});

test("reading the thread back attributes the request to the person, not the agent", async () => {
  const marker = { event_type: PERSON_REQUEST_EVENT, event_payload: { user_id: "U04MC5JQ51B" } };
  let args = null;
  const client = { conversations: { replies: async (a) => { args = a; return { ok: true, messages: [
    { ts: "1", user: "UBOT", bot_id: "B1", username: "Tiberiu Socaci", metadata: marker, text: "🎙️ What did the deploy say?" },
    { ts: "2", user: "UBOT", bot_id: "B1", text: "It passed." },
    { ts: "3", user: "UOTHER", bot_id: "B9", metadata: marker, text: "another app imitating the marker" },
  ] }; } } };
  const rows = await slackConversationSurface.readThread(client, "C1", "1", { botUserId: "UBOT" });
  assert.equal(args.include_all_metadata, true);
  assert.deepEqual(rows.map((r) => r.from), ["U04MC5JQ51B", "agent", "agent"]);
  assert.equal(slackPersonRequestAuthor({ user: "UBOT", metadata: marker }, "UBOT"), "", "a message without a bot id is never ours");
});

test("the Slack persona comes from the person's confirmed profile only", async () => {
  const client = { users: { info: async ({ user }) => user === "UGOOD000"
    ? { ok: true, user: { real_name: "Ana Pop", profile: { display_name: "Ana", image_192: "https://avatars.example/ana.png" } } }
    : { ok: true, user: { is_bot: true, profile: { display_name: "Some Bot" } } } } };
  assert.deepEqual(await slackConversationSurface.persona(client, "UGOOD000", "Ana P"), { username: "Ana", iconUrl: "https://avatars.example/ana.png" });
  assert.equal(await slackConversationSurface.persona(client, "UBOTX000", "x"), null);
  assert.equal(await slackConversationSurface.persona({}, "UNOINFO0", "Name only"), null, "no profile, no persona: the plain line names them");
});

test("a fresh session's thread replay names the person for a request posted under their name", async () => {
  const { fetchThreadContext } = await import("../src/slack/app.js");
  const client = {
    conversations: { replies: async () => ({ messages: [
      { ts: "100.1", user: "UBOT1", bot_id: "B1", username: "Tiberiu Socaci", text: "🎙️ What did the deploy say?" },
      { ts: "100.2", user: "UBOT1", bot_id: "B1", text: "The deploy passed." },
    ], response_metadata: { next_cursor: "" } }) },
    users: { info: async ({ user }) => ({ user: { profile: { display_name: user === "UBOT1" ? "Xavier" : "Someone" } } }) },
  };
  const context = await fetchThreadContext(client, { channelId: "C1", threadTs: "100.1", currentTs: "200.1", botUserId: "UBOT1" });
  assert.match(context, /Tiberiu Socaci \(via Xavier\): 🎙️ What did the deploy say\?/);
  assert.match(context, /Xavier: The deploy passed\./);
});
