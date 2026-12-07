// The usage ledger's harness buckets are built from the harness list (engines/license-state.js
// HARNESS_IDS), not from two hand-written names: every harness, and every license of one, has its
// own bucket; an engine that is no harness's (the voice ledger's `gemini-live`) is in none; the
// dashboard answers `harnessCost` keyed by every harness id and still carries `claudeCost` and
// `codexCost` for one release; and on a two-harness ledger the per-harness figures are exactly what
// the hand-written statements answered before (the old statements are kept below as the reference).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { HARNESS_IDS } = await import("../src/engines/license-state.js");
const store = await import("../src/gateway/usage-store.ts");
const { LEDGER_HARNESSES, harnessEngineSql, assumedModelBindings, ledgerTotals, externalTotals } = store;
// The ledger module is plain JavaScript: its inferred parameter types are narrower than what it accepts.
const usage: Record<string, any> = await import("../src/gateway/usage.js");
const { getAssumedModels } = await import("../src/config/settings.js");

type Row = Record<string, any>;
const db = getDb();
beforeEach(() => { db.exec("DELETE FROM usage_requests; DELETE FROM usage_components; DELETE FROM usage; DELETE FROM external_usage;"); });

// Inside usageDashboard's [start, now) window, and inside a fixed window for the store readers.
const AT = new Date(Date.now() - 1_000).toISOString();
const WINDOW = { start: "2000-01-01T00:00:00.000Z", end: "2100-01-01T00:00:00.000Z" };
const EXT_WINDOW = { bucketStart: "2000-01-01T00", bucketEnd: "2100-01-01T00" };

function addRun(id: number, engine: string, model: string, tokensIn: number, tokensOut: number, cost: number | null) {
  db.prepare(`INSERT INTO usage(id, ts, channel_id, slug, author_id, engine, model, task_kind, tokens_in, tokens_out, cost_usd, cost_estimated, runtime_model)
              VALUES(?, ?, 'C_ROOM', 'room', 'U_A', ?, ?, 'interactive', ?, ?, ?, 0, ?)`).run(id, AT, engine, model, tokensIn, tokensOut, cost, model);
}
function addOutside(engine: string, model: string, cost: number | null) {
  db.prepare(`INSERT INTO external_usage(scope, scope_key, engine, session_id, bucket, model, origin, turns, requests, tokens_in, tokens_out, cost_usd, updated_ms)
              VALUES('host', '', ?, ?, ?, ?, 'terminal', 1, 1, 10, 1, ?, 0)`).run(engine, `s-${engine}-${model}`, AT.slice(0, 13), model, cost);
}

// Every harness, a license of each of two harnesses, and the voice ledger's engine.
function seedEveryHarness() {
  addRun(1, "claude", "claude-opus-5", 1000, 100, 0.5);
  addRun(2, "claude-lic-abc12345", "claude-haiku-4-5", 10, 1, 0.25);
  addRun(3, "codex", "gpt-6-sol", 5000, 500, 0.75);
  addRun(4, "agy", "", 2000, 80, null);
  addRun(5, "agy-api-0123abcd", "gemini-3.1-pro-low", 300, 30, null);
  addRun(6, "gemini-live", "gemini-live-2.5", 40, 4, 0.125);
}

test("the buckets are the harness list, each a harness id or a license prefixed with it", () => {
  assert.deepEqual([...LEDGER_HARNESSES], [...HARNESS_IDS]);
  assert.deepEqual([...LEDGER_HARNESSES], ["claude", "codex", "agy"]);
  assert.equal(harnessEngineSql("agy"), "(engine = 'agy' OR engine LIKE 'agy-%')");
  assert.equal(harnessEngineSql("codex", "u.engine"), "(u.engine = 'codex' OR u.engine LIKE 'codex-%')");
  // A value that is not a plain word never reaches SQL text.
  assert.throws(() => harnessEngineSql("x' OR 1=1 --"), /cannot name a ledger bucket/);
  seedEveryHarness();
  const members = Object.fromEntries(LEDGER_HARNESSES.map((id) => [id,
    (db.prepare(`SELECT engine FROM usage WHERE ${harnessEngineSql(id)} ORDER BY id`).all() as Row[]).map((row) => row.engine)]));
  assert.deepEqual(members, {
    claude: ["claude", "claude-lic-abc12345"],
    codex: ["codex"],
    agy: ["agy", "agy-api-0123abcd"],
  });
  // The voice engine is in no harness's bucket.
  assert.ok(Object.values(members).every((engines) => !engines.includes("gemini-live")));
});

test("the totals carry the cost per harness, with gemini-live in the total only", () => {
  seedEveryHarness();
  const totals = ledgerTotals(WINDOW) as Row;
  assert.deepEqual(totals.harness_cost, { claude: 0.75, codex: 0.75, agy: 0 });
  assert.equal(totals.cost, 1.625);
  const inBuckets = Object.values(totals.harness_cost as Record<string, number>).reduce((sum, value) => sum + value, 0);
  assert.equal(totals.cost - inBuckets, 0.125, "only the voice row is outside every bucket");
  assert.equal(totals.unpriced_runs, 2, "both Antigravity runs report no cost");
  // The store row carries the map only (usage.js is its one reader); the old fields live on in the
  // dashboard answer for one release, checked below.
  assert.equal("claude_cost" in totals || "harness_cost_claude" in totals, false);

  const answer = usage.usageDashboard({ range: "today", source: "gateway" });
  assert.deepEqual(answer.totals.harnessCost, { claude: 0.75, codex: 0.75, agy: 0 });
  // The old fields, kept for one release.
  assert.equal(answer.totals.claudeCost, 0.75);
  assert.equal(answer.totals.codexCost, 0.75);
  assert.equal(answer.totals.cost, 1.625);
  assert.equal(answer.totals.unpricedRuns, 2);
});

test("a harness scope is the harness's bucket, so Antigravity's license runs are read under Antigravity", () => {
  // As production writes them: the Antigravity template never runs, every run is a license's.
  addRun(1, "claude", "claude-opus-5", 1000, 100, 0.5);
  addRun(2, "agy-api-0123abcd", "", 300, 30, null);
  addRun(3, "claude-lic-abc12345", "claude-haiku-4-5", 10, 1, 0.25);
  const agy = usage.usageDashboard({ range: "today", harness: "agy", source: "gateway" });
  assert.equal(agy.harness, "agy");
  // The same rule as the cost buckets (harnessEngineSql): the harness's own id and its licenses.
  assert.deepEqual([agy.totals.runs, agy.totals.tokens, agy.totals.cost, agy.totals.unpricedRuns], [1, 330, 0, 1]);
  assert.deepEqual([agy.totals.harnessTokens.agy, agy.totals.harnessPricedRuns.agy, agy.totals.harnessCostBasis.agy], [330, 0, "none"]);
  const claude = usage.usageDashboard({ range: "today", harness: "claude", source: "gateway" });
  assert.deepEqual([claude.totals.runs, claude.totals.tokens, claude.totals.cost], [2, 1111, 0.75], "a Claude license counts under Claude");
  const all = usage.usageDashboard({ range: "today", source: "gateway" });
  assert.deepEqual([all.totals.runs, all.totals.tokens, all.totals.unpricedRuns], [3, 1441, 1]);
  assert.deepEqual(all.totals.harnessCost, { claude: 0.75, codex: 0, agy: 0 });
  assert.deepEqual(all.totals.harnessTokens, { claude: 1111, codex: 0, agy: 330 });
  assert.deepEqual(all.totals.harnessPricedRuns, { claude: 2, codex: 0, agy: 0 });
  assert.deepEqual(all.totals.harnessCostBasis, { claude: "reported", codex: "estimated", agy: "none" });
  // The assumed-model fill-in names a harness's own engine id only, so a license run is not filled in.
  const assumed = String(getAssumedModels().agy || "");
  assert.ok(assumed, "the settings declare an assumed Antigravity model");
  assert.equal(all.models.some((model: Row) => model.model === usage.mergeModelKey(assumed)), false);
  // The voice engine is no harness: a scope naming it is everything.
  assert.equal(usage.usageDashboard({ range: "today", harness: "gemini-live" }).harness, "all");
});

test("the assumed-model bindings name one parameter per harness", () => {
  assert.deepEqual(assumedModelBindings({ claude: "claude-opus-5", codex: "", agy: "gemini-3.1-pro-low", other: "x" }),
    { assumed_claude: "claude-opus-5", assumed_codex: "", assumed_agy: "gemini-3.1-pro-low" });
  assert.deepEqual(assumedModelBindings({}), { assumed_claude: "", assumed_codex: "", assumed_agy: "" });
});

// ── Parity with the two-harness statements ────────────────────────────────────────────────────
// The statements as they read before the buckets were derived from the harness list.
const OLD_LEDGER_TOTALS = `WITH component_rollup AS (
  SELECT usage_id, COUNT(*) AS component_count,
         CASE WHEN COUNT(cost_usd) = COUNT(*) THEN SUM(cost_usd) ELSE NULL END AS cost_usd
    FROM usage_components GROUP BY usage_id
), canonical_usage AS (
  SELECT u.*, CASE WHEN c.component_count > 0 THEN c.cost_usd ELSE u.cost_usd END AS canonical_cost_usd
    FROM usage u LEFT JOIN component_rollup c ON c.usage_id = u.id
)
SELECT COALESCE(SUM(canonical_cost_usd), 0) AS cost,
       COALESCE(SUM(CASE WHEN (engine = 'claude' OR engine LIKE 'claude-%') THEN canonical_cost_usd ELSE 0 END), 0) AS claude_cost,
       COALESCE(SUM(CASE WHEN (engine = 'codex' OR engine LIKE 'codex-%') THEN canonical_cost_usd ELSE 0 END), 0) AS codex_cost
  FROM canonical_usage WHERE ts >= @start AND ts < @end`;
const OLD_EXTERNAL_TOTALS = `SELECT COALESCE(SUM(cost_usd), 0) AS cost,
       COALESCE(SUM(CASE WHEN engine = 'claude' THEN cost_usd ELSE 0 END), 0) AS claude_cost,
       COALESCE(SUM(CASE WHEN engine = 'codex' THEN cost_usd ELSE 0 END), 0) AS codex_cost
  FROM external_usage WHERE bucket >= @bucketStart AND bucket < @bucketEnd`;

test("on a two-harness ledger the per-harness figures equal the old statements' exactly", () => {
  addRun(1, "claude", "claude-opus-5", 1000, 100, 0.5);
  addRun(2, "codex", "gpt-6-sol", 5000, 500, 0.9);
  addRun(3, "codex", "", 70, 7, null);
  addRun(4, "claude-lic-abc12345", "claude-haiku-4-5-20251001", 10, 1, 0.01);
  addRun(5, "codex-lic-0badf00d", "gpt-6-sol", 20, 2, 0.30000000000000004);
  // A run read through its components, one of them unpriced: no dollar figure at all.
  const component = db.prepare("INSERT INTO usage_components(usage_id, source_key, source_kind, model, tokens_in, tokens_out, cost_usd, cost_estimated) VALUES(?,?,?,?,?,?,?,?)");
  component.run(2, "codex-turn:r:1", "root", "gpt-6-sol", 300, 30, 0.2, 1);
  component.run(2, "codex-child:r:2", "subagent", "gpt-6-astra", 100, 10, 0.05, 1);
  component.run(4, "claude-model:r:4", "root", "claude-haiku-4-5", 10, 1, null, 0);
  addOutside("claude", "claude-opus-5", 0.125);
  addOutside("codex", "", 0.0625);
  addOutside("codex", "gpt-6-sol", null);

  const before = db.prepare(OLD_LEDGER_TOTALS).get(WINDOW) as Row;
  const after = ledgerTotals(WINDOW) as Row;
  assert.deepEqual({ cost: after.cost, claude_cost: after.harness_cost.claude, codex_cost: after.harness_cost.codex }, { ...before });
  assert.equal(after.harness_cost.agy, 0);
  const extBefore = db.prepare(OLD_EXTERNAL_TOTALS).get(EXT_WINDOW) as Row;
  const extAfter = externalTotals(EXT_WINDOW) as Row;
  assert.deepEqual({ cost: extAfter.cost, claude_cost: extAfter.harness_cost.claude, codex_cost: extAfter.harness_cost.codex }, { ...extBefore });

  // The dashboard's old fields are the old sums, rounded as before.
  const round4 = (n: number) => Number(n.toFixed(4));
  const answer = usage.usageDashboard({ range: "today" });
  assert.equal(answer.totals.claudeCost, round4(before.claude_cost + extBefore.claude_cost));
  assert.equal(answer.totals.codexCost, round4(before.codex_cost + extBefore.codex_cost));
  assert.deepEqual(answer.totals.harnessCost, { claude: answer.totals.claudeCost, codex: answer.totals.codexCost, agy: 0 });
});
