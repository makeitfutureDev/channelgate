// Pending-response digests, done/reopen reactions and quiet-thread nudges on Teams and Google
// Chat, built from the gateway's own turns (`followupDigests: "turns"`), Activity completion and,
// where the surface delivers them, unaddressed channel messages.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const pf = await import("../src/gateway/platform-followups.ts");
const followups = await import("../src/gateway/followups.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { setUser } = await import("../src/config/store.js");
const { metaGet } = await import("../src/db/index.js");
const { noteBotReply, sweepNudges } = await import("../src/gateway/nudges.js");
const threads = await import("../src/gateway/platform-threads.js");
const { platformSupports } = await import("../src/platforms/registry.js");
// Delivered answers queue the background memory review; these fixtures are not about it.
(await import("../src/config/settings.js")).saveSettings({ memoryReviewEvery: 0 });

const log = { warn() {}, error() {}, info() {} };
const BOT = "28:fu-bot";

function teamsConnector() {
  const posts = [];
  const edits = [];
  let n = 0;
  return { posts, edits, platform: "msteams", capabilities: teamsAdapter.capabilities, botId: BOT, ready: () => true,
    async post(payload) { posts.push(payload); n++; return { messageId: `${n}${Math.floor(Math.random() * 1e6)}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { posts.push(payload); n++; return { messageId: `c${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async edit(payload) { edits.push(payload); }, async remove() {}, async openDm(id) { return `a:dm-${id}`; },
    threadFor: (key) => (/^[0-9]+$/.test(String(key || "")) ? String(key) : null), supportsThreads: () => true,
    async directory() { return { map: new Map(), maxWords: 1 }; } };
}
const at = (ms) => ({ activity: { timestamp: new Date(ms).toISOString() } });
const message = (nativeId, extra = {}) => ({ platform: "msteams", conversationId: `teams:${nativeId}`, rawConversationId: nativeId,
  conversationName: "General", kind: "channel", isDM: false, threadKey: "", messageId: String(Math.floor(Math.random() * 1e9)), replyToId: "",
  userId: "29:fu-alice", userName: "Alice", text: "please decide on the budget", mentionsBot: true, trigger: "message", attachments: [], raw: null, ...extra });

await setUser("29:fu-alice", { name: "Alice", approved: true, platform: "msteams", nudges: true });
await setUser("29:fu-bob", { name: "Bob", approved: true, platform: "msteams", nudges: true });

test("the follow-up source is declared per surface", () => {
  assert.equal(platformSupports("slack", "followupDigests"), "history");
  assert.equal(platformSupports("msteams", "followupDigests"), "turns");
  assert.equal(platformSupports("googlechat", "followupDigests"), "turns");
});

test("a Teams channel turn the bot answered is pending for its participant until they reply", async () => {
  const connector = teamsConnector();
  const ingest = createIngest({ connector, log, run: async () => ({ content: "Option A or B?", engine: "claude" }) });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  await ingest(message(nativeId, { threadKey: "1000", messageId: "1000", raw: at(Date.now() - 3 * 3_600_000) }));
  const pending = pf.platformPendingFor("29:fu-alice", "msteams", BOT).filter(rec => rec.channelId === `teams:${nativeId}`);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].threadTs, "1000");
  assert.equal(pending[0].lastText, "please decide on the budget");
  assert.equal(pf.platformPendingFor("29:fu-bob", "msteams", BOT).some(rec => rec.channelId === `teams:${nativeId}`), false, "only participants");
  // An unaddressed reply the surface delivered anyway (all-message delivery) clears it.
  assert.deepEqual(await ingest(message(nativeId, { threadKey: "1000", mentionsBot: false, text: "B" })), { skipped: "not-mentioned" });
  assert.equal(pf.platformPendingFor("29:fu-alice", "msteams", BOT).some(rec => rec.channelId === `teams:${nativeId}`), false);
});

test("DMs and flat group chats are never tracked, as on Slack", async () => {
  const connector = teamsConnector();
  const ingest = createIngest({ connector, log, run: async () => ({ content: "answer", engine: "claude" }) });
  const dmId = `a:${randomUUID()}`;
  await ingest(message(dmId, { kind: "dm", isDM: true, mentionsBot: false }));
  const groupId = `19:${randomUUID()}@thread.v2`;
  await ingest(message(groupId, { kind: "group" }));
  const mine = pf.platformPendingFor("29:fu-alice", "msteams", BOT).map(rec => rec.channelId);
  assert.equal(mine.includes(`teams:${dmId}`), false);
  assert.equal(mine.includes(`teams:${groupId}`), false);
});

test("the digest is one message with links; a newer digest replaces it; ✅ dismisses and removing it reopens", async () => {
  const connector = teamsConnector();
  const ingest = createIngest({ connector, log, run: async () => ({ content: "Which vendor?", engine: "claude" }) });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  await ingest(message(nativeId, { threadKey: "2000", messageId: "2000", userId: "29:fu-bob", userName: "Bob", text: "pick a vendor", raw: at(Date.now() - 5 * 3_600_000) }));
  const sent = await pf.sendPlatformDigest(connector, "29:fu-bob");
  assert.ok(sent >= 1);
  const digest = connector.posts.at(-1);
  assert.equal(digest.conversationId, "a:dm-29:fu-bob");
  assert.match(digest.text, /I'm waiting on your decision in \d+ threads?/);
  assert.match(digest.text, /\[General\]\(https:\/\/teams\.microsoft\.com\/l\/message\//);
  assert.match(digest.text, /“pick a vendor”/);
  assert.match(digest.text, /react ✅ here to dismiss every listed thread/);
  assert.doesNotMatch(digest.text, /<https?:|\|/, "no Slack link syntax");
  const firstId = connector.posts.length;
  const dm = "teams:a:dm-29:fu-bob";
  const [first] = followups.digestSnapshotsFor("29:fu-bob", dm);
  assert.ok(first.text);

  await pf.sendPlatformDigest(connector, "29:fu-bob");
  assert.equal(connector.posts.length, firstId + 1);
  assert.deepEqual(connector.edits.filter(e => e.conversationId === "a:dm-29:fu-bob").map(e => [e.messageId, e.text]), [[first.messageTs, pf.DIGEST_REPLACED]]);
  const snapshots = followups.digestSnapshotsFor("29:fu-bob", dm);
  assert.equal(snapshots.length, 1, "one live digest per person");
  const current = snapshots[0];

  const reaction = (reactionAction, userId = "29:fu-bob") => ({ platform: "msteams", conversationId: dm, rawConversationId: "a:dm-29:fu-bob", kind: "dm", isDM: true,
    threadKey: "", messageId: randomUUID(), replyToId: current.messageTs, userId, userName: "Bob", text: "Continue the task from this message.",
    mentionsBot: false, trigger: "reaction", reactionAction, attachments: [], raw: null });
  let runs = 0;
  const dmIngest = createIngest({ connector, log, run: async () => { runs++; return { content: "ok", engine: "claude" }; } });
  await dmIngest(reaction("engage"));
  assert.equal(runs, 1);
  assert.ok(pf.platformPendingFor("29:fu-bob", "msteams", BOT).some(rec => rec.channelId === `teams:${nativeId}`), "a robot reaction is never a dismissal");
  await dmIngest(reaction("ack"));
  assert.equal(pf.platformPendingFor("29:fu-bob", "msteams", BOT).some(rec => rec.channelId === `teams:${nativeId}`), false);
  assert.match(connector.edits.at(-1).text, /✅ Dismissed \d+ threads?\. Remove the ✅/);
  await dmIngest(reaction("reopen"));
  assert.ok(pf.platformPendingFor("29:fu-bob", "msteams", BOT).some(rec => rec.channelId === `teams:${nativeId}`));
  assert.equal(connector.edits.at(-1).text, current.text, "the digest's list is restored");
  assert.equal(runs, 1);
});

test("a ✅ in the source thread closes it for the starter (everyone) and for a participant (only them); removing it reopens", async () => {
  const connector = teamsConnector();
  const ingest = createIngest({ connector, log, run: async () => ({ content: "Approve?", engine: "claude" }) });
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  const conversationId = `teams:${nativeId}`;
  await ingest(message(nativeId, { threadKey: "3000", messageId: "3000", userId: "29:fu-alice", raw: at(Date.now() - 4 * 3_600_000) }));
  await ingest(message(nativeId, { threadKey: "3000", userId: "29:fu-bob", userName: "Bob", text: "+1", raw: at(Date.now() - 3 * 3_600_000) }));
  const pendingHere = (user) => pf.platformPendingFor(user, "msteams", BOT).some(rec => rec.channelId === conversationId);
  assert.ok(pendingHere("29:fu-alice"));
  assert.ok(pendingHere("29:fu-bob"));
  const tick = (reactionAction, userId, userName) => ({ ...message(nativeId, { threadKey: "3000", userId, userName }), trigger: "reaction", reactionAction,
    replyToId: "3000", mentionsBot: false });
  await ingest(tick("ack", "29:fu-bob", "Bob"));
  assert.equal(pendingHere("29:fu-bob"), false);
  assert.ok(pendingHere("29:fu-alice"), "a participant's ✅ is theirs alone");
  await ingest(tick("reopen", "29:fu-bob", "Bob"));
  assert.ok(pendingHere("29:fu-bob"));
  assert.match(connector.posts.at(-1).text, /Reopened in your Activity/);
  await ingest(tick("ack", "29:fu-alice", "Alice"));
  assert.ok(threads.getPlatformThread(conversationId, "3000").done_ms > 0);
  assert.equal(pendingHere("29:fu-alice"), false);
  assert.equal(pendingHere("29:fu-bob"), false, "the starter's Done closes it for every participant");
  await ingest(tick("reopen", "29:fu-alice", "Alice"));
  assert.equal(threads.getPlatformThread(conversationId, "3000").done_ms, 0);
  assert.ok(pendingHere("29:fu-alice"));
});

test("each surface's digest slot fires once per day on its own transport, catching up while it was down", async () => {
  const connector = teamsConnector();
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  const ingest = createIngest({ connector, log, run: async () => ({ content: "Ready?", engine: "claude" }) });
  await ingest(message(nativeId, { threadKey: "4000", messageId: "4000", userId: "29:fu-alice", raw: at(Date.now() - 2 * 3_600_000) }));
  const now = { dateKey: "2026-11-28", hour: 8, minute: 5 };
  const users = async () => ({ "29:fu-alice": { platform: "msteams", approved: true }, "U_SLACK": { platform: "slack", approved: true } });
  assert.equal(await pf.runPlatformDigestTick({ now, connectorFor: () => null, users }), 0, "transport down: the slot stays due");
  assert.equal(metaGet("followup_digest_last:msteams:8"), null);
  const before = connector.posts.length;
  const sent = await pf.runPlatformDigestTick({ now, connectorFor: (platform) => platform === "msteams" ? connector : null, users });
  assert.equal(sent, 1);
  assert.equal(connector.posts.length, before + 1);
  assert.equal(metaGet("followup_digest_last:msteams:8"), "2026-11-28");
  assert.equal(metaGet("followup_digest_last:8"), null, "Slack's own slot marker is untouched");
  assert.equal(await pf.runPlatformDigestTick({ now, connectorFor: () => connector, users }), 0, "never twice in one day");
});

test("a person who turned pending-decision summaries off gets no scheduled digest on any surface", async () => {
  const connector = teamsConnector();
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  const ingest = createIngest({ connector, log, run: async () => ({ content: "Ready?", engine: "claude" }) });
  await ingest(message(nativeId, { threadKey: "4100", messageId: "4100", userId: "29:fu-optout", raw: at(Date.now() - 2 * 3_600_000) }));
  const before = connector.posts.length;
  const now = { dateKey: "2026-11-29", hour: 9, minute: 0 };
  const users = async () => ({ "29:fu-optout": { platform: "msteams", approved: true, followupDigests: false } });
  assert.equal(await pf.runPlatformDigestTick({ now, connectorFor: () => connector, users }), 0);
  assert.equal(connector.posts.length, before, "nothing posted to a person who opted out");
  const { digestRecipients } = await import("../src/gateway/followups.js");
  assert.deepEqual(digestRecipients({ U_ON: { approved: true }, U_OFF: { approved: true, followupDigests: false },
    U_ADMIN: { isAdmin: true, followupDigests: true }, U_GUEST: {} }), ["U_ON", "U_ADMIN"]);
});

test("quiet-thread nudges post through the surface with a native mention, independent of Slack", async () => {
  const connector = teamsConnector();
  const map = new Map();
  const nativeId = `19:${randomUUID()}@thread.tacv2`;
  noteBotReply(`teams:${nativeId}`, "fu-nudge", "5000", "29:fu-alice", { map, nowMs: 1_000, replyThreadKey: "5000", userName: "Alice" });
  noteBotReply("C_SLACK_FU", "fu-slack", "1500000000.000001", "U_SLACK_FU", { map, nowMs: 1_000 });
  const slackPosts = [];
  const options = { map, nowMs: 100_000, thresholdMs: 500, loadUser: async () => ({ nudges: true, name: "Alice" }),
    post: async (_client, notice) => slackPosts.push(notice), log: async () => {} };
  await sweepNudges({ snapshot: () => ({ connected: false }) }, {
    ...options,
    platformNudge: (rec, ctx) => pf.sendPlatformNudge(rec, { ...ctx, connectorFor: () => connector }),
  });
  assert.equal(slackPosts.length, 0, "Slack is disconnected: its nudge waits");
  assert.equal(map.get("fu-slack::1500000000.000001").reminded, false);
  const nudge = connector.posts.at(-1);
  assert.equal(nudge.conversationId, nativeId);
  assert.equal(nudge.threadKey, "5000");
  assert.match(nudge.text, /Just checking in — this thread's been quiet for a while\. Mention me here/);
  assert.match(nudge.text, /<at>Alice<\/at>/);
  assert.deepEqual(nudge.mentions.map(m => m.mentioned.id), ["29:fu-alice"]);
  assert.doesNotMatch(nudge.text, /<@/);
  assert.equal(map.get("fu-nudge::5000").reminded, true);
});

test("a dismissed or Done thread is not nudged", async () => {
  const connector = teamsConnector();
  const map = new Map();
  const conversationId = `teams:19:${randomUUID()}@thread.tacv2`;
  noteBotReply(conversationId, "fu-nudge2", "6000", "29:fu-alice", { map, nowMs: 1_000, replyThreadKey: "6000" });
  followups.markDone("29:fu-alice", conversationId, "6000", 2_000);
  await sweepNudges({ snapshot: () => ({ connected: false }) }, { map, nowMs: 100_000, thresholdMs: 500, loadUser: async () => ({ nudges: true }), log: async () => {},
    platformNudge: (rec, ctx) => pf.sendPlatformNudge(rec, { ...ctx, connectorFor: () => connector }) });
  assert.equal(connector.posts.length, 0);
  assert.equal(map.get("fu-nudge2::6000").reminded, false);
});

test("Google Chat shares the same turn-based tracking", async () => {
  assert.equal(googleChatAdapter.capabilities.followupDigests, "turns");
  assert.equal(pf.followupBotId({ platform: "googlechat" }), "gateway:googlechat");
  assert.equal(pf.followupBotId({ platform: "msteams", botId: BOT }), BOT);
});

test("in a flat group chat, quoting a nudge is a reply to the bot that continues the same session", async () => {
  const { sessionKeyForMessage } = await import("../src/platforms/reply-sessions.js");
  const { admitsOwnPostReply, listOwnPosts } = await import("../src/platforms/own-posts.ts");
  const connector = teamsConnector();
  const map = new Map();
  const groupId = `19:${randomUUID()}@thread.v2`;
  const conversationId = `teams:${groupId}`;
  noteBotReply(conversationId, "fu-group", "group:777", "29:fu-alice", { map, nowMs: 1_000, replyThreadKey: "", userName: "Alice" });
  await sweepNudges({ snapshot: () => ({ connected: false }) }, { map, nowMs: 100_000, thresholdMs: 500, loadUser: async () => ({ nudges: true }), log: async () => {},
    platformNudge: (rec, ctx) => pf.sendPlatformNudge(rec, { ...ctx, connectorFor: () => connector }) });
  const nudge = connector.posts.at(-1);
  assert.equal(nudge.threadKey, "");
  assert.match(nudge.text, /Reply to this message if you'd like me to keep going/);
  const nudgeId = listOwnPosts(conversationId).at(-1).id;
  assert.equal(listOwnPosts(conversationId).at(-1).kind, "nudge");
  const reply = { platform: "msteams", conversationId, kind: "group", isDM: false, trigger: "message", threadKey: "", messageId: `q-${randomUUID()}`, replyToId: nudgeId, userId: "29:fu-alice" };
  assert.equal(admitsOwnPostReply(reply), true);
  assert.equal(sessionKeyForMessage(reply), "group:777");
});
