// Voice auto-start on every chat system (src/platforms/voice-auto-start.ts): the shared rule and
// each of its refusals, the gateway's own "who spoke last" records (thread-speaker-store.ts), and
// the shared intake admitting an unmentioned voice-clip reply on Microsoft Teams and Google Chat
// exactly as a mention would — and only for a person who turned the setting on. Slack's binding is
// test/voice-auto-trigger.test.js and test/voice-auto-start-slack-characterization.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const voice = await import("../src/platforms/voice-auto-start.ts");
const speakers = await import("../src/gateway/thread-speaker-store.ts");
const { platformSupports } = await import("../src/platforms/registry.js");
const { validatePlatformAdapter } = await import("../src/platforms/contract.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { normalizeActivity } = await import("../src/platforms/msteams/activity.js");
const { normalizeMessage } = await import("../src/platforms/googlechat/events.js");
const { MESSAGE_CREATED } = await import("../src/platforms/googlechat/text-triggers.js");
const { startGoogleChat } = await import("../src/platforms/googlechat/transport.js");
const { setUser, getChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");

const quiet = { info() {}, warn() {}, error() {} };
const settle = async (predicate, label) => { for (let i = 0; i < 2000 && !predicate(); i++) await new Promise(r => setTimeout(r, 2)); assert.ok(predicate(), label); };
const pause = ms => new Promise(r => setTimeout(r, ms));
const clipFile = (name = "voice.m4a") => ({ name, contentType: "audio/mp4", download: async () => Buffer.from("fixture audio") });
// The transcriber stand-in: the clip "says" its request, so no Whisper is needed.
const transcribed = async () => ({ hasVoice: true, hasPrompt: true, paths: [], text: "Please summarize the thread.", transcripts: [{ name: "voice.m4a", text: "Please summarize the thread." }] });

test("each chat system declares voice clips and how unmentioned thread replies reach it", () => {
  assert.equal(platformSupports("slack", "voiceClips"), "audio-attachments");
  assert.equal(platformSupports("msteams", "voiceClips"), "audio-attachments");
  assert.equal(platformSupports("googlechat", "voiceClips"), "audio-attachments");
  assert.equal(platformSupports("slack", "unmentionedThreadReplies"), "always");
  assert.equal(platformSupports("msteams", "unmentionedThreadReplies"), "all-message-events");
  assert.equal(platformSupports("googlechat", "unmentionedThreadReplies"), "all-message-events");
  for (const id of ["slack", "msteams", "googlechat"]) assert.equal(voice.voiceAutoStartAvailable(id), true, id);
  // Undeclared means the least capable value; an unknown value is a descriptor error.
  const bare = validatePlatformAdapter({ id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "t", status: "scaffold",
    conversationKinds: ["dm"], formatOutbound() {}, createConnector() {}, health() {} });
  assert.equal(bare.capabilities.voiceClips, "none");
  assert.equal(bare.capabilities.unmentionedThreadReplies, "none");
  assert.throws(() => validatePlatformAdapter({ ...bare, capabilities: { unmentionedThreadReplies: "sometimes" } }), /must be one of/);
  const reach = voice.voiceAutoStartReach();
  assert.match(reach, /on Slack in any thread/);
  assert.match(reach, /on (Microsoft Teams and Google Chat|Google Chat and Microsoft Teams) in channel and space threads, once an administrator/);
  assert.equal(voice.voiceAutoStartReach([]), "Not available on the chat systems connected here.");
});

const facts = (extra = {}) => ({ platform: "msteams", userId: "29:vas-me", fromApp: false, newMessage: true, isDM: false, threadReply: true,
  mentionsPerson: false, attachments: [{ name: "voice.m4a", contentType: "audio/mp4" }], ...extra });

test("the shared rule names every refusal, and reads the setting before anything costly", async () => {
  const asked = [];
  const ports = (user, { mayTalk = true, last = true } = {}) => ({
    loadUser: async (id) => { asked.push(["user", id]); return user; },
    mayTalk: () => { asked.push(["mayTalk"]); return mayTalk; },
    agentAnsweredLast: () => { asked.push(["last"]); return last; },
  });
  const on = { voiceAutoStart: true };
  assert.deepEqual(await voice.decideVoiceAutoStart(facts(), ports(on)), { start: true });
  assert.deepEqual(asked.map(([kind]) => kind), ["user", "mayTalk", "last"]);

  const shapes = {
    "no-author": facts({ userId: "" }),
    "app-author": facts({ fromApp: true }),
    "not-a-new-message": facts({ newMessage: false }),
    "direct-message": facts({ isDM: true }),
    "top-level": facts({ threadReply: false }),
    "mentions-person": facts({ mentionsPerson: true }),
    "no-voice-clip": facts({ attachments: [{ name: "shot.png", contentType: "image/png" }] }),
  };
  for (const [reason, shape] of Object.entries(shapes)) {
    asked.length = 0;
    assert.deepEqual(await voice.decideVoiceAutoStart(shape, ports(on)), { start: false, reason }, reason);
    assert.deepEqual(asked, [], `${reason}: refused before any lookup`);
    assert.equal(voice.isVoiceClipCandidate(shape), false, reason);
  }
  assert.equal(voice.voiceClipRefusal(facts({ attachments: [{ name: "clip.mp4", contentType: "video/mp4" }] })), "no-voice-clip", "a video is not a voice clip");
  assert.equal(voice.voiceClipRefusal(facts({ attachments: [] })), "no-voice-clip");
  assert.equal(voice.voiceClipRefusal(facts({ attachments: [{ name: "memo.ogg", contentType: "application/octet-stream" }] })), null, "an audio extension is enough");
  // A container a video shares with audio needs an audio/* type: Teams files arrive as application/….
  for (const [name, contentType] of [["screen.mp4", "application/octet-stream"], ["screen.webm", "application/webm"], ["clip.mpeg", ""], ["x.MP4", "application/mp4"]]) {
    assert.equal(voice.voiceClipRefusal(facts({ attachments: [{ name, contentType }] })), "no-voice-clip", `${name} (${contentType || "no type"})`);
  }
  assert.equal(voice.voiceClipRefusal(facts({ attachments: [{ name: "voice.mp4", contentType: "audio/mp4" }] })), null, "an audio type names the container");
  assert.equal(voice.voiceClipRefusal(facts({ attachments: [{ name: "voice.webm", contentType: "AUDIO/webm" }] })), null);
  assert.equal(voice.voiceClipRefusal(facts({ attachments: [{ name: "memo.m4a", contentType: "application/m4a" }] })), null, "an audio-only extension still counts");
  assert.equal(voice.voiceClipRefusal(null), "no-author");

  for (const user of [{ voiceAutoStart: false }, {}, null]) {
    asked.length = 0;
    assert.deepEqual(await voice.decideVoiceAutoStart(facts(), ports(user)), { start: false, reason: "setting-off" });
    assert.deepEqual(asked.map(([kind]) => kind), ["user"], "the setting is off: nothing else is asked");
  }
  assert.deepEqual(await voice.decideVoiceAutoStart(facts(), { loadUser: async () => { throw new Error("down"); }, agentAnsweredLast: () => true }),
    { start: false, reason: "setting-off" }, "an unreadable record reads as off");
  asked.length = 0;
  assert.deepEqual(await voice.decideVoiceAutoStart(facts(), ports(on, { mayTalk: false })), { start: false, reason: "may-not-talk" });
  assert.deepEqual(asked.map(([kind]) => kind), ["user", "mayTalk"]);
  assert.deepEqual(await voice.decideVoiceAutoStart(facts(), ports(on, { last: false })), { start: false, reason: "agent-not-last" });
  // Without a mayTalk port (Slack: its own admission runs right after) only the setting and the thread decide.
  assert.deepEqual(await voice.decideVoiceAutoStart(facts(), { loadUser: async () => on, agentAnsweredLast: async () => true }), { start: true });
});

test("an inbound message is described in the rule's terms", () => {
  const message = { platform: "googlechat", conversationId: "gchat:spaces/V", isDM: false, trigger: "message", threadKey: "spaces/V/threads/T",
    threadReply: true, userId: "a@v.test", fromApp: false, mentions: [{ bot: true }], attachments: [clipFile()] };
  assert.equal(voice.isVoiceClipCandidate(voice.inboundVoiceClipFacts({ ...message, mentions: [] })), true);
  assert.equal(voice.voiceClipRefusal(voice.inboundVoiceClipFacts({ ...message, mentions: [{ bot: false }] })), "mentions-person");
  // The intake asks only when this agent was not mentioned, and Google Chat marks ANY app's
  // mention `bot`: a clip addressed to another app is addressed to it, not to this agent.
  assert.equal(voice.voiceClipRefusal(voice.inboundVoiceClipFacts(message)), "mentions-person", "another app's mention refuses");
  assert.equal(voice.voiceClipRefusal(voice.inboundVoiceClipFacts({ ...message, trigger: "edit" })), "not-a-new-message");
  assert.equal(voice.voiceClipRefusal(voice.inboundVoiceClipFacts({ ...message, threadKey: "" })), "top-level", "a reply needs a thread");
  assert.equal(voice.voiceClipRefusal(voice.inboundVoiceClipFacts({ ...message, threadReply: undefined })), "top-level");
});

test("the transports say whether a message is a thread reply and whether an app wrote it", () => {
  const channel = "19:vas@thread.tacv2";
  const activity = (extra = {}) => ({ type: "message", id: "200", text: "hi", from: { id: "29:vas-me", name: "Me" },
    conversation: { id: `${channel};messageid=100`, conversationType: "channel" }, ...extra });
  assert.equal(normalizeActivity(activity(), { botId: "28:vas-bot" }).threadReply, true);
  assert.equal(normalizeActivity(activity({ id: "100" }), { botId: "28:vas-bot" }).threadReply, false, "the root names itself");
  assert.equal(normalizeActivity(activity({ conversation: { id: "a:1", conversationType: "personal" } }), { botId: "28:vas-bot" }).threadReply, false);
  assert.equal(normalizeActivity(activity(), { botId: "28:vas-bot" }).fromApp, false);
  assert.equal(normalizeActivity(activity({ from: { id: "28:other", role: "bot" } }), { botId: "28:vas-bot" }).fromApp, true);
  // A Teams channel file carries no audio type, so a screen recording is not taken for a voice clip.
  const file = (name) => voice.voiceClipRefusal(voice.inboundVoiceClipFacts(normalizeActivity(activity({
    attachments: [{ contentType: "reference", name, contentUrl: "https://contoso.sharepoint.com/sites/x/Shared%20Documents/" + name }] }), { botId: "28:vas-bot" })));
  assert.equal(file("screen.mp4"), "no-voice-clip", "a Teams .mp4 is a video");
  assert.equal(file("screen.webm"), "no-voice-clip");
  assert.equal(file("voice.m4a"), null, "a Teams audio file is a voice clip");
  const chat = (message, space = { name: "spaces/V", spaceType: "SPACE", displayName: "Room" }) => normalizeMessage({ message: { name: "spaces/V/messages/1", text: "", sender: { email: "a@v.test", type: "HUMAN" }, thread: { name: "spaces/V/threads/T" }, ...message }, space });
  assert.equal(chat({ threadReply: true }).threadReply, true);
  assert.equal(chat({ threadReply: false }).threadReply, false);
  assert.equal(chat({ threadReply: true }, { name: "spaces/V", spaceType: "DIRECT_MESSAGE" }).threadReply, false, "a DM has no voice auto-start");
  assert.equal(chat({ sender: { name: "users/9", type: "BOT" } }).fromApp, true);
});

test("the gateway's own records say who spoke last in a thread, bounded and aged", () => {
  const conversationId = `teams:19:${randomUUID()}@thread.tacv2`;
  assert.equal(speakers.agentSpokeLastInThread(conversationId, "1"), false, "a thread the agent never posted in");
  speakers.noteThreadSpeaker({ conversationId, threadKey: "1", self: true, at: 1_000 });
  assert.equal(speakers.agentSpokeLastInThread(conversationId, "1", 2_000), true);
  assert.equal(speakers.agentSpokeLastInThread(conversationId, "2", 2_000), false, "per thread");
  speakers.noteThreadSpeaker({ conversationId, threadKey: "1", self: false, at: 1_500 });
  assert.equal(speakers.agentSpokeLastInThread(conversationId, "1", 2_000), false, "another agent spoke after");
  speakers.noteThreadSpeaker({ conversationId, threadKey: "1", self: true, at: 1_800 });
  assert.equal(speakers.agentSpokeLastInThread(conversationId, "1", 2_000), true, "the agent answered again");
  assert.equal(speakers.agentSpokeLastInThread(conversationId, "1", 1_800 + speakers.THREAD_SPEAKER_TTL_MS + 1), false, "an old answer ages out");
  for (let i = 0; i < speakers.THREAD_SPEAKER_LIMIT + 5; i++) speakers.noteThreadSpeaker({ conversationId, threadKey: `t${i}`, self: true, at: 10_000 + i });
  assert.equal(speakers.agentSpokeLastInThread(conversationId, "t0", 20_000), false, "the oldest threads are dropped first");
  assert.equal(speakers.agentSpokeLastInThread(conversationId, `t${speakers.THREAD_SPEAKER_LIMIT + 4}`, 20_000), true);
  assert.equal(speakers.noteThreadSpeaker({ conversationId, threadKey: "has space", self: true }), false);
  assert.equal(speakers.noteThreadSpeaker({ conversationId: "", threadKey: "1", self: true }), false);
  speakers.forgetThreadSpeakers(conversationId);
  assert.equal(speakers.agentSpokeLastInThread(conversationId, `t${speakers.THREAD_SPEAKER_LIMIT + 4}`, 20_000), false);
});

test("a conversation that went quiet loses its speaker record without another write to it", async () => {
  const { metaGet } = await import("../src/db/index.js");
  const quietId = `teams:19:${randomUUID()}@thread.tacv2`;
  const liveId = `teams:19:${randomUUID()}@thread.tacv2`;
  const base = 5_000_000;
  speakers.noteThreadSpeaker({ conversationId: quietId, threadKey: "1", self: true, at: base });
  speakers.noteThreadSpeaker({ conversationId: liveId, threadKey: "1", self: true, at: base + speakers.THREAD_SPEAKER_TTL_MS });
  const later = base + speakers.THREAD_SPEAKER_TTL_MS + 1;
  assert.ok(speakers.pruneThreadSpeakers(later) >= 1);
  assert.equal(metaGet(`thread_speakers:${quietId}`), null, "the quiet conversation's key is deleted");
  assert.notEqual(metaGet(`thread_speakers:${liveId}`), null, "a conversation inside the age bound keeps its record");
  assert.equal(speakers.agentSpokeLastInThread(liveId, "1", later), true);
  // A later write reaches the sweep on its own (at most every THREAD_SPEAKER_SWEEP_MS).
  const farLater = later + speakers.THREAD_SPEAKER_TTL_MS + speakers.THREAD_SPEAKER_SWEEP_MS;
  speakers.noteThreadSpeaker({ conversationId: `teams:19:${randomUUID()}@thread.tacv2`, threadKey: "1", self: true, at: farLater });
  assert.equal(metaGet(`thread_speakers:${liveId}`), null, "the sweep ran from a write to another conversation");
  speakers.forgetThreadSpeakers(liveId);
  assert.equal(metaGet(`thread_speakers:${liveId}`), null);
});

// ── Microsoft Teams: the shared intake ──────────────────────────────────────────────────────
function teamsConnector() {
  const posts = [];
  let n = 0;
  return { posts, platform: "msteams", capabilities: teamsAdapter.capabilities, botId: "28:vas-bot", ready: () => true,
    async post(payload) { posts.push(payload); n++; return { messageId: `9${n}${Date.now() % 1000}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async edit() {}, async remove() {}, async openDm(id) { return `dm-${id}`; },
    threadFor: (key) => (/^[0-9]+$/.test(String(key || "")) ? String(key) : null), supportsThreads: () => true,
    async directory() { return { map: new Map(), maxWords: 1 }; } };
}
let seq = 0;
const teamsMessage = (nativeId, extra = {}) => ({ platform: "msteams", conversationId: `teams:${nativeId}`, rawConversationId: nativeId,
  kind: "channel", isDM: false, threadKey: "5000", threadReply: true, messageId: `51${++seq}`, replyToId: "", userId: "29:vas-voicer",
  userName: "Voicer", userEmail: "", fromApp: false, text: "", mentions: [], mentionsBot: false, trigger: "message", attachments: [clipFile()], raw: null, ...extra });

await setUser("29:vas-voicer", { name: "Voicer", approved: true, platform: "msteams", voiceAutoStart: false });
await setUser("29:vas-stranger", { name: "Stranger", platform: "msteams", voiceAutoStart: true });
await setUser("29:vas-member", { name: "Member", approved: true, platform: "msteams", voiceAutoStart: true });

for (const engine of ["claude", "codex"]) {
  test(`${engine}: on Teams an opted-in person's voice-clip reply in the agent's thread starts a turn without a mention`, async () => {
    const connector = teamsConnector();
    const runs = [];
    const ingest = createIngest({ connector, log: quiet, voice: transcribed, run: async (args) => { runs.push(args); return { content: `${engine} answered`, engine }; } });
    const nativeId = `19:${randomUUID()}@thread.tacv2`;
    // A mention starts the thread; the agent's answer is what "answered last" means.
    await ingest(teamsMessage(nativeId, { messageId: "5000", threadReply: false, mentionsBot: true, text: "hello", attachments: [] }));
    assert.equal(runs.length, 1);
    const entry = await getChannelEntry(`teams:${nativeId}`);
    await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), engine });

    const posted = connector.posts.length;
    assert.deepEqual(await ingest(teamsMessage(nativeId)), { skipped: "not-mentioned" }, "setting off: nothing starts");
    assert.equal(connector.posts.length, posted, "setting off: nothing is posted");

    await setUser("29:vas-voicer", { voiceAutoStart: true });
    const started = await ingest(teamsMessage(nativeId));
    assert.ok(started.result, "setting on: the clip starts a turn like a mention");
    assert.equal(runs.length, 2);
    assert.equal(runs.at(-1).threadKey, "5000", "in the clip's own thread");
    assert.match(String(runs.at(-1).text || runs.at(-1).prompt || ""), /summarize the thread/i);

    const before = connector.posts.length;
    const refused = {
      "top-level": teamsMessage(nativeId, { threadKey: "5900", messageId: "5900", threadReply: false }),
      "a thread the agent never answered": teamsMessage(nativeId, { threadKey: "6000" }),
      "no audio": teamsMessage(nativeId, { attachments: [{ name: "shot.png", contentType: "image/png", download: async () => Buffer.from("x") }] }),
      "mentions a person": teamsMessage(nativeId, { mentions: [{ token: "<at>Ana</at>", id: "29:ana", name: "Ana", bot: false }] }),
      "an edit": teamsMessage(nativeId, { trigger: "edit" }),
      "an unapproved person": teamsMessage(nativeId, { userId: "29:vas-stranger", userName: "Stranger" }),
    };
    for (const [label, message] of Object.entries(refused)) assert.deepEqual(await ingest(message), { skipped: "not-mentioned" }, label);
    assert.equal(runs.length, 2);
    assert.equal(connector.posts.length, before, "a refused clip is not answered, not even with an access refusal");

    // Another app posting in the thread: this agent is no longer the last one there.
    await ingest(teamsMessage(nativeId, { userId: "28:other-app", fromApp: true, attachments: [], text: "other agent here" }));
    assert.deepEqual(await ingest(teamsMessage(nativeId, { userId: "29:vas-member", userName: "Member" })), { skipped: "not-mentioned" });
    // A mention brings the agent back; its answer makes it the last agent again.
    await ingest(teamsMessage(nativeId, { mentionsBot: true, text: "back to you", attachments: [] }));
    assert.equal(runs.length, 3);
    assert.ok((await ingest(teamsMessage(nativeId, { userId: "29:vas-member", userName: "Member" }))).result);
    assert.equal(runs.length, 4);
    await setUser("29:vas-voicer", { voiceAutoStart: false });
  });
}

test("on Teams a channel that narrows access refuses the clip silently", async () => {
  const connector = teamsConnector();
  const runs = [];
  const ingest = createIngest({ connector, log: quiet, voice: transcribed, run: async (args) => { runs.push(args); return { content: "ok", engine: "claude" }; } });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  await ingest(teamsMessage(nativeId, { userId: "29:vas-member", userName: "Member", messageId: "5000", threadReply: false, mentionsBot: true, text: "hi", attachments: [] }));
  const entry = await getChannelEntry(`teams:${nativeId}`);
  await saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), access: "admins" });
  const posted = connector.posts.length;
  assert.deepEqual(await ingest(teamsMessage(nativeId, { userId: "29:vas-member", userName: "Member" })), { skipped: "not-mentioned" });
  assert.equal(connector.posts.length, posted);
  assert.equal(runs.length, 1);
});

// ── Google Chat: Workspace Events → transport → durable inbox → shared intake ─────────────────
const APP = "users/vas-app";
await setUser("voicer@vas.test", { approved: true, name: "Voicer", googleChatUserName: "users/vas-voicer", voiceAutoStart: false });
let spaces = 0;
async function chatFixture() {
  const space = `spaces/VAS${++spaces}`;
  const posts = [];
  const connector = { platform: "googlechat", async post(p) {
    posts.push(p); return { messageId: `${space}/messages/bot-${posts.length}`, conversationId: p.conversationId, threadKey: p.threadKey };
  }, async edit() {}, async directory() { return null; } };
  const runs = [];
  const ingest = createIngest({ connector, voice: transcribed, run: async (args) => { runs.push(args); return { content: "done", engine: "claude" }; }, log: quiet });
  const delivered = [];
  const api = {
    getMessage: async () => { const e = new Error("nf"); e.status = 404; throw e; },
    getSpace: async name => ({ name, spaceType: "SPACE", displayName: "Room" }),
    listSpaces: async () => [], listMembers: async () => [],
    downloadAttachment: async () => Buffer.from("fixture audio"),
  };
  const transport = await startGoogleChat({
    subscription: `projects/cg-test/subscriptions/vas-${spaces}`, reactionTopic: "projects/cg-test/topics/chat-events", botUserId: APP,
    getTextTriggers: () => "@atlas", capabilities: googleChatAdapter.capabilities, log: quiet,
    onMessage: async (m, opts) => { delivered.push(m); return ingest(m, opts); },
    deps: { auth: { token: async () => "t" }, api, eventsApi: api, connector, puller: { start() {}, async stop() {} },
      reactionSubscriptions: { start() {}, stop() {}, reconcile() {}, status: { state: "active", active: 1, spaces: 1 } } },
  });
  const VOICER = { name: "users/vas-voicer", type: "HUMAN", displayName: "Voicer" };
  const created = (id, { sender = VOICER, thread = "T1", threadReply = true, attachment = [{ contentName: "voice.m4a", contentType: "audio/mp4", attachmentDataRef: { resourceName: "r1" } }], text = "", annotations } = {}) =>
    transport.onEvent({ message: { name: `${space}/messages/${id}`, text, sender, thread: { name: `${space}/threads/${thread}` }, threadReply,
      space: { name: space }, createTime: new Date().toISOString(), attachment, ...(annotations ? { annotations } : {}) } },
    { "ce-type": MESSAGE_CREATED, "ce-time": new Date().toISOString(), "ce-id": `ce-${Math.random()}` });
  const mentioned = (id, text) => transport.onEvent({ chat: { messagePayload: {
    message: { name: `${space}/messages/${id}`, text: `@Atlas ${text}`, argumentText: text, sender: { ...VOICER, email: "voicer@vas.test" }, thread: { name: `${space}/threads/T1` },
      annotations: [{ type: "USER_MENTION", startIndex: 0, length: 6, userMention: { user: { name: APP, type: "BOT", displayName: "Atlas" } } }] },
    space: { name: space, spaceType: "SPACE", displayName: "Room" } } } }, { "ce-type": MESSAGE_CREATED });
  return { space, posts, runs, delivered, transport, created, mentioned };
}

test("on Google Chat an opted-in person's voice-clip reply in the agent's thread starts a turn without a mention", async () => {
  const f = await chatFixture();
  try {
    await f.mentioned("m1", "hello");
    await settle(() => f.runs.length === 1, "the mention ran");
    await settle(() => f.posts.length > 0, "the agent answered");

    await f.created("v1");
    await settle(() => f.delivered.length === 2, "the clip reached the intake");
    await pause(30);
    assert.equal(f.runs.length, 1, "setting off: nothing starts");

    await setUser("voicer@vas.test", { voiceAutoStart: true });
    await f.created("v2");
    await settle(() => f.runs.length === 2, "setting on: the clip starts a turn");
    const inbound = f.delivered.at(-1);
    assert.equal(inbound.mentionsBot, false, "no mention is pretended");
    assert.equal(inbound.userId, "voicer@vas.test");
    assert.equal(f.runs.at(-1).threadKey, `${f.space}/threads/T1`);

    // Not handed to the intake at all: a top-level clip, a reply without audio.
    const handed = f.delivered.length;
    await f.created("v3", { threadReply: false, thread: "T9" });
    await f.created("v4", { attachment: [{ contentName: "notes.txt", contentType: "text/plain", attachmentDataRef: { resourceName: "r4" } }] });
    await pause(30);
    assert.equal(f.delivered.length, handed);

    // Another app posting in the thread keeps this agent out of the next clip.
    await f.created("b1", { sender: { name: "users/other-app", type: "BOT", displayName: "Other" }, attachment: [], text: "other agent" });
    await f.created("v5");
    await settle(() => f.delivered.length === handed + 1, "the clip reached the intake");
    await pause(30);
    assert.equal(f.runs.length, 2, "another agent spoke last");
  } finally {
    await setUser("voicer@vas.test", { voiceAutoStart: false });
    await f.transport.stop?.();
  }
});

test("on Google Chat a voice clip that mentions another app never starts this agent", async () => {
  const f = await chatFixture();
  const otherApp = [{ type: "USER_MENTION", startIndex: 0, length: 6, userMention: { user: { name: "users/other-app", type: "BOT", displayName: "Other" } } }];
  try {
    await f.mentioned("m1", "hello");
    await settle(() => f.runs.length === 1, "the mention ran");
    await settle(() => f.posts.length > 0, "the agent answered");
    for (const on of [false, true]) {
      await setUser("voicer@vas.test", { voiceAutoStart: on });
      const handed = f.delivered.length;
      await f.created(`o${on}`, { text: "@Other summarize", annotations: otherApp });
      await pause(30);
      for (const inbound of f.delivered.slice(handed)) assert.equal(inbound.mentionsBot, false, "another app's mention is not this agent's");
      assert.equal(f.runs.length, 1, `setting ${on ? "on" : "off"}: no run`);
    }
    // The same clip without the other app's mention still starts it (the rule itself is intact).
    await f.created("v1");
    await settle(() => f.runs.length === 2, "an unaddressed clip starts the turn");
  } finally {
    await setUser("voicer@vas.test", { voiceAutoStart: false });
    await f.transport.stop?.();
  }
});
