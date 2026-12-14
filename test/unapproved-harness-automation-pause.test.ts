// A schedule or `/loop` whose run is refused because the harness it needs is not approved in the
// conversation used to post the same refusal at every fire (live QA: a loop every two minutes
// until someone stopped it). No later fire gets past that refusal on its own, so it now follows
// the existing rule for a creator who lost access (src/gateway/scheduler.js pauseSchedule): the
// row is paused, the refusal is said once where it delivers, the run ledger and a
// `schedule_paused` audit row keep why. A run that started and was stopped mid-turn is delivered
// as before; the next fire, refused before anything starts, pauses.
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const { getDb } = await import("../src/db/index.js");
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const schedules = await import("../src/config/schedules.js") as unknown as Record<string, (...args: any[]) => any>;
const scheduler = await import("../src/gateway/scheduler.js") as unknown as Record<string, any>;
const { armLoop, stopThreadLoops } = await import("../src/gateway/loops.js");

const MIN = 60_000;
const base = new Date(2026, 10, 14, 9, 0).getTime();
const cronAt = (ms: number) => `${new Date(ms).getMinutes()} ${new Date(ms).getHours()} * * *`;
const saved = (id: string) => (schedules.getSchedules() as Row[]).find((row) => row.id === id) as Row;
const pausedFor = (id: string) => (getDb().prepare("SELECT data FROM events WHERE event = 'schedule_paused'").all() as Row[])
  .map((row) => JSON.parse(row.data)).filter((data) => data.id === id);
const REFUSAL = "Claude Code is not approved for this conversation. Approved here: Codex (any license). Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings.";
const refused = (extra: Row = {}) => ({ slug: "", cwd: "", model: "", engine: "claude", content: REFUSAL, engineRefused: true, channelEngineRefused: true,
  sessionId: null, isNew: false, usage: {}, costUSD: 0, durationMs: 0, ...extra });

await store.setUser("U_HP_OWNER", { name: "Owner", approved: true });
let seq = 0;
async function conversation() {
  const id = `C_HP_${++seq}`;
  const entry = await store.upsertChannelEntry(id, { name: `harness-pause-${seq}`, type: "channel", isDM: false }) as Row;
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId: id, type: "channel", isDM: false }) });
  return { id, slug: entry.slug as string };
}

let posts: Row[] = [];
let timer: ReturnType<typeof setInterval>;
const client = { chat: { postMessage: async (payload: Row) => { posts.push(payload); return { ok: true, ts: "1794100000.000001" }; } } };
const slack = { snapshot: () => ({ connected: true, teamId: "T_HP", botUserId: "U_BOT" }), getClient: () => client };
beforeEach(() => {
  getDb().exec("DELETE FROM schedules");
  schedules.saveSchedulerCursor(0);
  scheduler.resetSchedulerState();
  posts = [];
  timer = scheduler.startScheduler({ slack, immediate: false });
});
afterEach(() => clearInterval(timer));

test("a schedule refused for an unapproved harness is paused with one notice instead of refusing at every fire", async () => {
  const ch = await conversation();
  const row = schedules.addSchedule({ channelId: ch.id, slug: ch.slug, kind: "task", delivery: "channel", cron: cronAt(base),
    prompt: "daily check", description: "Daily check", notify: "none", createdBy: "U_HP_OWNER" } as any) as Row;
  schedules.updateSchedule(row.id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString() });
  let executions = 0;
  const runner = async () => { executions++; return refused(); };
  await scheduler.tick(base, { runner, deliver: async () => assert.fail("a refusal that pauses is not delivered as an answer") });
  assert.equal(executions, 1);
  const after = saved(row.id);
  assert.equal(after.enabled, false, "paused, so it does not refuse again at the next fire");
  assert.equal(after.lastStatus, scheduler.HARNESS_PAUSED_STATUS);
  assert.deepEqual(pausedFor(row.id).map((event) => event.reason), ["harness_not_approved"]);
  const notices = posts.filter((post) => /was paused and did not run/.test(String(post.text)));
  assert.equal(notices.length, 1, "said once");
  assert.ok(String(notices[0].text).includes("Claude Code is not approved for this conversation. Approved here: Codex (any license)."), "with the refusal's own words");
  await scheduler.tick(base + 24 * 60 * MIN, { runner });
  assert.equal(executions, 1, "a paused schedule does not fire");
});

test("a loop whose harness was taken off the list pauses in its own thread after one refusal", async () => {
  const ch = await conversation();
  const thread = "1794100000.000500";
  const armed = armLoop({ channelId: ch.id, slug: ch.slug, threadTs: thread, authorId: "U_HP_OWNER",
    wakeup: { kind: "loop_wakeup", mode: "interval", cron: "*/2 * * * *", prompt: "check the build" }, maxTicks: 50 }).schedule as Row;
  try {
    await scheduler.runSchedule(armed, { runner: async () => refused(), deliver: async () => assert.fail("not delivered as an answer") });
    assert.equal(saved(armed.id).enabled, false);
    assert.equal(saved(armed.id).lastStatus, scheduler.HARNESS_PAUSED_STATUS);
    const notice = posts.find((post) => /This loop was paused and did not run/.test(String(post.text)));
    assert.ok(notice, `one notice (${JSON.stringify(posts)})`);
    assert.equal(notice.thread_ts, thread, "in the loop's own thread");
  } finally { stopThreadLoops(ch.id, thread); }
});

test("a run that started and was stopped part-way is delivered as before, not paused", async () => {
  const ch = await conversation();
  const row = schedules.addSchedule({ channelId: ch.id, slug: ch.slug, kind: "task", delivery: "channel", cron: cronAt(base),
    prompt: "weekly check", description: "Weekly check", notify: "none", createdBy: "U_HP_OWNER" } as any) as Row;
  schedules.updateSchedule(row.id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString() });
  let delivered = 0;
  await scheduler.tick(base, {
    runner: async () => refused({ content: `This turn stopped part-way: ${REFUSAL}`, engineStarted: true, usageRecorded: true, revokedMidTurn: true }),
    deliver: async () => { delivered++; },
  });
  assert.equal(delivered, 1);
  assert.equal(saved(row.id).enabled, true);
  assert.deepEqual(pausedFor(row.id), []);
});
