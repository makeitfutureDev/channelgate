// The edges of the stored-author rule and of the approval write that the first pass left open:
//   - restart recovery when the rule's own lookup fails, and the thread outcome of a refused replay;
//   - background work asked for by a diagnosis turn (no origin is exempt from the rule);
//   - the pause of a schedule whose creator may no longer talk here: a silenced schedule stays
//     silent, and a one-time schedule is retired instead of staying disabled for ever;
//   - un-approving a person when the conversations naming them cannot be read, and when two of
//     those conversations share one access list (a linked work folder).
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { getDb } = await import("../src/db/index.js");
const schedules = await import("../src/config/schedules.js") as unknown as Record<string, (...args: any[]) => any>;
const scheduler = await import("../src/gateway/scheduler.js") as unknown as Record<string, any>;
const { BackgroundJobs } = await import("../src/gateway/background.js") as unknown as { BackgroundJobs: new (options: Row) => Row };
const { recordActiveRun, takeStaleRuns } = await import("../src/gateway/active-runs.js") as unknown as { recordActiveRun: (id: string, rec: Row) => void; takeStaleRuns: () => Row[] };
const { recoverRuns } = await import("../src/slack/run-recovery.ts") as unknown as { recoverRuns: (stale: Row[], options: Row) => Promise<void> };
const { runQueue } = await import("../src/gateway/thread-turn-owner.ts") as unknown as { runQueue: { hasRun: (runKey: string, id: string) => boolean } };
const { getSlackThread, indexSlackThread } = await import("../src/gateway/slack-threads.js") as unknown as Record<string, (...args: any[]) => any>;
const { storedAuthorRefused } = await import("../src/gateway/stored-author.ts");
const { setManualUserApproval } = await import("../src/config/user-approval.ts");
const { conversationsNaming } = await import("../src/config/named-members.ts");
const { ORIGIN_TABLE } = await import("../src/gateway/origins.ts") as unknown as { ORIGIN_TABLE: Record<string, Row> };

const MIN = 60_000;
const base = new Date(2026, 10, 12, 9, 0).getTime();
const eventRows = (name: string, where: string, value: string) => (getDb().prepare(`SELECT * FROM events WHERE event = ? AND ${where} = ?`).all(name, value) as Row[])
  .map((row) => ({ ...row, ...(row.data ? JSON.parse(row.data) : {}) }));

await store.setUser("U_SE_ADMIN", { name: "Admin", isAdmin: true, approved: true });
await store.setUser("U_SE_OK", { name: "Approved", approved: true });
await store.setUser("U_SE_GONE", { name: "Former user", approved: false });

let seq = 0;
async function conversation(meta: Row = {}) {
  const id = `C_SE_${++seq}`;
  const entry = await store.upsertChannelEntry(id, { name: `stored-author-edge-${seq}`, type: "channel", isDM: false }) as Row;
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId: id, type: "channel", isDM: false }), ...meta });
  return { id, slug: entry.slug as string };
}

let posts: Row[] = [];
let timer: ReturnType<typeof setInterval>;
const client = { chat: { postMessage: async (payload: Row) => { posts.push(payload); return { ok: true, ts: "1794000000.000001" }; } } };
const slack = { snapshot: () => ({ connected: true, teamId: "T_SE", botUserId: "U_BOT" }), getClient: () => client };
beforeEach(() => {
  getDb().exec("DELETE FROM schedules");
  schedules.saveSchedulerCursor(0);
  scheduler.resetSchedulerState();
  posts = [];
  timer = scheduler.startScheduler({ slack, immediate: false });
});
afterEach(() => clearInterval(timer));

// ── Restart recovery ────────────────────────────────────────────────────────────────────────────
const THREAD = "1700000000.000100";
async function interrupted(authorId: string) {
  const ch = await conversation();
  indexSlackThread({ channelId: ch.id, slug: ch.slug, root: { ts: THREAD, user: authorId, text: "ship the report" }, agentEngaged: true });
  const id = `${ch.slug}::${THREAD}::1700000000.000200`;
  recordActiveRun(id, { id, channelId: ch.id, slug: ch.slug, authorId, threadKey: THREAD, text: "ship the report", request: "ship the report" });
  return { ch, id, runKey: `${ch.slug}::${THREAD}` };
}
const recovery = (runs: Row[], more: Row = {}) => ({ slack, runner: async (args: Row) => { runs.push(args); return { content: "done", engine: "claude", usage: { output_tokens: 3 } }; },
  deliver: async () => {}, usageRecorder: async () => {}, ...more });
const row = (id: string) => getDb().prepare("SELECT data FROM active_runs WHERE id = ?").get(id);

test("recovery: a failed author lookup is not a refusal, does not strand the thread, and does not stop the other replays", async () => {
  const broken = await interrupted("U_SE_OK"), fine = await interrupted("U_SE_OK");
  const runs: Row[] = [];
  // The whole recovery used to reject here, with the first thread's reservation held until the
  // next restart and `run_recover_done` never written.
  await recoverRuns(takeStaleRuns(), recovery(runs, { authorRefused: async (args: Row) => {
    if (args.channelId === broken.ch.id) throw new Error("database is locked");
    return storedAuthorRefused(args as any);
  } }));
  assert.deepEqual(runs.map((run) => run.channelId), [fine.ch.id], "the other survivor is replayed; the one nobody could vouch for is not run");
  assert.equal(runQueue.hasRun(broken.runKey, broken.id), false, "the thread's reservation is released");
  assert.equal(row(broken.id), undefined, "its row is retired: the thread was told to send the message again");
  const told = posts.filter((post) => post.channel === broken.ch.id);
  assert.equal(told.length, 1);
  assert.match(told[0].text, /could not be resumed/);
  assert.match(told[0].text, /send it again/);
  assert.doesNotMatch(told[0].text, /no longer allowed/, "an error is not a refusal");
  assert.equal(told[0].thread_ts, THREAD);
  assert.equal(eventRows("automated_turn_refused", "channel", broken.ch.id).length, 0, "and is not audited as one");
  assert.deepEqual(eventRows("run_recover_skip", "channel", broken.ch.id).map((event) => event.reason), ["author check failed"]);
  assert.ok(getSlackThread(broken.ch.id, THREAD).error_ms > 0, "the thread shows the turn ended in an error");
});

test("recovery: a refused replay records the thread's outcome, as the attempt cap does", async () => {
  const gone = await interrupted("U_SE_GONE");
  assert.equal(getSlackThread(gone.ch.id, THREAD).error_ms, 0);
  const runs: Row[] = [];
  await recoverRuns(takeStaleRuns(), recovery(runs));
  assert.equal(runs.length, 0);
  assert.ok(getSlackThread(gone.ch.id, THREAD).error_ms > 0, "Activity does not keep showing the thread as working");
  assert.equal(runQueue.hasRun(gone.runKey, gone.id), false);
  assert.match(posts.find((post) => post.channel === gone.ch.id)?.text, /no longer allowed to use the agent in this conversation/);
});

// ── Background work asked for by a diagnosis turn ───────────────────────────────────────────────
test("background work: the diagnosis turn is no exception to the stored-author rule", async () => {
  // The daemon places a diagnosis turn in the diagnosis conversation AS the person whose run
  // failed (origin `diagnosis`, the daemon's own principal). That conversation is typically
  // restricted and does not admit them. The turn itself is the daemon's placement; work that
  // outlives it is not, so it is refused by the same rule as anybody's, and audited.
  assert.equal(ORIGIN_TABLE.diagnosis.principalKind, "daemon");
  const dev = await conversation({ access: "admins", autoMode: true, allowBash: true });
  const jobs = new BackgroundJobs({ slack, runner: async () => assert.fail("must not run") });
  const thread = "1794000000.000900";
  for (const kind of ["agent", "shell"]) {
    const started = await jobs.start({ channelId: dev.id, slug: dev.slug, authorId: "U_SE_OK", threadKey: `diagnosis::${thread}`, kind, task: "look into the failure", command: "true", label: "diagnosis" });
    assert.equal(started.ok, false, kind);
    assert.match(started.error, /Background work was not started: the person it would run as is no longer allowed to use the agent in this conversation/, kind);
  }
  assert.deepEqual(eventRows("automated_turn_refused", "channel", dev.id).map((event) => [event.author, event.origin]), [["U_SE_OK", "background_agent"], ["U_SE_OK", "background_job"]]);
  assert.equal(jobs.jobs.size, 0);
  // A failing author the diagnosis conversation does admit is not refused by this rule.
  assert.equal(await storedAuthorRefused({ channelId: dev.id, authorId: "U_SE_ADMIN", origin: "background_agent" }), false);
  assert.equal(eventRows("automated_turn_refused", "author", "U_SE_ADMIN").length, 0);
});

// ── The pause of a schedule whose creator may no longer talk here ───────────────────────────────
const cronAt = (ms: number) => `${new Date(ms).getMinutes()} ${new Date(ms).getHours()} * * *`;
const saved = (id: string) => (schedules.getSchedules() as Row[]).find((entry) => entry.id === id) as Row | undefined;
function schedule(ch: { id: string; slug: string }, patch: Row = {}) {
  const added = schedules.addSchedule({ channelId: ch.id, slug: ch.slug, kind: "task", delivery: "channel", cron: cronAt(base),
    prompt: "weekly check", description: "Weekly check", notify: "none", createdBy: "U_SE_GONE", ...patch } as any) as Row;
  return schedules.updateSchedule(added.id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString() }) as Row;
}
const never = async () => assert.fail("must not run as a person who is not a user");

test("schedule pause: a schedule whose failures are silenced, or that only speaks in a direct message, is paused without a notice in the conversation", async () => {
  const ch = await conversation();
  const loud = schedule(ch), silenced = schedule(ch, { failureNotify: false }), quiet = schedule(ch, { delivery: "dm-on-match", matchPrefix: "FOUND:" });
  await scheduler.tick(base, { runner: never });
  for (const entry of [loud, silenced, quiet]) {
    assert.equal(saved(entry.id)?.enabled, false, entry.id);
    assert.equal(saved(entry.id)?.lastStatus, scheduler.CREATOR_PAUSED_STATUS);
  }
  assert.equal(posts.length, 1, "only the schedule that announces its failures says so in the conversation");
  assert.match(posts[0].text, /was paused and did not run/);
  // Paused, in the ledger and audited all the same.
  const paused = eventRows("schedule_paused", "channel", ch.id).filter((event) => event.reason === "creator_not_allowed").map((event) => event.id).sort();
  assert.deepEqual(paused, [loud.id, silenced.id, quiet.id].sort());
  assert.equal(eventRows("automated_turn_refused", "channel", ch.id).length, 3);
});

test("schedule pause: a one-time schedule is retired, not left disabled for ever", async () => {
  const ch = await conversation();
  const once = schedule(ch, { cron: "", runAt: new Date(base).toISOString(), once: true, description: "Send the summary" });
  const recurring = schedule(ch);
  await scheduler.tick(base, { runner: never });
  assert.equal(saved(once.id), undefined, "its only run was refused: the row is gone");
  assert.equal(saved(recurring.id)?.enabled, false, "a recurring one stays, paused, to be resumed by hand");
  const notice = posts.find((post) => /Send the summary/.test(post.text));
  assert.match(notice?.text, /was cancelled and did not run/);
  assert.match(notice?.text, /A current user can create it again\.$/);
  assert.doesNotMatch(notice?.text, /resume it/);
  const audit = eventRows("schedule_paused", "channel", ch.id).find((event) => event.id === once.id);
  assert.equal(audit?.retired, true);
  const run = (getDb().prepare("SELECT * FROM schedule_runs WHERE schedule_id = ?").all(once.id) as Row[])[0];
  assert.equal(run?.status, "skipped", "the run ledger keeps what happened");
  // Nothing fires or is posted again.
  posts = [];
  await scheduler.tick(base + MIN, { runner: never });
  await scheduler.tick(base + 24 * 60 * MIN, { runner: never });
  assert.equal(posts.length, 0);
});

// ── Un-approving a person ───────────────────────────────────────────────────────────────────────
test("un-approval: when the conversations naming the person cannot be read, the decision is still saved, audited and answered", async () => {
  await store.setUser("U_SE_LEAVER", { name: "Leaver", approved: true });
  // This used to reject after the person's record was already written: no `user_unapproved`
  // event, and the Users page answered 500 for a save that had happened.
  const result = await setManualUserApproval("U_SE_LEAVER", { approved: false, decidedBy: "admin UI", source: "admin_ui" }, async () => { throw new Error("database is locked"); });
  assert.equal(result.approved, false);
  assert.deepEqual(result.removedNamedMembers, []);
  assert.equal(result.namedMemberRemovalErrors.length, 1);
  assert.equal(result.namedMemberRemovalErrors[0].channelId, "");
  assert.match(result.namedMemberRemovalErrors[0].error, /could not be read: database is locked/);
  assert.equal((await store.getUser("U_SE_LEAVER")).approved, false);
  const events = eventRows("user_unapproved", "author", "U_SE_LEAVER");
  assert.equal(events.length, 1, "the audit event is written regardless");
  assert.deepEqual(events[0].removedFrom, []);
});

test("un-approval: a conversation that shares another's access list follows its owner and is not reported as a failure", async () => {
  const root = tempDir("cg-authz-round3-");
  const workDir = path.join(root, "shared");
  mkdirSync(workDir);
  const previousRoot = process.env.CG_FS_ROOT;
  process.env.CG_FS_ROOT = root;
  try {
    await store.setUser("U_SE_LINKED", { name: "Linked", approved: true });
    // The linked conversation is listed BEFORE the one that owns the list.
    const follower = await store.upsertChannelEntry("C_SE_FOLLOWER", { name: "se-follower", type: "channel", isDM: false }) as Row;
    const owner = await store.upsertChannelEntry("C_SE_OWNER", { name: "se-owner", type: "channel", isDM: false }) as Row;
    const lonely = await conversation({ access: "admins", allowedUsers: ["U_SE_LINKED"] });
    await store.saveChannelMeta(owner.slug, { ...store.defaultChannelMeta({ channelId: "C_SE_OWNER", type: "channel", isDM: false }), workDir, access: "admins", allowedUsers: ["U_SE_LINKED", "U_SE_OK"] });
    await store.saveChannelMeta(follower.slug, { ...store.defaultChannelMeta({ channelId: "C_SE_FOLLOWER", type: "channel", isDM: false }), workDir });
    assert.equal((await store.getChannelMeta(follower.slug)).workspaceLink.slug, owner.slug);
    const listed = await conversationsNaming("U_SE_LINKED");
    assert.deepEqual(listed.map((entry) => entry.channelId), ["C_SE_FOLLOWER", "C_SE_OWNER", lonely.id]);

    const result = await setManualUserApproval("U_SE_LINKED", { approved: false, decidedBy: "admin UI", source: "admin_ui" });
    assert.deepEqual(result.namedMemberRemovalErrors, [], "the linked conversation is covered by its owner's write");
    assert.deepEqual(listed.map((entry) => entry.linkedTo), [owner.slug, undefined, undefined], "the listing says whose list a linked conversation has");
    assert.deepEqual(result.removedNamedMembers.map((entry) => entry.channelId).sort(), ["C_SE_FOLLOWER", "C_SE_OWNER", lonely.id].sort());
    for (const slug of [owner.slug, follower.slug, lonely.slug]) assert.equal((await store.getChannelMeta(slug)).allowedUsers.includes("U_SE_LINKED"), false, slug);
    assert.deepEqual((await store.getChannelMeta(follower.slug)).allowedUsers, ["U_SE_OK"]);
    assert.equal(eventRows("channel_meta_changed", "channel", "C_SE_OWNER").length, 1, "one audited write, in the conversation that owns the list");
    assert.equal(eventRows("channel_meta_changed", "channel", "C_SE_FOLLOWER").length, 0);
    assert.deepEqual(eventRows("user_unapproved", "author", "U_SE_LINKED")[0].removedFrom.sort(), ["C_SE_FOLLOWER", "C_SE_OWNER", lonely.id].sort());
  } finally {
    if (previousRoot === undefined) delete process.env.CG_FS_ROOT;
    else process.env.CG_FS_ROOT = previousRoot;
  }
});
