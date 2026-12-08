// Characterization of the chat and web modules whose SQL moved behind store modules. Every case
// here passed against the modules while they still prepared their own statements and must keep
// passing now that they call a store: what is stored, under which key, in which order, and what
// "no row" answers. The stores' own functions are exercised in chat-web-stores.test.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const db = getDb();
// node:sqlite rows have no prototype; copy them so they compare with plain objects.
const one = (sql: string, ...params: unknown[]) => { const row = db.prepare(sql).get(...params); return row && { ...row }; };
const all = (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params).map((row: object) => ({ ...row }));
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

// A connection that counts the statements prepared on it: the session stores prepare their whole
// statement set for every operation, and that must not change either.
function countingDb() {
  const counter = { prepared: 0, opened: 0 };
  const handle = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => { counter.prepared += 1; return target.prepare(sql); };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { counter, open: () => { counter.opened += 1; return handle; } };
}

test("the Google Chat and Teams reply menus seal under the one card key in _meta and verify what they sealed", async () => {
  const google = await import("../src/platforms/googlechat/reply-menu.js");
  const teams = await import("../src/platforms/msteams/reply-menu.js");
  let stored = "";
  for (const menu of [google, teams]) {
    const data = menu.menuActionData({ kind: "files", conversationId: "conv-1", sessionKey: "s1", authorId: "u1" });
    stored ||= (one("SELECT value FROM _meta WHERE key = ?", "card_action_key") as { value: string }).value;
    assert.equal(Buffer.from(stored, "base64").length, 32);
    assert.deepEqual(menu.verifyMenuAction("menu.files", data), { kind: "files", conversationId: "conv-1", sessionKey: "s1", authorId: "u1", relative: "" });
    assert.equal(menu.verifyMenuAction("menu.files", { ...data, c: "conv-2" }), null);
    menu.menuActionData({ kind: "settings", conversationId: "conv-1" });
    assert.equal((one("SELECT value FROM _meta WHERE key = ?", "card_action_key") as { value: string }).value, stored, "a later seal never replaces the key");
  }
  // The retired per-chat-system keys are only ever read, never created.
  for (const key of ["googlechat_reply_menu_key", "teams_reply_menu_key"]) assert.equal(one("SELECT value FROM _meta WHERE key = ?", key), undefined);
});

test("a Teams service URL is remembered per bot and conversation under a hashed _meta key", async () => {
  const { rememberTeamsServiceUrl, teamsServiceUrl } = await import("../src/platforms/msteams/service-routing.js");
  const key = `teams_service_url:${sha(JSON.stringify(["bot-1", "19:abc@thread.tacv2"]))}`;
  assert.equal(teamsServiceUrl("bot-1", "19:abc@thread.tacv2"), "");
  assert.equal(rememberTeamsServiceUrl("bot-1", "19:abc@thread.tacv2", "https://smba.trafficmanager.net/emea"), "https://smba.trafficmanager.net/emea/");
  assert.deepEqual(one("SELECT value FROM _meta WHERE key = ?", key), { value: "https://smba.trafficmanager.net/emea/" });
  assert.equal(teamsServiceUrl("bot-1", "19:abc@thread.tacv2"), "https://smba.trafficmanager.net/emea/");
  assert.equal(teamsServiceUrl("bot-2", "19:abc@thread.tacv2"), "", "another bot has its own record");
  rememberTeamsServiceUrl("bot-1", "19:abc@thread.tacv2", "https://smba.trafficmanager.net/amer/");
  assert.equal(teamsServiceUrl("bot-1", "19:abc@thread.tacv2"), "https://smba.trafficmanager.net/amer/");
  assert.equal((one("SELECT count(*) AS n FROM _meta WHERE key = ?", key) as { n: number }).n, 1);
  assert.throws(() => rememberTeamsServiceUrl("bot-1", "19:abc@thread.tacv2", "https://example.com/"), /Invalid Teams conversation or service URL/);
  assert.throws(() => rememberTeamsServiceUrl("bot-1", "bad id;x", "https://smba.trafficmanager.net/emea/"), /Invalid Teams conversation or service URL/);
  assert.equal(teamsServiceUrl("bot-1", "bad id;x"), "");
  db.prepare("UPDATE _meta SET value = ? WHERE key = ?").run("https://example.com/", key);
  assert.equal(teamsServiceUrl("bot-1", "19:abc@thread.tacv2"), "", "a stored value is validated again on the way out");
});

test("the Teams event store keeps one record per app and conversation", async () => {
  const { createTeamsEventStore } = await import("../src/platforms/msteams/event-store.js");
  assert.throws(() => createTeamsEventStore({}), /requires an app identity/);
  // The factory is JavaScript: its inferred options type knows only the defaulted `db`.
  const store = createTeamsEventStore({ appId: "app-1" } as never);
  const other = createTeamsEventStore({ appId: "app-2", db } as never);
  assert.deepEqual(store.list(), []);
  assert.throws(() => store.put({}), /requires a conversation id/);
  store.put({ conversationId: "c1", secret: "one" });
  store.put({ conversationId: "c2", secret: "two" });
  other.put({ conversationId: "c1", secret: "other" });
  store.put({ conversationId: "c1", secret: "replaced" });
  assert.deepEqual(store.list().sort((a: { conversationId: string }, b: { conversationId: string }) => a.conversationId.localeCompare(b.conversationId)),
    [{ conversationId: "c1", secret: "replaced" }, { conversationId: "c2", secret: "two" }]);
  assert.deepEqual(other.list(), [{ conversationId: "c1", secret: "other" }]);
  store.remove("c1");
  assert.deepEqual(store.list(), [{ conversationId: "c2", secret: "two" }]);
  assert.deepEqual(other.list(), [{ conversationId: "c1", secret: "other" }], "removing is scoped to the app");
  db.prepare("UPDATE teams_graph_subscriptions SET data = 'not json' WHERE app_id = 'app-2'").run();
  assert.deepEqual(other.list(), [{}], "an unreadable record reads as an empty one");
});

test("a Teams file launcher is stored as a reference, checked on the way out and pruned a day after it expired", async () => {
  const { recordTeamsFileLauncher, inspectTeamsFileLauncher, forgetTeamsFileLauncher } = await import("../src/platforms/msteams/file-launchers.js");
  const id = "0a1b2c3d-0000-4000-8000-000000000001", old = "0a1b2c3d-0000-4000-8000-000000000002";
  const state = (expires: number) => ({
    message: { conversationId: "msteams:c1", rawConversationId: "c1", userId: "u1", threadKey: "t1", raw: { tenantId: "tenant", secret: "never stored" } },
    entry: { slug: "slug-1", name: "never stored" }, sessionKey: "s1", deliveryId: "d1", relative: "docs", selectedFile: 1, expires, draft: "never stored",
  });
  const now = 1_800_000_000_000, day = 24 * 60 * 60_000;
  recordTeamsFileLauncher(old, "bot-1", state(now - day), now - day);
  recordTeamsFileLauncher(id, "bot-1", state(now + 1000), now);
  assert.deepEqual(all("SELECT id FROM teams_file_launchers ORDER BY id"), [{ id }, { id: old }], "exactly a day past expiry is not pruned yet");
  assert.deepEqual(one("SELECT bot_id, expires_ms, data FROM teams_file_launchers WHERE id = ?", id), {
    bot_id: "bot-1", expires_ms: now + 1000,
    data: JSON.stringify({ message: { conversationId: "msteams:c1", rawConversationId: "c1", userId: "u1", threadKey: "t1", raw: { tenantId: "tenant" } },
      entry: { slug: "slug-1" }, sessionKey: "s1", deliveryId: "d1", relative: "docs", selectedFile: true, filesLauncher: true, inConversation: true, expires: now + 1000 }),
  });
  assert.deepEqual(inspectTeamsFileLauncher("nope", "bot-1", now), { reason: "missing-reference" });
  assert.deepEqual(inspectTeamsFileLauncher("0a1b2c3d-0000-4000-8000-00000000ffff", "bot-1", now), { reason: "unknown" });
  assert.deepEqual(inspectTeamsFileLauncher(id, "bot-2", now), { reason: "wrong-bot" });
  assert.deepEqual(inspectTeamsFileLauncher(id, "bot-1", now + 1001), { reason: "expired" });
  assert.equal(inspectTeamsFileLauncher(id, "bot-1", now + 1000).state.sessionKey, "s1");
  recordTeamsFileLauncher("0a1b2c3d-0000-4000-8000-000000000003", "", state(now + 5), now + 2);
  assert.deepEqual(all("SELECT id, bot_id FROM teams_file_launchers ORDER BY id"),
    [{ id, bot_id: "bot-1" }, { id: "0a1b2c3d-0000-4000-8000-000000000003", bot_id: "" }], "the next record prunes what expired more than a day ago");
  assert.throws(() => recordTeamsFileLauncher(id, "bot-1", state(now), now), /UNIQUE|constraint/i, "an id is stored once");
  forgetTeamsFileLauncher(id);
  assert.deepEqual(inspectTeamsFileLauncher(id, "bot-1", now), { reason: "unknown" });
});

test("the Teams welcome is claimed once per person and app, and can be released", async () => {
  const { claimWelcome, releaseWelcome, welcomed, welcomeNamespace } = await import("../src/platforms/msteams/onboarding.ts");
  assert.equal(welcomed("app-1", "user-1"), false);
  assert.equal(claimWelcome("app-1", "user-1", "msteams:conv", 1234), true);
  assert.equal(claimWelcome("app-1", "user-1", "msteams:other", 9999), false);
  assert.equal(claimWelcome("app-2", "user-1", "msteams:conv", 1), true, "another app claims on its own");
  assert.deepEqual(one("SELECT * FROM inbound_events WHERE namespace = ? AND event_id = ?", welcomeNamespace("app-1"), "user-1"),
    { namespace: "msteams-onboarding:app-1", event_id: "user-1", conversation_id: "msteams:conv", status: "done", created_ms: 1234, owner: "", data: "{}" });
  assert.equal(welcomed("app-1", "user-1"), true);
  releaseWelcome("app-1", "user-1");
  assert.equal(welcomed("app-1", "user-1"), false);
  assert.equal(welcomed("app-2", "user-1"), true);
  assert.equal(claimWelcome("app-1", "user-1", "msteams:conv", 5), true);
});

test("a Teams message action in a group chat continues the session the selected message belongs to", async () => {
  const { selectedSessionKey } = await import("../src/platforms/msteams/message-actions.ts");
  const { rememberReplySession } = await import("../src/platforms/reply-sessions.js");
  const envelope = (kind: string, threadFromConversation = "") => ({ kind, conversationId: "msteams:group-1", threadFromConversation }) as never;
  const selected = { id: "m7", replyToId: "" } as never;
  assert.deepEqual(selectedSessionKey(envelope("group"), selected), { threadKey: "", sessionKey: "group:m7" });
  rememberReplySession("msteams:group-1", "m7", "group:m2");
  rememberReplySession("msteams:group-2", "m8", "group:m1");
  assert.deepEqual(selectedSessionKey(envelope("group"), selected), { threadKey: "", sessionKey: "group:m2" });
  assert.deepEqual(selectedSessionKey(envelope("group"), { id: "m8", replyToId: "" } as never), { threadKey: "", sessionKey: "group:m8" }, "a mapping belongs to its conversation");
  assert.deepEqual(selectedSessionKey(envelope("dm"), selected), { threadKey: "", sessionKey: "msteams:group-1" });
  assert.deepEqual(selectedSessionKey(envelope("channel", "root-1"), selected), { threadKey: "root-1", sessionKey: "root-1" });
});

test("a completed Slack message leaves a receipt that is refreshed, expires after seven days and is capped", async () => {
  const { hasCompletedMessage, recordCompletedMessage } = await import("../src/gateway/message-receipts.ts");
  const NS = "slack-terminal-message", week = 7 * 24 * 60 * 60 * 1000;
  assert.equal(hasCompletedMessage("", "1.1"), false);
  assert.equal(hasCompletedMessage("C1", ""), false);
  assert.equal(hasCompletedMessage("C1", "1.1"), false);
  recordCompletedMessage(db, "", "1.1");
  recordCompletedMessage(db, "C1", "");
  assert.equal((one("SELECT count(*) AS n FROM inbound_events WHERE namespace = ?", NS) as { n: number }).n, 0);
  const before = Date.now();
  recordCompletedMessage(db, "C1", "1.1");
  const row = one("SELECT * FROM inbound_events WHERE namespace = ? AND event_id = ?", NS, "C1:1.1") as Record<string, unknown>;
  assert.deepEqual({ ...row, created_ms: 0 }, { namespace: NS, event_id: "C1:1.1", conversation_id: "C1", status: "done", created_ms: 0, owner: "", data: "{}" });
  assert.ok(Number(row.created_ms) >= before && Number(row.created_ms) <= Date.now());
  assert.equal(hasCompletedMessage("C1", "1.1"), true);
  // An expired receipt no longer counts, is refreshed by a new completion, and is removed by the next one otherwise.
  db.prepare("UPDATE inbound_events SET created_ms = ? WHERE namespace = ? AND event_id = ?").run(Date.now() - week - 1000, NS, "C1:1.1");
  assert.equal(hasCompletedMessage("C1", "1.1"), false);
  recordCompletedMessage(db, "C1", "1.1");
  assert.equal(hasCompletedMessage("C1", "1.1"), true, "the same message refreshes its receipt");
  db.prepare("UPDATE inbound_events SET created_ms = ? WHERE namespace = ? AND event_id = ?").run(Date.now() - week - 1000, NS, "C1:1.1");
  // Rows the trim must leave alone: another namespace, and a row of this one that is not closed.
  db.prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, data) VALUES (?, ?, ?, ?, ?, '{}')").run("other", "old", "C1", "done", 1);
  db.prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, data) VALUES (?, ?, ?, ?, ?, '{}')").run(NS, "open", "C1", "queued", 1);
  recordCompletedMessage(db, "C2", "2.2");
  assert.deepEqual(all("SELECT namespace, event_id FROM inbound_events WHERE namespace IN (?, 'other') ORDER BY event_id", NS),
    [{ namespace: NS, event_id: "C2:2.2" }, { namespace: "other", event_id: "old" }, { namespace: NS, event_id: "open" }]);
  // The cap keeps the newest 10,000 closed receipts.
  db.exec("BEGIN");
  const insert = db.prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, data) VALUES (?, ?, ?, 'done', ?, '{}')");
  const base = Date.now() - 60_000;
  for (let i = 0; i < 10_001; i++) insert.run(NS, `bulk:${i}`, "C9", base + i);
  db.exec("COMMIT");
  recordCompletedMessage(db, "C3", "3.3");
  assert.equal((one("SELECT count(*) AS n FROM inbound_events WHERE namespace = ? AND status = 'done'", NS) as { n: number }).n, 10_000);
  for (const gone of ["bulk:0", "bulk:1", "bulk:2"]) assert.equal(one("SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?", NS, gone), undefined, gone);
  for (const kept of ["bulk:3", "bulk:10000", "C2:2.2", "C3:3.3", "open"]) assert.ok(one("SELECT 1 FROM inbound_events WHERE namespace = ? AND event_id = ?", NS, kept), kept);
  db.prepare("DELETE FROM inbound_events WHERE namespace IN (?, 'other')").run(NS);
});

test("the reply menu reads a thread's sudo posture from the stored rows, and reads any failure as off", async () => {
  const { slackThreadSudoOn } = await import("../src/slack/sudo-button.js");
  const channel = (id: string, slug: string, data: object) => db.prepare("INSERT INTO channels(channel_id, slug, data) VALUES(?, ?, ?)").run(id, slug, JSON.stringify(data));
  const override = (slug: string, key: string, kind: string, value: string) => db.prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, ?, ?, ?)").run(slug, key, kind, value);
  assert.equal(slackThreadSudoOn("", "100.1"), false);
  assert.equal(slackThreadSudoOn("CSUDO1", "100.1"), false, "an unregistered channel");
  channel("CSUDO1", "sudo-one", { name: "one" });
  assert.equal(slackThreadSudoOn("CSUDO1", "100.1"), false);
  override("sudo-one", "100.1", "engine", "codex");
  assert.equal(slackThreadSudoOn("CSUDO1", "100.1"), false, "another kind of override is not sudo");
  override("sudo-one", "100.1", "sudo", "1");
  assert.equal(slackThreadSudoOn("CSUDO1", "100.1"), true);
  assert.equal(slackThreadSudoOn("CSUDO1", "100.2"), false, "the posture belongs to one thread");
  assert.equal(slackThreadSudoOn("CSUDO1", ""), false);
  // The slug column wins; an empty one falls back to the slug inside the record.
  channel("CSUDO2", "", { slug: "sudo-two" });
  override("sudo-two", "200.1", "sudo", "1");
  assert.equal(slackThreadSudoOn("CSUDO2", "200.1"), true);
  db.prepare("UPDATE channels SET data = ? WHERE channel_id = 'CSUDO2'").run(JSON.stringify({ name: "no slug anywhere" }));
  assert.equal(slackThreadSudoOn("CSUDO2", "200.1"), false);
  // A code channel has one channel-wide session, whatever thread the reply sits in.
  channel("CSUDO4", "sudo-code", {});
  db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?)").run("sudo-code", JSON.stringify({ codeChannel: { originSlug: "sudo-one" } }));
  override("sudo-code", "300.1", "sudo", "1");
  assert.equal(slackThreadSudoOn("CSUDO4", "300.1"), false);
  override("sudo-code", "code-channel", "sudo", "1");
  assert.equal(slackThreadSudoOn("CSUDO4", "300.1"), true);
  assert.equal(slackThreadSudoOn("CSUDO4", ""), true);
  db.prepare("UPDATE channel_meta SET data = 'not json' WHERE slug = 'sudo-code'").run();
  assert.equal(slackThreadSudoOn("CSUDO4", "300.1"), true, "unreadable settings are not a code channel: the thread's own key applies");
});

test("thread markers: Later and Done mirror the stored choice and a failed write is retried", async () => {
  const { syncThreadDoneMarker, retryThreadDoneMarkers } = await import("../src/slack/thread-done-marker.js");
  const calls: Array<[string, string, string]> = [];
  let fail = "";
  const client = {
    auth: { test: async () => ({ ok: true, user_id: "UBOT" }) },
    reactions: {
      add: async ({ timestamp, name }: { timestamp: string; name: string }) => { calls.push(["add", timestamp, name]); if (fail) throw Object.assign(new Error("slack"), { data: { error: fail } }); return { ok: true }; },
      remove: async ({ timestamp, name }: { timestamp: string; name: string }) => { calls.push(["remove", timestamp, name]); if (fail) throw Object.assign(new Error("slack"), { data: { error: fail } }); return { ok: true }; },
    },
  };
  const thread = (ts: string, fields: Record<string, number | string> = {}) => {
    db.prepare("INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms) VALUES('CMARK',?,'mark','U1','t',1)").run(ts);
    for (const [column, value] of Object.entries(fields)) db.prepare(`UPDATE slack_threads SET ${column}=? WHERE channel_id='CMARK' AND thread_ts=?`).run(value, ts);
  };
  const row = (ts: string) => one("SELECT later_marker, completion_mirror_user, completion_marker_retry_ms FROM slack_threads WHERE channel_id='CMARK' AND thread_ts=?", ts) as Record<string, unknown>;
  const originalError = console.error;
  console.error = () => {};
  try {
    await syncThreadDoneMarker(client, "CMARK", "999.9");
    assert.deepEqual(calls, [], "an unknown thread writes nothing");
    // Later: the clock is saved before it is sent, and an open thread with no mirror clears its retry.
    thread("10.1", { later_ms: 5, completion_marker_retry_ms: 77 });
    await syncThreadDoneMarker(client, "CMARK", "10.1");
    assert.deepEqual(calls.splice(0), [["add", "10.1", "clock3"]]);
    assert.deepEqual(row("10.1"), { later_marker: 1, completion_mirror_user: "", completion_marker_retry_ms: 0 });
    // Resumed: the clock comes off and its flag with it.
    db.prepare("UPDATE slack_threads SET later_ms=0 WHERE thread_ts='10.1'").run();
    await syncThreadDoneMarker(client, "CMARK", "10.1");
    assert.deepEqual(calls.splice(0), [["remove", "10.1", "clock3"], ["add", "10.1", "large_orange_circle"]], "open again: the root says it waits for its person");
    assert.equal(row("10.1").later_marker, 0);
    // Done: the bot's identity is saved before the check mark is sent, then the retry is cleared.
    thread("20.1", { done_ms: 9, completion_marker_retry_ms: 77 });
    await syncThreadDoneMarker(client, "CMARK", "20.1");
    assert.deepEqual(calls.splice(0), [["add", "20.1", "white_check_mark"]]);
    assert.deepEqual(row("20.1"), { later_marker: 0, completion_mirror_user: "UBOT", completion_marker_retry_ms: 0 });
    // The retry is cleared only if the stored choice is still the one that was mirrored.
    thread("30.1", { done_ms: 9, completion_marker_retry_ms: 77 });
    const add = client.reactions.add;
    client.reactions.add = async (args) => { db.prepare("UPDATE slack_threads SET done_ms=11 WHERE thread_ts='30.1'").run(); return add(args); };
    await syncThreadDoneMarker(client, "CMARK", "30.1");
    client.reactions.add = add;
    assert.equal(row("30.1").completion_marker_retry_ms, 77, "a choice that changed during the write keeps its retry");
    calls.splice(0);
    // A failed write schedules a retry a minute out and keeps the saved choice.
    thread("40.1", { done_ms: 9 });
    fail = "ratelimited";
    const before = Date.now();
    await syncThreadDoneMarker(client, "CMARK", "40.1");
    const due = Number(row("40.1").completion_marker_retry_ms);
    assert.ok(due >= before + 60_000 && due <= Date.now() + 60_000);
    assert.equal(row("40.1").completion_mirror_user, "UBOT");
    // The sweep takes only rows that are due, oldest first, up to its limit.
    fail = "";
    calls.splice(0);
    db.prepare("UPDATE slack_threads SET completion_marker_retry_ms=0 WHERE channel_id='CMARK'").run();
    db.prepare("UPDATE slack_threads SET completion_marker_retry_ms=300 WHERE thread_ts='40.1'").run();
    db.prepare("UPDATE slack_threads SET completion_marker_retry_ms=200 WHERE thread_ts='20.1'").run();
    db.prepare("UPDATE slack_threads SET completion_marker_retry_ms=900 WHERE thread_ts='30.1'").run();
    await retryThreadDoneMarkers(client, { now: 500, limit: 1 });
    assert.deepEqual(calls.splice(0), [["add", "20.1", "white_check_mark"]]);
    await retryThreadDoneMarkers(client, { now: 500 });
    assert.deepEqual(calls.splice(0), [["add", "40.1", "white_check_mark"]]);
    assert.deepEqual(all("SELECT thread_ts, completion_marker_retry_ms AS retry FROM slack_threads WHERE channel_id='CMARK' AND completion_marker_retry_ms>0"), [{ thread_ts: "30.1", retry: 900 }]);
  } finally { console.error = originalError; db.prepare("DELETE FROM slack_threads WHERE channel_id='CMARK'").run(); }
});

test("Activity sessions are stored as rows behind a cache, and every operation prepares its statements on the given connection", async () => {
  const { createActivitySessionStore } = await import("../src/web/activity-sessions.js");
  const { counter, open } = countingDb();
  const store = createActivitySessionStore({ db: open });
  const operation = <T>(run: () => T, expectOpened = 1): T => {
    const before = { ...counter };
    const result = run();
    assert.equal(counter.opened - before.opened, expectOpened, "connections asked for");
    assert.equal(counter.prepared - before.prepared, expectOpened * 8, "statements prepared");
    return result;
  };
  const session = (owner: string, createdAt: number, extra: object = {}) => ({ ownerId: owner, teamId: "T1", origin: "https://gw.example", cookieHash: `hash-${owner}-${createdAt}`, csrf: "csrf", expiresAt: createdAt + 1000, createdAt, ...extra });
  assert.equal(counter.opened, 0, "nothing is prepared until the first operation");
  assert.equal(operation(() => store.get(""), 0), null);
  assert.equal(store.get(42 as never), null);

  const first = session("U1", 100, { credentialId: "cred-1", adminAuth: { accountId: "a1", authVersion: 3 } });
  assert.equal(operation(() => store.set("s1", first)), first);
  assert.deepEqual(one("SELECT * FROM activity_sessions WHERE id = 's1'"), {
    id: "s1", owner_id: "U1", team_id: "T1", origin: "https://gw.example", credential_id: "cred-1", admin_auth: JSON.stringify({ accountId: "a1", authVersion: 3 }),
    cookie_hash: "hash-U1-100", csrf: "csrf", expires_at: 1100, created_at: 100,
  });
  assert.equal(operation(() => store.get("s1"), 0), first, "a cached session is answered without the table");
  store.forgetCache();
  const loaded = operation(() => store.get("s1"));
  assert.deepEqual(loaded, first);
  assert.notEqual(loaded, first);
  assert.equal(operation(() => store.get("s1"), 0), loaded);
  assert.equal(operation(() => store.get("missing")), null);

  // A plain session stores empty strings and reads back without the optional fields.
  store.set("s2", session("U1", 200));
  assert.deepEqual(one("SELECT credential_id, admin_auth FROM activity_sessions WHERE id = 's2'"), { credential_id: "", admin_auth: "" });
  db.prepare("UPDATE activity_sessions SET admin_auth = 'not json' WHERE id = 's2'").run();
  store.forgetCache();
  assert.deepEqual(store.get("s2"), session("U1", 200), "an unreadable admin reference is no admin reference");
  // A session saved without a creation time gets one in its row.
  const before = Date.now();
  store.set("s3", { ...session("U2", 0), createdAt: 0 });
  const created = (one("SELECT created_at FROM activity_sessions WHERE id = 's3'") as { created_at: number }).created_at;
  assert.ok(created >= before && created <= Date.now());
  db.prepare("UPDATE activity_sessions SET created_at = 300 WHERE id = 's3'").run();

  // Per-owner cap: the oldest go until fewer than `max` remain.
  store.set("s4", session("U1", 400));
  operation(() => store.capOwner("U1", 5));
  assert.equal((one("SELECT count(*) AS n FROM activity_sessions") as { n: number }).n, 4);
  operation(() => store.capOwner("U1", 2), 3);
  assert.deepEqual(all("SELECT id FROM activity_sessions ORDER BY created_at"), [{ id: "s3" }, { id: "s4" }]);
  assert.equal(store.get("s1"), null);
  // Overall cap: makes room for one more.
  store.set("s5", session("U3", 500));
  operation(() => store.capTotal(4), 1);
  assert.equal((one("SELECT count(*) AS n FROM activity_sessions") as { n: number }).n, 3);
  operation(() => store.capTotal(3), 3);
  assert.deepEqual(all("SELECT id FROM activity_sessions ORDER BY created_at"), [{ id: "s4" }, { id: "s5" }]);
  // Expiry: rows at or before the time go, from the cache too.
  operation(() => store.prune(1400));
  assert.deepEqual(all("SELECT id FROM activity_sessions"), [{ id: "s5" }]);
  assert.equal(operation(() => store.get("s4")), null);
  operation(() => store.delete("s5"));
  assert.equal(store.get("s5"), null);
  store.set("s6", session("U4", 600));
  operation(() => store.clear());
  assert.equal((one("SELECT count(*) AS n FROM activity_sessions") as { n: number }).n, 0);
  assert.equal(store.get("s6"), null);
});

test("admin sessions are stored under the token's hash behind a cache, with a throttled last-seen write", async () => {
  const { createAdminSessionStore, hashSessionToken } = await import("../src/web/admin-sessions.js");
  const { counter, open } = countingDb();
  const store = createAdminSessionStore({ db: open });
  const operation = <T>(run: () => T, expectOpened = 1): T => {
    const before = { ...counter };
    const result = run();
    assert.equal(counter.opened - before.opened, expectOpened, "connections asked for");
    assert.equal(counter.prepared - before.prepared, expectOpened * 8, "statements prepared");
    return result;
  };
  const session = (createdAt: number, extra: object = {}) => ({ createdAt, lastSeenAt: createdAt, authenticatedAt: createdAt, accountId: "acct-1", authVersion: 2, bootstrap: false, method: "passkey", ...extra });
  const stored = (token: string) => one("SELECT * FROM admin_sessions WHERE token_hash = ?", sha(token)) as Record<string, unknown> | undefined;
  db.prepare("DELETE FROM admin_sessions").run();
  assert.equal(hashSessionToken("tok-1"), sha("tok-1"));
  assert.equal(operation(() => store.get(""), 0), null);
  assert.equal(store.get(7 as never), null);
  assert.equal(operation(() => store.get("unknown")), null);

  const first = session(1000);
  assert.equal(operation(() => store.set("tok-1", first)), first);
  assert.deepEqual(stored("tok-1"), { token_hash: sha("tok-1"), account_id: "acct-1", auth_version: 2, bootstrap: 0, method: "passkey",
    password_fingerprint: "", password_slack_version: 0, created_at: 1000, last_seen_at: 1000, authenticated_at: 1000 });
  assert.equal(operation(() => store.get("tok-1"), 0), first);
  store.forgetCache();
  assert.deepEqual(operation(() => store.get("tok-1")), first);

  // A password-and-Slack session keeps its fingerprint and version; other methods never read them back.
  const slack = session(2000, { method: "password-slack", passwordFingerprint: "fp", passwordSlackVersion: 4, bootstrap: true });
  store.set("tok-2", slack);
  assert.deepEqual({ ...stored("tok-2"), token_hash: "" }, { token_hash: "", account_id: "acct-1", auth_version: 2, bootstrap: 1, method: "password-slack",
    password_fingerprint: "fp", password_slack_version: 4, created_at: 2000, last_seen_at: 2000, authenticated_at: 2000 });
  db.prepare("UPDATE admin_sessions SET password_fingerprint = 'left over' WHERE token_hash = ?").run(sha("tok-1"));
  store.forgetCache();
  assert.deepEqual(store.get("tok-2"), slack);
  assert.deepEqual(store.get("tok-1"), first);
  store.set("tok-0", { ...session(500), method: "" });
  assert.equal(stored("tok-0")?.method, "passkey", "a session without a method is stored as a passkey session");

  // The sliding window is written at most once a minute, a forced touch always, an uncached token never.
  const live = store.get("tok-1");
  live.lastSeenAt = 1000 + 59_999;
  operation(() => store.touch("tok-1"), 0);
  assert.equal(stored("tok-1")?.last_seen_at, 1000);
  live.lastSeenAt = 1000 + 60_000; live.authenticatedAt = 1500;
  operation(() => store.touch("tok-1"));
  assert.deepEqual({ seen: stored("tok-1")?.last_seen_at, auth: stored("tok-1")?.authenticated_at }, { seen: 61_000, auth: 1500 });
  live.lastSeenAt = 61_001; live.authenticatedAt = 61_001;
  operation(() => store.touch("tok-1"), 0);
  operation(() => store.touch("tok-1", { force: true }));
  assert.deepEqual({ seen: stored("tok-1")?.last_seen_at, auth: stored("tok-1")?.authenticated_at }, { seen: 61_001, auth: 61_001 });
  operation(() => store.touch("never-cached", { force: true }), 0);

  // The cap drops the oldest rows, with one statement set for the whole cap.
  store.set("tok-3", session(3000));
  operation(() => store.capTotal(4), 1);
  assert.equal((one("SELECT count(*) AS n FROM admin_sessions") as { n: number }).n, 4);
  operation(() => store.capTotal(2), 1);
  assert.deepEqual(all("SELECT created_at FROM admin_sessions ORDER BY created_at"), [{ created_at: 2000 }, { created_at: 3000 }]);
  assert.equal(store.get("tok-0"), null);
  assert.equal(store.get("tok-1"), null);

  // Lifetimes: a bootstrap row answers to the bootstrap bounds as well as the ordinary ones.
  const lifetime = (bootstrap: boolean) => bootstrap ? { idleMs: 100, absoluteMs: 1000 } : { idleMs: 10_000, absoluteMs: 100_000 };
  // The row goes when it is idle for exactly its window; the cached copy only once it is past it.
  operation(() => store.prune(2100, lifetime));
  assert.deepEqual(all("SELECT created_at FROM admin_sessions"), [{ created_at: 3000 }], "the bootstrap row idle for exactly its window is dropped");
  assert.deepEqual(store.get("tok-2"), slack);
  store.prune(2101, lifetime);
  assert.equal(store.get("tok-2"), null);
  const third = store.get("tok-3");
  assert.deepEqual(third, session(3000));
  store.prune(13_000, lifetime);
  assert.equal((one("SELECT count(*) AS n FROM admin_sessions") as { n: number }).n, 0, "an ordinary row idle for exactly its window is dropped");
  assert.equal(store.get("tok-3"), third);
  store.prune(13_001, lifetime);
  assert.equal(store.get("tok-3"), null);
  store.set("tok-4", session(4000));
  operation(() => store.delete("tok-4"));
  assert.equal(stored("tok-4"), undefined);
  store.set("tok-5", session(5000));
  operation(() => store.clear());
  assert.equal((one("SELECT count(*) AS n FROM admin_sessions") as { n: number }).n, 0);
  assert.equal(store.get("tok-5"), null);
});
