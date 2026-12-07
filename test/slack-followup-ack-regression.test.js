// Slack regression for the reminder acknowledgement, follow-up digest and nudge paths. Teams and
// Google Chat gained their own inputs for these features; every Slack payload below keeps what
// Slack users saw before (text, thread, no remembered own-post binding). Since the reminder cards
// are defined once (reminder-acks.ts), a Slack reminder also carries the Acknowledge button the
// other chat systems show, beside the unchanged ✅ reaction. Slack hides a message's text once it
// has blocks, so the reminder's own line (its ping, the author's mentions and formatting) is what
// the card shows, as live Slack markup, above the button. A reminder is a post an automation makes,
// so ⏰ Automation (that automation's settings) leads the card's buttons.
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { addSchedule } = await import("../src/config/schedules.js");
const { addAck, getAcks, deleteAck } = await import("../src/config/acks.js");
const { startScheduler, tick, resetSchedulerState } = await import("../src/gateway/scheduler.js");
const { noteBotReply, sweepNudges } = await import("../src/gateway/nudges.js");
const followups = await import("../src/gateway/followups.js");
const { metaGet } = await import("../src/db/index.js");

function slackClient(posts) {
  return {
    chat: {
      postMessage: async (payload) => { posts.push(payload); return { ts: `1700000000.00000${posts.length}` }; },
      getPermalink: async ({ channel, message_ts }) => ({ permalink: `https://slack.test/${channel}/${message_ts}` }),
    },
    conversations: { open: async () => ({ channel: { id: "D_SLACK" } }), replies: async ({ ts }) => ({ messages: [{ ts }] }) },
  };
}

// The buttons of a Slack reminder card: ⏰ Automation (naming its automation) on a reminder post,
// then Acknowledge (naming its ack row).
const ackButtons = (blocks) => blocks.filter((block) => block.type === "actions").flatMap((block) => block.elements)
  .map((element) => [element.action_id, element.text.text, JSON.parse(element.value).r ?? JSON.parse(element.value).s]);

test("a Slack reminder with acknowledgement keeps its text, adds the Acknowledge button and tracks the posted ts", async (t) => {
  const posts = [];
  const client = slackClient(posts);
  const timer = startScheduler({ slack: { snapshot: () => ({ connected: true }), getClient: () => client }, immediate: false });
  t.after(() => { clearInterval(timer); resetSchedulerState(); for (const ack of getAcks()) deleteAck(ack.id); });
  const now = Date.now();
  const schedule = addSchedule({ kind: "reminder", channelId: "C_SLACK_ACK", slug: "slack-ack", prompt: "Reminder: file the report",
    once: true, runAt: new Date(now - 1000).toISOString(), ack: true, notify: "user", notifyUserId: "U_TARGET", createdBy: "U_CREATOR" });
  await tick(now);
  for (let i = 0; i < 5 && !posts.length; i++) await setImmediate();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, "C_SLACK_ACK");
  assert.equal(posts[0].text, "<@U_TARGET> ⏰ *Reminder:* file the report\n\n_Choose Acknowledge, or react :white_check_mark:._");
  assert.equal(posts[0].thread_ts, undefined);
  assert.equal(posts[0].attachments, undefined);
  const ack = getAcks().find(row => row.channelId === "C_SLACK_ACK");
  assert.deepEqual(ackButtons(posts[0].blocks), [["cg_reply_automation", "⏰ Automation", schedule.id], ["cgui:reminder.ack:0", "Acknowledge", ack.id]]);
  assert.equal(posts[0].blocks.filter((block) => block.type === "actions").length, 1, "one row: ⏰ Automation first, then Acknowledge");
  assert.deepEqual(posts[0].blocks[0], { type: "section", text: { type: "mrkdwn", text: posts[0].text } },
    "what Slack shows is the reminder's own line, its ping a live mention, and the hint naming the reaction");
  assert.equal(posts[0].blocks.some((block) => block.type === "header"), false);
  assert.equal(ack.messageTs, "1700000000.000001");
  assert.deepEqual(ack.messageTsList, ["1700000000.000001"]);
  assert.equal(metaGet("own_posts:C_SLACK_ACK"), null, "Slack never records own-post reply bindings");
});

test("a Slack reminder to the channel shows a live @channel and the author's own mentions and formatting", async (t) => {
  const posts = [];
  const client = slackClient(posts);
  const timer = startScheduler({ slack: { snapshot: () => ({ connected: true }), getClient: () => client }, immediate: false });
  t.after(() => { clearInterval(timer); resetSchedulerState(); for (const ack of getAcks()) deleteAck(ack.id); });
  const now = Date.now();
  addSchedule({ kind: "reminder", channelId: "C_SLACK_BCAST", slug: "slack-bcast", prompt: "ask <@U0ABC123> and <!here> to *ship* the release",
    once: true, runAt: new Date(now - 1000).toISOString(), ack: true, notify: "channel", createdBy: "U_CREATOR" });
  await tick(now);
  for (let i = 0; i < 5 && !posts.length; i++) await setImmediate();
  assert.equal(posts.length, 1);
  const shown = posts[0].blocks.filter((block) => block.type === "section").map((block) => block.text.text).join("\n");
  // What Slack shows is the posted line itself (its mentions named as the scheduler always has).
  assert.equal(shown, posts[0].text);
  assert.match(shown, /^<!channel> ⏰ \*Reminder:\* ask .+ and <!here> to \*ship\* the release/);
  assert.deepEqual(ackButtons(posts[0].blocks).map(([id]) => id), ["cg_reply_automation", "cgui:reminder.ack:0"]);
});

test("a Slack reminder without acknowledgement carries ⏰ Automation alone", async (t) => {
  const posts = [];
  const client = slackClient(posts);
  const timer = startScheduler({ slack: { snapshot: () => ({ connected: true }), getClient: () => client }, immediate: false });
  t.after(() => { clearInterval(timer); resetSchedulerState(); for (const ack of getAcks()) deleteAck(ack.id); });
  const now = Date.now();
  const schedule = addSchedule({ kind: "reminder", channelId: "C_SLACK_PLAIN", slug: "slack-plain", prompt: "stretch",
    once: true, runAt: new Date(now - 1000).toISOString(), notify: "none", createdBy: "U_CREATOR" });
  await tick(now);
  for (let i = 0; i < 5 && !posts.length; i++) await setImmediate();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].text, "⏰ *Reminder:* stretch");
  assert.deepEqual(posts[0].blocks[0], { type: "section", text: { type: "mrkdwn", text: posts[0].text } });
  assert.deepEqual(ackButtons(posts[0].blocks), [["cg_reply_automation", "⏰ Automation", schedule.id]]);
});

test("the Slack second notice keeps its wording and thread, with the Acknowledge button", async (t) => {
  const posts = [];
  const client = slackClient(posts);
  const timer = startScheduler({ slack: { snapshot: () => ({ connected: true }), getClient: () => client }, immediate: false });
  t.after(() => { clearInterval(timer); resetSchedulerState(); for (const ack of getAcks()) deleteAck(ack.id); });
  const now = Date.now();
  const row = addAck({ channelId: "C_SLACK_2ND", messageTs: "1600000000.000001", title: "Check backups", notify: "channel",
    createdBy: "U_CREATOR", nextAt: new Date(now - 1000).toISOString() });
  await tick(now);
  for (let i = 0; i < 10 && getAcks().find(ack => ack.id === row.id)?.stage !== "sent2"; i++) await setImmediate();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, "C_SLACK_2ND");
  assert.equal(posts[0].thread_ts, "1600000000.000001");
  assert.equal(posts[0].text, "<!channel> 🔔 *Reminder — 2nd notice:* Check backups — still not acknowledged. Choose Acknowledge, or react :white_check_mark:.");
  assert.match(posts[0].blocks[0].text.text, /^<!channel> 🔔 \*Reminder — 2nd notice:\*/, "the @channel ping is visible and live");
  assert.deepEqual(ackButtons(posts[0].blocks), [["cgui:reminder.ack:0", "Acknowledge", row.id]]);
  const saved = getAcks().find(ack => ack.id === row.id);
  assert.equal(saved.stage, "sent2");
  assert.deepEqual(saved.messageTsList, ["1600000000.000001", "1700000000.000001"]);
});

test("a Slack nudge keeps its Slack mention text and is skipped while Slack is disconnected", async () => {
  const map = new Map();
  noteBotReply("C_NUDGE", "slack-nudge", "1500000000.000001", "U_NUDGE", { map, nowMs: 1_000 });
  const posted = [];
  const options = { map, nowMs: 2_000, thresholdMs: 500, loadUser: async () => ({ nudges: true }),
    post: async (_client, notice) => posted.push(notice), log: async () => {} };
  await sweepNudges({ snapshot: () => ({ connected: false }) }, options);
  assert.equal(posted.length, 0);
  assert.equal(map.get("slack-nudge::1500000000.000001").reminded, false);
  const client = { conversations: { replies: async ({ ts }) => ({ messages: [{ ts }] }) } };
  await sweepNudges({ snapshot: () => ({ connected: true }), getClient: () => client }, options);
  assert.deepEqual(posted, [{ conversationId: "C_NUDGE", threadKey: "1500000000.000001",
    text: "👋 <@U_NUDGE> Just checking in — this thread's been quiet for a while. Reply here if you'd like me to keep going, or ignore this and I'll stand down." }]);
});

test("the Slack digest keeps its mrkdwn permalinks and reaction footer", async () => {
  const BOT = "U_BOT_REGRESSION";
  const row = { channelId: "C_DIGEST_REG", slug: "digest-reg", channelName: "#digest-reg", threadTs: "1400000000.000001" };
  followups.recordActivity({ ...row, userId: "U_DIGEST", isBot: false, aiTurn: true, text: "please decide", tsMs: 10_000 });
  followups.recordActivity({ ...row, userId: BOT, isBot: true, aiTurn: true, text: "", tsMs: 10_001 });
  const posts = [];
  const sent = await followups.sendDigest(slackClient(posts), "U_DIGEST", BOT, 10_001 + 2 * 3_600_000);
  assert.equal(sent, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, "D_SLACK");
  assert.equal(posts[0].text,
    "🤖 *I'm waiting on your decision in 1 thread:*\n• <https://slack.test/C_DIGEST_REG/1400000000.000001|#digest-reg> · waiting 2h — “please decide”" +
    "\n\n_Reply in a thread to answer — it clears automatically once you do. Or react ✅ to dismiss all listed threads (✔️ also works). I check at the start of your day and again early afternoon._");
  assert.equal(metaGet("own_posts:D_SLACK"), null);
});
