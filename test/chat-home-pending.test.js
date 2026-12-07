// `/home` and `/pending` on Microsoft Teams and Google Chat (src/gateway/chat-home.ts): answered
// privately (src/platforms/private-reply.ts), built on Slack App Home's conversation-visibility
// rule (src/gateway/home-conversations.ts) and on the scheduled follow-up digest's content.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { usableConversations, visibleConversations, HOME_CONVERSATION_LIST_MAX } = await import("../src/gateway/home-conversations.ts");
const { privateReplyFor, privateDeliveryFor } = await import("../src/platforms/private-reply.ts");
const { dispatchPersonalCommand, homeOverviewText, HOME_MEMBERSHIP_CHECKS } = await import("../src/gateway/chat-home.ts");
const { dispatchMessageText } = await import("../src/gateway/chat-feature.ts");
const { PERSONAL_COMMAND } = await import("../src/gateway/personal-commands.ts");
const { GOOGLE_CHAT_CONTROL_COMMAND } = await import("../src/platforms/googlechat/events.js");
const pf = await import("../src/gateway/platform-followups.ts");
const followups = await import("../src/gateway/followups.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { platformSupports } = await import("../src/platforms/registry.js");
const { setUser } = await import("../src/config/store.js");

const log = { warn() {}, error() {}, info() {} };
const BOT = "28:home-bot";

// ── the shared visibility rule ───────────────────────────────────────────────────────────────
test("usable conversations: the App Home authorization rule, DMs never listed", () => {
  const channels = [
    { channelId: "C1", name: "open", type: "channel", meta: {} },
    { channelId: "C2", name: "admins", type: "channel", meta: { access: "admins" } },
    { channelId: "C3", name: "closed", type: "channel", meta: { access: "none" } },
    { channelId: "C4", name: "named", type: "channel", meta: { access: "none", allowedUsers: ["U9"] } },
    { channelId: "D1", name: "dm", type: "im", isDM: true, meta: {} },
  ];
  assert.deepEqual(usableConversations(channels, "U1", { isApprovedUser: true }).map(c => c.name), ["open"]);
  assert.deepEqual(usableConversations(channels, "U1", { isAdminUser: true }).map(c => c.name), ["open", "admins"]);
  assert.deepEqual(usableConversations(channels, "U9", { isApprovedUser: true }).map(c => c.name), ["open", "named"], "an approved user also sees the locked channel that names them");
  assert.deepEqual(usableConversations(channels, "U9", {}).map(c => c.name), [], "a listed person who is not an approved user sees nothing");
  assert.deepEqual(usableConversations(channels, "U2", {}).map(c => c.name), []);
});

test("visible conversations: a failed proof hides the entry, the limit and the check budget are honoured", async () => {
  const items = ["a", "b", "c", "d", "e"];
  const { visible } = await visibleConversations(items, (x) => { if (x === "b") throw new Error("roster down"); return x !== "c"; });
  assert.deepEqual(visible, ["a", "d", "e"]);
  const limited = await visibleConversations(items, () => true, { limit: 2 });
  assert.deepEqual(limited, { visible: ["a", "b"], incomplete: false });
  let checks = 0;
  const budget = await visibleConversations(items, () => { checks++; return false; }, { maxChecks: 3 });
  assert.deepEqual(budget, { visible: [], incomplete: true });
  assert.equal(checks, 3);
});

// ── private delivery ─────────────────────────────────────────────────────────────────────────
test("the private path is a declared capability per surface", () => {
  assert.equal(platformSupports("slack", "privateReplies"), "ephemeral");
  assert.equal(platformSupports("msteams", "privateReplies"), "direct-message");
  assert.equal(platformSupports("googlechat", "privateReplies"), "viewer");
  assert.equal(platformSupports("slack", "homeOverview"), "command");
  assert.equal(platformSupports("msteams", "homeOverview"), "command");
  assert.equal(platformSupports("googlechat", "homeOverview"), "command");
  assert.equal(privateDeliveryFor({ platform: "msteams", isDM: true }), "here");
  assert.equal(privateDeliveryFor({ platform: "msteams", isDM: false }), "direct-message");
  assert.equal(privateDeliveryFor({ platform: "googlechat", isDM: false }), "in-place");
});

function fakeConnector(platform, { dm = "a:dm-1", ephemeral = true } = {}) {
  const posts = [], opened = [], edits = [];
  let n = 0;
  return { posts, opened, edits, platform, capabilities: platform === "msteams" ? teamsAdapter.capabilities : googleChatAdapter.capabilities, botId: BOT, ready: () => true,
    async post(payload) { posts.push(payload); n++; return { messageId: `m${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "", ...(payload.ephemeralTo && ephemeral ? { ephemeral: true } : {}) }; },
    async postCard(payload) { posts.push(payload); n++; return { messageId: `c${n}`, conversationId: payload.conversationId }; },
    async edit(payload) { edits.push(payload); }, async remove() {},
    async openDm(userId, options) { opened.push([userId, options]); return dm; },
    threadFor: (key) => (/^[0-9]+$/.test(String(key || "")) ? String(key) : (/^spaces\//.test(String(key || "")) ? String(key) : null)), supportsThreads: () => true,
    async directory() { return { map: new Map(), maxWords: 1 }; } };
}

test("Teams: a private answer from a channel goes to the person's personal chat, never the room", async () => {
  const connector = fakeConnector("msteams");
  const message = { platform: "msteams", isDM: false, conversationId: "teams:19:x@thread.tacv2", rawConversationId: "19:x@thread.tacv2", threadKey: "1000", userId: "29:p" };
  const sent = await privateReplyFor(connector, message).send("hello **there**");
  assert.deepEqual(connector.opened, [["29:p", { sourceConversationId: "19:x@thread.tacv2" }]]);
  assert.equal(connector.posts.length, 1);
  assert.equal(connector.posts[0].conversationId, "a:dm-1");
  assert.equal(connector.posts[0].threadKey, "");
  assert.equal(sent.where, "direct-message");
  assert.equal(sent.conversationId, "teams:a:dm-1");
  const closed = fakeConnector("msteams", { dm: "" });
  assert.equal(await privateReplyFor(closed, message).send("secret"), null);
  assert.equal(closed.posts.length, 0, "no personal chat → nothing posted anywhere");
});

test("Google Chat: a private answer stays in place as a message only its viewer sees", async () => {
  const connector = fakeConnector("googlechat");
  const message = { platform: "googlechat", isDM: false, conversationId: "gchat:spaces/S", rawConversationId: "spaces/S", threadKey: "spaces/S/threads/T", userId: "ann@example.com" };
  const sent = await privateReplyFor(connector, message).send("hello");
  assert.equal(connector.posts.length, 1);
  assert.equal(connector.posts[0].ephemeralTo, "ann@example.com");
  assert.equal(connector.posts[0].ephemeralOnly, true);
  assert.equal(connector.posts[0].threadKey, "spaces/S/threads/T");
  assert.equal(sent.where, "in-place");
  assert.equal(connector.opened.length, 0);
  const notPrivate = fakeConnector("googlechat", { ephemeral: false });
  assert.equal(await privateReplyFor(notPrivate, message).send("hello"), null, "a post that came back public is not a private delivery");
});

// ── /home ────────────────────────────────────────────────────────────────────────────────────
const homeDeps = (overrides = {}) => ({
  loadUser: async () => ({ approved: true }),
  channels: async () => [
    { channelId: "teams:19:mine@thread.tacv2", slug: "mine", name: "Sales", type: "channel", meta: { engine: "claude" } },
    { channelId: "teams:19:other@thread.tacv2", slug: "other", name: "Board [secret]", type: "channel", meta: {} },
    { channelId: "teams:19:admins@thread.tacv2", slug: "admins", name: "Admins", type: "channel", meta: { access: "admins" } },
    { channelId: "teams:a:dm", slug: "dm", name: "dm", type: "im", isDM: true, meta: {} },
    { channelId: "gchat:spaces/X", slug: "x", name: "Chat space", type: "channel", meta: {} },
    { channelId: "C123", slug: "slack", name: "slack-general", type: "channel", meta: {} },
  ],
  access: async () => ({ allows: (c) => c.slug === "mine" || c.slug === "admins" }),
  openConversations: async () => ({ rows: [{ title: "Budget review", channel: "#Sales", status: "waiting", link: "https://teams.microsoft.com/l/message/1" }], more: true, unavailable: false }),
  activityUrl: async () => "https://gw.example.com/activity/open#secret",
  now: () => Date.now(),
  ...overrides,
});

test("/home lists only this surface's usable conversations the person is a member of, their open work and Activity", async () => {
  const text = await homeOverviewText({ platform: "msteams", userId: "29:p" }, homeDeps());
  assert.match(text, /Your ChannelGate home\*\* · Microsoft Teams/);
  assert.match(text, /Conversations you can talk in\*\* \(1\)/);
  assert.match(text, /• \*\*Sales\*\* — .*· claude/);
  assert.doesNotMatch(text, /Board|Admins|Chat space|slack-general/, "non-member, unauthorized and other surfaces' conversations stay hidden");
  assert.match(text, /\[Budget review\]\(https:\/\/teams\.microsoft\.com\/l\/message\/1\) — #Sales · 🟡 waiting for you/);
  assert.match(text, /More are listed in Activity/);
  assert.match(text, /\[Open your Activity page\]\(https:\/\/gw\.example\.com\/activity\/open#secret\)/);
  assert.match(text, /`\/pending`/);
});

test("/home for an admin includes admin-only conversations; a person who is not approved gets no conversation, Activity or open list", async () => {
  const admin = await homeOverviewText({ platform: "msteams", userId: "29:p" }, homeDeps({ loadUser: async () => ({ isAdmin: true }) }));
  assert.match(admin, /\*\*Admins\*\*/);
  let asked = 0;
  const guest = await homeOverviewText({ platform: "msteams", userId: "29:g" }, homeDeps({ loadUser: async () => ({}),
    channels: async () => [{ channelId: "teams:19:g@thread.tacv2", slug: "g", name: "Guest room", type: "channel", meta: { allowedUsers: ["29:g"] } },
      { channelId: "teams:19:mine@thread.tacv2", slug: "mine", name: "Sales", type: "channel", meta: {} }],
    access: async () => ({ allows: () => true }),
    openConversations: async () => { asked++; return { rows: [], more: false, unavailable: false }; },
    activityUrl: async () => { asked++; return "https://gw.example.com/activity/open#x"; } }));
  assert.match(guest, /not an approved ChannelGate user yet/);
  assert.doesNotMatch(guest, /Guest room|Sales|activity\/open/);
  assert.equal(asked, 0, "neither the Activity list nor a sign-in link is produced for someone who is not approved");
});

test("/home says when memberships could not be confirmed, caps the list and bounds roster reads", async () => {
  const many = Array.from({ length: HOME_MEMBERSHIP_CHECKS + 10 }, (_, i) => ({ channelId: `teams:19:c${i}@thread.tacv2`, slug: `c${i}`, name: `Room ${i}`, type: "channel", meta: {} }));
  let reads = 0;
  const text = await homeOverviewText({ platform: "msteams", userId: "29:p" }, homeDeps({ channels: async () => many,
    access: async () => ({ unavailable: true, allows: () => { reads++; return reads % 2 === 0; } }) }));
  assert.ok(reads <= HOME_MEMBERSHIP_CHECKS);
  assert.match(text, new RegExp(`\\(${HOME_CONVERSATION_LIST_MAX}\\+\\)`));
  assert.match(text, /could not be checked just now/);
  const down = await homeOverviewText({ platform: "msteams", userId: "29:p" }, homeDeps({ access: async () => { throw new Error("offline"); },
    openConversations: async () => { throw new Error("offline"); }, activityUrl: async () => "" }));
  assert.match(down, /\(0\)/);
  assert.match(down, /could not be read just now/);
  assert.match(down, /Activity page is not available/);
});

test("/home is answered privately; a failed private delivery never shows the overview in the room", async () => {
  const replies = [];
  const reply = async (text) => { replies.push(text); };
  const sent = [];
  const privately = (where, ok = true) => ({ where, send: async (text) => { sent.push(text); return ok ? { where, conversationId: "teams:a:dm-1", messageId: "m1", text } : null; } });
  assert.equal(await dispatchPersonalCommand({ platform: "msteams", actor: "29:p", text: "/home", privately: privately("direct-message") }, reply, homeDeps()), true);
  assert.match(sent[0], /Sales/);
  assert.deepEqual(replies, ["📬 I sent your `/home` answer to our personal chat."]);
  replies.length = 0;
  await dispatchPersonalCommand({ platform: "googlechat", actor: "ann@example.com", text: "/home", privately: privately("in-place") }, reply, homeDeps());
  assert.deepEqual(replies, [], "an in-place private answer needs no pointer");
  await dispatchPersonalCommand({ platform: "msteams", actor: "29:p", text: " /HOME ", privately: privately("direct-message", false) }, reply, homeDeps());
  assert.match(replies.at(-1), /couldn’t reach you privately/);
  assert.doesNotMatch(replies.join("\n"), /Sales|activity\/open/);
  await dispatchPersonalCommand({ platform: "msteams", actor: "29:p", text: "/home", privately: { where: "none", send: async () => { throw new Error("must not send"); } } }, reply, homeDeps());
  assert.match(replies.at(-1), /only privately/);
});

test("Slack answers /home through the shared dispatcher and keeps its own /pending", async () => {
  const replies = [];
  const reply = async (text) => { replies.push(text); };
  const sent = [];
  const privately = { where: "in-place", send: async (text) => { sent.push(text); return { where: "in-place", conversationId: "C1", messageId: "e1", text }; } };
  const slackDeps = homeDeps({ channels: async () => [{ channelId: "C123", slug: "slack", name: "slack-general", type: "channel", meta: {} },
    { channelId: "teams:19:mine@thread.tacv2", slug: "mine", name: "Sales", type: "channel", meta: {} }], access: async () => ({ allows: () => true }) });
  assert.equal(await dispatchPersonalCommand({ platform: "slack", actor: "U1", text: "/home", privately }, reply, slackDeps), true);
  assert.match(sent[0], /slack-general/);
  assert.doesNotMatch(sent[0], /\*\*Sales\*\*/, "only Slack's own conversations");
  assert.equal(await dispatchPersonalCommand({ platform: "slack", actor: "U1", text: "/pending" }, reply, homeDeps()), false, "Slack's own /pending answers it");
  assert.deepEqual(replies, [], "an ephemeral answer needs no pointer in the thread");
  assert.equal(await dispatchPersonalCommand({ platform: "msteams", actor: "29:p", text: "/home now" }, reply, homeDeps()), false, "only the bare command");
});

test("both transports route the personal commands as controls (answered at once, never queued)", () => {
  for (const text of ["/home", "/pending", "/HOME "]) {
    assert.ok(PERSONAL_COMMAND.test(text.trim()), text);
    assert.ok(GOOGLE_CHAT_CONTROL_COMMAND.test(text.trim()), text);
  }
  assert.equal(PERSONAL_COMMAND.test("/home sweet home"), false);
});

// ── /pending through the real intake ─────────────────────────────────────────────────────────
const at = (ms) => ({ activity: { timestamp: new Date(ms).toISOString() } });
const teamsMessage = (nativeId, extra = {}) => ({ platform: "msteams", conversationId: `teams:${nativeId}`, rawConversationId: nativeId,
  conversationName: "General", kind: "channel", isDM: false, threadKey: "", messageId: String(Math.floor(Math.random() * 1e9)), replyToId: "",
  userId: "29:pend-carol", userName: "Carol", text: "approve the budget?", mentionsBot: true, trigger: "message", attachments: [], raw: null, ...extra });

await setUser("29:pend-carol", { name: "Carol", approved: true, platform: "msteams", nudges: true });

test("Teams /pending in a channel: the digest's content and links in the personal chat, ✅ there dismisses, only a pointer in the room", async () => {
  const connector = fakeConnector("msteams", { dm: "a:dm-carol" });
  const ingest = createIngest({ connector, log, run: async () => ({ content: "Which option?", engine: "claude" }) });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  await ingest(teamsMessage(nativeId, { threadKey: "4000", messageId: "4000", raw: at(Date.now() - 2 * 3_600_000) }));
  assert.ok(pf.platformPendingFor("29:pend-carol", "msteams", BOT).some(rec => rec.channelId === `teams:${nativeId}`));
  const before = connector.posts.length;
  // Typed in the very thread that waits on Carol: asking for the list is not answering the thread.
  const result = await ingest(teamsMessage(nativeId, { threadKey: "4000", text: "/pending" }));
  assert.deepEqual(result, { command: true });
  const posted = connector.posts.slice(before);
  const dm = posted.find(p => p.conversationId === "a:dm-carol");
  assert.ok(dm, "the list went to the personal chat");
  assert.match(dm.text, /I'm waiting on your decision in \d+ threads?/);
  assert.match(dm.text, /\[General\]\(https:\/\/teams\.microsoft\.com\/l\/message\//);
  assert.match(dm.text, /react ✅ here to dismiss every listed thread/);
  const room = posted.filter(p => p.conversationId !== "a:dm-carol");
  assert.equal(room.length, 1);
  assert.match(room[0].text, /sent your `\/pending` answer to our personal chat/);
  assert.doesNotMatch(room[0].text, /approve the budget|General\]/);
  // Recorded like the scheduled digest: ✅ on it dismisses exactly the listed threads.
  const [snapshot] = followups.digestSnapshotsFor("29:pend-carol", "teams:a:dm-carol");
  assert.ok(snapshot?.threads.some(t => t.channelId === `teams:${nativeId}`));
  assert.equal(await pf.applyPlatformDigestReaction({ connector, conversationId: "teams:a:dm-carol", messageId: snapshot.messageTs, userId: "29:pend-carol", done: true }), true);
  assert.equal(pf.platformPendingFor("29:pend-carol", "msteams", BOT).some(rec => rec.channelId === `teams:${nativeId}`), false);
  // A later /pending replaces the earlier list in place.
  await pf.applyPlatformDigestReaction({ connector, conversationId: "teams:a:dm-carol", messageId: snapshot.messageTs, userId: "29:pend-carol", done: false });
  await ingest(teamsMessage(nativeId, { threadKey: "4000", text: "/pending" }));
  assert.equal(followups.digestSnapshotsFor("29:pend-carol", "teams:a:dm-carol").length, 1);
  assert.ok(connector.edits.some(e => e.messageId === snapshot.messageTs && e.text === pf.DIGEST_REPLACED));
});

test("Teams /pending: nothing waiting, an unreachable personal chat, and a guest", async () => {
  const empty = fakeConnector("msteams", { dm: "a:dm-carol2" });
  const ingest = createIngest({ connector: empty, log, run: async () => ({ content: "x", engine: "claude" }) });
  await setUser("29:pend-dave", { name: "Dave", approved: true, platform: "msteams" });
  const dmId = `a:${randomUUID()}`;
  await ingest(teamsMessage(dmId, { kind: "dm", isDM: true, mentionsBot: false, userId: "29:pend-dave", text: "/pending" }));
  const answer = empty.posts.find(p => p.conversationId === dmId && /Nothing is waiting/.test(p.text));
  assert.ok(answer, "asked in the personal chat, answered right there");

  const closed = fakeConnector("msteams", { dm: "" });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  const closedIngest = createIngest({ connector: closed, log, run: async () => ({ content: "x", engine: "claude" }) });
  await closedIngest(teamsMessage(nativeId, { threadKey: "5000", userId: "29:pend-dave", text: "/pending" }));
  const room = closed.posts.filter(p => p.conversationId === nativeId);
  assert.equal(room.length, 1);
  assert.match(room[0].text, /couldn’t reach you privately/);

  // A guest admitted to one conversation is not an approved user: the digest is not theirs, so neither is the list.
  const replies = [];
  const send = async () => { throw new Error("must not send"); };
  await dispatchPersonalCommand({ platform: "msteams", actor: "29:pend-guest", text: "/pending", connector: empty, privately: { where: "direct-message", send } },
    async (text) => { replies.push(text); }, homeDeps({ loadUser: async () => ({ name: "Guest" }) }));
  assert.deepEqual(replies, ["The pending list is for approved users. An administrator can approve you."]);
});

test("Google Chat /pending in a space is a private message in place, without the ✅ instruction", async () => {
  const connector = fakeConnector("googlechat");
  const ingest = createIngest({ connector, log, run: async () => ({ content: "Which vendor?", engine: "claude" }) });
  await setUser("erin@example.com", { name: "Erin", approved: true, platform: "googlechat", nudges: true });
  const space = `spaces/${randomUUID().replace(/-/g, "").slice(0, 11)}`;
  const thread = `${space}/threads/T1`;
  const base = { platform: "googlechat", conversationId: `gchat:${space}`, rawConversationId: space, conversationName: "Ops", kind: "channel", isDM: false,
    threadKey: thread, replyToId: "", userId: "erin@example.com", userName: "Erin", mentionsBot: true, trigger: "message", attachments: [] };
  await ingest({ ...base, messageId: `${space}/messages/1`, text: "pick a vendor", raw: { message: { createTime: new Date(Date.now() - 3_600_000).toISOString() } } });
  const before = connector.posts.length;
  await ingest({ ...base, messageId: `${space}/messages/2`, text: "/pending", raw: null });
  const posted = connector.posts.slice(before);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].ephemeralTo, "erin@example.com");
  assert.equal(posted[0].conversationId, space);
  assert.match(posted[0].text, /waiting on your decision/);
  assert.doesNotMatch(posted[0].text, /react ✅/);
  assert.equal(connector.opened.length, 0);
});

test("Teams /home through the real intake: the live roster decides, the overview goes to the personal chat", async () => {
  const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
  const rosters = new Map();
  const connector = { ...fakeConnector("msteams", { dm: "a:dm-frank" }), api: { listMembers: async (id) => (rosters.get(id) || []).map(member => ({ id: member })) } };
  registerTransport("msteams", { getConnector: () => connector, snapshot: () => ({ connected: true }) });
  try {
    await setUser("29:home-frank", { name: "Frank", approved: true, platform: "msteams" });
    await setUser("29:home-gina", { name: "Gina", approved: true, platform: "msteams" });
    const ingest = createIngest({ connector, log, run: async () => ({ content: "done", engine: "claude" }) });
    const mine = `19:${randomUUID()}@thread.tacv2`, theirs = `19:${randomUUID()}@thread.tacv2`;
    rosters.set(mine, ["29:home-frank", "29:home-gina"]);
    rosters.set(theirs, ["29:home-gina"]);
    await ingest(teamsMessage(mine, { conversationName: "Frank and Gina", threadKey: "6000", messageId: "6000", userId: "29:home-frank", userName: "Frank", text: "summarize the plan" }));
    await ingest(teamsMessage(theirs, { conversationName: "Gina private", threadKey: "7000", messageId: "7000", userId: "29:home-gina", userName: "Gina", text: "hello" }));
    const before = connector.posts.length;
    assert.deepEqual(await ingest(teamsMessage(mine, { conversationName: "Frank and Gina", threadKey: "6000", userId: "29:home-frank", userName: "Frank", text: "/home" })), { command: true });
    const posted = connector.posts.slice(before);
    const overview = posted.find(p => p.conversationId === "a:dm-frank");
    assert.ok(overview, "sent to the personal chat");
    assert.match(overview.text, /Frank and Gina/);
    assert.doesNotMatch(overview.text, /Gina private/, "a conversation Frank is not a member of is never named");
    assert.match(overview.text, /summarize the plan/, "his own open conversation from the Activity list");
    assert.match(overview.text, /Activity page is not available/, "no Activity router in this process");
    const room = posted.filter(p => p.conversationId !== "a:dm-frank");
    assert.equal(room.length, 1);
    assert.doesNotMatch(room[0].text, /Frank and Gina|summarize/);
  } finally { unregisterTransport("msteams"); }
});
