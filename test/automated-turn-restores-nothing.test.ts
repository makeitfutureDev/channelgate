// "A message is proof of presence" has a limit: what is not a delivery proves nothing and restores
// nothing (FEATURES, conversation presence). On Microsoft Teams and Google Chat, for a
// conversation archived because the agent was removed from it:
//   - a daemon-started turn (an automated origin) through the real intake leaves the record
//     archived, writes no `conversation_restored` and starts no engine; a person's message, which
//     the chat system really delivered, restores it and runs;
//   - a schedule there is paused once, however many times it comes due, never runs, and runs
//     again after the chat system's "added" event restored the conversation.
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const store = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const schedules = await load("../src/config/schedules.js");
const scheduler = await load("../src/gateway/scheduler.js");
const { listScheduleRuns } = await load("../src/gateway/schedule-runs.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { markAgentRemoved, markAgentPresent, AGENT_REMOVED_REASON } = await import("../src/gateway/conversation-presence.ts");
const { AUTOMATED_ORIGINS } = await import("../src/gateway/origins.ts");
const createIngest = (await load("../src/platforms/ingest.js")).createIngest as (options: Row) => (message: Row, context?: Row) => Promise<Row>;

saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false });
const events = (name: string, channelId: string) => (getDb().prepare("SELECT data FROM events WHERE event = ? AND channel = ? ORDER BY id").all(name, channelId) as Row[]).map((row) => JSON.parse(row.data || "{}"));
const lifecycle = async (slug: string) => { const meta = await store.getChannelMeta(slug); return [Boolean(meta.archived), meta.archivedReason ?? null]; };
const quiet = { error() {}, warn() {}, info() {}, log() {} };
const SURFACES = [
  { platform: "msteams", raw: (name: string) => `19:${name.toLowerCase()}@thread.tacv2`, id: (raw: string) => `teams:${raw}`, thread: () => "1000" },
  { platform: "googlechat", raw: (name: string) => `spaces/${name}`, id: (raw: string) => `gchat:${raw}`, thread: (raw: string) => `${raw}/threads/work` },
];

for (const surface of SURFACES) {
  const { platform } = surface;
  test(`${platform}: a daemon-started turn into a conversation archived by removal restores nothing; a delivered message does`, async () => {
    const name = `RESTORENOTHING${platform.toUpperCase()}`;
    const rawConversationId = surface.raw(name), conversationId = surface.id(rawConversationId), threadKey = surface.thread(rawConversationId);
    const userId = `restore-nothing-${platform}`;
    await store.setUser(userId, { name: "Member", approved: true });
    const runs: Row[] = [];
    const connector: Row = { platform, deliveryIdentity: `test:${name}`,
      async post({ text }: Row) { return { conversationId: rawConversationId, messageId: `m-${text.length}`, threadKey }; }, async edit() {} };
    const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: () => null,
      run: async (args: Row) => { runs.push(args); return { content: "an answer", engine: "claude" }; } });
    let count = 0;
    const message = (text: string) => ({ platform, rawConversationId, conversationId, threadKey, isDM: false, kind: "channel", conversationName: name,
      userId, userName: "Member", mentionsBot: true, trigger: "message", messageId: `${name}-${++count}`, text, attachments: [], mentions: [] });

    // The conversation is known and served, then the chat system reports the agent removed.
    await ingest(message("hello"));
    assert.equal(runs.length, 1);
    const slug = String((await store.getChannelEntry(conversationId)).slug);
    assert.equal(await markAgentRemoved(conversationId, { detail: "removed", platform }), true);
    assert.deepEqual(await lifecycle(slug), [true, AGENT_REMOVED_REASON]);

    // Every automated origin: the daemon made this turn, no chat system delivered it.
    const origins = [...(AUTOMATED_ORIGINS as Iterable<string>)];
    assert.ok(origins.length >= 1);
    for (const origin of origins) {
      const outcome = await ingest(message(`an automated turn (${origin})`), { automation: { origin } }).catch((error: Error) => ({ error }));
      assert.deepEqual(await lifecycle(slug), [true, AGENT_REMOVED_REASON], `${origin}: still archived — ${JSON.stringify(outcome)?.slice(0, 160)}`);
    }
    assert.deepEqual(events("conversation_restored", conversationId), [], "no restore was recorded");
    assert.equal(runs.length, 1, "no engine was started for an archived conversation");

    // A person writes there: the chat system delivered it, so the agent is in the conversation.
    await ingest(message("are you back?"));
    assert.deepEqual(await lifecycle(slug), [false, null]);
    assert.deepEqual(events("conversation_restored", conversationId).map((row) => row.detail), ["message"]);
    assert.equal(runs.length, 2, "and the message is answered");
  });
}

// ── Schedules ───────────────────────────────────────────────────────────────────────────────────
const MIN = 60_000;
const base = new Date(2026, 10, 12, 9, 0).getTime();
const cronAt = (ms: number) => `${new Date(ms).getMinutes()} ${new Date(ms).getHours()} * * *`;
let timer: ReturnType<typeof setInterval>;
beforeEach(() => {
  getDb().exec("DELETE FROM schedules");
  schedules.saveSchedulerCursor(0);
  scheduler.resetSchedulerState();
  timer = scheduler.startScheduler({ slack: { snapshot: () => ({ connected: false }), getClient: () => null }, immediate: false });
});
afterEach(() => clearInterval(timer));

for (const surface of SURFACES) {
  const { platform } = surface;
  test(`${platform}: a schedule in a conversation archived by a removal is paused once and never runs; after "added" it runs again`, async (t) => {
    const name = `SCHEDARCHIVED${platform.toUpperCase()}`;
    const channelId = surface.id(surface.raw(name)), creator = `sched-archived-${platform}`;
    const entry = await store.upsertChannelEntry(channelId, { name: name.toLowerCase(), platform, type: "channel", isDM: false });
    await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, platform, type: "channel", isDM: false }), access: "approved" });
    await store.setUser(creator, { name: "Creator", approved: true, platform });
    const posts: Row[] = [];
    const connector = { posts, platform, ready: () => true,
      async post(payload: Row) { posts.push(payload); return { messageId: `m-${posts.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
      async postCard(payload: Row) { posts.push(payload); return { messageId: `c-${posts.length}`, conversationId: payload.conversationId, threadKey: "" }; },
      async updateCard() {}, async edit() {}, async remove() {}, async openDm(id: string) { return `dm-${id}`; },
      threadFor: (key: string) => (key ? String(key) : null), supportsThreads: () => true, async directory() { return { map: new Map(), maxWords: 3 }; } };
    registerTransport(platform, { getConnector: () => connector });
    t.after(() => unregisterTransport(platform));
    const row = schedules.updateSchedule(schedules.addSchedule({ channelId, slug: entry.slug, kind: "task", delivery: "channel", cron: cronAt(base),
      prompt: "weekly check", description: "Weekly check", notify: "none", createdBy: creator }).id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString() });
    const saved = () => (schedules.getSchedules() as Row[]).find((candidate) => candidate.id === row.id) as Row;
    const paused = () => (getDb().prepare("SELECT data FROM events WHERE event = 'schedule_paused'").all() as Row[]).map((event) => JSON.parse(event.data)).filter((data) => data.id === row.id);
    let executions = 0;
    const runner = async () => { executions++; return { content: "done", engine: "codex" }; };

    await scheduler.tick(base, { runner, deliver: async () => {} });
    assert.equal(executions, 1, "served: the schedule runs");

    assert.equal(await markAgentRemoved(channelId, { detail: "removed", platform }), true);
    posts.length = 0;
    for (const day of [1, 2, 3]) await scheduler.tick(base + day * 24 * 60 * MIN, { runner, deliver: async () => assert.fail("nothing to deliver") });
    assert.equal(executions, 1, "an archived conversation's schedule does not run");
    assert.deepEqual(paused().map((data) => data.reason), ["channel_archived"], "paused once, not once per fire");
    assert.match(saved().lastStatus, /^paused: channel archived \(bot removed\)/);
    assert.equal(saved().enabled, true, "not disabled: it resumes with the conversation");
    assert.equal(posts.length, 0, "nothing is posted into a conversation the agent is not in");
    assert.equal(listScheduleRuns({ scheduleId: row.id }).length, 1, "no run was recorded for the fires it sat out");
    assert.deepEqual((await store.getChannelMeta(entry.slug)).archived, true, "and the scheduler restored nothing");
    assert.deepEqual(events("conversation_restored", channelId), []);

    // The chat system's "added" event.
    assert.equal(await markAgentPresent(channelId, { detail: "added", platform }), true);
    await scheduler.tick(base + 4 * 24 * 60 * MIN, { runner, deliver: async () => {} });
    assert.equal(executions, 2, "it runs again at its next fire");
    assert.equal(paused().length, 1);
  });
}
