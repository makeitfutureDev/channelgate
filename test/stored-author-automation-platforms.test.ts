// Unattended work of a stored author on Microsoft Teams and Google Chat. The rule is the core's
// (src/gateway/stored-author.ts, proved on a Slack fixture in stored-author-automation.test.ts):
// a schedule or a loop tick whose creator is no longer allowed to use the agent does not start,
// its row is paused, one audit row is written and ONE notice is posted where it delivers. Here
// the same holds for a conversation of each other chat system, and the notice goes out through
// that chat system's own connection (platforms/notify.js `postNotice`), never through Slack.
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const { getDb } = await import("../src/db/index.js");
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const schedules = await import("../src/config/schedules.js") as unknown as Record<string, (...args: any[]) => any>;
const scheduler = await import("../src/gateway/scheduler.js") as unknown as Record<string, (...args: any[]) => any>;
const { armLoop, stopThreadLoops } = await import("../src/gateway/loops.js");
const { listScheduleRuns } = await import("../src/gateway/schedule-runs.js") as unknown as { listScheduleRuns: (filter: Row) => Row[] };
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { setManualUserApproval } = await import("../src/config/user-approval.ts");

const MIN = 60_000;
const base = new Date(2026, 10, 12, 9, 0).getTime();
const cronAt = (ms: number) => `${new Date(ms).getMinutes()} ${new Date(ms).getHours()} * * *`;
const saved = (id: string) => (schedules.getSchedules() as Row[]).find((row) => row.id === id) as Row;
const eventRows = (name: string, author: string) => (getDb().prepare("SELECT * FROM events WHERE event = ? AND author = ?").all(name, author) as Row[])
  .map((row) => ({ ...row, ...(row.data ? JSON.parse(row.data) : {}) }));

function fakeConnector(platform: string, capabilities: unknown) {
  const posts: Row[] = [];
  let n = 0;
  return {
    posts, platform, capabilities, ready: () => true,
    async post(payload: Row) { posts.push(payload); n++; return { messageId: `${platform}-m${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload: Row) { posts.push(payload); n++; return { messageId: `${platform}-c${n}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async updateCard() {}, async edit() {}, async remove() {}, async openDm(userId: string) { return `dm-${userId}`; },
    threadFor: (key: string) => (key ? String(key) : null), supportsThreads: () => true,
    async directory() { return { map: new Map(), maxWords: 3 }; },
  };
}

// Slack is connected too, and must stay silent: its client fails the test when anything is posted.
const slackPosts: Row[] = [];
const slack = { snapshot: () => ({ connected: true, teamId: "T_SAP", botUserId: "U_BOT" }),
  getClient: () => ({ chat: { postMessage: async (payload: Row) => { slackPosts.push(payload); return { ok: true, ts: "1.1" }; } } }) };
let timer: ReturnType<typeof setInterval>;
beforeEach(() => {
  getDb().exec("DELETE FROM schedules");
  schedules.saveSchedulerCursor(0);
  scheduler.resetSchedulerState();
  slackPosts.length = 0;
  timer = scheduler.startScheduler({ slack, immediate: false });
});
afterEach(() => clearInterval(timer));

const SURFACES: [string, string, unknown, (n: number) => string, (n: number) => string, (n: number) => string][] = [
  ["Microsoft Teams", "msteams", teamsAdapter.capabilities, (n) => `teams:19:stored-author-${n}@thread.tacv2`, (n) => `29:stored-author-${n}`, (n) => `17940000005${n}0`],
  ["Google Chat", "googlechat", googleChatAdapter.capabilities, (n) => `gchat:spaces/STOREDAUTHOR${n}`, (n) => `stored-author-${n}@example.com`, (n) => `spaces/STOREDAUTHOR${n}/threads/loop`],
];

let seq = 0;
for (const [label, platform, capabilities, channelOf, personOf, threadOf] of SURFACES) {
  async function fixture(t: { after: (fn: () => void) => void }) {
    const n = ++seq;
    const channelId = channelOf(n), creator = personOf(n);
    const entry = await store.upsertChannelEntry(channelId, { name: `stored-author-${platform}-${n}`, platform, type: "channel", isDM: false }) as Row;
    await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, platform, type: "channel", isDM: false }), access: "approved" });
    await store.setUser(creator, { name: "Creator", approved: true, platform });
    const connector = fakeConnector(platform, capabilities);
    registerTransport(platform, { getConnector: () => connector });
    t.after(() => unregisterTransport(platform));
    return { channelId, slug: entry.slug as string, creator, connector };
  }

  test(`${label}: an un-approved creator's schedule is paused at its next fire, with one audit row and one notice on ${label}`, async (t) => {
    const f = await fixture(t);
    const row = schedules.updateSchedule((schedules.addSchedule({ channelId: f.channelId, slug: f.slug, kind: "task", delivery: "channel", cron: cronAt(base),
      prompt: "weekly check", description: "Weekly check", notify: "none", createdBy: f.creator } as any) as Row).id,
      { createdAt: new Date(base - 24 * 60 * MIN).toISOString() }) as Row;
    let executions = 0;
    const runner = async () => { executions++; return { content: "done", engine: "codex" }; };
    await scheduler.tick(base, { runner, deliver: async () => {} });
    assert.equal(executions, 1, "an approved creator's schedule runs");

    await setManualUserApproval(f.creator, { approved: false, decidedBy: "admin UI", source: "admin_ui" });
    f.connector.posts.length = 0;
    await scheduler.tick(base + 24 * 60 * MIN, { runner, deliver: async () => assert.fail("nothing to deliver") });
    assert.equal(executions, 1, "the run did not start");
    const after = saved(row.id);
    assert.equal(after.enabled, false, "paused, so it does not refire every tick");
    assert.match(after.lastStatus, /^paused: its creator is no longer allowed to use the agent here/);
    const refused = eventRows("automated_turn_refused", f.creator);
    assert.equal(refused.length, 1);
    assert.deepEqual([refused[0].origin, refused[0].reason, refused[0].channel, refused[0].slug], ["schedule", "unauthorized", f.channelId, f.slug]);
    assert.equal(listScheduleRuns({ scheduleId: row.id })[0].errorKind, "creator_access");
    // One plain notice, handed to the conversation's own chat system (its connector resolves the
    // gateway's namespaced id to the native one).
    assert.equal(f.connector.posts.length, 1);
    assert.equal(f.connector.posts[0].conversationId, f.channelId);
    assert.match(f.connector.posts[0].text, /Weekly check/);
    assert.match(f.connector.posts[0].text, /was paused and did not run: the person who created it is no longer allowed to use the agent in this conversation/);
    assert.doesNotMatch(f.connector.posts[0].text, /<@|<!channel>/, "no Slack markup on another chat system");
    assert.equal(slackPosts.length, 0, "nothing is posted through Slack");

    // Later minutes and days: nothing runs, nothing is posted or logged again.
    await scheduler.tick(base + 24 * 60 * MIN + MIN, { runner });
    await scheduler.tick(base + 48 * 60 * MIN, { runner });
    assert.equal(executions, 1);
    assert.equal(f.connector.posts.length, 1);
    assert.equal(eventRows("automated_turn_refused", f.creator).length, 1);
  });

  test(`${label}: a loop tick of a person who is no longer a user does not run, and says so once in the loop's thread`, async (t) => {
    const f = await fixture(t);
    const thread = threadOf(seq);
    const armed = armLoop({ channelId: f.channelId, slug: f.slug, threadTs: thread, authorId: f.creator,
      wakeup: { kind: "loop_wakeup", mode: "interval", cron: "*/5 * * * *", prompt: "check" }, maxTicks: 3 }).schedule as Row;
    await setManualUserApproval(f.creator, { approved: false, decidedBy: "admin UI", source: "admin_ui" });
    try {
      await scheduler.runSchedule(armed, { runner: async () => assert.fail("must not run") });
      assert.equal(saved(armed.id).enabled, false);
      assert.equal(f.connector.posts.length, 1);
      assert.equal(f.connector.posts[0].conversationId, f.channelId);
      assert.equal(f.connector.posts[0].threadKey, thread, "the notice is in the thread the loop lives in");
      assert.match(f.connector.posts[0].text, /This loop was paused and did not run/);
      assert.equal(eventRows("automated_turn_refused", f.creator)[0].origin, "schedule");
      assert.equal(slackPosts.length, 0);
      // The scheduler's next passes find a paused row: no tick, no second notice.
      for (const later of [6, 11, 16]) await scheduler.tick(Date.now() + later * MIN, { runner: async () => assert.fail("must not run") });
      assert.equal(f.connector.posts.length, 1);
      assert.equal(eventRows("automated_turn_refused", f.creator).length, 1);
    } finally { stopThreadLoops(f.channelId, thread); }
  });
}
