// Characterization of src/gateway/followups.js at its database boundary: for every exported
// function that touches the database, the rows it writes, what it returns, the statements it runs
// (exact SQL text, bound parameters in order, transaction boundaries) and what a failing statement
// leaves behind. Written against the module while it still prepared its own statements; it must
// keep passing unchanged now that the statements live in src/gateway/followups-store.ts. What the
// follow-up rules mean to a person is covered by followups-store.test.js and its neighbours.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { traceSql } from "./fixtures/sql-trace.ts";
import { databaseOpenProbe } from "./fixtures/db-open-probe.ts";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const db = getDb();
const raw = db.prepare.bind(db);
// The module's parameter types are inferred from its JavaScript defaults; the cases here pass fuller and deliberately odd arguments.
type Loose = Record<string, (...args: any[]) => any>;
const followups = (await import("../src/gateway/followups.js")) as unknown as Loose;
const { saveSettings } = await import("../src/config/settings.js");
const sql = traceSql(db);

const THREAD_SELECT = "SELECT data FROM followup_threads WHERE thread_key = ?";
const THREAD_UPSERT = "INSERT INTO followup_threads(thread_key, data) VALUES(?, ?) ON CONFLICT(thread_key) DO UPDATE SET data = excluded.data";
const THREAD_ROWS = "SELECT thread_key, data FROM followup_threads";
const THREAD_DATA = "SELECT data FROM followup_threads";
const THREAD_DELETE = "DELETE FROM followup_threads WHERE thread_key = ?";
const DONE_ORPHANS = "DELETE FROM followup_done WHERE thread_key NOT IN (SELECT thread_key FROM followup_threads)";
const DONE_UPSERT = "INSERT INTO followup_done(user_id, thread_key, done_ms) VALUES(?, ?, ?) ON CONFLICT(user_id, thread_key) DO UPDATE SET done_ms = excluded.done_ms";
const DONE_RAISE = "INSERT INTO followup_done(user_id, thread_key, done_ms) VALUES(?, ?, ?) ON CONFLICT(user_id, thread_key) DO UPDATE SET done_ms = "
  + "CASE WHEN followup_done.done_ms > excluded.done_ms THEN followup_done.done_ms ELSE excluded.done_ms END";
const DONE_DELETE = "DELETE FROM followup_done WHERE user_id = ? AND thread_key = ?";
const DONE_DELETE_EXACT = "DELETE FROM followup_done WHERE user_id = ? AND thread_key = ? AND done_ms = ?";
const DONE_OF_USER = "SELECT thread_key, done_ms FROM followup_done WHERE user_id = ?";
const DIGEST_SELECT = "SELECT data FROM followup_digest_messages WHERE message_key = ?";
const DIGEST_UPSERT = "INSERT INTO followup_digest_messages(message_key, created_ms, data) VALUES(?, ?, ?) ON CONFLICT(message_key) DO UPDATE SET created_ms = excluded.created_ms, data = excluded.data";
const DIGEST_LIST = "SELECT data FROM followup_digest_messages ORDER BY created_ms DESC";
const DIGEST_UPDATE = "UPDATE followup_digest_messages SET data = ? WHERE message_key = ?";
const DIGEST_DELETE = "DELETE FROM followup_digest_messages WHERE message_key = ?";
const DIGEST_PRUNE = "DELETE FROM followup_digest_messages WHERE created_ms < ?";
const OWN = /followup_/;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BOT = "UBOT";

const threads = () => Object.fromEntries((raw("SELECT thread_key, data FROM followup_threads ORDER BY rowid").all() as { thread_key: string; data: string }[])
  .map((row) => [row.thread_key, JSON.parse(row.data)]));
const done = () => (raw("SELECT user_id, thread_key, done_ms FROM followup_done ORDER BY user_id, thread_key").all() as { user_id: string; thread_key: string; done_ms: number }[])
  .map((row) => [row.user_id, row.thread_key, row.done_ms]);
const digests = () => (raw("SELECT message_key, created_ms, data FROM followup_digest_messages ORDER BY rowid").all() as { message_key: string; created_ms: number; data: string }[])
  .map((row) => [row.message_key, row.created_ms, JSON.parse(row.data)]);
function reset() {
  for (const table of ["followup_threads", "followup_done", "followup_digest_messages"]) raw(`DELETE FROM ${table}`).run();
  sql.take();
}

test("recordActivity reads one thread row and writes it back; the hourly sweep drops quiet threads and orphaned done markers", () => {
  reset();
  const base = { channelId: "C1", slug: "chan", channelName: "general", threadTs: "1.1" };
  // The first observation of the process also runs the sweep (nothing swept yet).
  assert.equal(followups.recordActivity({ ...base, userId: "U1", isBot: false, aiTurn: true, text: "hey <@UBOT> and <@U2|two>   please", tsMs: 100 * DAY }), undefined);
  const first = { channelId: "C1", slug: "chan", channelName: "general", threadTs: "1.1", participants: ["U1"], mentioned: ["UBOT", "U2"], aiInvolved: true,
    lastTs: 100 * DAY, lastAuthorId: "U1", lastText: "hey @user and @user please" };
  assert.deepEqual(sql.take(), [
    ["get", THREAD_SELECT, "C1::1.1"],
    ["run", THREAD_UPSERT, "C1::1.1", JSON.stringify(first)],
    ["all", THREAD_ROWS],
    ["run", DONE_ORPHANS],
  ]);
  // Within the hour: read and write only. The bot's post moves "who spoke last" and nothing else.
  followups.recordActivity({ ...base, channelName: "renamed", slug: "", userId: BOT, isBot: true, aiTurn: true, text: "answer <@U9>", tsMs: 100 * DAY + 1000 });
  const second = { ...first, channelName: "renamed", lastTs: 100 * DAY + 1000, lastAuthorId: BOT };
  assert.deepEqual(sql.take(), [["get", THREAD_SELECT, "C1::1.1"], ["run", THREAD_UPSERT, "C1::1.1", JSON.stringify(second)]]);
  // A late older message joins as a participant and never moves the last-author snapshot back.
  followups.recordActivity({ ...base, channelName: "", userId: "U3", isBot: false, aiTurn: false, text: "late", tsMs: 100 * DAY - 5 });
  assert.deepEqual(threads(), { "C1::1.1": { ...second, participants: ["U1", "U3"] } });
  sql.take();
  for (const missing of [{ threadTs: "1.1", userId: "U1" }, { channelId: "C1", userId: "U1" }, { channelId: "C1", threadTs: "1.1" }]) {
    assert.equal(followups.recordActivity(missing), undefined);
  }
  assert.deepEqual(sql.take(), [], "an observation without a channel, a thread or an author runs no statement");

  // An hour later the sweep runs again: threads quiet for more than 14 days go, then the done
  // markers of threads that no longer exist.
  followups.markDone("U1", "C1", "1.1", 5);
  followups.markDone("U1", "C0", "0.0", 6);
  followups.markDone("U1", "C9", "9.9", 7);
  raw("INSERT INTO followup_threads(thread_key, data) VALUES(?, ?)").run("C0::0.0", JSON.stringify({ channelId: "C0", threadTs: "0.0", lastTs: 100 * DAY }));
  raw("INSERT INTO followup_threads(thread_key, data) VALUES(?, ?)").run("C8::8.8", "not json");
  sql.take();
  const later = 114 * DAY + 1000;
  followups.recordActivity({ channelId: "C3", threadTs: "3.3", userId: "U1", isBot: false, aiTurn: false, text: "new", tsMs: later });
  const third = { channelId: "C3", slug: "", channelName: "C3", threadTs: "3.3", participants: ["U1"], mentioned: [], aiInvolved: false, lastTs: later, lastAuthorId: "U1", lastText: "new" };
  assert.deepEqual(sql.take(), [
    ["get", THREAD_SELECT, "C3::3.3"],
    ["run", THREAD_UPSERT, "C3::3.3", JSON.stringify(third)],
    ["all", THREAD_ROWS],
    ["run", THREAD_DELETE, "C0::0.0"],
    ["run", THREAD_DELETE, "C8::8.8"],
    ["run", DONE_ORPHANS],
  ]);
  assert.deepEqual(Object.keys(threads()), ["C1::1.1", "C3::3.3"], "a thread quiet for exactly 14 days is kept; older and unreadable rows go");
  assert.deepEqual(done(), [["U1", "C1::1.1", 5]]);

  // A failing statement is not swallowed here.
  sql.failNext(/SELECT data FROM followup_threads WHERE thread_key/);
  assert.throws(() => followups.recordActivity({ ...base, userId: "U1", tsMs: later }), { code: "ERR_INJECTED" });
  sql.failNext(/INSERT INTO followup_threads/);
  assert.throws(() => followups.recordActivity({ ...base, userId: "U1", tsMs: later }), { code: "ERR_INJECTED" });

  // No timestamp: the clock decides, and a new thread starts from the defaults. (Last here: the
  // sweep is paced by the newest observed time, so nothing earlier than now sweeps again.)
  followups.recordActivity({ channelId: "C2", threadTs: "2.2", userId: "U1", isBot: false, aiTurn: false, text: "" });
  const fresh = threads()["C2::2.2"];
  assert.ok(Math.abs(fresh.lastTs - Date.now()) < 60_000);
  assert.deepEqual({ ...fresh, lastTs: 0 }, { channelId: "C2", slug: "", channelName: "C2", threadTs: "2.2", participants: ["U1"], mentioned: [], aiInvolved: false, lastTs: 0, lastAuthorId: "U1", lastText: "" });
});

test("recordGatewayReply records the bot as last author of a channel thread while reminders are on", () => {
  reset();
  const reply = { channelId: "C1", slug: "chan", channelName: "general", threadTs: "1.1", botUserId: BOT, tsMs: 114 * DAY + 3000 };
  for (const skipped of [{ ...reply, isDM: true }, { ...reply, channelId: "" }, { ...reply, threadTs: "" }, { ...reply, botUserId: "" }]) {
    assert.equal(followups.recordGatewayReply(skipped), undefined);
  }
  assert.deepEqual(sql.take(), [], "a direct message or an incomplete reply runs no statement");
  saveSettings({ followupRemindersEnabled: false });
  sql.take();
  followups.recordGatewayReply(reply);
  assert.deepEqual(sql.take(OWN), [], "nothing is read or written with reminders off");
  saveSettings({ followupRemindersEnabled: true });
  sql.take();
  assert.equal(followups.recordGatewayReply(reply), undefined);
  const rec = { channelId: "C1", slug: "chan", channelName: "general", threadTs: "1.1", participants: [], mentioned: [], aiInvolved: true, lastTs: reply.tsMs, lastAuthorId: BOT, lastText: "" };
  assert.deepEqual(sql.take(OWN), [["get", THREAD_SELECT, "C1::1.1"], ["run", THREAD_UPSERT, "C1::1.1", JSON.stringify(rec)]]);
});

test("markDone and clearDone write one done marker; pendingForUser reads the person's markers and every thread", () => {
  reset();
  const at = 114 * DAY + 4000;
  const thread = (threadTs: string, lastTs: number, patch: Record<string, unknown> = {}) => {
    const rec = { channelId: "C1", slug: "chan", channelName: "general", threadTs, participants: ["U1"], mentioned: [], aiInvolved: true, lastTs, lastAuthorId: BOT, lastText: "", ...patch };
    raw("INSERT INTO followup_threads(thread_key, data) VALUES(?, ?)").run(`C1::${threadTs}`, JSON.stringify(rec));
    return rec;
  };
  const newest = thread("3.3", at + 30);
  const oldest = thread("1.1", at + 10);
  thread("2.2", at + 20);
  thread("4.4", at, { aiInvolved: false });
  thread("5.5", at, { lastAuthorId: "U1" });
  thread("6.6", at, { participants: ["U2"] });
  sql.take();

  assert.equal(followups.markDone("U1", "C1", "2.2", at + 20), undefined);
  assert.deepEqual(sql.take(), [["run", DONE_UPSERT, "U1", "C1::2.2", at + 20]]);
  followups.markDone("U1", "C1", "2.2", at + 25);
  followups.markDone("U1", "C1", "1.1", at + 5);
  followups.markDone("U2", "C1", "3.3", "not a number");
  assert.deepEqual(done(), [["U1", "C1::1.1", at + 5], ["U1", "C1::2.2", at + 25], ["U2", "C1::3.3", 0]], "a second mark overwrites the time; an unusable time is stored as 0");
  for (const args of [["", "C1", "1.1"], ["U1", "", "1.1"], ["U1", "C1", ""]] as const) {
    assert.equal(followups.markDone(...args), undefined);
    assert.equal(followups.clearDone(...args), undefined);
  }
  sql.take();

  assert.deepEqual(followups.pendingForUser("U1", BOT), [oldest, newest], "longest waiting first; a marker older than the bot's last message does not hide the thread");
  assert.deepEqual(sql.take(OWN), [["all", DONE_OF_USER, "U1"], ["all", THREAD_DATA]]);
  assert.deepEqual(followups.pendingForUser("U2", BOT).map((rec: { threadTs: string }) => rec.threadTs), ["6.6"]);
  assert.deepEqual(followups.pendingForUser("U3", BOT), []);
  sql.take();

  assert.equal(followups.clearDone("U1", "C1", "2.2"), undefined);
  assert.deepEqual(sql.take(), [["run", DONE_DELETE, "U1", "C1::2.2"]]);
  assert.deepEqual(followups.pendingForUser("U1", BOT).map((rec: { threadTs: string }) => rec.threadTs), ["1.1", "2.2", "3.3"]);
  assert.deepEqual(done(), [["U1", "C1::1.1", at + 5], ["U2", "C1::3.3", 0]]);
  sql.failNext(/INSERT INTO followup_done/);
  assert.throws(() => followups.markDone("U1", "C1", "1.1", 1), { code: "ERR_INJECTED" });
  sql.failNext(/DELETE FROM followup_done/);
  assert.throws(() => followups.clearDone("U1", "C1", "1.1"), { code: "ERR_INJECTED" });
  sql.failNext(/SELECT thread_key, done_ms FROM followup_done/);
  assert.throws(() => followups.pendingForUser("U1", BOT), { code: "ERR_INJECTED" });
});

test("a digest snapshot is one row keyed by its message: saved, read, listed for a person, deleted and pruned by age", () => {
  reset();
  const listed = [{ channelId: "C1", threadTs: "1.1" }, { channelId: " C1 ", threadTs: " 1.1 " }, { channelId: "C1", threadTs: "2.2" }, { channelId: "", threadTs: "3.3" }, null];
  assert.equal(followups.saveDigestSnapshot({ channelId: " D1 ", messageTs: " 900.1 ", userId: " U1 ", threads: listed, createdMs: 10_000, text: "posted" }), true);
  const snapshot = { channelId: "D1", messageTs: "900.1", userId: "U1", threads: [{ channelId: "C1", threadTs: "1.1" }, { channelId: "C1", threadTs: "2.2" }], createdMs: 10_000, dismissedMs: null, text: "posted" };
  assert.deepEqual(sql.take(), [["run", DIGEST_UPSERT, "D1::900.1", 10_000, JSON.stringify(snapshot)]]);
  for (const incomplete of [{}, { channelId: "D1", messageTs: "1", userId: "U1", threads: [] }, { channelId: "D1", messageTs: "1", threads: listed }, { channelId: "D1", userId: "U1", threads: listed }, { messageTs: "1", userId: "U1", threads: listed }]) {
    assert.equal(followups.saveDigestSnapshot(incomplete), false);
  }
  assert.equal(followups.saveDigestSnapshot(), false);
  assert.deepEqual(sql.take(), [], "an incomplete snapshot runs no statement");
  // Saving the same message again replaces the row, its time included.
  assert.equal(followups.saveDigestSnapshot({ channelId: "D1", messageTs: "900.1", userId: "U1", threads: listed, createdMs: "20000", dismissedMs: "30000" }), true);
  const replaced = { channelId: "D1", messageTs: "900.1", userId: "U1", threads: snapshot.threads, createdMs: 20_000, dismissedMs: 30_000 };
  assert.deepEqual(digests(), [["D1::900.1", 20_000, replaced]]);
  followups.saveDigestSnapshot({ channelId: "D1", messageTs: "901.1", userId: "U1", threads: listed, createdMs: 50_000 });
  followups.saveDigestSnapshot({ channelId: "D1", messageTs: "902.1", userId: "U2", threads: listed, createdMs: 60_000 });
  followups.saveDigestSnapshot({ channelId: "D2", messageTs: "903.1", userId: "U1", threads: listed, createdMs: 70_000 });
  followups.saveDigestSnapshot({ channelId: "D1", messageTs: "904.1", userId: "U1", threads: listed, createdMs: "soon" });
  assert.ok(Math.abs((digests().at(-1)?.[1] as number) - Date.now()) < 60_000, "an unusable creation time falls back to now");
  raw("DELETE FROM followup_digest_messages WHERE message_key = 'D1::904.1'").run();
  raw("INSERT INTO followup_digest_messages(message_key, created_ms, data) VALUES('D1::905.1', 80000, 'not json')").run();
  sql.take();

  assert.deepEqual(followups.getDigestSnapshot("D1", "900.1"), replaced);
  assert.deepEqual(sql.take(), [["get", DIGEST_SELECT, "D1::900.1"]]);
  assert.equal(followups.getDigestSnapshot("D1", "missing"), null);
  assert.equal(followups.getDigestSnapshot("D1", "905.1"), null, "a row that is not JSON reads as nothing");
  sql.take();
  assert.deepEqual(followups.digestSnapshotsFor("U1", "D1").map((rec: { messageTs: string }) => rec.messageTs), ["901.1", "900.1"], "newest first, this person in this conversation only");
  assert.deepEqual(sql.take(), [["all", DIGEST_LIST]]);
  assert.deepEqual(followups.digestSnapshotsFor("U3", "D1"), []);
  sql.take();

  assert.equal(followups.deleteDigestSnapshot("D1", "905.1"), true);
  assert.deepEqual(sql.take(), [["run", DIGEST_DELETE, "D1::905.1"]]);
  assert.equal(followups.deleteDigestSnapshot("D1", "905.1"), false);
  sql.take();

  assert.equal(followups.pruneDigestSnapshots(14 * DAY + 50_000), 1, "only rows older than the retention window go");
  assert.deepEqual(sql.take(), [["run", DIGEST_PRUNE, 50_000]]);
  assert.deepEqual(digests().map(([key]) => key), ["D1::901.1", "D1::902.1", "D2::903.1"]);
  assert.equal(followups.pruneDigestSnapshots("never"), 0);
  assert.deepEqual(sql.take(), [], "an unusable time prunes nothing and runs no statement");
  assert.equal(followups.pruneDigestSnapshots(), 3, "the clock is the default");
  for (const [pattern, call] of [
    [/INSERT INTO followup_digest_messages/, () => followups.saveDigestSnapshot({ channelId: "D1", messageTs: "1", userId: "U1", threads: listed })],
    [/SELECT data FROM followup_digest_messages WHERE/, () => followups.getDigestSnapshot("D1", "901.1")],
    [/SELECT data FROM followup_digest_messages ORDER/, () => followups.digestSnapshotsFor("U1", "D1")],
    [/DELETE FROM followup_digest_messages WHERE message_key/, () => followups.deleteDigestSnapshot("D1", "901.1")],
    [/DELETE FROM followup_digest_messages WHERE created_ms/, () => followups.pruneDigestSnapshots(1)],
  ] as const) {
    sql.failNext(pattern);
    assert.throws(call, { code: "ERR_INJECTED" }, String(pattern));
  }
});

test("a done reaction on a digest marks every listed thread and the digest itself in one immediate transaction; removing it undoes exactly that", () => {
  reset();
  const listed = [{ channelId: "C1", threadTs: "1.1" }, { channelId: "C1", threadTs: "2.2" }];
  followups.saveDigestSnapshot({ channelId: "D1", messageTs: "900.1", userId: "U1", threads: listed, createdMs: 10_000 });
  followups.markDone("U1", "C1", "1.1", 90_000);
  followups.markDone("U1", "C1", "2.2", 100);
  const snapshot = { channelId: "D1", messageTs: "900.1", userId: "U1", threads: listed, createdMs: 10_000, dismissedMs: null };
  const readOnly = [["exec", "BEGIN IMMEDIATE"], ["get", DIGEST_SELECT, "D1::900.1"], ["exec", "COMMIT"]];
  sql.take();

  // Someone else's reaction, and a digest that is not there: read inside the transaction, committed, false.
  assert.equal(followups.applyDigestDoneReaction("U2", "D1", "900.1", 60_000), false);
  assert.deepEqual(sql.take(), readOnly);
  assert.equal(followups.applyDigestDoneReaction("U1", "D1", "missing", 60_000), false);
  assert.equal(followups.removeDigestDoneReaction("U2", "D1", "900.1"), false);
  assert.deepEqual(sql.take().slice(-3), readOnly);
  assert.equal(followups.removeDigestDoneReaction("U1", "D1", "900.1"), true, "nothing to undo on a digest that was never dismissed");
  assert.deepEqual(sql.take(), readOnly);

  assert.equal(followups.applyDigestDoneReaction("U1", "D1", "900.1", 60_000), true);
  const dismissed = { ...snapshot, dismissedMs: 60_000 };
  assert.deepEqual(sql.take(), [
    ["exec", "BEGIN IMMEDIATE"],
    ["get", DIGEST_SELECT, "D1::900.1"],
    ["run", DONE_RAISE, "U1", "C1::1.1", 60_000],
    ["run", DONE_RAISE, "U1", "C1::2.2", 60_000],
    ["run", DIGEST_UPDATE, JSON.stringify(dismissed), "D1::900.1"],
    ["exec", "COMMIT"],
  ]);
  assert.deepEqual(done(), [["U1", "C1::1.1", 90_000], ["U1", "C1::2.2", 60_000]], "a later marker is never lowered");
  assert.deepEqual(digests(), [["D1::900.1", 10_000, dismissed]]);
  assert.equal(followups.applyDigestDoneReaction("U1", "D1", "900.1", 70_000), true, "a redelivered reaction changes nothing");
  assert.deepEqual(sql.take(), readOnly);

  assert.equal(followups.removeDigestDoneReaction("U1", "D1", "900.1"), true);
  assert.deepEqual(sql.take(), [
    ["exec", "BEGIN IMMEDIATE"],
    ["get", DIGEST_SELECT, "D1::900.1"],
    ["run", DONE_DELETE_EXACT, "U1", "C1::1.1", 60_000],
    ["run", DONE_DELETE_EXACT, "U1", "C1::2.2", 60_000],
    ["run", DIGEST_UPDATE, JSON.stringify(snapshot), "D1::900.1"],
    ["exec", "COMMIT"],
  ]);
  assert.deepEqual(done(), [["U1", "C1::1.1", 90_000]], "only the markers this reaction set are removed");
  assert.deepEqual(digests(), [["D1::900.1", 10_000, snapshot]]);

  // An unusable reaction time falls back to the clock.
  assert.equal(followups.applyDigestDoneReaction("U1", "D1", "900.1", -5), true);
  const clocked = followups.getDigestSnapshot("D1", "900.1").dismissedMs;
  assert.ok(Math.abs(clocked - Date.now()) < 60_000);
  assert.equal(followups.removeDigestDoneReaction("U1", "D1", "900.1"), true);
  sql.take();

  // A failure anywhere inside rolls the whole reaction back and is thrown to the caller.
  const before = [done(), digests()];
  sql.failNext(/UPDATE followup_digest_messages/);
  assert.throws(() => followups.applyDigestDoneReaction("U1", "D1", "900.1", 60_000), { code: "ERR_INJECTED" });
  assert.deepEqual(sql.take().map(([kind, text]) => [kind, text]), [
    ["exec", "BEGIN IMMEDIATE"], ["get", DIGEST_SELECT], ["run", DONE_RAISE], ["run", DONE_RAISE], ["run", DIGEST_UPDATE], ["exec", "ROLLBACK"],
  ]);
  assert.deepEqual([done(), digests()], before);
  followups.applyDigestDoneReaction("U1", "D1", "900.1", 60_000);
  const applied = [done(), digests()];
  sql.take();
  sql.failNext(/DELETE FROM followup_done WHERE user_id = \? AND thread_key = \? AND done_ms/);
  assert.throws(() => followups.removeDigestDoneReaction("U1", "D1", "900.1"), { code: "ERR_INJECTED" });
  assert.deepEqual(sql.take().map(([kind, text]) => [kind, text]), [["exec", "BEGIN IMMEDIATE"], ["get", DIGEST_SELECT], ["run", DONE_DELETE_EXACT], ["exec", "ROLLBACK"]]);
  assert.deepEqual([done(), digests()], applied);
  sql.failNext(/BEGIN IMMEDIATE/);
  assert.throws(() => followups.applyDigestDoneReaction("U1", "D1", "900.1", 60_000), { code: "ERR_INJECTED" });
  assert.deepEqual(sql.take(), [["exec", "BEGIN IMMEDIATE"]], "a transaction that never opened is not rolled back");
});

test("importing the module does not open the database", () => {
  assert.deepEqual(databaseOpenProbe("src/gateway/followups.js"), { atImport: false, afterStatement: null });
});
