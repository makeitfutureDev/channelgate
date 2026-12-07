// Row access to the usage ledger: `usage` (one row per run the gateway launched), its
// `usage_components` (one row per model or subagent that answered inside a run) and their
// `usage_requests`, plus the read side of `external_usage` (work done outside the gateway, written
// by ./external-usage-store.ts) for the dashboard, which totals both.
//
// Storage only. What a run cost, which figures a row carries, how a window, a harness or a source
// is chosen and how rows become the records and charts callers see all stay with
// src/gateway/usage.js. The statements that record a run take the connection they run on, because
// they belong to a transaction their caller owns (recording a run here, a ledger repair in
// src/gateway/usage-repair.js); the readers open the shared connection themselves.
//
// A run with component rows is read through them: its canonical tokens and cost are the sum of its
// components, and it has no dollar figure at all unless every component is priced.
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../db/index.js";
import { HARNESS_IDS } from "../engines/license-state.js";

type RowId = number | bigint;

// Every harness id is written into SQL text below (a bucket, a column alias, a parameter name), so
// one that is not a plain lower-case word is refused at load instead of being interpolated.
const SQL_WORD = /^[a-z][a-z0-9]*$/;
const sqlWord = (harness: string): string => {
  if (!SQL_WORD.test(harness)) throw new Error(`usage-store: harness id "${harness}" cannot name a ledger bucket`);
  return harness;
};
/** The harnesses the ledger splits by (engines/license-state.js HARNESS_IDS, in that order). */
export const LEDGER_HARNESSES: readonly string[] = Object.freeze((HARNESS_IDS as readonly string[]).map(sqlWord));

/**
 * One harness's bucket as SQL over an `engine` column. Every license id is its harness's own id or
 * carries it as a prefix (engines/license-state.js), so a license's rows land in its harness's
 * bucket instead of in the total only. An engine that is no harness's (the voice ledger's
 * `gemini-live`) is in no bucket.
 */
export function harnessEngineSql(harness: string, column = "engine"): string {
  const id = sqlWord(harness);
  return `(${column} = '${id}' OR ${column} LIKE '${id}-%')`;
}

// The harness buckets of a cost split, as SQL over the ledger's `engine` column.
const HARNESS_SQL: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(LEDGER_HARNESSES.map((id) => [id, harnessEngineSql(id)])));

// The per-harness columns of a totals statement — its cost (`harness_cost_<id>`), its tokens
// (`harness_tokens_<id>`) and its priced rows (`harness_priced_<id>`) — read back into three maps.
type HarnessFigures = { harness_cost: Record<string, number>; harness_tokens: Record<string, number>; harness_priced: Record<string, number> };
const HARNESS_FIGURES = ["harness_cost", "harness_tokens", "harness_priced"] as const;
const harnessColumn = (figure: string, id: string) => `${figure}_${id}`;
function harnessCostColumns(bucket: (id: string) => string, cost: string, tokens: string): string {
  return LEDGER_HARNESSES.flatMap((id) => [
    `COALESCE(SUM(CASE WHEN ${bucket(id)} THEN ${cost} ELSE 0 END), 0) AS ${harnessColumn("harness_cost", id)}`,
    `COALESCE(SUM(CASE WHEN ${bucket(id)} THEN ${tokens} ELSE 0 END), 0) AS ${harnessColumn("harness_tokens", id)}`,
    `COALESCE(SUM(CASE WHEN ${bucket(id)} AND ${cost} IS NOT NULL THEN 1 ELSE 0 END), 0) AS ${harnessColumn("harness_priced", id)}`,
  ]).join(",\n              ");
}
function withHarnessCost<T extends Record<string, unknown>>(row: T | undefined): (T & HarnessFigures) | undefined {
  if (!row) return undefined;
  const out: Record<string, unknown> = { ...row };
  const figures = { harness_cost: {}, harness_tokens: {}, harness_priced: {} } as HarnessFigures;
  for (const figure of HARNESS_FIGURES) {
    for (const id of LEDGER_HARNESSES) {
      figures[figure][id] = Number(out[harnessColumn(figure, id)]) || 0;
      delete out[harnessColumn(figure, id)];
    }
  }
  return { ...(out as T), ...figures };
}

// The model a run or an outside bucket that recorded none is charted under, per harness: one named
// parameter each (`@assumed_<id>`), matched on the harness's own engine id only, as it always was.
const assumedParam = (id: string) => `assumed_${id}`;
const assumedModelCase = (column: string) =>
  `CASE ${column} ${LEDGER_HARNESSES.map((id) => `WHEN '${id}' THEN @${assumedParam(id)}`).join(" ")} END`;
/** The assumed-model bindings the model statements name, one per harness, from `getAssumedModels()`. */
export type AssumedModelBindings = Record<`assumed_${string}`, string>;
export function assumedModelBindings(assumed: Record<string, unknown>): AssumedModelBindings {
  return Object.fromEntries(LEDGER_HARNESSES.map((id) => [assumedParam(id), typeof assumed?.[id] === "string" ? assumed[id] : ""])) as AssumedModelBindings;
}

const CANONICAL_CTE = `WITH component_rollup AS (
  SELECT usage_id, COUNT(*) AS component_count,
         SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
         CASE WHEN COUNT(cost_usd) = COUNT(*) THEN SUM(cost_usd) ELSE NULL END AS cost_usd,
         MAX(cost_estimated) AS cost_estimated
    FROM usage_components GROUP BY usage_id
), canonical_usage AS (
  SELECT u.*,
         COALESCE(c.component_count, 0) AS component_count,
         CASE WHEN c.component_count > 0 THEN c.tokens_in ELSE u.tokens_in END AS canonical_tokens_in,
         CASE WHEN c.component_count > 0 THEN c.tokens_out ELSE u.tokens_out END AS canonical_tokens_out,
         CASE WHEN c.component_count > 0 THEN c.cost_usd ELSE u.cost_usd END AS canonical_cost_usd,
         CASE WHEN c.component_count > 0 THEN c.cost_estimated ELSE u.cost_estimated END AS canonical_cost_estimated
    FROM usage u LEFT JOIN component_rollup c ON c.usage_id = u.id
)`;

// Per-MODEL attribution over the same ledger. A run is one row with one `model`, but a Codex run
// with component accounting can have spent on SEVERAL models (a gpt-5.6-sol turn whose subagent ran
// gpt-6-astra, or an auto-review pass), and the canonical rollup above deliberately collapses that
// back to one figure per run. Splitting a chart by model therefore cannot reuse it: this CTE
// explodes a run into one row per model that actually answered — its components when it has them,
// otherwise the run itself — so `SUM(cost)` over the whole window still equals the canonical total
// while `GROUP BY model` is now truthful.
//
// `run_share` is 1 only on the row that owns the run, so COUNT-style "runs per model" stays a count
// of runs rather than of components. `is_root` marks the model a run is headlined by, which is what
// the per-run model tables key on.
// The same fallback for the external side, where a scanned bucket can in principle carry no model
// (a Codex rollout whose `turn_context` never named one). Kept as one expression so the ledger and
// the scan cannot drift on what "unknown" resolves to.
const EXTERNAL_MODEL_EXPR = `COALESCE(NULLIF(model, ''), ${assumedModelCase("engine")}, '')`;

// `@assumed_<harness>` fill in the model for a run that recorded none. The gateway
// only began resolving the runtime model partway through its life, so older rows carry no model at
// all — on the development deployment 387 runs, $990 and 443M tokens, which would otherwise be one
// undifferentiated "model unknown" band. They are ATTRIBUTION values (see getAssumedModels): they
// decide which band an already-recorded figure sits in and never price anything, and `assumed`
// travels with each row so a caller can say how much of a band was filled in rather than measured.
const MODEL_ATTRIBUTION_CTE = `WITH component_priced AS (
  SELECT usage_id, COUNT(cost_usd) AS priced, COUNT(*) AS total, MIN(id) AS first_id
    FROM usage_components GROUP BY usage_id
), model_usage AS (
  SELECT u.id, u.ts, u.channel_id, u.slug, u.author_id, u.engine, u.task_kind,
         COALESCE(
           NULLIF(c.model, ''), NULLIF(u.runtime_model, ''), NULLIF(u.model, ''),
           ${assumedModelCase("u.engine")},
           ''
         ) AS model,
         CASE WHEN COALESCE(NULLIF(c.model, ''), NULLIF(u.runtime_model, ''), NULLIF(u.model, ''), '') = '' THEN 1 ELSE 0 END AS assumed,
         c.tokens_in AS tokens_in, c.tokens_out AS tokens_out,
         -- Mirror CANONICAL_CTE exactly: a run whose components are not ALL priced contributes no
         -- dollar figure at all. Summing only the priced ones here instead would make the per-model
         -- chart add up to more than the headline total it sits next to.
         CASE WHEN p.priced = p.total THEN c.cost_usd ELSE NULL END AS cost_usd,
         c.cost_estimated AS cost_estimated,
         CASE WHEN c.source_kind = 'root' THEN 1 ELSE 0 END AS is_root,
         CASE WHEN c.id = p.first_id THEN 1 ELSE 0 END AS run_share
    FROM usage u
    JOIN usage_components c ON c.usage_id = u.id
    JOIN component_priced p ON p.usage_id = u.id
  UNION ALL
  SELECT u.id, u.ts, u.channel_id, u.slug, u.author_id, u.engine, u.task_kind,
         COALESCE(
           NULLIF(u.runtime_model, ''), NULLIF(u.model, ''),
           ${assumedModelCase("u.engine")},
           ''
         ) AS model,
         CASE WHEN COALESCE(NULLIF(u.runtime_model, ''), NULLIF(u.model, ''), '') = '' THEN 1 ELSE 0 END AS assumed,
         u.tokens_in, u.tokens_out, u.cost_usd, u.cost_estimated, 1 AS is_root, 1 AS run_share
    FROM usage u
   WHERE NOT EXISTS (SELECT 1 FROM usage_components c WHERE c.usage_id = u.id)
)`;

// ── Recording a run ───────────────────────────────────────────────────────────────────────────

export type UsageRunInsert = {
  ts: string; channel_id: string; slug: string; author_id: string; engine: string; model: string; task_kind: string;
  tokens_in: number; tokens_out: number; cost_usd: number | null; cost_estimated: number; duration_ms: number | null;
  runtime_model: string; accounting_status: string; session_id: string;
  provider_cost_cumulative: number | null; provider_model_usage: string;
};
export type UsageComponentWrite = {
  sourceKey: string; sourceKind: string; providerSessionId: string; parentProviderSessionId: string; providerTurnId: string;
  startedTs: string; endedTs: string; model: string;
  tokensIn: number; tokensCached: number; tokensCacheWrite: number; tokensOut: number; reasoningTokens: number;
  costUSD: number | null; costEstimated: number; pricingBasis: string; provenance: string; confidence: string; durationMs: number | null;
};
export type UsageRequestInsert = {
  componentId: number; requestIndex: number; model: string;
  tokensIn: number; tokensCached: number; tokensCacheWrite: number; tokensOut: number; reasoningTokens: number;
  contextWindow: number; longContext: number; costUSD: number | null;
};
export type SettledUsageRow = { cost_usd: number | null; cost_estimated: number | null; tokens_in: number | null; tokens_out: number | null };

/**
 * Records one run as one immediate transaction on `db` and returns what `record` returned:
 * committed when it returns, rolled back and its error rethrown when it throws (a transaction
 * that is already gone is ignored). The baseline a run is differenced against is read inside it,
 * under the write lock.
 */
export function inUsageRecording<T>(db: DatabaseSync, record: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  let result: T;
  try {
    result = record();
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction already gone */ }
    throw error;
  }
  return result;
}

/** Stores a run and returns its row id. */
export function insertUsageRun(db: DatabaseSync, run: UsageRunInsert): RowId {
  return db.prepare(
    `INSERT INTO usage(ts, channel_id, slug, author_id, engine, model, task_kind, tokens_in, tokens_out,
           cost_usd, cost_estimated, duration_ms, runtime_model, accounting_status, session_id,
           provider_cost_cumulative, provider_model_usage)
         VALUES(@ts, @channel_id, @slug, @author_id, @engine, @model, @task_kind, @tokens_in, @tokens_out,
           @cost_usd, @cost_estimated, @duration_ms, @runtime_model, @accounting_status, @session_id,
           @provider_cost_cumulative, @provider_model_usage)`
  ).run(run).lastInsertRowid;
}

/** Stores a component of a run, or rewrites the component already stored under its source key (moving it to this run). */
export function upsertUsageComponent(db: DatabaseSync, usageId: number, component: UsageComponentWrite): void {
  db.prepare(
    `INSERT INTO usage_components(
       usage_id, source_key, source_kind, provider_session_id, parent_provider_session_id,
       provider_turn_id, started_ts, ended_ts, model, tokens_in, tokens_cached,
       tokens_cache_write, tokens_out, reasoning_tokens, cost_usd, cost_estimated,
       pricing_basis, provenance, confidence, duration_ms
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_key) DO UPDATE SET
       usage_id=excluded.usage_id, source_kind=excluded.source_kind,
       provider_session_id=excluded.provider_session_id,
       parent_provider_session_id=excluded.parent_provider_session_id,
       provider_turn_id=excluded.provider_turn_id, started_ts=excluded.started_ts,
       ended_ts=excluded.ended_ts, model=excluded.model, tokens_in=excluded.tokens_in,
       tokens_cached=excluded.tokens_cached, tokens_cache_write=excluded.tokens_cache_write,
       tokens_out=excluded.tokens_out, reasoning_tokens=excluded.reasoning_tokens,
       cost_usd=excluded.cost_usd, cost_estimated=excluded.cost_estimated,
       pricing_basis=excluded.pricing_basis, provenance=excluded.provenance,
       confidence=excluded.confidence, duration_ms=excluded.duration_ms`
  ).run(
    usageId, component.sourceKey, component.sourceKind, component.providerSessionId,
    component.parentProviderSessionId, component.providerTurnId, component.startedTs,
    component.endedTs, component.model, component.tokensIn,
    component.tokensCached, component.tokensCacheWrite,
    component.tokensOut, component.reasoningTokens,
    component.costUSD, component.costEstimated, component.pricingBasis,
    component.provenance, component.confidence, component.durationMs,
  );
}

/** The id of the component stored under a source key. */
export function usageComponentIdBySourceKey(db: DatabaseSync, sourceKey: string): { id: number } | undefined {
  return db.prepare("SELECT id FROM usage_components WHERE source_key = ?").get(sourceKey) as { id: number } | undefined;
}

/** Drops every request recorded for a component. */
export function deleteUsageRequestsOfComponent(db: DatabaseSync, componentId: number): void {
  db.prepare("DELETE FROM usage_requests WHERE component_id = ?").run(componentId);
}

/** The statement that stores one request of a component, prepared here on `db`, once for all of a component's requests. */
export function usageRequestInserter(db: DatabaseSync): (request: UsageRequestInsert) => void {
  const insertRequest = db.prepare(
    `INSERT INTO usage_requests(component_id, request_index, model, tokens_in, tokens_cached,
       tokens_cache_write, tokens_out, reasoning_tokens, context_window, long_context, cost_usd)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  return (request) => {
    insertRequest.run(
      request.componentId, request.requestIndex, request.model, request.tokensIn,
      request.tokensCached, request.tokensCacheWrite,
      request.tokensOut, request.reasoningTokens,
      request.contextWindow,
      request.longContext,
      request.costUSD,
    );
  };
}

/** What the ledger settled on for one run, read the canonical way. */
export function settledUsageFigures(db: DatabaseSync, usageId: number): SettledUsageRow | undefined {
  return db.prepare(
    `${CANONICAL_CTE} SELECT canonical_cost_usd AS cost_usd, canonical_cost_estimated AS cost_estimated,
             canonical_tokens_in AS tokens_in, canonical_tokens_out AS tokens_out
             FROM canonical_usage WHERE id = @id`
  ).get({ id: usageId }) as SettledUsageRow | undefined;
}

// ── Spend ─────────────────────────────────────────────────────────────────────────────────────

export type LedgerSpendRow = { runs: number; cost: number; unpriced: number };
export type ChannelSpendRow = { spent: number; unpriced: number };

/**
 * Runs, canonical cost and unpriced runs with `start <= ts < end`, compared as text. Every
 * conversation when `channelIdsJson` is null, otherwise only the ids in that JSON array.
 */
export function ledgerSpend(start: string, end: string, channelIdsJson: string | null): LedgerSpendRow {
  const scoped = channelIdsJson !== null;
  return getDb().prepare(`${CANONICAL_CTE}
    SELECT COUNT(*) AS runs, COALESCE(SUM(canonical_cost_usd), 0) AS cost,
           COALESCE(SUM(CASE WHEN canonical_cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpriced
      FROM canonical_usage WHERE ts >= ? AND ts < ?${scoped ? " AND channel_id IN (SELECT value FROM json_each(?))" : ""}`)
    .get(...[start, end, ...(scoped ? [channelIdsJson] : [])]) as LedgerSpendRow;
}

/** One conversation's canonical cost and unpriced runs with `start <= ts < end`. */
export function channelSpend(channelId: string, start: string, end: string): ChannelSpendRow {
  return getDb().prepare(`${CANONICAL_CTE}
    SELECT COALESCE(SUM(canonical_cost_usd), 0) AS spent,
           COALESCE(SUM(CASE WHEN canonical_cost_usd IS NULL THEN 1 ELSE 0 END), 0) AS unpriced
      FROM canonical_usage WHERE channel_id = ? AND ts >= ? AND ts < ?`).get(channelId, start, end) as ChannelSpendRow;
}

// ── Records ───────────────────────────────────────────────────────────────────────────────────

export type CanonicalUsageRow = {
  id: number; ts: string; channel_id: string; slug: string; author_id: string; engine: string; model: string; task_kind: string;
  tokens_in: number; tokens_out: number; cost_usd: number | null; cost_estimated: number; duration_ms: number | null;
  runtime_model: string; accounting_status: string; component_count: number;
  canonical_tokens_in: number; canonical_tokens_out: number; canonical_cost_usd: number | null; canonical_cost_estimated: number;
  [column: string]: unknown;
};
/** The filters of a record listing. A filter applies when its key is present; `limit` always does. */
export type UsageRecordFilter = { historyStart?: string; month?: string; channelId?: string; authorId?: string; limit: number };

/** Up to `limit` runs with their canonical figures, newest first, under the filters given. */
export function canonicalUsageRows(filter: UsageRecordFilter): CanonicalUsageRow[] {
  const where: string[] = [];
  if ("historyStart" in filter) where.push("ts >= @historyStart");
  if ("month" in filter) where.push("substr(ts, 1, 7) = @month");
  if ("channelId" in filter) where.push("channel_id = @channelId");
  if ("authorId" in filter) where.push("author_id = @authorId");
  const sql =
    `${CANONICAL_CTE} SELECT * FROM canonical_usage` +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY ts DESC, id DESC LIMIT @limit";
  return getDb().prepare(sql).all(filter) as CanonicalUsageRow[];
}

// ── The dashboard ─────────────────────────────────────────────────────────────────────────────
// Each statement reads one window. A ledger window is `start <= ts < end` on the run's timestamp;
// an outside window is `bucketStart <= bucket < bucketEnd` on the scan's UTC-hour key. Both narrow
// to one engine id when `harness` is present. node:sqlite rejects a named parameter a statement
// does not use, so a window carries exactly the bindings its statement names: the model statements
// alone take the assumed models, one per harness (assumedModelBindings: the model a run or bucket
// that recorded none is charted under).

export type LedgerWindow = { start: string; end: string; harness?: string };
export type LedgerModelWindow = LedgerWindow & AssumedModelBindings;
export type ExternalWindow = { bucketStart: string; bucketEnd: string; harness?: string };
export type ExternalModelWindow = ExternalWindow & AssumedModelBindings;
/** How much of a timestamp or hour key names a bucket: an hour, a day or a month. */
export type BucketKeyLength = 13 | 10 | 7;

/**
 * `harness_cost`: the cost in each harness's bucket, keyed by every harness id (LEDGER_HARNESSES);
 * `harness_tokens` its tokens and `harness_priced` how many of its rows carry a cost.
 * These rows are read by usage.js only, so the retired `claude_cost`/`codex_cost` columns are gone
 * here; the dashboard answer keeps `claudeCost`/`codexCost` for 0.7.3, built from this map.
 */
export type LedgerTotalsRow = {
  runs: number; tokens: number; tokens_in: number; tokens_out: number; cost: number; harness_cost: Record<string, number>;
  harness_tokens: Record<string, number>; harness_priced: Record<string, number>;
  unpriced_runs: number | null; users: number; channels: number;
};
export type ExternalTotalsRow = {
  runs: number; requests: number; tokens: number; tokens_in: number; tokens_out: number; cost: number; harness_cost: Record<string, number>;
  harness_tokens: Record<string, number>; harness_priced: Record<string, number>;
  unpriced_rows: number | null; sessions: number;
};
type Sums = { runs: number; tokens: number; cost: number };
export type BucketRow = Sums & { bucket: string };
export type ModelBucketRow = BucketRow & { model: string };
export type ModelTotalRow = Sums & { model: string; engine: string; assumed: number; unpriced: number | null };
export type ModelSplitRow = Sums & { model: string };
export type OriginModelSplitRow = Sums & { origin: string; model: string };
export type UserTotalRow = Sums & { userId: string };
export type UserModelSplitRow = Sums & { userId: string; model: string };
export type ChannelTotalRow = Sums & { channelId: string; slug: string };
export type ChannelModelSplitRow = Sums & { channelId: string; model: string };

// A harness scope is the harness's bucket, the same rule as its cost column (harnessEngineSql): its
// own id and every license id it carries as a prefix, so a license's runs count under its harness.
const HARNESS_SCOPE_SQL = " AND (engine = @harness OR engine LIKE @harness || '-%')";
const ledgerWindowSql = (window: LedgerWindow) => "ts >= @start AND ts < @end" + ("harness" in window ? HARNESS_SCOPE_SQL : "");
const externalWindowSql = (window: ExternalWindow) => "bucket >= @bucketStart AND bucket < @bucketEnd" + ("harness" in window ? HARNESS_SCOPE_SQL : "");

/** The window's run count, tokens, canonical cost (in all and per harness), unpriced runs, people and conversations. */
export function ledgerTotals(window: LedgerWindow): LedgerTotalsRow | undefined {
  return withHarnessCost(getDb().prepare(
    `${CANONICAL_CTE}
       SELECT COUNT(*) AS runs,
              COALESCE(SUM(canonical_tokens_in + canonical_tokens_out), 0) AS tokens,
              COALESCE(SUM(canonical_tokens_in), 0) AS tokens_in,
              COALESCE(SUM(canonical_tokens_out), 0) AS tokens_out,
              COALESCE(SUM(canonical_cost_usd), 0) AS cost,
              ${harnessCostColumns((id) => HARNESS_SQL[id], "canonical_cost_usd", "(canonical_tokens_in + canonical_tokens_out)")},
              SUM(CASE WHEN canonical_cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced_runs,
              COUNT(DISTINCT author_id) AS users,
              COUNT(DISTINCT channel_id) AS channels
         FROM canonical_usage WHERE ${ledgerWindowSql(window)}`
  ).get(window) as Record<string, unknown> | undefined) as LedgerTotalsRow | undefined;
}

/**
 * The window's outside turns, requests, tokens, cost (in all and per harness), unpriced rows and
 * sessions. A scanned row's engine is always a harness's own id (external-usage.js); the buckets are
 * the ledger's all the same.
 */
export function externalTotals(window: ExternalWindow): ExternalTotalsRow | undefined {
  return withHarnessCost(getDb().prepare(
    `SELECT COALESCE(SUM(turns), 0) AS runs,
                COALESCE(SUM(requests), 0) AS requests,
                COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
                COALESCE(SUM(tokens_in), 0) AS tokens_in,
                COALESCE(SUM(tokens_out), 0) AS tokens_out,
                COALESCE(SUM(cost_usd), 0) AS cost,
                ${harnessCostColumns((id) => HARNESS_SQL[id], "cost_usd", "(tokens_in + tokens_out)")},
                SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced_rows,
                COUNT(DISTINCT session_id) AS sessions
           FROM external_usage WHERE ${externalWindowSql(window)}`
  ).get(window) as Record<string, unknown> | undefined) as ExternalTotalsRow | undefined;
}

/** Runs, tokens and canonical cost per time bucket. */
export function ledgerBucketSums(window: LedgerWindow, keyLength: BucketKeyLength): BucketRow[] {
  return getDb().prepare(
    `${CANONICAL_CTE}
       SELECT substr(ts, 1, ${keyLength}) AS bucket,
              COUNT(*) AS runs,
              COALESCE(SUM(canonical_tokens_in + canonical_tokens_out), 0) AS tokens,
              COALESCE(SUM(canonical_cost_usd), 0) AS cost
         FROM canonical_usage WHERE ${ledgerWindowSql(window)}
        GROUP BY bucket`
  ).all(window) as BucketRow[];
}

/** Outside turns, tokens and cost per time bucket. */
export function externalBucketSums(window: ExternalWindow, keyLength: BucketKeyLength): BucketRow[] {
  return getDb().prepare(
    `SELECT substr(bucket, 1, ${keyLength}) AS bucket,
            COALESCE(SUM(turns), 0) AS runs,
            COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
            COALESCE(SUM(cost_usd), 0) AS cost
       FROM external_usage WHERE ${externalWindowSql(window)}
      GROUP BY 1`
  ).all(window) as BucketRow[];
}

/** Runs, tokens and cost per time bucket and model that answered. */
export function ledgerModelBucketSums(window: LedgerModelWindow, keyLength: BucketKeyLength): ModelBucketRow[] {
  return getDb().prepare(
    `${MODEL_ATTRIBUTION_CTE}
       SELECT substr(ts, 1, ${keyLength}) AS bucket, model,
              COALESCE(SUM(run_share), 0) AS runs,
              COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
              COALESCE(SUM(cost_usd), 0) AS cost
         FROM model_usage WHERE ${ledgerWindowSql(window)}
        GROUP BY bucket, model`
  ).all(window) as ModelBucketRow[];
}

/** Outside turns, tokens and cost per time bucket and model. */
export function externalModelBucketSums(window: ExternalModelWindow, keyLength: BucketKeyLength): ModelBucketRow[] {
  return getDb().prepare(
    `SELECT substr(bucket, 1, ${keyLength}) AS bucket, ${EXTERNAL_MODEL_EXPR} AS model,
            COALESCE(SUM(turns), 0) AS runs,
            COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
            COALESCE(SUM(cost_usd), 0) AS cost
       FROM external_usage WHERE ${externalWindowSql(window)}
      GROUP BY 1, 2`
  ).all(window) as ModelBucketRow[];
}

/** The window's runs (and how many were charted under an assumed model), tokens, cost and unpriced rows per model and engine. */
export function ledgerModelTotals(window: LedgerModelWindow): ModelTotalRow[] {
  return getDb().prepare(
    `${MODEL_ATTRIBUTION_CTE}
       SELECT model, engine,
              COALESCE(SUM(CASE WHEN assumed = 1 THEN run_share ELSE 0 END), 0) AS assumed,
              COALESCE(SUM(run_share), 0) AS runs,
              COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
              COALESCE(SUM(cost_usd), 0) AS cost,
              SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
         FROM model_usage WHERE ${ledgerWindowSql(window)}
        GROUP BY model, engine`
  ).all(window) as ModelTotalRow[];
}

/** The window's outside turns (and how many carried no model), tokens, cost and unpriced rows per model and engine. */
export function externalModelTotals(window: ExternalModelWindow): ModelTotalRow[] {
  return getDb().prepare(
    `SELECT ${EXTERNAL_MODEL_EXPR} AS model, engine,
            COALESCE(SUM(CASE WHEN model = '' THEN turns ELSE 0 END), 0) AS assumed,
            COALESCE(SUM(turns), 0) AS runs,
            COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
            COALESCE(SUM(cost_usd), 0) AS cost,
            SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
       FROM external_usage WHERE ${externalWindowSql(window)}
      GROUP BY 1, engine`
  ).all(window) as ModelTotalRow[];
}

/** The window's runs, tokens and cost per model: the split of the gateway's own bar. */
export function ledgerModelSplit(window: LedgerModelWindow): ModelSplitRow[] {
  return getDb().prepare(
    `${MODEL_ATTRIBUTION_CTE}
       SELECT model,
              COALESCE(SUM(run_share), 0) AS runs,
              COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
              COALESCE(SUM(cost_usd), 0) AS cost
         FROM model_usage WHERE ${ledgerWindowSql(window)}
        GROUP BY model`
  ).all(window) as ModelSplitRow[];
}

/** The window's outside turns, tokens and cost per origin and model. */
export function externalOriginModelSplit(window: ExternalModelWindow): OriginModelSplitRow[] {
  return getDb().prepare(
    `SELECT origin, ${EXTERNAL_MODEL_EXPR} AS model,
            COALESCE(SUM(turns), 0) AS runs,
            COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
            COALESCE(SUM(cost_usd), 0) AS cost
       FROM external_usage WHERE ${externalWindowSql(window)}
      GROUP BY origin, 2`
  ).all(window) as OriginModelSplitRow[];
}

/** Runs, tokens and canonical cost per author, the busiest first. Runs with no author are left out. */
export function ledgerUserTotals(window: LedgerWindow): UserTotalRow[] {
  return getDb().prepare(
    `${CANONICAL_CTE}
         SELECT author_id AS userId,
                COUNT(*) AS runs,
                COALESCE(SUM(canonical_tokens_in + canonical_tokens_out), 0) AS tokens,
                COALESCE(SUM(canonical_cost_usd), 0) AS cost
           FROM canonical_usage WHERE ${ledgerWindowSql(window)} AND author_id <> ''
          GROUP BY author_id ORDER BY runs DESC, cost DESC`
  ).all(window) as UserTotalRow[];
}

/** Runs, tokens and cost per author and model. Runs with no author are left out. */
export function ledgerUserModelSplit(window: LedgerModelWindow): UserModelSplitRow[] {
  return getDb().prepare(
    `${MODEL_ATTRIBUTION_CTE}
       SELECT author_id AS userId, model,
              COALESCE(SUM(run_share), 0) AS runs,
              COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
              COALESCE(SUM(cost_usd), 0) AS cost
         FROM model_usage WHERE ${ledgerWindowSql(window)} AND author_id <> ''
        GROUP BY author_id, model`
  ).all(window) as UserModelSplitRow[];
}

/** Runs, tokens and canonical cost per conversation. Runs with no conversation are left out. */
export function ledgerChannelTotals(window: LedgerWindow): ChannelTotalRow[] {
  return getDb().prepare(
    `${CANONICAL_CTE}
       SELECT channel_id AS channelId, slug,
              COUNT(*) AS runs,
              COALESCE(SUM(canonical_tokens_in + canonical_tokens_out), 0) AS tokens,
              COALESCE(SUM(canonical_cost_usd), 0) AS cost
         FROM canonical_usage WHERE ${ledgerWindowSql(window)} AND channel_id <> ''
        GROUP BY channel_id`
  ).all(window) as ChannelTotalRow[];
}

/** Outside turns, tokens and cost per conversation the scan could attribute them to. */
export function externalChannelTotals(window: ExternalWindow): ChannelTotalRow[] {
  return getDb().prepare(
    `SELECT channel_id AS channelId, slug,
            COALESCE(SUM(turns), 0) AS runs,
            COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
            COALESCE(SUM(cost_usd), 0) AS cost
       FROM external_usage WHERE ${externalWindowSql(window)} AND channel_id <> ''
      GROUP BY channel_id`
  ).all(window) as ChannelTotalRow[];
}

/** Runs, tokens and cost per conversation and model. Runs with no conversation are left out. */
export function ledgerChannelModelSplit(window: LedgerModelWindow): ChannelModelSplitRow[] {
  return getDb().prepare(
    `${MODEL_ATTRIBUTION_CTE}
       SELECT channel_id AS channelId, model,
              COALESCE(SUM(run_share), 0) AS runs,
              COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
              COALESCE(SUM(cost_usd), 0) AS cost
         FROM model_usage WHERE ${ledgerWindowSql(window)} AND channel_id <> ''
        GROUP BY channel_id, model`
  ).all(window) as ChannelModelSplitRow[];
}

/** Outside turns, tokens and cost per attributed conversation and model. */
export function externalChannelModelSplit(window: ExternalModelWindow): ChannelModelSplitRow[] {
  return getDb().prepare(
    `SELECT channel_id AS channelId, ${EXTERNAL_MODEL_EXPR} AS model,
            COALESCE(SUM(turns), 0) AS runs,
            COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens,
            COALESCE(SUM(cost_usd), 0) AS cost
       FROM external_usage WHERE ${externalWindowSql(window)} AND channel_id <> ''
      GROUP BY channel_id, 2`
  ).all(window) as ChannelModelSplitRow[];
}
