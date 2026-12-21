// Unattended work runs as a STORED author, and a person who is no longer allowed to talk in a
// conversation must not keep work running there as them: a schedule, a loop tick, a background
// job, its continuation and a turn replayed after a restart all ask the typed door's own rule
// again (src/gateway/stored-author.ts) before they start. The run API's principal, another
// conversation's agent and a row with no author have no approval to lose and run as before.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const { BackgroundJobs } = await import("../src/gateway/background.js") as unknown as { BackgroundJobs: new (options: Row) => Row };
const { recordActiveRun, takeStaleRuns } = await import("../src/gateway/active-runs.js") as unknown as {
  recordActiveRun: (id: string, rec: Row) => void; takeStaleRuns: () => Row[] };
const { recoverRuns } = await import("../src/slack/run-recovery.ts") as unknown as { recoverRuns: (stale: Row[], options: Row) => Promise<void> };
const { checkMessageAdmission } = await import("../src/gateway/message-flow.ts");
const { agentPrincipal, API_PRINCIPAL } = await import("../src/config/api-principal.js");
const { storedAuthorAccess, storedAuthorRefused, authorStanding } = await import("../src/gateway/stored-author.ts");
const { setManualUserApproval } = await import("../src/config/user-approval.ts");

const MIN = 60_000;
const base = new Date(2026, 10, 12, 9, 0).getTime();
const cronAt = (ms: number) => `${new Date(ms).getMinutes()} ${new Date(ms).getHours()} * * *`;
const saved = (id: string) => (schedules.getSchedules() as Row[]).find((row) => row.id === id) as Row;
const eventRows = (name: string, author: string) => (getDb().prepare("SELECT * FROM events WHERE event = ? AND author = ?").all(name, author) as Row[])
  .map((row) => ({ ...row, ...(row.data ? JSON.parse(row.data) : {}) }));
const pausedFor = (id: string) => (getDb().prepare("SELECT data FROM events WHERE event = 'schedule_paused'").all() as Row[])
  .map((row) => JSON.parse(row.data)).filter((data) => data.id === id);

await store.setUser("U_SA_ADMIN", { name: "Admin", isAdmin: true, approved: true });
await store.setUser("U_SA_OK", { name: "Approved", approved: true });
await store.setUser("U_SA_GONE", { name: "Former user", approved: false });

let seq = 0;
async function conversation(meta: Row = {}, { isDM = false } = {}) {
  const id = `${isDM ? "D" : "C"}_SA_${++seq}`;
  const entry = await store.upsertChannelEntry(id, { name: `stored-author-${seq}`, type: isDM ? "im" : "channel", isDM }) as Row;
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId: id, type: isDM ? "im" : "channel", isDM }), ...meta });
  return { id, slug: entry.slug as string };
}

let posts: Row[] = [];
let timer: ReturnType<typeof setInterval>;
const client = { chat: { postMessage: async (payload: Row) => { posts.push(payload); return { ok: true, ts: "1794000000.000001" }; } } };
const slack = { snapshot: () => ({ connected: true, teamId: "T_SA", botUserId: "U_BOT" }), getClient: () => client };
beforeEach(() => {
  getDb().exec("DELETE FROM schedules");
  schedules.saveSchedulerCursor(0);
  scheduler.resetSchedulerState();
  posts = [];
  timer = scheduler.startScheduler({ slack, immediate: false });
});
afterEach(() => clearInterval(timer));

function schedule(ch: { id: string; slug: string }, createdBy: string, patch: Row = {}) {
  const row = schedules.addSchedule({ channelId: ch.id, slug: ch.slug, kind: "task", delivery: "channel", cron: cronAt(base),
    prompt: "weekly check", description: "Weekly check", notify: "none", createdBy, ...patch } as any) as Row;
  return schedules.updateSchedule(row.id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString() }) as Row;
}

// ── The rule ────────────────────────────────────────────────────────────────────────────────────
test("a stored author is asked the typed door's own rule, from the conversation's live record", async () => {
  const open = await conversation();
  const admins = await conversation({ access: "admins" });
  const named = await conversation({ access: "admins", allowedUsers: ["U_SA_OK"] });
  const locked = await conversation({ access: "none" });
  const excluded = await conversation({ excludedUsers: ["U_SA_OK"] });
  const dm = await conversation({}, { isDM: true });
  const table: [string, { id: string; slug: string }, string, boolean][] = [
    ["an approved user where approved members talk", open, "U_SA_OK", true],
    ["an admin", admins, "U_SA_ADMIN", true],
    ["an approved user in an admins-only conversation", admins, "U_SA_OK", false],
    ["an approved user named there", named, "U_SA_OK", true],
    ["an admin in a locked conversation that does not name them", locked, "U_SA_ADMIN", false],
    ["an excluded user", excluded, "U_SA_OK", false],
    ["a person who was un-approved", open, "U_SA_GONE", false],
    ["a person the gateway has no record of", open, "U_SA_NOBODY", false],
    ["an approved user's own direct message", dm, "U_SA_OK", true],
    ["an un-approved person's direct message", dm, "U_SA_GONE", false],
  ];
  for (const [label, ch, authorId, allowed] of table) {
    const access = await storedAuthorAccess({ channelId: ch.id, authorId });
    assert.equal(access.allowed, allowed, label);
    assert.equal(access.reason, allowed ? "" : "unauthorized", label);
    // The same answer the typed door gives for the same person and conversation.
    const meta = await store.getChannelMeta(ch.slug) as Row;
    const typed = await checkMessageAdmission({ actorId: authorId, isDM: ch.id.startsWith("D"), meta, slug: ch.slug, threadKey: "1.1" });
    assert.equal(typed.denial === null, allowed, `typed door: ${label}`);
    assert.equal((await authorStanding(meta, authorId, ch.id.startsWith("D"))).authorized, allowed, label);
  }
});

test("principals that are no person have no approval to lose, and a missing conversation is left to the run", async () => {
  const locked = await conversation({ access: "none" });
  for (const [authorId, kind] of [[API_PRINCIPAL, "api"], [agentPrincipal("some-channel"), "agent"], ["", "none"]] as const) {
    assert.deepEqual(await storedAuthorAccess({ channelId: locked.id, authorId }), { allowed: true, kind, reason: "", slug: "" });
    assert.equal(await storedAuthorRefused({ channelId: locked.id, authorId, origin: "schedule" }), false);
  }
  const gone = await storedAuthorAccess({ channelId: "C_SA_UNREGISTERED", authorId: "U_SA_OK" });
  assert.equal(gone.reason, "conversation-missing");
  assert.equal(await storedAuthorRefused({ channelId: "C_SA_UNREGISTERED", authorId: "U_SA_OK", origin: "schedule" }), false,
    "not this helper's refusal: a run in an unregistered conversation never starts");
});

// ── Schedules ───────────────────────────────────────────────────────────────────────────────────
test("schedules owned by the run API principal, another conversation's agent or nobody run as before", async () => {
  const ch = await conversation({ access: "none" });
  const rows = [API_PRINCIPAL, agentPrincipal("some-channel"), ""].map((createdBy) => schedule(ch, createdBy));
  const ran: string[] = [];
  await scheduler.tick(base, { runner: async (args: Row) => { ran.push(args.authorId); return { content: "done", engine: "codex" }; }, deliver: async () => {} });
  assert.deepEqual(ran.sort(), [API_PRINCIPAL, agentPrincipal("some-channel"), ""].sort());
  for (const row of rows) assert.equal(saved(row.id).enabled, true);
});

test("an approved creator's schedule runs; once they are un-approved it is paused with one notice and never fires as them", async () => {
  const ch = await conversation();
  await store.setUser("U_SA_LEAVER", { name: "Leaver", approved: true });
  const row = schedule(ch, "U_SA_LEAVER");
  let executions = 0;
  const runner = async () => { executions++; return { content: "done", engine: "codex" }; };
  await scheduler.tick(base, { runner, deliver: async () => {} });
  assert.equal(executions, 1, "an approved creator's schedule runs");

  await setManualUserApproval("U_SA_LEAVER", { approved: false, decidedBy: "admin UI", source: "admin_ui" });
  posts = [];
  await scheduler.tick(base + 24 * 60 * MIN, { runner, deliver: async () => assert.fail("nothing to deliver") });
  assert.equal(executions, 1, "the run did not start");
  const after = saved(row.id);
  assert.equal(after.enabled, false, "paused, so it does not refire every tick");
  assert.match(after.lastStatus, /^paused: its creator is no longer allowed to use the agent here/);
  assert.equal(after.activeRunId, null);
  const refused = eventRows("automated_turn_refused", "U_SA_LEAVER");
  assert.equal(refused.length, 1);
  assert.deepEqual([refused[0].origin, refused[0].reason, refused[0].channel, refused[0].slug], ["schedule", "unauthorized", ch.id, ch.slug]);
  assert.deepEqual(pausedFor(row.id).map((data) => data.reason), ["creator_not_allowed"]);
  assert.equal(posts.length, 1, "one plain notice where the schedule delivers");
  assert.equal(posts[0].channel, ch.id);
  assert.match(posts[0].text, /Weekly check/);
  assert.match(posts[0].text, /paused/);
  assert.match(posts[0].text, /no longer allowed to use the agent in this conversation/);
  assert.match(posts[0].text, /create it again/);
  assert.match(posts[0].text, /admin can approve/);
  const run = listScheduleRuns({ scheduleId: row.id })[0];
  assert.equal(run.status, "skipped");
  assert.equal(run.errorKind, "creator_access");

  // Later minutes and days: nothing runs, nothing is posted or logged again.
  await scheduler.tick(base + 24 * 60 * MIN + MIN, { runner });
  await scheduler.tick(base + 48 * 60 * MIN, { runner });
  assert.equal(executions, 1);
  assert.equal(posts.length, 1);
  assert.equal(eventRows("automated_turn_refused", "U_SA_LEAVER").length, 1);

  // Re-approved and resumed by hand: it runs again. Nothing resumes on its own.
  await setManualUserApproval("U_SA_LEAVER", { approved: true, decidedBy: "admin UI", source: "admin_ui" });
  await scheduler.tick(base + 72 * 60 * MIN, { runner, deliver: async () => {} });
  assert.equal(executions, 1, "re-approval alone does not resume a paused schedule");
  schedules.updateSchedule(row.id, { enabled: true });
  // (Re-enabling starts a new eligibility boundary at the real clock; these ticks are simulated.)
  schedules.updateSchedule(row.id, { cronEligibleSince: new Date(base).toISOString() });
  await scheduler.tick(base + 96 * 60 * MIN, { runner, deliver: async () => {} });
  assert.equal(executions, 2);
});

test("a schedule whose creator the conversation's own policy no longer admits is paused too, and a reminder is no exception", async () => {
  const ch = await conversation({ access: "admins", allowedUsers: ["U_SA_OK"] });
  const task = schedule(ch, "U_SA_OK");
  const reminder = schedule(ch, "U_SA_OK", { kind: "reminder", prompt: "Submit timesheets", description: "Timesheets" });
  let executions = 0;
  const runner = async () => { executions++; return { content: "done", engine: "codex" }; };
  await scheduler.tick(base, { runner, deliver: async () => {} });
  assert.equal(executions, 1);
  assert.ok(posts.some((post) => /Submit timesheets/.test(post.text)), "the reminder of a current user is posted");

  await store.patchChannelMeta(ch.slug, { allowedUsers: [] });
  posts = [];
  await scheduler.tick(base + 24 * 60 * MIN, { runner, deliver: async () => assert.fail("nothing to deliver") });
  assert.equal(executions, 1);
  assert.equal(saved(task.id).enabled, false);
  assert.equal(saved(reminder.id).enabled, false);
  assert.equal(posts.length, 2, "one notice per paused schedule");
  assert.ok(!posts.some((post) => /Submit timesheets$/.test(post.text)), "the reminder itself is not posted");
});

test("a former user's schedule that never had a user record is paused at its next fire", async () => {
  // A person admitted by a stored "everyone" conversation, or a former per-channel guest.
  const ch = await conversation({ access: "everyone", allowedUsers: ["U_SA_GUEST"] });
  const row = schedule(ch, "U_SA_GUEST");
  await scheduler.tick(base, { runner: async () => assert.fail("must not run as a person who is not a user") });
  assert.equal(saved(row.id).enabled, false);
  assert.equal(eventRows("automated_turn_refused", "U_SA_GUEST").length, 1);
  assert.equal(posts.length, 1);
});

// docs/OPERATIONS.md hands operators two sqlite3 queries for this upgrade. They are run here, word
// for word as the page prints them, against the gateway's own schema: a query that no longer
// matches how a paused schedule is stored would list nothing on a real install.
function operationsQuery(comment: string): string {
  const doc = readFileSync(new URL("../docs/OPERATIONS.md", import.meta.url), "utf8");
  const at = doc.indexOf(`# ${comment}`);
  assert.ok(at >= 0, `docs/OPERATIONS.md still carries "# ${comment}"`);
  const match = /sqlite3 ~\/\.channelgate\/gateway\.db "([^"]+)"/.exec(doc.slice(at));
  assert.ok(match, `a sqlite3 query follows "# ${comment}"`);
  return match[1];
}

test("the documented queries list a former guest's schedule: enabled before its next fire, paused after it", async () => {
  const ch = await conversation({ access: "everyone", allowedUsers: ["U_SA_GUEST_DOC"] });
  const row = schedule(ch, "U_SA_GUEST_DOC");
  const other = schedule(ch, "U_SA_OK");
  const ids = (sql: string) => (getDb().prepare(sql).all() as Row[]).map((r) => r.id);

  const pending = operationsQuery("Enabled schedules whose creator is not an approved user or admin (they pause at their next fire)");
  assert.deepEqual(ids(pending), [row.id], "before the fire: the guest's enabled schedule, not the approved user's");
  const paused = operationsQuery("Paused schedules of people who are no longer users");
  assert.deepEqual(ids(paused), [], "nothing is paused yet");

  let executions = 0;
  await scheduler.tick(base, { runner: async (args: Row) => {
    assert.equal(args.authorId, "U_SA_OK", "must not run as a person who is not a user");
    executions++;
    return { content: "done", engine: "codex" };
  }, deliver: async () => {} });
  assert.equal(executions, 1);
  assert.match(saved(row.id).lastStatus, /^paused: its creator/);
  const listed = getDb().prepare(paused).all() as Row[];
  assert.deepEqual(listed.map((r) => [r.id, r.channel_id, r.creator, r.title]), [[row.id, ch.id, "U_SA_GUEST_DOC", "Weekly check"]]);
  assert.deepEqual(ids(pending), [], "after the fire it is no longer enabled");
  assert.equal(saved(other.id).enabled, true);
});

test("a loop tick of a person who is no longer a user does not run, and says so in the loop's thread", async () => {
  const ch = await conversation();
  const thread = "1794000000.000500";
  await store.setUser("U_SA_LOOPER", { name: "Looper", approved: true });
  const armed = armLoop({ channelId: ch.id, slug: ch.slug, threadTs: thread, authorId: "U_SA_LOOPER",
    wakeup: { kind: "loop_wakeup", mode: "interval", cron: "*/5 * * * *", prompt: "check" }, maxTicks: 3 }).schedule as Row;
  await setManualUserApproval("U_SA_LOOPER", { approved: false, decidedBy: "admin UI", source: "admin_ui" });
  try {
    await scheduler.runSchedule(armed, { runner: async () => assert.fail("must not run") });
    assert.equal(saved(armed.id).enabled, false);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].thread_ts, thread, "the notice is in the thread the loop lives in");
    assert.match(posts[0].text, /loop/i);
    assert.equal(eventRows("automated_turn_refused", "U_SA_LOOPER")[0].origin, "schedule");
  } finally { stopThreadLoops(ch.id, thread); }
});

// ── Background work ─────────────────────────────────────────────────────────────────────────────
test("background work is not started for a stored author who may no longer talk in the conversation", async () => {
  const ch = await conversation({ autoMode: true, allowBash: true });
  const jobs = new BackgroundJobs({ slack, runner: async () => assert.fail("must not run") });
  for (const kind of ["agent", "shell"]) {
    const started = await jobs.start({ channelId: ch.id, slug: ch.slug, authorId: "U_SA_GONE", threadKey: "1794000000.000700", kind,
      task: "summarize the week", command: "true", label: "fixture" });
    assert.equal(started.ok, false, kind);
    assert.match(started.error, /no longer allowed to use the agent in this conversation/, kind);
  }
  // The durable approval's executor, clicked long after the request was saved.
  const approved = await jobs.startApproved({ id: "approval-1", decidedBy: "U_SA_ADMIN",
    action: { kind: "background_shell", channelId: ch.id, slug: ch.slug, authorId: "U_SA_GONE", threadKey: "1794000000.000700", command: "true", label: "fixture" } });
  assert.equal(approved.ok, false);
  assert.match(approved.error, /no longer allowed to use the agent in this conversation/);
  const refused = eventRows("automated_turn_refused", "U_SA_GONE").filter((row) => row.channel === ch.id);
  assert.deepEqual(refused.map((row) => row.origin), ["background_agent", "background_job", "background_job"]);
  assert.equal(jobs.jobs.size, 0);
});

test("a finished job's continuation is not run as a person who is no longer a user: the thread gets one plain notice", async () => {
  const ch = await conversation();
  let ran = 0;
  const jobs = new BackgroundJobs({ slack, runner: async () => { ran++; return { content: "continued", engine: "codex" }; } });
  const rec = (id: string, authorId: string) => ({ id, kind: "shell", channelId: ch.id, slug: ch.slug, authorId, threadKey: "1794000000.000800",
    label: "fixture job", command: "true", startedAt: Date.now() - 1000, pid: null, maxMs: 60000, logFile: "", tail: "output", timedOut: false });
  const gone = rec("sa-continuation-gone", "U_SA_GONE");
  jobs.jobs.set(gone.id, gone);
  await jobs._finish(gone, { code: 0 });
  assert.equal(ran, 0, "no engine turn as the former user");
  assert.equal(jobs.jobs.has(gone.id), false, "the row is retired: the thread was told");
  const notices = posts.filter((post) => /no longer allowed to use the agent in this conversation/.test(post.text));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].thread_ts, "1794000000.000800");
  assert.deepEqual(eventRows("automated_turn_refused", "U_SA_GONE").filter((row) => row.channel === ch.id).map((row) => row.origin), ["continuation"]);

  // A current user's job is continued as before.
  const ok = rec("sa-continuation-ok", "U_SA_OK");
  jobs.jobs.set(ok.id, ok);
  await jobs._finish(ok, { code: 0 });
  assert.equal(ran, 1);
});

// ── Restart recovery (Slack's replay of a turn its row kept) ────────────────────────────────────
test("a turn replayed after a restart is not run for an author who lost access meanwhile: one plain notice, the row retired", async () => {
  const replay = async (authorId: string) => {
    const ch = await conversation();
    const id = `${ch.slug}::1700000000.000100::1700000000.000200`;
    recordActiveRun(id, { id, channelId: ch.id, slug: ch.slug, authorId, threadKey: "1700000000.000100", text: "ship the report", request: "ship the report" });
    const runs: Row[] = [], delivered: Row[] = [];
    await recoverRuns(takeStaleRuns(), { slack, runner: async (args: Row) => { runs.push(args); return { content: "done", engine: "claude", usage: { output_tokens: 3 } }; },
      deliver: async (_client: unknown, payload: Row) => { delivered.push(payload); }, usageRecorder: async () => {} });
    return { ch, id, runs, delivered, row: getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id) };
  };
  const gone = await replay("U_SA_GONE");
  assert.equal(gone.runs.length, 0, "the stored request is not run as them");
  assert.equal(gone.delivered.length, 0);
  assert.equal(gone.row, undefined, "the thread was told: the row is retired");
  const notices = posts.filter((post) => post.channel === gone.ch.id && /was not resumed/.test(post.text));
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /no longer allowed to use the agent in this conversation/);
  assert.equal(notices[0].thread_ts, "1700000000.000100");
  assert.deepEqual(eventRows("automated_turn_refused", "U_SA_GONE").filter((row) => row.channel === gone.ch.id).map((row) => row.origin), ["recovery"]);

  const ok = await replay("U_SA_OK");
  assert.equal(ok.runs.length, 1, "a current user's interrupted turn is replayed as before");
  assert.equal(ok.runs[0].authorId, "U_SA_OK");
});
