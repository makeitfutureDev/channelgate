// The store functions the chat systems and the web layer call instead of preparing SQL, each
// exercised against the real schema: what it reads, what it writes, and what "no row" answers.
// How the callers use them is pinned in sql-behind-stores-characterization.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb, metaGet, metaSet, metaSetDefault } = await import("../src/db/index.js");
const events = await import("../src/gateway/inbound-event-store.ts");
const db = getDb();
// node:sqlite rows have no prototype; copy them so they compare with plain objects.
const plain = <T>(row: T): T => (row && typeof row === "object" ? { ...row } : row);
const one = (sql: string, ...params: unknown[]) => plain(db.prepare(sql).get(...params));
const all = (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params).map(plain);

const insertEvent = db.prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, ?, ?, ?, ?)");
function event(namespace: string, id: string, conversation: string, status: string, { created = 1, owner = "", data = "{}" } = {}) {
  insertEvent.run(namespace, id, conversation, status, created, owner, data);
}
const statuses = (namespace: string) => Object.fromEntries((all("SELECT event_id, status FROM inbound_events WHERE namespace = ? ORDER BY rowid", namespace) as { event_id: string; status: string }[])
  .map((row) => [row.event_id, row.status]));

test("inbound events: waiting work is counted and listed per conversation key, in one namespace or either of two", () => {
  event("w:a", "q1", "k1", "queued", { data: '{"n":1}' });
  event("w:a", "r1", "k1", "running");
  event("w:a", "d1", "k1", "done");
  event("w:a", "i1", "k1", "interrupted");
  event("w:a", "q2", "k2", "queued");
  event("w:b", "q3", "k1", "queued", { data: '{"n":3}' });
  event("w:c", "q4", "k1", "queued");
  event("w:a", "q5", "k1", "queued", { data: '{"n":5}' });

  assert.equal(events.countWaitingInboundEvents("w:a", "k1"), 3);
  assert.equal(events.countWaitingInboundEvents("w:a", "nobody"), 0);
  assert.equal(events.countWaitingInboundEventsInEither("w:a", "w:b", "k1"), 4);
  assert.equal(events.countWaitingInboundEventsInEither("w:b", "w:c", "k2"), 0);

  assert.deepEqual(events.queuedInboundEvents("w:a", "k1").map(plain), [{ event_id: "q1", data: '{"n":1}' }, { event_id: "q5", data: '{"n":5}' }]);
  assert.deepEqual(events.queuedInboundEvents("w:a", "nobody"), []);
  assert.deepEqual(events.queuedInboundEventsInEither("w:a", "w:b", "k1").map(plain), [
    { namespace: "w:a", event_id: "q1", data: '{"n":1}' }, { namespace: "w:b", event_id: "q3", data: '{"n":3}' }, { namespace: "w:a", event_id: "q5", data: '{"n":5}' },
  ], "oldest first across both namespaces");

  assert.ok(events.inboundEventQueued("w:a", "q1"));
  assert.equal(events.inboundEventQueued("w:a", "r1"), undefined, "a running event is no longer queued");
  assert.equal(events.inboundEventQueued("w:b", "q1"), undefined);
  assert.deepEqual(plain(events.queuedInboundEvent("w:a", "q1")), { conversation_id: "k1", data: '{"n":1}' });
  assert.equal(events.queuedInboundEvent("w:a", "d1"), undefined);
  assert.equal(events.queuedInboundEvent("w:a", "missing"), undefined);
});

test("inbound events: cancelling a session's queue closes only its queued rows, in one transaction", () => {
  // One namespace.
  assert.deepEqual(events.cancelQueuedInboundEvents("w:a", "nobody"), { rows: [], cancelled: 0 });
  const single = events.cancelQueuedInboundEvents("w:a", "k1");
  assert.deepEqual({ rows: single.rows.map(plain), cancelled: single.cancelled }, { rows: [{ event_id: "q1", data: '{"n":1}' }, { event_id: "q5", data: '{"n":5}' }], cancelled: 2 });
  assert.deepEqual(statuses("w:a"), { q1: "done", r1: "running", d1: "done", i1: "interrupted", q2: "queued", q5: "done" });
  assert.deepEqual(one("SELECT data FROM inbound_events WHERE namespace = 'w:a' AND event_id = 'q1'"), { data: "{}" }, "a closed row drops its payload");
  assert.deepEqual(statuses("w:b"), { q3: "queued" }, "another namespace is untouched");
  // Either of two namespaces: each row is closed in the namespace it sits in.
  event("w:a", "q6", "k1", "queued");
  const pair = events.cancelQueuedInboundEventsInEither("w:a", "w:b", "k1");
  assert.deepEqual(pair.rows.map((row) => [row.namespace, row.event_id]), [["w:b", "q3"], ["w:a", "q6"]]);
  assert.equal(pair.cancelled, 2);
  assert.deepEqual(statuses("w:b"), { q3: "done" });
  assert.deepEqual(statuses("w:c"), { q4: "queued" });

  // A failure while closing rolls the whole cancellation back and leaves no transaction open.
  for (const id of ["t1", "t2", "t3"]) event("w:t", id, "kt", "queued");
  event("w:u", "t4", "kt", "queued");
  db.exec("CREATE TEMP TRIGGER cancel_fails BEFORE UPDATE ON inbound_events WHEN old.event_id = 't2' BEGIN SELECT RAISE(ABORT, 'refused'); END");
  try {
    assert.throws(() => events.cancelQueuedInboundEvents("w:t", "kt"), /refused/);
    assert.equal(db.isTransaction, false);
    assert.deepEqual(statuses("w:t"), { t1: "queued", t2: "queued", t3: "queued" });
    assert.throws(() => events.cancelQueuedInboundEventsInEither("w:t", "w:u", "kt"), /refused/);
    assert.equal(db.isTransaction, false);
    assert.deepEqual({ ...statuses("w:t"), ...statuses("w:u") }, { t1: "queued", t2: "queued", t3: "queued", t4: "queued" });
  } finally { db.exec("DROP TRIGGER cancel_fails"); }
  // It opens its own transaction: it cannot run inside a caller's.
  db.exec("BEGIN");
  try {
    assert.throws(() => events.cancelQueuedInboundEvents("w:t", "kt"), /transaction/i);
    assert.throws(() => events.cancelQueuedInboundEventsInEither("w:t", "w:u", "kt"), /transaction/i);
  } finally { db.exec("ROLLBACK"); }
  assert.equal(events.cancelQueuedInboundEvents("w:t", "kt").cancelled, 3);
});

test("inbound events: a queued reaction is withdrawn by name, and a queued event can be deleted outright", () => {
  const reaction = (name: string) => JSON.stringify({ event: { type: "reaction", reaction: { name } } });
  event("x:a", "e1", "k1", "queued", { data: reaction("spaces/1/messages/2/reactions/3") });
  event("x:b", "e2", "k2", "queued", { data: reaction("spaces/1/messages/2/reactions/3") });
  event("x:a", "e3", "k3", "running", { data: reaction("spaces/1/messages/2/reactions/3") });
  event("x:c", "e4", "k4", "queued", { data: reaction("spaces/1/messages/2/reactions/3") });
  event("x:a", "e5", "k5", "queued", { data: reaction("spaces/1/messages/2/reactions/9") });
  const withdrawn = events.closeQueuedReactionEvents("x:a", "x:b", "spaces/1/messages/2/reactions/3").map((row) => row.conversation_id).sort();
  assert.deepEqual(withdrawn, ["k1", "k2"]);
  assert.deepEqual({ ...statuses("x:a"), ...statuses("x:b"), ...statuses("x:c") }, { e1: "done", e3: "running", e5: "queued", e2: "done", e4: "queued" });
  assert.deepEqual(events.closeQueuedReactionEvents("x:a", "x:b", "spaces/1/messages/2/reactions/3"), []);

  events.deleteQueuedInboundEvent("x:a", "e3");
  assert.ok(events.inboundEventExists("x:a", "e3"), "a running event is not deleted");
  events.deleteQueuedInboundEvent("x:a", "e5");
  assert.equal(events.inboundEventExists("x:a", "e5"), undefined);
  assert.ok(events.inboundEventExistsInEither("x:a", "x:b", "e2"));
  assert.ok(events.inboundEventExistsInEither("x:b", "x:a", "e1"), "any status counts");
  assert.equal(events.inboundEventExistsInEither("x:a", "x:b", "e4"), undefined);
  events.deleteInboundEvent("x:a", "e3");
  assert.equal(events.inboundEventExists("x:a", "e3"), undefined, "an unconditional delete removes any status");
  events.deleteInboundEvent("x:a", "never");
});

test("inbound events: a running row's payload is read and replaced only while it runs", () => {
  event("r:a", "run", "k", "running", { data: '{"a":1}' });
  event("r:a", "wait", "k", "queued", { data: '{"b":1}' });
  assert.deepEqual(plain(events.runningInboundEventData("r:a", "run")), { data: '{"a":1}' });
  assert.equal(events.runningInboundEventData("r:a", "wait"), undefined);
  assert.equal(events.runningInboundEventData("r:a", "missing"), undefined);
  events.writeRunningInboundEventData("r:a", "run", '{"a":2}');
  events.writeRunningInboundEventData("r:a", "wait", '{"b":2}');
  assert.deepEqual(all("SELECT event_id, data FROM inbound_events WHERE namespace = 'r:a' ORDER BY rowid"), [{ event_id: "run", data: '{"a":2}' }, { event_id: "wait", data: '{"b":1}' }]);
});

test("inbound events: a held row is parked, read, claimed once and aged out with its namespace", () => {
  events.holdInboundEvent("h:a", "held-1", "key-1", 5000, '{"lane":"bot"}');
  assert.deepEqual(one("SELECT * FROM inbound_events WHERE namespace = 'h:a'"),
    { namespace: "h:a", event_id: "held-1", conversation_id: "key-1", status: "held", created_ms: 5000, owner: "", data: '{"lane":"bot"}' });
  assert.throws(() => events.holdInboundEvent("h:a", "held-1", "key-1", 5001, "{}"), /UNIQUE|constraint/i);
  assert.deepEqual(plain(events.heldInboundEvent("h:a", "held-1")), { created_ms: 5000, data: '{"lane":"bot"}' });
  assert.equal(events.heldInboundEvent("h:b", "held-1"), undefined);
  assert.equal(events.closeHeldInboundEvent("h:b", "held-1"), 0);
  assert.equal(events.closeHeldInboundEvent("h:a", "held-1"), 1);
  assert.equal(events.closeHeldInboundEvent("h:a", "held-1"), 0, "only the first caller claims it");
  assert.equal(events.heldInboundEvent("h:a", "held-1"), undefined);
  assert.deepEqual(one("SELECT status, data FROM inbound_events WHERE namespace = 'h:a'"), { status: "done", data: "{}" });

  events.holdInboundEvent("h:a", "held-2", "key-1", 6000, "{}");
  events.holdInboundEvent("h:b", "held-3", "key-1", 1, "{}");
  events.deleteInboundEventsBefore("h:a", 5000);
  assert.deepEqual(Object.keys(statuses("h:a")), ["held-1", "held-2"], "a row created exactly at the bound stays");
  events.deleteInboundEventsBefore("h:a", 5001);
  assert.deepEqual(statuses("h:a"), { "held-2": "held" }, "older rows go whatever their status");
  assert.deepEqual(statuses("h:b"), { "held-3": "held" });
});

test("inbound events: a done marker is inserted once, and a receipt is recorded, refreshed and trimmed on the caller's connection", () => {
  assert.equal(events.insertDoneInboundEventOnce("m:a", "id-1", "conv-1", 10), 1);
  assert.equal(events.insertDoneInboundEventOnce("m:a", "id-1", "conv-2", 20), 0);
  assert.deepEqual(one("SELECT * FROM inbound_events WHERE namespace = 'm:a'"),
    { namespace: "m:a", event_id: "id-1", conversation_id: "conv-1", status: "done", created_ms: 10, owner: "", data: "{}" });
  assert.ok(events.inboundEventCreatedAfter("m:a", "id-1", 9));
  assert.equal(events.inboundEventCreatedAfter("m:a", "id-1", 10), undefined, "created exactly at the bound is not after it");
  assert.equal(events.inboundEventCreatedAfter("m:b", "id-1", 0), undefined);

  const record = (eventId: string, now: number, expireThroughMs: number, keep: number) =>
    events.recordInboundReceipt(db, { namespace: "m:r", eventId, conversationId: "C1", now, expireThroughMs, keep });
  event("m:r", "open", "C1", "queued", { created: 1 });
  event("m:other", "old", "C1", "done", { created: 1 });
  record("a", 100, 0, 10);
  assert.deepEqual(one("SELECT * FROM inbound_events WHERE namespace = 'm:r' AND event_id = 'a'"),
    { namespace: "m:r", event_id: "a", conversation_id: "C1", status: "done", created_ms: 100, owner: "", data: "{}" });
  record("b", 200, 0, 10);
  record("a", 300, 0, 10);
  assert.deepEqual(all("SELECT event_id, created_ms FROM inbound_events WHERE namespace = 'm:r' AND status = 'done' ORDER BY created_ms"),
    [{ event_id: "b", created_ms: 200 }, { event_id: "a", created_ms: 300 }], "recording again refreshes the time, not the row count");
  record("c", 400, 200, 10);
  assert.deepEqual(Object.keys(statuses("m:r")).sort(), ["a", "c", "open"], "closed rows created at or before the bound are trimmed");
  record("d", 500, 0, 2);
  assert.deepEqual(Object.keys(statuses("m:r")).sort(), ["c", "d", "open"], "only the newest `keep` closed rows remain; an open row is never trimmed");
  assert.deepEqual(statuses("m:other"), { old: "done" });
  // It joins the caller's transaction: a rollback takes the receipt with it.
  db.exec("BEGIN");
  record("e", 600, 0, 2);
  db.exec("ROLLBACK");
  assert.deepEqual(Object.keys(statuses("m:r")).sort(), ["c", "d", "open"]);
});

test("_meta: a default is stored only when the key has no value yet", () => {
  metaSetDefault("store-test:key", "first");
  metaSetDefault("store-test:key", "second");
  assert.equal(metaGet("store-test:key"), "first");
  metaSet("store-test:key", "third");
  metaSetDefault("store-test:key", "fourth");
  assert.equal(metaGet("store-test:key"), "third");
});

test("Teams Graph subscription rows are stored per app and conversation on the given connection", async () => {
  const store = await import("../src/gateway/teams-graph-subscription-store.ts");
  assert.deepEqual(store.teamsGraphSubscriptionRows(db, "store-app"), []);
  store.putTeamsGraphSubscriptionRow(db, "store-app", "c1", '{"v":1}');
  store.putTeamsGraphSubscriptionRow(db, "store-app", "c2", '{"v":2}');
  store.putTeamsGraphSubscriptionRow(db, "store-other", "c1", '{"v":9}');
  store.putTeamsGraphSubscriptionRow(db, "store-app", "c1", '{"v":3}');
  assert.deepEqual(all("SELECT conversation_id, data FROM teams_graph_subscriptions WHERE app_id = 'store-app' ORDER BY conversation_id"),
    [{ conversation_id: "c1", data: '{"v":3}' }, { conversation_id: "c2", data: '{"v":2}' }]);
  assert.deepEqual(store.teamsGraphSubscriptionRows(db, "store-app").map((row) => row.data).sort(), ['{"v":2}', '{"v":3}']);
  store.deleteTeamsGraphSubscriptionRow(db, "store-app", "c1");
  store.deleteTeamsGraphSubscriptionRow(db, "store-app", "never");
  assert.deepEqual(store.teamsGraphSubscriptionRows(db, "store-app").map(plain), [{ data: '{"v":2}' }]);
  assert.deepEqual(store.teamsGraphSubscriptionRows(db, "store-other").map(plain), [{ data: '{"v":9}' }]);
});

test("Teams file launcher rows are inserted once, read by id, deleted by id and by expiry", async () => {
  const store = await import("../src/gateway/teams-file-launcher-store.ts");
  store.insertTeamsFileLauncher("launch-1", "bot", 100, '{"a":1}');
  store.insertTeamsFileLauncher("launch-2", "", 200, '{"a":2}');
  assert.throws(() => store.insertTeamsFileLauncher("launch-1", "bot", 100, "{}"), /UNIQUE|constraint/i);
  assert.deepEqual(plain(store.teamsFileLauncherRow("launch-1")), { bot_id: "bot", expires_ms: 100, data: '{"a":1}' });
  assert.equal(store.teamsFileLauncherRow("missing"), undefined);
  store.deleteTeamsFileLaunchersExpiredBefore(100);
  assert.ok(store.teamsFileLauncherRow("launch-1"), "a row expiring exactly at the bound stays");
  store.deleteTeamsFileLaunchersExpiredBefore(101);
  assert.equal(store.teamsFileLauncherRow("launch-1"), undefined);
  store.deleteTeamsFileLauncher("launch-2");
  store.deleteTeamsFileLauncher("launch-2");
  assert.equal(store.teamsFileLauncherRow("launch-2"), undefined);
});

test("Slack running-reaction rows track a pending write, its settlement and what is due", async () => {
  const store = await import("../src/gateway/slack-running-reaction-store.ts");
  const NAMES = { running: "arrow_forward", pending: "large_orange_circle" };
  db.prepare("DELETE FROM slack_running_reactions").run();
  assert.equal(store.slackRunningReaction("CRUN", "1.1"), undefined);
  store.saveSlackRunningReaction("CRUN", "1.1", 500);
  assert.deepEqual(plain(store.slackRunningReaction("CRUN", "1.1")), { retry_ms: 500, shown: "running", name: "" });
  store.saveSlackRunningReaction("CRUN", "1.1", 0);
  assert.deepEqual(plain(store.slackRunningReaction("CRUN", "1.1")), { retry_ms: 0, shown: "running", name: "" }, "saving again replaces the row");
  store.settleSlackRunningReaction("CRUN", "1.1");
  assert.deepEqual(plain(store.slackRunningReaction("CRUN", "1.1")), { retry_ms: null, shown: "running", name: "" });
  // The marker of a finished thread that waits for a person: settled, and a restart leaves it so.
  store.saveSlackRunningReaction("CRUN", "0.9", 400, "pending", "large_orange_circle");
  assert.deepEqual(plain(store.slackRunningReaction("CRUN", "0.9")), { retry_ms: 400, shown: "pending", name: "large_orange_circle" });
  store.settleSlackRunningReaction("CRUN", "0.9");
  store.saveSlackRunningReaction("CRUN", "2.2", 700);
  store.saveSlackRunningReaction("CRUN", "3.3", 300);
  assert.deepEqual(store.dueSlackRunningReactions(699, NAMES).map(plain), [{ channel_id: "CRUN", thread_ts: "3.3" }], "a settled row is never due");
  assert.deepEqual(store.dueSlackRunningReactions(700, NAMES).map((row) => row.thread_ts), ["3.3", "2.2"]);
  // A settled marker written with another emoji than the one in effect now is looked at again.
  assert.deepEqual(store.dueSlackRunningReactions(0, { ...NAMES, pending: "hourglass" }).map((row) => row.thread_ts), ["0.9"]);
  assert.deepEqual(store.dueSlackRunningReactions(0, NAMES), []);
  // The working markers in place: the pass asks of each whether background work still holds it.
  assert.deepEqual(store.settledRunningSlackReactions().map(plain), [{ channel_id: "CRUN", thread_ts: "1.1" }]);
  store.queueAllSlackRunningReactions();
  assert.deepEqual(all("SELECT thread_ts, retry_ms FROM slack_running_reactions ORDER BY thread_ts"),
    [{ thread_ts: "0.9", retry_ms: null }, { thread_ts: "1.1", retry_ms: 0 }, { thread_ts: "2.2", retry_ms: 0 }, { thread_ts: "3.3", retry_ms: 0 }],
    "a restart looks again at every running marker and at no settled pending one");
  for (let i = 0; i < 25; i++) store.saveSlackRunningReaction("CBULK", `${i}.0`, i);
  assert.equal(store.dueSlackRunningReactions(1000, NAMES).length, 20, "at most twenty at a time");
  store.deleteSlackRunningReaction("CRUN", "1.1");
  store.deleteSlackRunningReaction("CRUN", "never");
  assert.equal(store.slackRunningReaction("CRUN", "1.1"), undefined);
  db.prepare("DELETE FROM slack_running_reactions").run();
});

test("Slack thread marker columns are written and read by the thread index", async () => {
  const threads = await import("../src/gateway/slack-threads.js");
  const add = (ts: string) => db.prepare("INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms) VALUES('CSTORE',?,'s','U1','t',1)").run(ts);
  const row = (ts: string) => one("SELECT later_marker, completion_mirror_user, completion_marker_retry_ms FROM slack_threads WHERE channel_id='CSTORE' AND thread_ts=?", ts);
  add("1.1"); add("2.2"); add("3.3");
  threads.markSlackThreadLaterMarker("CSTORE", "1.1");
  threads.setSlackThreadCompletionMirrorUser("CSTORE", "1.1", "UBOT");
  threads.scheduleSlackThreadMarkerRetry("CSTORE", "1.1", 400);
  assert.deepEqual(row("1.1"), { later_marker: 1, completion_mirror_user: "UBOT", completion_marker_retry_ms: 400 });
  assert.deepEqual(row("2.2"), { later_marker: 0, completion_mirror_user: "", completion_marker_retry_ms: 0 }, "another thread is untouched");
  threads.clearSlackThreadLaterMarker("CSTORE", "1.1");
  assert.equal(row("1.1")?.later_marker, 0);

  // The retry is cleared only while the four stored choice columns still match the row that was read.
  const read = threads.getSlackThread("CSTORE", "1.1");
  for (const column of ["done_ms", "root_done", "root_reaction_ms", "later_ms"]) {
    db.prepare(`UPDATE slack_threads SET ${column}=${column}+1 WHERE channel_id='CSTORE' AND thread_ts='1.1'`).run();
    threads.clearSlackThreadMarkerRetryIfUnchanged("CSTORE", "1.1", read);
    assert.equal(row("1.1")?.completion_marker_retry_ms, 400, column);
    db.prepare(`UPDATE slack_threads SET ${column}=${column}-1 WHERE channel_id='CSTORE' AND thread_ts='1.1'`).run();
  }
  threads.clearSlackThreadMarkerRetryIfUnchanged("CSTORE", "1.1", read);
  assert.equal(row("1.1")?.completion_marker_retry_ms, 0);

  threads.scheduleSlackThreadMarkerRetry("CSTORE", "1.1", 300);
  threads.scheduleSlackThreadMarkerRetry("CSTORE", "2.2", 100);
  threads.scheduleSlackThreadMarkerRetry("CSTORE", "3.3", 301);
  const due = (now: number, limit: number) => threads.slackThreadsWithMarkerRetryDue(now, limit).filter((thread: { channel_id: string }) => thread.channel_id === "CSTORE").map((thread: { thread_ts: string }) => thread.thread_ts);
  assert.deepEqual(due(300, 20), ["2.2", "1.1"], "due rows only, the longest overdue first");
  assert.deepEqual(due(300, 1), ["2.2"]);
  assert.deepEqual(due(99, 20), []);
  assert.equal(threads.slackThreadsWithMarkerRetryDue(300, 20)[0].slug, "s", "whole rows are returned");
  db.prepare("DELETE FROM slack_threads WHERE channel_id='CSTORE'").run();
});

test("the stored channel rows and a thread's sudo row are readable synchronously, as stored", async () => {
  const { channelIndexRow, channelMetaRow } = await import("../src/config/store.js");
  const { threadSudoRow, setThreadSudo, getThreadSudo } = await import("../src/gateway/thread-engine.js");
  assert.equal(channelIndexRow("CROW"), undefined);
  assert.equal(channelMetaRow("row-slug"), undefined);
  db.prepare("INSERT INTO channels(channel_id, slug, data) VALUES('CROW', 'row-slug', '{\"name\":\"n\"}')").run();
  db.prepare("INSERT INTO channel_meta(slug, data) VALUES('row-slug', 'not json')").run();
  assert.deepEqual(plain(channelIndexRow("CROW")), { slug: "row-slug", data: '{"name":"n"}' });
  assert.deepEqual(plain(channelMetaRow("row-slug")), { data: "not json" }, "the row is returned unparsed");

  assert.equal(threadSudoRow("row-slug", "1.1"), undefined);
  await setThreadSudo("row-slug", "1.1", true);
  assert.deepEqual(plain(threadSudoRow("row-slug", "1.1")), { value: "1" });
  assert.equal(await getThreadSudo("row-slug", "1.1"), true);
  assert.equal(threadSudoRow("row-slug", "1.2"), undefined);
  db.prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES('row-slug', '1.2', 'model', 'x')").run();
  assert.equal(threadSudoRow("row-slug", "1.2"), undefined, "only the sudo override is read");
  await setThreadSudo("row-slug", "1.1", false);
  assert.equal(threadSudoRow("row-slug", "1.1"), undefined);
});

test("recorded events of one name that carry an author are read newest first, as stored", async () => {
  const { recentAuthoredEventRows } = await import("../src/util/logger.js");
  const insert = db.prepare("INSERT INTO events(ts, event, channel, author, slug, data) VALUES(?, ?, '', ?, '', ?)");
  insert.run("2026-01-01T00:00:00.000Z", "store_test_event", "U1", '{"kind":"installed"}');
  insert.run("2026-01-02T00:00:00.000Z", "store_test_event", "", '{"kind":"anonymous"}');
  insert.run("2026-01-03T00:00:00.000Z", "store_test_other", "U2", null);
  insert.run("2026-01-04T00:00:00.000Z", "store_test_event", "U2", null);
  assert.deepEqual(recentAuthoredEventRows("store_test_event").map(plain), [
    { ts: "2026-01-04T00:00:00.000Z", author: "U2", data: null }, { ts: "2026-01-01T00:00:00.000Z", author: "U1", data: '{"kind":"installed"}' },
  ]);
  assert.deepEqual(recentAuthoredEventRows("store_test_nothing"), []);
  db.exec("BEGIN");
  for (let i = 0; i < 510; i++) insert.run("2026-02-01T00:00:00.000Z", "store_test_many", `U${i}`, null);
  db.exec("COMMIT");
  const many = recentAuthoredEventRows("store_test_many");
  assert.equal(many.length, 500);
  assert.equal(many[0].author, "U509");
});

test("a public file link's row is found by token hash only while it is neither revoked nor expired", async () => {
  const links = await import("../src/gateway/public-file-links.js");
  // The factory is JavaScript: its inferred options type knows only the defaulted fields.
  const link = links.createPublicFileLink({ channelId: "CLINK", slug: "link-slug", relative: "out/report.pdf", filename: "report.pdf", purpose: "upload", createdBy: "U1", minutes: 5, now: 1000 } as never);
  const hash = links.hashPublicFileToken(link.token);
  const expires = (one("SELECT expires_ms FROM public_file_links WHERE token_hash = ?", hash) as { expires_ms: number }).expires_ms;
  const row = links.livePublicFileLinkRow(hash, 1000);
  assert.deepEqual({ slug: row.slug, filename: row.filename, relative: row.relative, token_hash: row.token_hash }, { slug: "link-slug", filename: "report.pdf", relative: "out/report.pdf", token_hash: hash });
  assert.equal(links.livePublicFileLinkRow(links.hashPublicFileToken("not-the-token"), 1000), undefined);
  assert.ok(links.livePublicFileLinkRow(hash, expires - 1));
  assert.equal(links.livePublicFileLinkRow(hash, expires), undefined, "a link is dead at its expiry time");
  // A probe ignores the download cap: a used-up link still has a live row.
  for (let i = 0; i < links.UPLOAD_LINK_MAX_DOWNLOADS; i++) assert.equal(links.claimPublicFileDownload(link.token, 1001).ok, true);
  assert.equal(links.claimPublicFileDownload(link.token, 1002).ok, false);
  assert.ok(links.livePublicFileLinkRow(hash, 1003));
  links.revokePublicFileLink(link.id, { now: 1004 });
  assert.equal(links.livePublicFileLinkRow(hash, 1005), undefined);
});

test("a recorded reply session is read without recording anything", async () => {
  const { recordedReplySession, rememberReplySession } = await import("../src/platforms/reply-sessions.js");
  assert.equal(recordedReplySession("store:conv", "m1"), undefined);
  assert.equal((one("SELECT count(*) AS n FROM conversation_reply_sessions WHERE conversation_id = 'store:conv'") as { n: number }).n, 0);
  rememberReplySession("store:conv", "m1", "group:m0");
  assert.deepEqual(plain(recordedReplySession("store:conv", "m1")), { thread_key: "group:m0" });
  assert.equal(recordedReplySession("store:other", "m1"), undefined);
});

test("Activity session rows: every operation of one statement set", async () => {
  const { activitySessionRows, ACTIVITY_SESSION_COLUMNS } = await import("../src/gateway/activity-session-store.ts");
  db.prepare("DELETE FROM activity_sessions").run();
  const rows = activitySessionRows(db);
  const row = (owner: string, created: number) => ({ owner_id: owner, team_id: "T", origin: "https://gw.example", credential_id: "", admin_auth: "", cookie_hash: `h${created}`, csrf: "c", expires_at: created + 10, created_at: created });
  assert.deepEqual([...ACTIVITY_SESSION_COLUMNS], Object.keys(row("U", 1)), "the columns are written in this order");
  assert.equal(rows.find("a"), undefined);
  assert.equal(rows.count(), 0);
  rows.put("a", row("U1", 100));
  rows.put("b", row("U2", 200));
  rows.put("c", row("U1", 300));
  assert.deepEqual(plain(rows.find("a")), { id: "a", ...row("U1", 100) });
  rows.put("a", { ...row("U1", 100), csrf: "replaced" });
  assert.equal(rows.find("a")?.csrf, "replaced");
  assert.equal(rows.count(), 3);
  assert.deepEqual(rows.ofOwner("U1").map(plain), [{ id: "a" }, { id: "c" }]);
  assert.deepEqual(rows.ofOwner("nobody"), []);
  assert.deepEqual(rows.oldest(2).map(plain), [{ id: "a" }, { id: "b" }]);
  rows.removeExpiredThrough(109);
  assert.equal(rows.count(), 3);
  rows.removeExpiredThrough(110);
  assert.deepEqual(rows.oldest(5).map((entry) => entry.id), ["b", "c"], "a row expiring exactly at the time goes");
  rows.remove("b");
  rows.remove("never");
  assert.equal(rows.count(), 1);
  rows.removeAll();
  assert.equal(rows.count(), 0);
});

test("admin session rows: every operation of one statement set", async () => {
  const { adminSessionRows, ADMIN_SESSION_COLUMNS } = await import("../src/gateway/admin-session-store.ts");
  db.prepare("DELETE FROM admin_sessions").run();
  const rows = adminSessionRows(db);
  const row = (created: number, bootstrap = 0) => ({ account_id: "acct", auth_version: 1, bootstrap, method: "passkey", password_fingerprint: "", password_slack_version: 0, created_at: created, last_seen_at: created, authenticated_at: created });
  assert.deepEqual([...ADMIN_SESSION_COLUMNS], Object.keys(row(1)), "the columns are written in this order");
  assert.equal(rows.find("h1"), undefined);
  rows.put("h1", row(100));
  rows.put("h2", row(200, 1));
  rows.put("h3", row(300));
  assert.deepEqual(plain(rows.find("h1")), row(100), "the token hash is the key, not a returned column");
  rows.put("h1", { ...row(100), method: "password-slack", password_fingerprint: "fp", password_slack_version: 2 });
  assert.equal(rows.find("h1")?.password_fingerprint, "fp");
  assert.equal(rows.count(), 3);
  rows.touch("h1", 150, 140);
  rows.touch("never", 1, 1);
  assert.deepEqual(one("SELECT last_seen_at, authenticated_at, created_at FROM admin_sessions WHERE token_hash = 'h1'"), { last_seen_at: 150, authenticated_at: 140, created_at: 100 });
  assert.deepEqual(rows.oldest(2).map(plain), [{ token_hash: "h1" }, { token_hash: "h2" }]);
  // Bootstrap rows answer to both pairs of bounds, ordinary rows to the ordinary pair only.
  const keys = () => rows.oldest(10).map((entry) => entry.token_hash);
  rows.removeExpired({ bootstrapCreatedThrough: 199, bootstrapSeenThrough: 199, createdThrough: 99, seenThrough: 99 });
  assert.deepEqual(keys(), ["h1", "h2", "h3"]);
  rows.removeExpired({ bootstrapCreatedThrough: 0, bootstrapSeenThrough: 200, createdThrough: 0, seenThrough: 0 });
  assert.deepEqual(keys(), ["h1", "h3"], "a bootstrap row last seen exactly at its bound goes; an ordinary row older than that bound stays");
  rows.put("h2", row(200, 1));
  rows.removeExpired({ bootstrapCreatedThrough: 200, bootstrapSeenThrough: 0, createdThrough: 0, seenThrough: 0 });
  assert.deepEqual(keys(), ["h1", "h3"]);
  rows.removeExpired({ bootstrapCreatedThrough: 0, bootstrapSeenThrough: 0, createdThrough: 0, seenThrough: 150 });
  assert.deepEqual(keys(), ["h3"]);
  rows.removeExpired({ bootstrapCreatedThrough: 0, bootstrapSeenThrough: 0, createdThrough: 300, seenThrough: 0 });
  assert.deepEqual(keys(), []);
  rows.put("h4", row(400));
  rows.remove("h4");
  rows.remove("never");
  rows.put("h5", row(500));
  rows.removeAll();
  assert.equal(rows.count(), 0);
});
