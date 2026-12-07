// Characterization of what src/gateway/usage.js stores in the ledger (`usage`,
// `usage_components`, `usage_requests`) and returns from it: every column a recorded run writes,
// with its number or text type; what a failed write leaves behind (nothing); the spend readers
// the product licence's channel budget and the Overview read; and the whole dashboard answer for
// every harness and source scope. Pinned so the statements can move behind a store module
// without changing a figure.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
// The ledger module is plain JavaScript: its inferred parameter types are narrower than what it accepts.
const usage: Record<string, any> = await import("../src/gateway/usage.js");
const { recordUsage, insertComponent, componentRow, claudeTurnCostUSD, gatewaySpend, monthlyChannelSpend, readUsage, usageSummary, usageDashboard } = usage;

type Row = Record<string, unknown>;
type Loose = Record<string, any>;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const db = getDb();
const all = (sql: string, ...args: (string | number)[]) => (db.prepare(sql).all(...args) as Row[]).map((row) => ({ ...row }));
const ledger = () => all("SELECT * FROM usage ORDER BY id");
const components = () => all("SELECT * FROM usage_components ORDER BY id");
const requests = () => all("SELECT * FROM usage_requests ORDER BY component_id, request_index");
/** The storage class SQLite holds each named column of one row in: integer, real, text or null. */
const typesOf = (table: string, id: number, columns: string[]) =>
  ({ ...(db.prepare(`SELECT ${columns.map((column) => `typeof(${column}) AS ${column}`).join(", ")} FROM ${table} WHERE id = ?`).get(id) as Row) });
const idle = () => { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); };
beforeEach(() => { db.exec("DELETE FROM usage_requests; DELETE FROM usage_components; DELETE FROM usage; DELETE FROM external_usage;"); });

// ── What a recorded run writes ────────────────────────────────────────────────────────────────

test("a Codex run without component accounting stores one estimated row and returns its figures", async () => {
  const settled = await recordUsage({
    channelId: "C_CODEX", slug: "codex-room", authorId: "U_ONE", engine: "codex", model: "gpt-6-sol", taskKind: "scheduled",
    result: { sessionId: "thread-plain", durationMs: 4321, usage: { input_tokens: 1_000, cached_input_tokens: 400, output_tokens: 100 } },
  });
  // 600 fresh at $2, 400 cached at $0.20 and 100 out at $10 per million.
  assert.deepEqual(settled, { costUSD: 0.00228, costEstimated: true, tokensIn: 1_000, tokensOut: 100 });
  const rows = ledger();
  assert.equal(rows.length, 1);
  assert.match(String(rows[0].ts), ISO);
  assert.deepEqual({ ...rows[0], id: 0, ts: "" }, {
    id: 0, ts: "", channel_id: "C_CODEX", slug: "codex-room", author_id: "U_ONE", engine: "codex", model: "gpt-6-sol", task_kind: "scheduled",
    tokens_in: 1_000, tokens_out: 100, cost_usd: 0.00228, cost_estimated: 1, duration_ms: 4321, runtime_model: "gpt-6-sol",
    accounting_status: "unverified", repair_batch_id: "", session_id: "thread-plain", provider_cost_cumulative: null, provider_model_usage: "",
  });
  assert.deepEqual(typesOf("usage", Number(rows[0].id), ["ts", "tokens_in", "tokens_out", "cost_usd", "cost_estimated", "duration_ms", "provider_cost_cumulative", "provider_model_usage"]),
    { ts: "text", tokens_in: "integer", tokens_out: "integer", cost_usd: "real", cost_estimated: "integer", duration_ms: "integer", provider_cost_cumulative: "null", provider_model_usage: "text" });
  assert.deepEqual(components(), []);
});

test("a run recorded with nothing but an engine stores empty text, zero tokens and no price", async () => {
  assert.deepEqual(await recordUsage({ engine: "codex" }), { costUSD: null, costEstimated: false, tokensIn: 0, tokensOut: 0 });
  const [row] = ledger();
  assert.deepEqual({ ...row, id: 0, ts: "" }, {
    id: 0, ts: "", channel_id: "", slug: "", author_id: "", engine: "codex", model: "", task_kind: "interactive",
    tokens_in: 0, tokens_out: 0, cost_usd: null, cost_estimated: 0, duration_ms: null, runtime_model: "",
    accounting_status: "unverified", repair_batch_id: "", session_id: "", provider_cost_cumulative: null, provider_model_usage: "",
  });
  assert.deepEqual(typesOf("usage", Number(row.id), ["cost_usd", "duration_ms", "tokens_in"]), { cost_usd: "null", duration_ms: "null", tokens_in: "integer" });
});

test("a Codex run with component accounting stores the root, each subagent and every request", async () => {
  const settled = await recordUsage({
    channelId: "C_TREE", slug: "tree-room", authorId: "U_ONE", engine: "codex", model: "gpt-6-sol",
    result: {
      engine: "codex", model: "gpt-6-sol", sessionId: "thread-root", durationMs: 9_000,
      usage: { input_tokens: 50_000, cached_input_tokens: 10_000, output_tokens: 900 },
      usageAccounting: {
        root: {
          sourceId: "codex-turn:thread-root:turn-1", model: "gpt-6-sol", startedAt: "2026-11-01T10:00:00.000Z", endedAt: "2026-11-01T10:00:09.000Z",
          usage: { input_tokens: 300_000, cached_input_tokens: 100_000, output_tokens: 500, reasoning_output_tokens: 40 },
          requests: [
            { model: "gpt-6-sol", contextWindow: 400_000, usage: { input_tokens: 280_000, cached_input_tokens: 100_000, output_tokens: 300, reasoning_output_tokens: 40 } },
            { usage: { input_tokens: 20_000, output_tokens: 200 } },
          ],
        },
        children: [{
          sourceId: "codex-child:thread-child", sessionId: "thread-child", model: "gpt-6-astra", exactRequests: false, durationMs: 1_500,
          usage: { input_tokens: 4_000, cached_input_tokens: 1_000, cache_write_input_tokens: 500, output_tokens: 60 }, requests: [],
        }],
      },
    },
  });
  const [run] = ledger();
  const usageId = Number(run.id);
  assert.deepEqual({ ...run, id: 0, ts: "" }, {
    id: 0, ts: "", channel_id: "C_TREE", slug: "tree-room", author_id: "U_ONE", engine: "codex", model: "gpt-6-sol", task_kind: "interactive",
    tokens_in: 50_000, tokens_out: 900, cost_usd: 0.091, cost_estimated: 1, duration_ms: 9_000, runtime_model: "gpt-6-sol",
    accounting_status: "verified", repair_batch_id: "", session_id: "thread-root", provider_cost_cumulative: null, provider_model_usage: "",
  });
  const stored = components();
  const astra = stored[1].cost_usd as number;
  assert.equal(typeof astra, "number");
  assert.deepEqual(stored.map((row) => ({ ...row, id: 0 })), [
    { id: 0, usage_id: usageId, source_key: "codex-turn:thread-root:turn-1", source_kind: "root", provider_session_id: "thread-root", parent_provider_session_id: "",
      provider_turn_id: "codex-turn:thread-root:turn-1", started_ts: "2026-11-01T10:00:00.000Z", ended_ts: "2026-11-01T10:00:09.000Z", model: "gpt-6-sol",
      tokens_in: 300_000, tokens_cached: 100_000, tokens_cache_write: 0, tokens_out: 500, reasoning_tokens: 40,
      // The first request is past 272K input: its input is billed double, its output at one and a half.
      cost_usd: 0.8065, cost_estimated: 1, pricing_basis: "openai-standard-terra-2026-11-01", provenance: "codex-rollout-root-delta", confidence: "verified-requests", duration_ms: 9_000 },
    { id: 0, usage_id: usageId, source_key: "codex-child:thread-child", source_kind: "subagent", provider_session_id: "thread-child", parent_provider_session_id: "thread-root",
      provider_turn_id: "codex-child:thread-child", started_ts: "", ended_ts: "", model: "gpt-6-astra",
      tokens_in: 4_000, tokens_cached: 1_000, tokens_cache_write: 500, tokens_out: 60, reasoning_tokens: 0,
      cost_usd: astra, cost_estimated: 1, pricing_basis: "openai-standard-terra-2026-11-01", provenance: "codex-rollout-fork-delta", confidence: "verified-total", duration_ms: 1_500 },
  ]);
  assert.deepEqual(typesOf("usage_components", Number(stored[0].id), ["tokens_in", "reasoning_tokens", "cost_usd", "cost_estimated", "duration_ms", "started_ts"]),
    { tokens_in: "integer", reasoning_tokens: "integer", cost_usd: "real", cost_estimated: "integer", duration_ms: "integer", started_ts: "text" });
  assert.deepEqual(requests().map((row) => ({ ...row, id: 0 })), [
    { id: 0, component_id: stored[0].id, request_index: 0, model: "gpt-6-sol", tokens_in: 280_000, tokens_cached: 100_000, tokens_cache_write: 0, tokens_out: 300,
      reasoning_tokens: 40, context_window: 400_000, long_context: 1, cost_usd: 0.7645 },
    { id: 0, component_id: stored[0].id, request_index: 1, model: "gpt-6-sol", tokens_in: 20_000, tokens_cached: 0, tokens_cache_write: 0, tokens_out: 200,
      reasoning_tokens: 0, context_window: 0, long_context: 0, cost_usd: 0.042 },
  ]);
  // What the caller is told is the component rollup, not the row's own cumulative estimate.
  assert.deepEqual(settled, { costUSD: 0.8065 + astra, costEstimated: true, tokensIn: 304_000, tokensOut: 560 });
});

const OPUS = "claude-opus-5-5", SONNET = "claude-sonnet-5-5";
const terminal = (cost: number, opus: number[], sonnet: number[] | null, usage: Loose) => ({
  type: "result", subtype: "success", session_id: "sess-pin", usage, total_cost_usd: cost,
  modelUsage: {
    [OPUS]: { inputTokens: opus[0], outputTokens: opus[1], cacheReadInputTokens: opus[2], cacheCreationInputTokens: opus[3], costUSD: opus[4], contextWindow: 200_000 },
    ...(sonnet ? { [SONNET]: { inputTokens: sonnet[0], outputTokens: sonnet[1], cacheReadInputTokens: sonnet[2], cacheCreationInputTokens: sonnet[3], costUSD: sonnet[4], contextWindow: 200_000 } } : {}),
  },
});
const claudeResult = (raw: Loose, over: Loose = {}) => ({ engine: "claude", model: "opus", primaryModel: OPUS, sessionId: raw.session_id, usage: raw.usage, costUSD: raw.total_cost_usd, durationMs: 1_500, raw, ...over });

test("a Claude session stores each turn's own cost and tokens, its cumulative report verbatim and one component per model", async () => {
  const first = terminal(0.375, [4, 1_000, 30_000, 10_000, 0.125], [10, 2_000, 200_000, 60_000, 0.25],
    { input_tokens: 4, output_tokens: 1_000, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 10_000 });
  assert.equal(claudeTurnCostUSD(claudeResult(first)), 0.375, "no baseline yet: the cumulative is the turn");
  assert.deepEqual(await recordUsage({ channelId: "C_CLAUDE", slug: "claude-room", authorId: "U_ONE", engine: "claude", result: claudeResult(first) }),
    { costUSD: 0.375, costEstimated: false, tokensIn: 300_014, tokensOut: 3_000 });
  const second = terminal(0.5, [8, 1_200, 60_000, 15_000, 0.25], [10, 2_000, 200_000, 60_000, 0.25],
    { input_tokens: 4, output_tokens: 200, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 5_000 });
  assert.equal(claudeTurnCostUSD(claudeResult(second)), 0.125, "before it is recorded, the second turn is the difference");
  assert.deepEqual(await recordUsage({ channelId: "C_CLAUDE", slug: "claude-room", authorId: "U_ONE", engine: "claude", result: claudeResult(second, { durationMs: undefined }) }),
    { costUSD: 0.125, costEstimated: false, tokensIn: 35_004, tokensOut: 200 });
  assert.equal(claudeTurnCostUSD(claudeResult(second)), 0, "once recorded, the same report has nothing left to charge");

  const rows = ledger();
  const [one, two] = rows.map((row) => Number(row.id));
  assert.deepEqual(rows.map((row) => ({ ...row, id: 0, ts: "" })), [
    { id: 0, ts: "", channel_id: "C_CLAUDE", slug: "claude-room", author_id: "U_ONE", engine: "claude", model: OPUS, task_kind: "interactive",
      tokens_in: 300_014, tokens_out: 3_000, cost_usd: 0.375, cost_estimated: 0, duration_ms: 1_500, runtime_model: OPUS,
      accounting_status: "verified", repair_batch_id: "", session_id: "sess-pin", provider_cost_cumulative: 0.375,
      provider_model_usage: JSON.stringify({ [OPUS]: { input: 4, cacheRead: 30_000, cacheWrite: 10_000, output: 1_000, costUSD: 0.125 }, [SONNET]: { input: 10, cacheRead: 200_000, cacheWrite: 60_000, output: 2_000, costUSD: 0.25 } }) },
    { id: 0, ts: "", channel_id: "C_CLAUDE", slug: "claude-room", author_id: "U_ONE", engine: "claude", model: OPUS, task_kind: "interactive",
      tokens_in: 35_004, tokens_out: 200, cost_usd: 0.125, cost_estimated: 0, duration_ms: null, runtime_model: OPUS,
      accounting_status: "verified", repair_batch_id: "", session_id: "sess-pin", provider_cost_cumulative: 0.5,
      provider_model_usage: JSON.stringify({ [OPUS]: { input: 8, cacheRead: 60_000, cacheWrite: 15_000, output: 1_200, costUSD: 0.25 }, [SONNET]: { input: 10, cacheRead: 200_000, cacheWrite: 60_000, output: 2_000, costUSD: 0.25 } }) },
  ]);
  assert.deepEqual(typesOf("usage", one, ["cost_usd", "provider_cost_cumulative", "provider_model_usage"]), { cost_usd: "real", provider_cost_cumulative: "real", provider_model_usage: "text" });
  const stored = components();
  for (const row of stored.slice(0, 2)) { assert.match(String(row.started_ts), ISO); assert.match(String(row.ended_ts), ISO); }
  assert.match(String(stored[2].ended_ts), ISO);
  assert.deepEqual(stored.map((row) => ({ ...row, id: 0, started_ts: row.started_ts === "" ? "" : "<ts>", ended_ts: "<ts>" })), [
    { id: 0, usage_id: one, source_key: `claude-model:sess-pin:${one}:${OPUS}`, source_kind: "root", provider_session_id: "sess-pin", parent_provider_session_id: "",
      provider_turn_id: `claude-turn:sess-pin:${one}`, started_ts: "<ts>", ended_ts: "<ts>", model: OPUS, tokens_in: 40_004, tokens_cached: 30_000, tokens_cache_write: 10_000,
      tokens_out: 1_000, reasoning_tokens: 0, cost_usd: 0.125, cost_estimated: 0, pricing_basis: "claude-cli-reported", provenance: "claude-model-usage-delta", confidence: "verified-total", duration_ms: 1_500 },
    { id: 0, usage_id: one, source_key: `claude-model:sess-pin:${one}:${SONNET}`, source_kind: "auxiliary", provider_session_id: "sess-pin", parent_provider_session_id: "",
      provider_turn_id: `claude-turn:sess-pin:${one}`, started_ts: "<ts>", ended_ts: "<ts>", model: SONNET, tokens_in: 260_010, tokens_cached: 200_000, tokens_cache_write: 60_000,
      tokens_out: 2_000, reasoning_tokens: 0, cost_usd: 0.25, cost_estimated: 0, pricing_basis: "claude-cli-reported", provenance: "claude-model-usage-delta", confidence: "verified-total", duration_ms: null },
    // No duration on the second turn: its component has no start and no duration either.
    { id: 0, usage_id: two, source_key: `claude-model:sess-pin:${two}:${OPUS}`, source_kind: "root", provider_session_id: "sess-pin", parent_provider_session_id: "",
      provider_turn_id: `claude-turn:sess-pin:${two}`, started_ts: "", ended_ts: "<ts>", model: OPUS, tokens_in: 35_004, tokens_cached: 30_000, tokens_cache_write: 5_000,
      tokens_out: 200, reasoning_tokens: 0, cost_usd: 0.125, cost_estimated: 0, pricing_basis: "claude-cli-reported", provenance: "claude-model-usage-delta", confidence: "verified-total", duration_ms: null },
  ]);
  assert.deepEqual(requests(), []);
});

test("a Claude run without a cumulative report stores the cost it was handed as provider-reported", async () => {
  assert.deepEqual(await recordUsage({ channelId: "C_OLD", slug: "old-room", authorId: "U_ONE", engine: "claude", model: "sonnet",
    result: { costUSD: 0.0625, usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 5 } } }),
    { costUSD: 0.0625, costEstimated: false, tokensIn: 60, tokensOut: 5 });
  const [row] = ledger();
  assert.deepEqual({ ...row, id: 0, ts: "" }, {
    id: 0, ts: "", channel_id: "C_OLD", slug: "old-room", author_id: "U_ONE", engine: "claude", model: "sonnet", task_kind: "interactive",
    tokens_in: 60, tokens_out: 5, cost_usd: 0.0625, cost_estimated: 0, duration_ms: null, runtime_model: "sonnet",
    accounting_status: "provider-reported", repair_batch_id: "", session_id: "", provider_cost_cumulative: null, provider_model_usage: "",
  });
  assert.equal(claudeTurnCostUSD({ engine: "claude", costUSD: 0.0625 }), undefined);
  assert.equal(claudeTurnCostUSD({ engine: "codex", raw: { total_cost_usd: 1 } }), undefined);
  assert.equal(claudeTurnCostUSD(), undefined);
});

test("a write that fails returns null and leaves no row, no component and no open transaction", async () => {
  // The run row itself cannot be bound.
  assert.equal(await recordUsage({ channelId: { not: "text" }, engine: "codex", result: { usage: { input_tokens: 1, output_tokens: 1 } } }), null);
  assert.deepEqual(ledger(), []);
  idle();
  // The run row and the root component are written, then a subagent cannot be: all of it goes.
  assert.equal(await recordUsage({ channelId: "C_FAIL", engine: "codex", model: "gpt-6-sol", result: {
    usage: { input_tokens: 10, output_tokens: 1 },
    usageAccounting: {
      root: { sourceId: "codex-turn:fail-root:1", usage: { input_tokens: 10, output_tokens: 1 }, requests: [{ usage: { input_tokens: 10, output_tokens: 1 } }] },
      children: [{ sourceId: "codex-child:fail-child", usage: { input_tokens: 1, output_tokens: 1 }, durationMs: { not: "a number" } }],
    },
  } }), null);
  assert.deepEqual(ledger(), []);
  assert.deepEqual(components(), []);
  assert.deepEqual(requests(), []);
  idle();
  // The next run is recorded normally.
  assert.notEqual(await recordUsage({ channelId: "C_FAIL", engine: "codex", model: "gpt-6-sol", result: { usage: { input_tokens: 10, output_tokens: 1 } } }), null);
  assert.equal(ledger().length, 1);
});

test("insertComponent writes on the caller's connection, replaces a component by its source key and rewrites its requests", () => {
  const usageId = Number(db.prepare("INSERT INTO usage(ts, channel_id) VALUES('2026-11-01T00:00:00.000Z', 'C_REPAIR')").run().lastInsertRowid);
  const other = Number(db.prepare("INSERT INTO usage(ts, channel_id) VALUES('2026-11-01T00:00:01.000Z', 'C_REPAIR')").run().lastInsertRowid);
  const accounting = (requestList: Loose[]) => ({ sourceId: "codex-turn:repair:1", sessionId: "repair", model: "gpt-6-sol", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 2 }, requests: requestList });
  const request = { model: "gpt-6-sol", usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 2 } };
  assert.equal(insertComponent(db, usageId, componentRow(accounting([request, request, request]))), undefined);
  const first = components();
  assert.equal(first.length, 1);
  assert.equal(requests().length, 3);

  // Inside the caller's own transaction, moved to another run, with fewer requests.
  db.exec("BEGIN IMMEDIATE");
  insertComponent(db, other, componentRow(accounting([request]), { sourceKind: "subagent", parentSourceId: "parent" }));
  db.exec("COMMIT");
  const second = components();
  assert.deepEqual(second.map((row) => [row.id, row.usage_id, row.source_kind, row.parent_provider_session_id, row.provenance]),
    [[first[0].id, other, "subagent", "parent", "codex-rollout-fork-delta"]]);
  assert.deepEqual(requests().map((row) => [row.component_id, row.request_index, row.tokens_in, row.cost_usd]), [[first[0].id, 0, 100, 0.00013]]);

  // Rolled back with the caller's transaction.
  db.exec("BEGIN IMMEDIATE");
  insertComponent(db, usageId, componentRow({ ...accounting([request, request]), sourceId: "codex-turn:repair:2" }));
  assert.equal(components().length, 2);
  db.exec("ROLLBACK");
  assert.equal(components().length, 1);
  assert.equal(requests().length, 1);

  // No source key, nothing written; an unpriced component stores no dollar figure.
  insertComponent(db, usageId, componentRow({ usage: { input_tokens: 1 } }));
  assert.equal(components().length, 1);
  insertComponent(db, usageId, componentRow({ ...accounting([request]), sourceId: "codex-turn:repair:3" }, { priced: false }));
  const unpriced = components()[1];
  assert.deepEqual([unpriced.cost_usd, unpriced.cost_estimated, unpriced.pricing_basis], [null, 0, "unpriced"]);
});

// ── What the readers return ───────────────────────────────────────────────────────────────────

// Five runs and three outside buckets, all stamped `at`: a plain Claude run, a Codex run with a
// subagent on another model, an unpriced run with no model, a run under an added Claude licence
// whose components are only partly priced, and a scheduled run with no channel and no author.
function seedLedger(at: string) {
  const run = db.prepare("INSERT INTO usage(id, ts, channel_id, slug, author_id, engine, model, task_kind, tokens_in, tokens_out, cost_usd, cost_estimated, runtime_model, duration_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  run.run(1, at, "C_ONE", "room-one", "U_A", "claude", "claude-opus-5", "interactive", 1000, 100, 0.5, 0, "claude-opus-5", 1200);
  run.run(2, at, "C_ONE", "room-one", "U_B", "codex", "gpt-6-sol", "interactive", 5000, 500, 0.9, 1, "gpt-6-sol", null);
  run.run(3, at, "C_TWO", "room-two", "U_A", "codex", "", "background", 70, 7, null, 0, "", null);
  run.run(4, at, "C_TWO", "room-two", "U_B", "claude-lic-abc12345", "claude-haiku-4-5-20251001", "interactive", 10, 1, 0.01, 0, "claude-haiku-4-5-20251001", null);
  run.run(5, at, "", "", "", "claude", "claude-opus-5[1m]", "scheduled", 2000, 200, 0.25, 0, "", null);
  const component = db.prepare("INSERT INTO usage_components(usage_id, source_key, source_kind, model, tokens_in, tokens_out, cost_usd, cost_estimated) VALUES(?,?,?,?,?,?,?,?)");
  component.run(2, "codex-turn:r:1", "root", "gpt-6-sol", 300, 30, 0.2, 1);
  component.run(2, "codex-child:c:1", "subagent", "gpt-6-astra", 200, 20, 0.1, 1);
  component.run(4, "claude-model:s:4:haiku", "root", "claude-haiku-4-5-20251001", 6, 1, 0.004, 0);
  component.run(4, "claude-model:s:4:other", "auxiliary", "", 4, 0, null, 0);
  const outside = db.prepare("INSERT INTO external_usage(scope, scope_key, engine, session_id, bucket, model, origin, cwd, channel_id, slug, turns, requests, tokens_in, tokens_out, cost_usd, updated_ms) VALUES('host','',?,?,?,?,?,'',?,?,?,?,?,?,?,1)");
  const bucket = at.slice(0, 13);
  outside.run("claude", "s1", bucket, "claude-opus-5", "terminal", "C_ONE", "room-one", 2, 5, 400, 40, 0.2);
  outside.run("codex", "s2", bucket, "", "vscode", "", "", 1, 1, 50, 5, null);
  outside.run("claude", "s1", bucket, "claude-haiku-4-5", "", "C_THREE", "room-three", 0, 2, 20, 2, 0.02);
}

test("gatewaySpend totals the canonical cost of a window, optionally for some conversations", () => {
  seedLedger("2026-11-15T12:00:00.000Z");
  assert.deepEqual(gatewaySpend({ start: "2026-11-01", end: "2026-12-01" }), { costUsd: 1.05, runs: 5, unpricedRuns: 2 });
  assert.deepEqual(gatewaySpend({ start: "2026-11-15T12:00:00.000Z", end: "2026-11-15T12:00:00.001Z" }), { costUsd: 1.05, runs: 5, unpricedRuns: 2 });
  assert.deepEqual(gatewaySpend({ start: "2026-11-15T12:00:00.001Z", end: "2026-12-01" }), { costUsd: 0, runs: 0, unpricedRuns: 0 });
  assert.deepEqual(gatewaySpend({ start: "2026-11-01", end: "2026-11-15T12:00:00.000Z" }), { costUsd: 0, runs: 0, unpricedRuns: 0 });
  assert.deepEqual(gatewaySpend({ start: "2026-11-01", end: "2026-12-01", channelIds: ["C_ONE"] }), { costUsd: 0.8, runs: 2, unpricedRuns: 0 });
  assert.deepEqual(gatewaySpend({ start: "2026-11-01", end: "2026-12-01", channelIds: ["C_ONE", "C_TWO", "C_NONE"] }), { costUsd: 0.8, runs: 4, unpricedRuns: 2 });
  assert.deepEqual(gatewaySpend({ start: "2026-11-01", end: "2026-12-01", channelIds: [""] }), { costUsd: 0.25, runs: 1, unpricedRuns: 0 });
  assert.deepEqual(gatewaySpend({ start: "2026-11-01", end: "2026-12-01", channelIds: [] }), { costUsd: 0, runs: 0, unpricedRuns: 0 });
  // A window given as dates is compared as text, exactly as stored.
  assert.deepEqual(gatewaySpend({ start: new Date("2026-11-01"), end: new Date("2026-12-01") }), { costUsd: 0, runs: 0, unpricedRuns: 0 });
});

test("monthlyChannelSpend reports one conversation's UTC month the way the channel budget reads it", () => {
  seedLedger("2026-11-15T12:00:00.000Z");
  db.prepare("INSERT INTO usage(ts, channel_id, cost_usd) VALUES('2026-10-31T23:59:59.999Z', 'C_ONE', 7)").run();
  db.prepare("INSERT INTO usage(ts, channel_id, cost_usd) VALUES('2026-12-01T00:00:00.000Z', 'C_ONE', 9)").run();
  db.prepare("INSERT INTO usage(ts, channel_id, cost_usd) VALUES('2026-11-30T23:59:59.999Z', 'C_ONE', 0.0000004)").run();
  const november = Date.UTC(2026, 10, 20);
  assert.deepEqual(monthlyChannelSpend("C_ONE", november), { month: "2026-11", spentUSD: 0.8, unpricedRuns: 0 });
  assert.deepEqual(monthlyChannelSpend("C_TWO", november), { month: "2026-11", spentUSD: 0, unpricedRuns: 2 });
  assert.deepEqual(monthlyChannelSpend("C_NONE", november), { month: "2026-11", spentUSD: 0, unpricedRuns: 0 });
  assert.deepEqual(monthlyChannelSpend("C_ONE", Date.UTC(2026, 11, 1)), { month: "2026-12", spentUSD: 9, unpricedRuns: 0 });
  assert.deepEqual(monthlyChannelSpend("C_ONE", Date.UTC(2026, 9, 31, 23, 59)), { month: "2026-10", spentUSD: 7, unpricedRuns: 0 });
  assert.equal(typeof monthlyChannelSpend("C_ONE", november).spentUSD, "number");
  assert.equal(typeof monthlyChannelSpend("C_ONE", november).unpricedRuns, "number");
});

test("readUsage returns canonical records newest first under each filter; usageSummary rolls them up", async () => {
  seedLedger("2026-11-15T12:00:00.000Z");
  db.prepare("INSERT INTO usage(id, ts, channel_id, slug, author_id, engine, model, tokens_in, tokens_out, cost_usd, accounting_status) VALUES(6, '2026-10-02T08:00:00.000Z', 'C_ONE', 'room-one', 'U_A', 'claude', 'claude-opus-5', 9, 1, 0.75, 'verified')").run();
  const records = await readUsage({ historyStart: null });
  assert.deepEqual(records.map((record: Loose) => [record.ts, record.channelId, record.authorId]), [
    ["2026-11-15T12:00:00.000Z", "", ""], ["2026-11-15T12:00:00.000Z", "C_TWO", "U_B"], ["2026-11-15T12:00:00.000Z", "C_TWO", "U_A"],
    ["2026-11-15T12:00:00.000Z", "C_ONE", "U_B"], ["2026-11-15T12:00:00.000Z", "C_ONE", "U_A"], ["2026-10-02T08:00:00.000Z", "C_ONE", "U_A"],
  ]);
  assert.deepEqual(records[3], { ts: "2026-11-15T12:00:00.000Z", channelId: "C_ONE", slug: "room-one", authorId: "U_B", engine: "codex", model: "gpt-6-sol", taskKind: "interactive",
    tokensIn: 500, tokensOut: 50, costUSD: 0.30000000000000004, costEstimated: true, durationMs: null, runtimeModel: "gpt-6-sol", accountingStatus: "legacy-unverified" });
  assert.deepEqual(records[1], { ts: "2026-11-15T12:00:00.000Z", channelId: "C_TWO", slug: "room-two", authorId: "U_B", engine: "claude-lic-abc12345", model: "claude-haiku-4-5-20251001",
    taskKind: "interactive", tokensIn: 10, tokensOut: 1, costUSD: null, costEstimated: false, durationMs: null, runtimeModel: "claude-haiku-4-5-20251001", accountingStatus: "legacy-unverified" });
  assert.deepEqual(records[0], { ts: "2026-11-15T12:00:00.000Z", channelId: "", slug: "", authorId: "", engine: "claude", model: "claude-opus-5[1m]", taskKind: "scheduled",
    tokensIn: 2000, tokensOut: 200, costUSD: 0.25, costEstimated: false, durationMs: null, runtimeModel: "claude-opus-5[1m]", accountingStatus: "legacy-unverified" });
  assert.deepEqual(records[5], { ts: "2026-10-02T08:00:00.000Z", channelId: "C_ONE", slug: "room-one", authorId: "U_A", engine: "claude", model: "claude-opus-5", taskKind: "",
    tokensIn: 9, tokensOut: 1, costUSD: 0.75, costEstimated: false, durationMs: null, runtimeModel: "claude-opus-5", accountingStatus: "verified" });
  assert.equal(records[4].durationMs, 1200);

  const ids = async (filter: Loose) => (await readUsage({ historyStart: null, ...filter })).map((record: Loose) => `${record.channelId}/${record.authorId}/${record.ts.slice(0, 7)}`);
  assert.deepEqual(await ids({ month: "2026-10" }), ["C_ONE/U_A/2026-10"]);
  assert.deepEqual(await ids({ channelId: "C_TWO" }), ["C_TWO/U_B/2026-11", "C_TWO/U_A/2026-11"]);
  assert.deepEqual(await ids({ authorId: "U_A" }), ["C_TWO/U_A/2026-11", "C_ONE/U_A/2026-11", "C_ONE/U_A/2026-10"]);
  assert.deepEqual(await ids({ authorId: "U_A", channelId: "C_ONE", month: "2026-11" }), ["C_ONE/U_A/2026-11"]);
  assert.deepEqual(await ids({ limit: 2 }), ["//2026-11", "C_TWO/U_B/2026-11"]);
  assert.deepEqual(await ids({ limit: 0 }), []);
  assert.deepEqual(await ids({ limit: -1 }), []);
  assert.deepEqual(await ids({ limit: "many" }), []);
  assert.deepEqual(await ids({ historyStart: new Date("2026-11-01T00:00:00.000Z") }), ["//2026-11", "C_TWO/U_B/2026-11", "C_TWO/U_A/2026-11", "C_ONE/U_B/2026-11", "C_ONE/U_A/2026-11"]);
  assert.deepEqual(await ids({ historyStart: new Date("2026-11-15T12:00:00.001Z") }), []);
  // A value the statement cannot bind is swallowed into an empty list.
  assert.deepEqual(await readUsage({ historyStart: null, channelId: { not: "text" } }), []);

  assert.deepEqual(await usageSummary({ historyStart: null }), {
    totalRuns: 6, totalTokens: 3948, totalCostUSD: 1.8,
    byChannel: [
      { key: "C_ONE", runs: 3, tokensIn: 1509, tokensOut: 151, costUSD: 1.55, slug: "room-one" },
      { key: "?", runs: 1, tokensIn: 2000, tokensOut: 200, costUSD: 0.25, slug: "" },
      { key: "C_TWO", runs: 2, tokensIn: 80, tokensOut: 8, costUSD: 0, slug: "room-two" },
    ],
    byAuthor: [
      { key: "U_A", runs: 3, tokensIn: 1079, tokensOut: 108, costUSD: 1.25, slug: "room-two" },
      { key: "U_B", runs: 2, tokensIn: 510, tokensOut: 51, costUSD: 0.30000000000000004, slug: "room-two" },
      { key: "?", runs: 1, tokensIn: 2000, tokensOut: 200, costUSD: 0.25, slug: "" },
    ],
  });
  assert.deepEqual((await usageSummary({ month: "2026-10", historyStart: null })).totalCostUSD, 0.75);
});

// ── The dashboard ─────────────────────────────────────────────────────────────────────────────
// test/fixtures/usage-dashboard-characterization.json holds what usageDashboard answered for the
// seeded ledger, for every harness and source scope, before its statements were moved. The window
// bounds and the bucket key depend on the day the test runs, so they are named, not stored.
const snapshots = JSON.parse(readFileSync(new URL("./fixtures/usage-dashboard-characterization.json", import.meta.url), "utf8")) as Record<string, unknown>;
const KEY_LENGTH: Record<string, number> = { hour: 13, day: 10, month: 7 };

test("usageDashboard answers every harness and source scope exactly as recorded", async () => {
  const at = new Date().toISOString();
  seedLedger(at);
  await new Promise((resolve) => setTimeout(resolve, 5)); // the window ends at "now", exclusive
  const seen: string[] = [];
  for (const [name, expected] of Object.entries(snapshots)) {
    const [range, harness, source] = name.split("/");
    const answer = usageDashboard({ range, harness, source }) as Loose;
    const key = at.slice(0, KEY_LENGTH[answer.unit]);
    assert.match(answer.start, ISO);
    assert.match(answer.end, ISO);
    assert.ok(answer.start <= at && at < answer.end);
    assert.ok(answer.series.length >= 1 && answer.series.some((point: Loose) => point.key === key));
    const filled = answer.series.filter((point: Loose) => point.runs || point.tokens || point.cost || Object.keys(point.models).length);
    const normalized = { ...answer, start: "<start>", end: "<end>", series: filled.map((point: Loose) => ({ ...point, key: point.key === key ? "<bucket>" : point.key })) };
    assert.deepEqual(JSON.parse(JSON.stringify(normalized)), expected, name);
    seen.push(name);
  }
  assert.equal(seen.length, 11);
  assert.equal(usageDashboard({ range: "last7" }).series.length, 7);
  assert.equal(usageDashboard().series.length, 30);
  // Unknown scopes fall back to everything over the last thirty days.
  const fallback = usageDashboard({ range: "decade", harness: "qwen", source: "moon" }) as Loose;
  assert.deepEqual([fallback.range, fallback.harness, fallback.source, fallback.unit, fallback.totals.runs], ["last30", "all", "all", "day", 8]);
});

test("usageDashboard over an empty ledger is all zeroes in the same shape", () => {
  const answer = usageDashboard({ range: "last7" }) as Loose;
  assert.deepEqual(answer.totals, {
    runs: 0, tokens: 0, tokensIn: 0, tokensOut: 0, cost: 0, harnessCost: { claude: 0, codex: 0, agy: 0 },
    harnessTokens: { claude: 0, codex: 0, agy: 0 }, harnessPricedRuns: { claude: 0, codex: 0, agy: 0 },
    harnessCostBasis: { claude: "reported", codex: "estimated", agy: "none" }, claudeCost: 0, codexCost: 0, unpricedRuns: 0, assumedRuns: 0, users: 0, channels: 0,
    gatewayRuns: 0, gatewayCost: 0, externalRuns: 0, externalRequests: 0, externalSessions: 0, externalCost: 0, models: 0,
  });
  assert.deepEqual([answer.models, answer.byUser, answer.byChannel], [[], [], []]);
  assert.deepEqual(answer.origins, [{ origin: "gateway", runs: 0, tokens: 0, cost: 0 }]);
  assert.deepEqual(usageDashboard({ range: "last7", source: "external" }).origins, []);
  assert.ok(answer.series.every((point: Loose) => point.runs === 0 && point.tokens === 0 && point.cost === 0 && Object.keys(point.models).length === 0));
});
