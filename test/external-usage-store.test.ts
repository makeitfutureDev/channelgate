// Characterization of what src/gateway/external-usage.js stores in `external_usage` and
// `external_usage_files` and reads from the ledger: the rows a saved scope writes (types
// included), the bookmarks, the session ids the gateway is known to have driven, the stale-scan
// answer, and the per-scope savepoint of a pass, so the statements can move behind a store module
// unchanged.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb, metaGet, metaSet } = await import("../src/db/index.js");
// The scan module is plain JavaScript: its inferred parameter types are narrower than what it accepts.
const external: Record<string, any> = await import("../src/gateway/external-usage.js");
const { gatewaySessionIds, externalScanStaleReason, externalScanFingerprint, saveScopeSessions, scanExternalUsage, priceClaudeTokens, priceCodexTokens } = external;

type Row = Record<string, unknown>;
type Loose = Record<string, any>;
const NOW = 1_800_000_000_000;
const usageRows = (where = "1=1", ...args: (string | number)[]) =>
  (getDb().prepare(`SELECT * FROM external_usage WHERE ${where} ORDER BY scope, scope_key, engine, session_id, bucket, model`).all(...args) as Row[]).map(({ id: _id, ...row }) => row);
const bookmarks = (where = "1=1", ...args: (string | number)[]) =>
  (getDb().prepare(`SELECT * FROM external_usage_files WHERE ${where} ORDER BY scope, scope_key, engine, session_id`).all(...args) as Row[]).map((row) => ({ ...row }));
function ledgerRun(sessionId: string, slug: string) {
  return Number(getDb().prepare("INSERT INTO usage(ts, channel_id, slug, session_id) VALUES(?, ?, ?, ?)").run("2026-01-01T00:00:00.000Z", `C_${slug}`, slug, sessionId).lastInsertRowid);
}
function ledgerComponent(usageId: number, key: string, provider: string, parent: string) {
  getDb().prepare("INSERT INTO usage_components(usage_id, source_key, provider_session_id, parent_provider_session_id) VALUES(?, ?, ?, ?)").run(usageId, key, provider, parent);
}
const claudeUsage = { input_tokens: 1_000, cached_input_tokens: 200, cache_write_5m_tokens: 30, cache_write_1h_tokens: 4, output_tokens: 50 };
const codexUsage = { input_tokens: 2_000, cached_input_tokens: 500, cache_write_input_tokens: 100, output_tokens: 70 };
beforeEach(() => {
  getDb().exec("DELETE FROM external_usage; DELETE FROM external_usage_files; DELETE FROM usage_components; DELETE FROM usage; DELETE FROM sessions;");
  metaSet("external_usage_logic", externalScanFingerprint());
});

test("gatewaySessionIds collects every id the ledger, the thread bindings and the components name", () => {
  const a = ledgerRun("ledger-a", "room-a");
  const b = ledgerRun("ledger-b", "room-b");
  ledgerRun("", "room-a");
  ledgerRun("ledger-a", "room-a");
  getDb().prepare("INSERT INTO sessions(slug, thread_key, session_id) VALUES(?, ?, ?)").run("room-a", "t1", "bound-a");
  getDb().prepare("INSERT INTO sessions(slug, thread_key, session_id) VALUES(?, ?, ?)").run("room-b", "t1", "bound-b");
  ledgerComponent(a, "k1", "provider-a", "parent-a");
  ledgerComponent(a, "k2", "", "");
  ledgerComponent(b, "k3", "provider-b", "");
  const all = gatewaySessionIds();
  assert.ok(all instanceof Set);
  assert.deepEqual([...all].sort(), ["bound-a", "bound-b", "ledger-a", "ledger-b", "parent-a", "provider-a", "provider-b"]);
  assert.deepEqual([...gatewaySessionIds({ slug: "room-a" })].sort(), ["bound-a", "ledger-a", "parent-a", "provider-a"]);
  assert.deepEqual([...gatewaySessionIds({ slug: "room-b" })].sort(), ["bound-b", "ledger-b", "provider-b"]);
  assert.deepEqual([...gatewaySessionIds({ slug: "room-none" })], []);
  // Insertion order is the order of the reads: ledger, bindings, then each component column.
  assert.deepEqual([...gatewaySessionIds({ slug: "room-a" })], ["ledger-a", "bound-a", "provider-a", "parent-a"]);
});

test("externalScanStaleReason reads the bookmarks only when no fingerprint is stored", () => {
  const db = getDb();
  metaSet("external_usage_logic", "");
  assert.equal(externalScanStaleReason(db), "");
  assert.equal(externalScanStaleReason(), "");
  db.prepare("INSERT INTO external_usage_files(scope, scope_key, engine, session_id, size, mtime_ms, scanned_ms) VALUES('host', '', 'claude', 'old', 1, 1, 1)").run();
  assert.equal(externalScanStaleReason(db), "scanned by an earlier build");
  assert.equal(externalScanStaleReason(), "scanned by an earlier build");
  metaSet("external_usage_logic", externalScanFingerprint());
  assert.equal(externalScanStaleReason(), "");
  metaSet("external_usage_logic", "v0:0000000000000000");
  assert.equal(externalScanStaleReason(), "scanner updated");
  metaSet("external_usage_logic", `${externalScanFingerprint().split(":")[0]}:ffffffffffffffff`);
  assert.equal(externalScanStaleReason(), "model rates changed");
});

test("saveScopeSessions writes one typed row per bucket and one bookmark per session", () => {
  const db = getDb();
  const index = [{ dir: "/work/room-a", channelId: "C_A", slug: "room-a" }];
  const claudeCost = priceClaudeTokens(claudeUsage, "claude-opus-5");
  assert.equal(typeof claudeCost, "number");
  const saved = saveScopeSessions(db, {
    scope: "host", scopeKey: "", engine: "claude", index, now: NOW,
    sessions: [
      { sessionId: "outside-1", cwd: "/work/room-a/sub", origin: "vscode", size: 123, mtimeMs: 456.9,
        buckets: [
          { bucket: "2026-11-01T10", model: "claude-opus-5", requests: 3, turns: 2, usage: claudeUsage },
          { bucket: "2026-11-01T11", model: "claude-unknown-model", requests: 1, turns: 1, usage: { input_tokens: 10, output_tokens: 1 } },
        ] },
      { sessionId: "", cwd: "/x", origin: "terminal", buckets: [{ bucket: "2026-11-01T10", model: "claude-opus-5", requests: 1, turns: 1, usage: claudeUsage }] },
      { sessionId: "empty-1", cwd: "/elsewhere", origin: "terminal", size: 5, mtimeMs: 6, buckets: [] },
      { sessionId: "elsewhere-1", cwd: "/elsewhere", size: -4, mtimeMs: "nope",
        buckets: [{ bucket: "2026-11-01T12", model: "claude-opus-5", requests: 1, turns: 0, usage: { input_tokens: 100, output_tokens: 10 } }] },
    ],
  });
  const elsewhereCost = priceClaudeTokens({ input_tokens: 100, output_tokens: 10 }, "claude-opus-5");
  assert.deepEqual(saved, { rows: 3, cost: claudeCost + elsewhereCost, outside: 2, attributed: { vscode: 1, empty: 1, other: 1 } });
  assert.deepEqual(usageRows(), [
    { scope: "host", scope_key: "", engine: "claude", session_id: "elsewhere-1", bucket: "2026-11-01T12", model: "claude-opus-5", origin: "other", cwd: "/elsewhere",
      channel_id: "", slug: "", turns: 0, requests: 1, tokens_in: 100, tokens_cached: 0, tokens_cache_write: 0, tokens_out: 10,
      cost_usd: elsewhereCost, cost_estimated: 1, updated_ms: NOW },
    { scope: "host", scope_key: "", engine: "claude", session_id: "outside-1", bucket: "2026-11-01T10", model: "claude-opus-5", origin: "vscode", cwd: "/work/room-a/sub",
      channel_id: "C_A", slug: "room-a", turns: 2, requests: 3, tokens_in: 1_234, tokens_cached: 200, tokens_cache_write: 34, tokens_out: 50,
      cost_usd: claudeCost, cost_estimated: 1, updated_ms: NOW },
    { scope: "host", scope_key: "", engine: "claude", session_id: "outside-1", bucket: "2026-11-01T11", model: "claude-unknown-model", origin: "vscode", cwd: "/work/room-a/sub",
      channel_id: "C_A", slug: "room-a", turns: 1, requests: 1, tokens_in: 10, tokens_cached: 0, tokens_cache_write: 0, tokens_out: 1,
      cost_usd: null, cost_estimated: 1, updated_ms: NOW },
  ]);
  assert.deepEqual(bookmarks(), [
    { scope: "host", scope_key: "", engine: "claude", session_id: "elsewhere-1", size: 0, mtime_ms: 0, scanned_ms: NOW },
    { scope: "host", scope_key: "", engine: "claude", session_id: "empty-1", size: 5, mtime_ms: 6, scanned_ms: NOW },
    { scope: "host", scope_key: "", engine: "claude", session_id: "outside-1", size: 123, mtime_ms: 456.9, scanned_ms: NOW },
  ]);
});

test("saveScopeSessions stores Codex token classes under the shared columns and a container's channel from its scope", () => {
  const db = getDb();
  const cost = priceCodexTokens(codexUsage, "gpt-6-sol");
  assert.equal(typeof cost, "number");
  const saved = saveScopeSessions(db, {
    scope: "container", scopeKey: "dev-room:project-v2", engine: "codex", index: [], now: NOW, sinceMs: Date.parse("2026-11-01T10:30:00.000Z"),
    sessions: [{ sessionId: "rollout-1", cwd: "/home/agent/work", origin: "terminal", size: 9, mtimeMs: 8,
      buckets: [
        { bucket: "2026-11-01T09", model: "gpt-6-sol", requests: 1, turns: 1, usage: codexUsage },
        { bucket: "2026-11-01T10", model: "gpt-6-sol", requests: 2, turns: 1, usage: codexUsage },
      ] }],
  });
  assert.deepEqual(saved, { rows: 1, cost, outside: 1, attributed: { terminal: 1 } });
  assert.deepEqual(usageRows(), [
    { scope: "container", scope_key: "dev-room:project-v2", engine: "codex", session_id: "rollout-1", bucket: "2026-11-01T10", model: "gpt-6-sol", origin: "terminal",
      cwd: "/home/agent/work", channel_id: "", slug: "dev-room", turns: 1, requests: 2, tokens_in: 2_000, tokens_cached: 500, tokens_cache_write: 100, tokens_out: 70,
      cost_usd: cost, cost_estimated: 1, updated_ms: NOW },
  ]);
});

test("saveScopeSessions replaces a session's rows on a rescan and drops them once the session is the gateway's", () => {
  const db = getDb();
  const session = (buckets: Loose[], over: Loose = {}) => ({ sessionId: "grows", cwd: "/elsewhere", origin: "terminal", size: 10, mtimeMs: 20, buckets, ...over });
  const bucket = (hour: string) => ({ bucket: hour, model: "claude-opus-5", requests: 1, turns: 1, usage: { input_tokens: 100, output_tokens: 10 } });
  saveScopeSessions(db, { scope: "host", scopeKey: "", engine: "claude", index: [], now: NOW, sessions: [session([bucket("2026-11-01T10"), bucket("2026-11-01T11")])] });
  saveScopeSessions(db, { scope: "host", scopeKey: "", engine: "codex", index: [], now: NOW, sessions: [{ ...session([]), sessionId: "other-engine" }] });
  assert.deepEqual(usageRows().map((row) => row.bucket), ["2026-11-01T10", "2026-11-01T11"]);

  saveScopeSessions(db, { scope: "host", scopeKey: "", engine: "claude", index: [], now: NOW + 5, sessions: [session([bucket("2026-11-01T11"), bucket("2026-11-01T12")], { size: 11, mtimeMs: 21 })] });
  assert.deepEqual(usageRows().map((row) => [row.bucket, row.updated_ms]), [["2026-11-01T11", NOW + 5], ["2026-11-01T12", NOW + 5]]);
  assert.deepEqual(bookmarks("engine = 'claude'"), [{ scope: "host", scope_key: "", engine: "claude", session_id: "grows", size: 11, mtime_ms: 21, scanned_ms: NOW + 5 }]);
  assert.equal(bookmarks("engine = 'codex'").length, 1);

  const reclaimed = saveScopeSessions(db, { scope: "host", scopeKey: "", engine: "claude", index: [], now: NOW + 9, knownIds: new Set(["grows"]), sessions: [session([bucket("2026-11-01T12")])] });
  assert.deepEqual(reclaimed, { rows: 0, cost: 0, outside: 0, attributed: { "session-id": 1 } });
  assert.deepEqual(usageRows(), []);
  assert.deepEqual(bookmarks("engine = 'claude'"), [{ scope: "host", scope_key: "", engine: "claude", session_id: "grows", size: 10, mtime_ms: 20, scanned_ms: NOW + 9 }]);
});

// A container target whose scan result is scripted: no container, no transcript.
function scripted(slug: string, scan: (engine: string, args: Loose) => Loose) {
  return {
    slug, backend: "container", container: { name: `cg-${slug}`, claudeConfigDir: "/home/agent/.claude", codexHome: "/home/agent/.codex" },
    runtime: { async inspectUsage(_target: unknown, { args }: { args: Loose }) { return scan(args.operation === "scan" ? "claude" : "codex", args); } },
  };
}
const hour = new Date(NOW).toISOString().slice(0, 13);
const outside = (sessionId: string, over: Loose = {}) => ({ sessionId, cwd: "/work/outside", origin: "terminal", size: 100, mtimeMs: 1_000,
  buckets: [{ bucket: hour, model: "claude-opus-5", requests: 1, turns: 1, usage: { input_tokens: 1_000, output_tokens: 10 } }], ...over });
const nothing = { sessions: [], unchanged: [], skipped: [], total: 0 };

test("a pass writes each scope and engine as one unit and reports what it stored", async () => {
  const asked: Loose[] = [];
  const target = scripted("pass-room", (engine, args) => {
    asked.push({ engine, known: args.known, sharedKnown: args.sharedKnown, skip: args.skipSessions, limit: args.limit, sinceMs: args.sinceMs });
    return engine === "claude" ? { sessions: [outside("pass-1")], unchanged: ["u1", "u2"], skipped: ["s1"], total: 4, truncated: true } : nothing;
  });
  ledgerRun("ledger-known", "pass-room");
  saveScopeSessions(getDb(), { scope: "container", scopeKey: "pass-room", engine: "claude", index: [], now: NOW - 1, sessions: [outside("already", { size: 7, mtimeMs: 8, buckets: [] })] });
  const summary = await scanExternalUsage({ scopes: [{ scope: "container", scopeKey: "pass-room", target }], limit: 25, now: NOW });
  assert.deepEqual(summary.errors, []);
  assert.deepEqual(asked, [
    { engine: "claude", known: { already: { size: 7, mtimeMs: 8 } }, sharedKnown: { already: { size: 7, mtimeMs: 8 } }, skip: ["ledger-known"], limit: 25, sinceMs: 0 },
    { engine: "codex", known: {}, sharedKnown: {}, skip: ["ledger-known"], limit: 25, sinceMs: 0 },
  ]);
  const cost = priceClaudeTokens({ input_tokens: 1_000, output_tokens: 10 }, "claude-opus-5");
  assert.deepEqual(summary.scopes, [{ scope: "container", scopeKey: "pass-room", errors: [], engines: {
    claude: { scanned: 1, unchanged: 2, skipped: 1, total: 4, truncated: true, rows: 1, cost, outside: 1, attributed: { terminal: 1 } },
    codex: { scanned: 0, unchanged: 0, skipped: 0, total: 0, truncated: false, rows: 0, cost: 0, outside: 0, attributed: {} },
  } }]);
  assert.deepEqual([summary.sessions, summary.rows, summary.outside, summary.truncated, summary.reprocessing, summary.since], [1, 1, 1, true, "", ""]);
  assert.deepEqual(summary.attributed, { terminal: 1 });
  assert.deepEqual(usageRows("session_id = 'pass-1'"), [
    { scope: "container", scope_key: "pass-room", engine: "claude", session_id: "pass-1", bucket: hour, model: "claude-opus-5", origin: "terminal", cwd: "/work/outside",
      channel_id: "", slug: "pass-room", turns: 1, requests: 1, tokens_in: 1_000, tokens_cached: 0, tokens_cache_write: 0, tokens_out: 10,
      cost_usd: cost, cost_estimated: 1, updated_ms: NOW },
  ]);
  assert.deepEqual(bookmarks("session_id = 'pass-1'"), [{ scope: "container", scope_key: "pass-room", engine: "claude", session_id: "pass-1", size: 100, mtime_ms: 1_000, scanned_ms: NOW }]);
});

test("a requested rescan forgets every bookmark once and stamps the fingerprint", async () => {
  const db = getDb();
  saveScopeSessions(db, { scope: "host", scopeKey: "", engine: "claude", index: [], now: NOW, sessions: [outside("kept-rows")] });
  metaSet("external_usage_logic", "v0:0000000000000000");
  const target = scripted("rescan-room", () => nothing);
  const summary = await scanExternalUsage({ scopes: [{ scope: "container", scopeKey: "rescan-room", target }], rescan: true, now: NOW });
  assert.equal(summary.reprocessing, "requested");
  assert.deepEqual(bookmarks(), []);
  assert.equal(usageRows().length, 1, "stored rows stay until their session is read again");
  assert.equal(metaGet("external_usage_logic"), externalScanFingerprint());

  // A stale fingerprint does the same without being asked, and names why.
  saveScopeSessions(db, { scope: "host", scopeKey: "", engine: "claude", index: [], now: NOW, sessions: [outside("kept-rows")] });
  metaSet("external_usage_logic", "v0:0000000000000000");
  assert.equal((await scanExternalUsage({ scopes: [{ scope: "container", scopeKey: "rescan-room", target }], now: NOW })).reprocessing, "scanner updated");
  assert.deepEqual(bookmarks(), []);
  // Current again: nothing is forgotten.
  saveScopeSessions(db, { scope: "host", scopeKey: "", engine: "claude", index: [], now: NOW, sessions: [outside("kept-rows")] });
  assert.equal((await scanExternalUsage({ scopes: [{ scope: "container", scopeKey: "rescan-room", target }], now: NOW })).reprocessing, "");
  assert.equal(bookmarks().length, 1);
});

test("a scope whose save throws keeps nothing of that engine's batch, and the other engine still lands", async () => {
  const target = scripted("broken-room", (engine) => engine === "claude"
    // The first session is bookmarked and written, the second cannot be folded: the batch goes.
    ? { ...nothing, sessions: [outside("fine-1"), { ...outside("broken-2"), buckets: "not a list" }], total: 2 }
    : { ...nothing, sessions: [outside("codex-1", { buckets: [{ bucket: hour, model: "gpt-6-sol", requests: 1, turns: 1, usage: codexUsage }] })], total: 1 });
  const summary = await scanExternalUsage({ scopes: [{ scope: "container", scopeKey: "broken-room", target }], now: NOW });
  assert.equal(summary.errors.length, 1);
  assert.match(summary.errors[0], /^container\/broken-room: claude: /);
  assert.deepEqual(Object.keys(summary.scopes[0].engines), ["codex"]);
  assert.deepEqual(usageRows().map((row) => [row.engine, row.session_id]), [["codex", "codex-1"]]);
  assert.deepEqual(bookmarks().map((row) => [row.engine, row.session_id]), [["codex", "codex-1"]]);
  // The connection is left outside any transaction or savepoint.
  getDb().exec("BEGIN IMMEDIATE"); getDb().exec("ROLLBACK");
});

test("a pass inside the caller's own transaction writes through it and is undone with it", async () => {
  const db = getDb();
  const target = scripted("preview-room", (engine) => engine === "claude" ? { ...nothing, sessions: [outside("preview-1")], total: 1 } : nothing);
  db.exec("BEGIN IMMEDIATE");
  let summary;
  try {
    summary = await scanExternalUsage({ scopes: [{ scope: "container", scopeKey: "preview-room", target }], now: NOW });
    assert.equal(usageRows().length, 1, "visible inside the transaction");
  } finally { db.exec("ROLLBACK"); }
  assert.deepEqual(summary.errors, []);
  assert.equal(summary.rows, 1);
  assert.deepEqual(usageRows(), []);
  assert.deepEqual(bookmarks(), []);
});

test("a shared history view is stored under the channel's own key and removes its old per-role copy", async () => {
  const db = getDb();
  const slug = "shared-room";
  for (const [scopeKey, sessionId] of [[`${slug}:project-v2`, "dup-1"], [`${slug}:project-v2`, "dup-unchanged"], [`${slug}:project-v2`, "unrelated"], [slug, "dup-unchanged"]]) {
    saveScopeSessions(db, { scope: "container", scopeKey, engine: "claude", index: [], now: NOW - 10, sessions: [outside(sessionId)] });
  }
  saveScopeSessions(db, { scope: "host", scopeKey: "", engine: "claude", index: [], now: NOW - 10, sessions: [outside("dup-1")] });
  const target = scripted(slug, (engine) => engine === "claude"
    ? { sessions: [outside("dup-1")], unchanged: ["dup-unchanged", "never-stored"], skipped: [], total: 3, sharedHistory: true }
    : { ...nothing, sharedHistory: true });
  const summary = await scanExternalUsage({ scopes: [{ scope: "container", scopeKey: `${slug}:project-v2`, target }], now: NOW });
  assert.deepEqual(summary.errors, []);
  assert.deepEqual([summary.scopes[0].engines.claude.scopeKey, summary.scopes[0].engines.claude.sharedHistory], [slug, true]);
  const key = (row: Row) => [row.scope, row.scope_key, row.session_id, row.updated_ms ?? row.scanned_ms];
  assert.deepEqual(usageRows().map(key), [
    ["container", slug, "dup-1", NOW], ["container", slug, "dup-unchanged", NOW - 10], ["container", `${slug}:project-v2`, "unrelated", NOW - 10],
    ["host", "", "dup-1", NOW - 10],
  ]);
  assert.deepEqual(bookmarks().map(key), [
    ["container", slug, "dup-1", NOW], ["container", slug, "dup-unchanged", NOW - 10], ["container", `${slug}:project-v2`, "unrelated", NOW - 10],
    ["host", "", "dup-1", NOW - 10],
  ]);
});
