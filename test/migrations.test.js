import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrations } from "../src/db/migrations.js";
import { runMigrations } from "../src/db/index.js";

const latest = Math.max(...migrations.map((migration) => migration.version));

function memoryDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT)");
  return db;
}

function version(db) {
  return db.prepare("PRAGMA user_version").get().user_version;
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

test("migration versions are append-only, contiguous, and a fresh DB reaches latest", () => {
  assert.deepEqual(migrations.map((migration) => migration.version), Array.from({ length: latest }, (_, i) => i + 1));
  const db = memoryDb();
  try {
    runMigrations(db);
    assert.equal(version(db), latest);
    for (const table of ["users", "active_runs", "api_jobs", "stopped_turns", "composio_sessions", "followup_digest_messages", "approval_requests", "usage_components", "usage_requests", "usage_repair_batches", "teams_file_launchers"]) {
      assert.equal(tableExists(db, table), true, `${table} should exist at schema v${latest}`);
    }
  } finally {
    db.close();
  }
});

test("running migrations twice is a no-op that preserves existing data", () => {
  const db = memoryDb();
  try {
    runMigrations(db);
    db.prepare("INSERT INTO users(user_id, data) VALUES(?, ?)").run("U_SENTINEL", '{"name":"kept"}');
    const schemaBefore = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();

    runMigrations(db);

    assert.equal(version(db), latest);
    assert.equal(db.prepare("SELECT data FROM users WHERE user_id = ?").get("U_SENTINEL").data, '{"name":"kept"}');
    assert.deepEqual(db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all(), schemaBefore);
  } finally {
    db.close();
  }
});

test("v35 preserves pending foreground forms and scopes scheduled uniqueness to the source fire", () => {
  const db = memoryDb();
  try {
    for (const migration of migrations.filter((item) => item.version <= 34)) {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    }
    const insert = (id, threadKey, data = {}) => db.prepare(
      "INSERT INTO question_requests(id,channel_id,thread_key,author_id,status,revision,updated_ms,data) VALUES(?,?,?,?,?,?,?,?)",
    ).run(id, "C_FORMS", threadKey, "U_CREATOR", "pending", 0, 0, JSON.stringify(data));
    insert("legacy-card", "100.001", { title: "Saved draft", answers: { access: { values: ["team"] } } });
    const before = db.prepare("SELECT data FROM question_requests WHERE id='legacy-card'").get().data;
    assert.throws(() => insert("fire-old-index", "100.001", { sessionThreadKey: "sched-first" }), /UNIQUE/);
    runMigrations(db);
    assert.equal(db.prepare("SELECT data FROM question_requests WHERE id='legacy-card'").get().data, before);
    insert("fire-first", "100.001", { sessionThreadKey: "sched-first" });
    insert("fire-second", "100.001", { sessionThreadKey: "sched-second" });
    assert.throws(() => insert("same-fire-different-display", "200.001", { sessionThreadKey: "sched-first" }), /UNIQUE/);
    assert.throws(() => insert("duplicate-foreground", "100.001"), /UNIQUE/);
  } finally { db.close(); }
});

test("an old v3 database upgrades through every later migration without losing rows", () => {
  const db = memoryDb();
  try {
    for (const migration of migrations.filter((item) => item.version <= 3)) {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    }
    db.prepare("INSERT INTO sessions(slug, thread_key, session_id) VALUES(?, ?, ?)").run("legacy", "1.0", "session-old");
    assert.equal(version(db), 3);

    runMigrations(db);

    assert.equal(version(db), latest);
    const legacy = db.prepare("SELECT session_id, engine FROM sessions WHERE slug = 'legacy'").get();
    assert.equal(legacy.session_id, "session-old");
    assert.equal(legacy.engine, "");
    assert.equal(tableExists(db, "stopped_turns"), true, "v5 applied");
    assert.equal(tableExists(db, "composio_sessions"), true, "v6 applied");
    assert.equal(tableExists(db, "followup_digest_messages"), true, "v7 applied");
    assert.equal(tableExists(db, "approval_requests"), true, "v9 applied");
    assert.equal(tableExists(db, "usage_components"), true, "v10 applied");
    const usageColumns = db.prepare("PRAGMA table_info(usage)").all().map((row) => row.name);
    assert.ok(usageColumns.includes("runtime_model"));
    assert.ok(usageColumns.includes("accounting_status"));
  } finally {
    db.close();
  }
});

test("v8 repairs duplicate channel slugs and enforces uniqueness", () => {
  const db = memoryDb();
  try {
    for (const migration of migrations.filter((item) => item.version <= 7)) migration.up(db);
    db.prepare("INSERT INTO channels(channel_id, slug, data) VALUES(?, ?, ?)").run("C1", "sales", '{"slug":"sales","name":"Sales"}');
    db.prepare("INSERT INTO channels(channel_id, slug, data) VALUES(?, ?, ?)").run("C2", "sales", '{"slug":"sales","name":"Sales"}');
    db.prepare("INSERT INTO channels(channel_id, slug, data) VALUES(?, ?, ?)").run("C3", "sales-c2", '{"slug":"sales-c2","name":"Existing suffix"}');
    db.prepare("INSERT INTO channel_meta(slug, data) VALUES(?, ?)").run("sales", '{"profile":"read"}');

    migrations.find((item) => item.version === 8).up(db);

    const rows = db.prepare("SELECT channel_id, slug, data FROM channels ORDER BY channel_id").all();
    assert.deepEqual(rows.map((row) => row.slug), ["sales", "sales-c2-2", "sales-c2"]);
    assert.equal(JSON.parse(rows[1].data).slug, "sales-c2-2");
    assert.deepEqual(JSON.parse(db.prepare("SELECT data FROM channel_meta WHERE slug = ?").get("sales-c2-2").data), {
      profile: "read",
      channelId: "C2",
      name: "Sales",
    });
    assert.throws(
      () => db.prepare("INSERT INTO channels(channel_id, slug, data) VALUES('C4', 'sales', '{}')").run(),
      /UNIQUE/
    );
  } finally {
    db.close();
  }
});

test("v37 preserves existing credential bytes and handles without guessing owner identity", () => {
  const db = memoryDb();
  try {
    for (const migration of migrations.filter(item => item.version <= 36)) {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    }
    db.prepare("INSERT INTO users(user_id,data) VALUES(?,?)").run("U_EXISTING", JSON.stringify({ name: "Same label", isAdmin: true }));
    db.prepare("INSERT INTO admin_accounts(id,username,display_name,user_handle,auth_version,created_ms) VALUES(?,?,?,?,?,?)")
      .run("legacy", "same-label", "Same label", "opaque-existing-handle", 9, 1);
    db.prepare("INSERT INTO admin_passkeys(id,account_id,public_key,counter,transports,device_type,backed_up,name,created_ms) VALUES(?,?,?,?,?,?,?,?,?)")
      .run("credential-kept", "legacy", Buffer.from([1, 7, 9]), 12, '["internal"]', "multiDevice", 1, "Physical key", 2);
    db.prepare("INSERT INTO admin_enrollment_tokens(digest,account_id,auth_version,expires_ms) VALUES(?,?,?,?)")
      .run("old-invite-digest", "legacy", 9, Date.now() + 60_000);
    const credential = db.prepare("SELECT * FROM admin_passkeys").get();
    runMigrations(db);
    const account = db.prepare("SELECT * FROM admin_accounts").get();
    assert.equal(account.user_id, null, "matching names cannot establish ownership");
    assert.equal(account.user_handle, "opaque-existing-handle");
    assert.equal(account.auth_version, 10);
    assert.deepEqual(db.prepare("SELECT * FROM admin_passkeys").get(), credential);
    assert.equal(db.prepare("SELECT count(*) AS n FROM admin_enrollment_tokens").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM admin_identity_links").get().n, 0);
  } finally { db.close(); }
});


test("v47 preserves existing Activity rows and persists explicit Slack session titles", () => {
  const db = memoryDb();
  try {
    for (const migration of migrations.filter((item) => item.version <= 46)) {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    }
    db.exec("INSERT INTO slack_threads(channel_id,thread_ts,slug,starter_id,title,updated_ms,last_message_ms,done_ms,agent_engaged) VALUES('C1','100.000001','work','U1','Original title',123,456,789,1)");
    runMigrations(db);
    const row = db.prepare("SELECT * FROM slack_threads").get();
    assert.equal(row.title, "Original title");
    assert.equal(row.starter_id, "U1");
    assert.equal(row.last_message_ms, 456);
    assert.equal(row.done_ms, 789);
    assert.equal(row.agent_engaged, 1);
    assert.equal(row.session_title, "");
    assert.equal(row.session_title_ts, 0);
    db.exec("UPDATE slack_threads SET title='Custom title',session_title='Custom title',session_title_ts=200.000001");
    runMigrations(db);
    assert.equal(db.prepare("SELECT session_title FROM slack_threads").get().session_title, "Custom title");
  } finally { db.close(); }
});

test("Later clock upgrade queues existing postponed roots without scanning open work", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE slack_threads(id TEXT,later_ms INTEGER,completion_marker_retry_ms INTEGER);
      INSERT INTO slack_threads VALUES('later',1000,0),('active',0,0),('retry',0,77)`);
    migrations.find((m) => m.version === 50).up(db);
    const rows = db.prepare("SELECT * FROM slack_threads ORDER BY id").all();
    assert.equal(rows.find((r) => r.id === "later").completion_marker_retry_ms, 1);
    assert.equal(rows.find((r) => r.id === "active").completion_marker_retry_ms, 0);
    assert.equal(rows.find((r) => r.id === "retry").completion_marker_retry_ms, 77);
    assert.ok(rows.every((r) => r.later_marker === 0));
  } finally { db.close(); }
});

test("v70 re-binds the Activity rows of Teams and Google Chat accounts to their own chat system and leaves Slack's alone", () => {
  const db = memoryDb();
  try {
    for (const migration of migrations.filter((item) => item.version <= 69)) {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    }
    const user = (id, data) => db.prepare("INSERT INTO users(user_id, data) VALUES(?, ?)").run(id, JSON.stringify(data));
    user("U_SLACK", { approved: true });
    user("29:teams", { approved: true });
    user("aad-object-id", { approved: true, platform: "msteams" });
    user("ana@example.com", { approved: true, platform: "googlechat", googleChatUserName: "users/1234" });
    const owners = ["U_SLACK", "29:teams", "aad-object-id", "ana@example.com", "users/777", "U_GONE"];
    const account = (id, owner, team, origin = "https://gw.example.com") => db.prepare("INSERT INTO activity_accounts(id, owner_id, team_id, origin) VALUES(?,?,?,?)").run(id, owner, team, origin);
    const passkey = (id, accountId) => db.prepare("INSERT INTO activity_passkeys(id, account_id, public_key, counter, name, created_ms) VALUES(?,?,?,?,?,?)").run(id, accountId, new Uint8Array([1]), 3, "Laptop", 1);
    owners.forEach((owner, i) => {
      account(`a${i}`, owner, "T_WORK"); passkey(`k${i}`, `a${i}`);
      db.prepare("INSERT INTO activity_sessions(id, owner_id, team_id, origin, cookie_hash, csrf, expires_at, created_at) VALUES(?,?,?,?,?,?,?,?)").run(`s${i}`, owner, "T_WORK", "https://gw.example.com", "h", "c", 9, 1);
      db.prepare("INSERT INTO voice_calls(id, owner_id, team_id, started_ms, ended_ms, duration_ms, cost_usd, model, summary, reason, threads) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(`v${i}`, owner, "T_WORK", 1, 2, 1, 0, "m", "s", "hangup", "[]");
    });
    // The same Teams account under an earlier workspace id too: one passkey account survives.
    account("a-old", "29:teams", "T_BEFORE"); passkey("k-old", "a-old");

    runMigrations(db);

    assert.equal(version(db), latest);
    const expected = { U_SLACK: "T_WORK", "29:teams": "@msteams", "aad-object-id": "@msteams", "ana@example.com": "@googlechat", "users/777": "@googlechat", U_GONE: "T_WORK" };
    for (const table of ["activity_sessions", "voice_calls", "activity_accounts"]) {
      const rows = db.prepare(`SELECT owner_id, team_id FROM ${table} ORDER BY rowid`).all();
      assert.deepEqual(Object.fromEntries(rows.map((row) => [row.owner_id, row.team_id])), expected, table);
      assert.equal(rows.length, owners.length, table);
    }
    // Every re-bound passkey still belongs to its account, counter and all; the one that could not be re-bound is gone.
    assert.deepEqual(db.prepare("SELECT id, account_id, counter FROM activity_passkeys ORDER BY id").all().map((row) => ({ ...row })),
      owners.map((_, i) => ({ id: `k${i}`, account_id: `a${i}`, counter: 3 })));
    assert.equal(db.prepare("SELECT count(*) AS n FROM activity_accounts WHERE id = 'a-old'").get().n, 0);
  } finally { db.close(); }
});
