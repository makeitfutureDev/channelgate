// Usage ledger — one normalized row per run, in the `usage` table (see ../db). This is the
// spend/visibility layer: every interactive, scheduled, and background-continuation run records
// who ran what, on which engine/model, and how many tokens / how much it cost. Typed, indexed
// columns (ts, channel_id, author_id) make the per-day/week/month/channel/user rollups the Audit
// view and future dashboards need cheap. Daemon-side only (never inside a channel cwd).
// Every statement lives in ./usage-store.ts; this module decides what is recorded and how the
// rows read back become records, spend figures and the dashboard.
//
// Free installations expose the most recent month of cost history; Enterprise exposes all history.
import { costHistoryStart } from "../ee/cost-history.js";
export { costHistoryStart } from "../ee/cost-history.js";
import { getDb } from "../db/index.js";
import { getSettings, getCodexModelRates, getAssumedModels } from "../config/settings.js";
import { countDrop } from "../util/drops.js";
import { runAdmissionRefusalKind } from "./run-admission-result.js";
import { resolveCurrentModel, modelDisplayLabel } from "./model-info.js";
import { engineSupports, engineCostRateKey } from "../engines/registry.js";
import { engineTokenFigures, isCliModelAlias, reportsCumulativeSessionCost } from "../engines/harness-usage.ts";
import { normalizeCodexTokenUsage } from "../engines/codex-usage.js";
import { claudeCumulativeSnapshot, claudeSessionDelta, latestClaudeSnapshot } from "../db/claude-session-usage.js";
import {
  inUsageRecording, insertUsageRun, upsertUsageComponent, usageComponentIdBySourceKey, deleteUsageRequestsOfComponent,
  usageRequestInserter, settledUsageFigures, ledgerSpend, channelSpend, canonicalUsageRows,
  ledgerTotals, externalTotals, ledgerBucketSums, externalBucketSums, ledgerModelBucketSums, externalModelBucketSums,
  ledgerModelTotals, externalModelTotals, ledgerModelSplit, externalOriginModelSplit, ledgerUserTotals,
  ledgerUserModelSplit, ledgerChannelTotals, externalChannelTotals, ledgerChannelModelSplit, externalChannelModelSplit,
  LEDGER_HARNESSES, assumedModelBindings,
} from "./usage-store.ts";

// Codex reports no dollar cost — derive an ESTIMATE from the per-model $/1M rates in Settings
// (input / cached-input / output; OpenAI's cached_input_tokens is a SUBSET of input_tokens, so
// it's priced at the cached rate and subtracted from the full-price portion). Model lookup:
// exact key → official dated-snapshot prefix. Empty/`codex` is a CLI sentinel, not an official API
// model id, so it stays unpriced until the runtime model is resolved. The legacy blended rate is
// retained only as an explicit admin fallback for an unknown non-empty runtime model.
export const CODEX_PRICING_BASIS = "openai-standard-terra-2026-11-01";
const LONG_CONTEXT_RATE_KEYS = new Set(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4"]);
function codexRateKey(rates, model) {
  const m = String(model || "").toLowerCase();
  if (!m || isCliModelAlias(m)) return "";
  if (rates[m]) return m;
  return Object.keys(rates)
    // Only inherit a base rate for an official dated snapshot. A named sibling such as
    // gpt-5.3-codex-spark is a different model and stays unpriced until OpenAI publishes its rate.
    .filter((key) => m.startsWith(`${key}-`) && /^\d{4}(?:-\d{2}){1,2}$/.test(m.slice(key.length + 1)))
    .sort((a, b) => b.length - a.length)[0] || "";
}

function priceCodexRequest(rawUsage, model, rates, { allowLongContext = true } = {}) {
  const key = codexRateKey(rates, model);
  const r = key ? rates[key] : null;
  if (!r || !(r.input > 0 || r.output > 0)) return null;
  const u = normalizeCodexTokenUsage(rawUsage);
  const cached = Math.min(u.cached_input_tokens, u.input_tokens);
  const cacheWrite = Math.min(u.cache_write_input_tokens, Math.max(0, u.input_tokens - cached));
  const uncached = Math.max(0, u.input_tokens - cached - cacheWrite);
  const long = allowLongContext && LONG_CONTEXT_RATE_KEYS.has(key) && u.input_tokens > 272_000;
  const inputMultiplier = long ? 2 : 1;
  const outputMultiplier = long ? 1.5 : 1;
  return (
    uncached * r.input * inputMultiplier +
    cached * r.cachedInput * inputMultiplier +
    cacheWrite * r.input * 1.25 * inputMultiplier +
    u.output_tokens * r.output * outputMultiplier
  ) / 1_000_000;
}

export function estimateCodexCost(u = {}, model = "", requests = [], { rates = getCodexModelRates() } = {}) {
  const detailed = Array.isArray(requests) ? requests.filter((request) => request?.usage) : [];
  if (detailed.length) {
    let cost = 0;
    for (const request of detailed) {
      const priced = priceCodexRequest(request.usage, request.model || model, rates);
      if (priced == null) return { costUSD: null, estimated: false };
      cost += priced;
    }
    return { costUSD: Number(cost.toFixed(6)), estimated: true };
  }
  // A turn aggregate can contain many short requests; the >272K uplift is defined per request.
  // Without request detail, short-context pricing is the only non-invented estimate.
  const priced = priceCodexRequest(u, model, rates, { allowLongContext: false });
  if (priced != null) {
    return { costUSD: Number(priced.toFixed(6)), estimated: true };
  }
  const rate = Number(getSettings().codexRatePer1MTokens);
  if (!Number.isFinite(rate) || rate <= 0) return { costUSD: null, estimated: false };
  const aggregate = normalizeCodexTokenUsage(u);
  return { costUSD: Number((((aggregate.input_tokens + aggregate.output_tokens) / 1_000_000) * rate).toFixed(6)), estimated: true };
}

// Normalize a run result's usage across the Claude (input_tokens/…) and Codex (prompt_tokens/…)
// shapes — same logic footerText uses — into { inTok, outTok, costUSD, estimated }. The estimate
// applies only to CODEX results: a Claude result missing total_cost_usd must stay null, not get
// priced with OpenAI rates.
export function normalizeUsage(result = {}) {
  const u = result.usage || {};
  // The token SHAPE is the harness CLI's, whichever license (and so whichever model family) ran.
  const { inTok, outTok, cachedTok, cacheWriteTok } = engineTokenFigures(result.engine, u);
  if (result.costUSD != null) return { inTok, outTok, cachedTok, cacheWriteTok, costUSD: result.costUSD, estimated: false };
  // Engines that report a real dollar cost use it as-is; only estimate for those that do not.
  // A `!== "codex"` test here would have handed a third engine Claude's cost semantics silently.
  if (engineSupports(result.engine, "realCost")) return { inTok, outTok, cachedTok, cacheWriteTok, costUSD: null, estimated: false };
  // Neither a real cost NOR a configured rate of its own (the Qwen harness, whose adapter drops
  // the Anthropic-priced figure its CLI reports; every Antigravity license, whose CLI reports
  // Google-shaped tokens and no cost): record the tokens and no dollar figure, which every surface
  // shows as not reported. Falling through to the Codex estimator here would price QwenCloud or
  // Gemini usage with OpenAI's rate table.
  if (!engineCostRateKey(result.engine)) return { inTok, outTok, cachedTok, cacheWriteTok, costUSD: null, estimated: false };
  const est = estimateCodexCost(u, resolveCurrentModel(result), result.usageRequests);
  return { inTok, outTok, cachedTok, cacheWriteTok, costUSD: est.costUSD, estimated: est.estimated };
}

// Row → the shape callers/UI expect (matches the pre-SQLite JSONL record).
function rowToRecord(r) {
  const canonical = Number(r.component_count) > 0;
  return {
    ts: r.ts,
    channelId: r.channel_id,
    slug: r.slug,
    authorId: r.author_id,
    engine: r.engine,
    model: r.model,
    taskKind: r.task_kind,
    tokensIn: canonical ? r.canonical_tokens_in : r.tokens_in,
    tokensOut: canonical ? r.canonical_tokens_out : r.tokens_out,
    costUSD: canonical ? r.canonical_cost_usd : r.cost_usd,
    costEstimated: Boolean(canonical ? r.canonical_cost_estimated : r.cost_estimated),
    durationMs: r.duration_ms,
    runtimeModel: r.runtime_model || r.model,
    accountingStatus: r.accounting_status || "legacy-unverified",
  };
}

// `priced: false` records the tokens and no dollar figure: a license whose server is not OpenAI's
// has no rate table of its own (its adapter declares no costRateKey), and a model id that happens
// to match one of OpenAI's — or a flat fallback rate — must not put OpenAI's price on its bill.
export function componentRow(accounting, { sourceKind = "root", parentSourceId = "", fallbackModel = "", durationMs = null, priced = true } = {}) {
  const usage = normalizeCodexTokenUsage(accounting?.usage || {});
  const model = String(accounting?.model || fallbackModel || "");
  const requests = Array.isArray(accounting?.requests) ? accounting.requests : [];
  const estimate = priced ? estimateCodexCost(usage, model, requests) : { costUSD: null, estimated: false };
  return {
    sourceKey: String(accounting?.sourceId || ""),
    sourceKind,
    providerSessionId: String(accounting?.sessionId || (sourceKind === "root" ? accounting?.sourceId?.split(":")?.[1] : "") || ""),
    parentProviderSessionId: String(accounting?.parentSessionId || parentSourceId || ""),
    providerTurnId: String(accounting?.sourceId || ""),
    startedTs: String(accounting?.startedAt || ""),
    endedTs: String(accounting?.endedAt || ""),
    model,
    usage,
    requests,
    costUSD: estimate.costUSD,
    costEstimated: estimate.estimated,
    pricingBasis: estimate.estimated ? CODEX_PRICING_BASIS : "unpriced",
    provenance: accounting?.provenance || (sourceKind === "root" ? "codex-rollout-root-delta" : "codex-rollout-fork-delta"),
    confidence: accounting?.exactRequests === false ? "verified-total" : "verified-requests",
    durationMs: accounting?.durationMs ?? durationMs,
  };
}

// One `usage_components` row per model a Claude run spent on, from the run's `modelUsage` DELTA
// (see ../db/claude-session-usage.js). The CLI prices each model itself, so the row carries its
// reported cost rather than an estimate; the primary (answering) model heads the run, every other
// model — a Sonnet subagent under an Opus turn, the Haiku helper — is an auxiliary slice.
export function claudeModelComponent(slice, { usageId, sessionId, primaryModel = "", startedTs = "", endedTs = "", durationMs = null } = {}) {
  const isRoot = Boolean(primaryModel) && slice.model === primaryModel;
  return {
    sourceKey: `claude-model:${sessionId}:${usageId}:${slice.model}`,
    sourceKind: isRoot ? "root" : "auxiliary",
    providerSessionId: String(sessionId || ""),
    parentProviderSessionId: "",
    providerTurnId: `claude-turn:${sessionId}:${usageId}`,
    startedTs,
    endedTs,
    model: slice.model,
    usage: normalizeCodexTokenUsage({
      input_tokens: slice.input + slice.cacheRead + slice.cacheWrite,
      cached_input_tokens: slice.cacheRead,
      cache_write_input_tokens: slice.cacheWrite,
      output_tokens: slice.output,
    }),
    requests: [],
    costUSD: slice.costUSD,
    costEstimated: false,
    pricingBasis: slice.costUSD === null ? "unpriced" : "claude-cli-reported",
    provenance: "claude-model-usage-delta",
    confidence: "verified-total",
    durationMs: isRoot ? durationMs : null,
  };
}

export function insertComponent(db, usageId, component) {
  if (!component.sourceKey) return;
  upsertUsageComponent(db, usageId, {
    sourceKey: component.sourceKey, sourceKind: component.sourceKind, providerSessionId: component.providerSessionId,
    parentProviderSessionId: component.parentProviderSessionId, providerTurnId: component.providerTurnId, startedTs: component.startedTs,
    endedTs: component.endedTs, model: component.model, tokensIn: component.usage.input_tokens,
    tokensCached: component.usage.cached_input_tokens, tokensCacheWrite: component.usage.cache_write_input_tokens,
    tokensOut: component.usage.output_tokens, reasoningTokens: component.usage.reasoning_output_tokens,
    costUSD: component.costUSD, costEstimated: component.costEstimated ? 1 : 0, pricingBasis: component.pricingBasis,
    provenance: component.provenance, confidence: component.confidence, durationMs: component.durationMs,
  });
  const componentId = Number(usageComponentIdBySourceKey(db, component.sourceKey).id);
  deleteUsageRequestsOfComponent(db, componentId);
  const insertRequest = usageRequestInserter(db);
  component.requests.forEach((request, index) => {
    const requestUsage = normalizeCodexTokenUsage(request.usage || {});
    const requestModel = String(request.model || component.model || "");
    const requestCost = estimateCodexCost(requestUsage, requestModel, [{ usage: requestUsage, model: requestModel }]).costUSD;
    insertRequest({
      componentId, requestIndex: index, model: requestModel, tokensIn: requestUsage.input_tokens,
      tokensCached: requestUsage.cached_input_tokens, tokensCacheWrite: requestUsage.cache_write_input_tokens,
      tokensOut: requestUsage.output_tokens, reasoningTokens: requestUsage.reasoning_output_tokens,
      contextWindow: Number(request.contextWindow) || 0,
      longContext: LONG_CONTEXT_RATE_KEYS.has(codexRateKey(getCodexModelRates(), requestModel)) && requestUsage.input_tokens > 272_000 ? 1 : 0,
      costUSD: requestCost,
    });
  });
}

// What THIS turn cost, for a surface that shows a per-message cost before (or without) the ledger
// row. Claude Code reports the SESSION's cumulative `total_cost_usd`, so a resumed turn's raw figure
// re-counts every earlier turn; difference it against the session's last recorded cumulative exactly
// the way recordUsage does. Call it BEFORE the run is banked (the baseline is then the previous
// turn). Undefined when the harness does not report a cumulative — the caller keeps its own figure.
export function claudeTurnCostUSD(result = {}) {
  try {
    const engine = result?.engine || "";
    if (!reportsCumulativeSessionCost(engine)) return undefined;
    const cumulative = claudeCumulativeSnapshot(result.raw);
    if (!cumulative || cumulative.costUSD == null) return undefined;
    const delta = claudeSessionDelta(cumulative, latestClaudeSnapshot(getDb(), String(result.sessionId || "")));
    return delta?.costUSD ?? undefined;
  } catch {
    return undefined;
  }
}

// A turn the gateway REFUSED (run-admission-result.js: a harness this conversation does not
// approve, a disabled license, the product license, access, the spending limit) that spent
// nothing: no engine process was started for it — or the attempt that was started already banked
// its own row (run-attempts/post-run.ts `recordFailedTurn`, `usageRecorded`) — and it carries no
// token, no cost and no component accounting. Decided from what happened, never from the wording.
// Writing it anyway put a zero-token, model-less row on the refused license for every refused
// message, schedule fire, loop tick and API run. A failed attempt that DID spawn is not a refusal
// result and keeps its row, zero tokens or not.
export function isUnspentRefusal(result) {
  if (!result || typeof result !== "object" || !runAdmissionRefusalKind(result)) return false;
  if (result.engineStarted === true && result.usageRecorded !== true) return false;
  if (result.usageAccounting?.root || result.raw) return false;
  if (Number(result.costUSD) > 0 || Number(result.turnCostUSD) > 0) return false;
  const usage = result.usage && typeof result.usage === "object" ? result.usage : {};
  return Object.values(usage).every((value) => typeof value !== "number" || value === 0);
}

// Append one normalized record. Best-effort: a logging failure must never break a run.
// taskKind: "interactive" | "scheduled" | "background" — where the run originated.
//
// Returns what the LEDGER settled on for this run — { costUSD, costEstimated, tokensIn, tokensOut }
// — so a caller that has to publish a cost (the run API's status endpoint, its `api_run_done`
// event and its webhook) reports the same figure the ledger stores instead of a bare `null`
// whenever the engine reports no dollar amount of its own (Codex never does — QA API-001). Null on
// a failure, because a caller must not invent a number the ledger does not have.
export async function recordUsage({ channelId, slug, authorId, engine, model, taskKind = "interactive", result = {} } = {}) {
  // A refusal is not a run: nothing of it reached an engine, so it leaves no row (null, as for a
  // row that could not be written — no caller may publish a cost the ledger does not have).
  if (isUnspentRefusal(result)) return null;
  try {
    const normalizedResult = { ...result, engine: engine || result.engine || "", model: result.model || model || "" };
    const resolvedEngine = normalizedResult.engine;
    const sessionId = String(result.sessionId || "");
    const currentModel = resolveCurrentModel(normalizedResult);
    const db = getDb();
    let settledFigures = normalizeUsage(normalizedResult);
    const { usageId, inTok, outTok } = inUsageRecording(db, () => {
      // Claude reports the SESSION's cumulative cost and per-model usage, and `usage` without the
      // subagents. Difference against this session's last recorded cumulative so the row carries
      // only THIS run — and the whole tree of it, with one priced component per model. Read under
      // the write lock: the baseline is the last row this very transaction can see.
      // Every license of the Claude harness whose reported cost IS its bill (the default sign-in,
      // an added sign-in, a key on Anthropic's own API) reports this way — the CLI does, not the
      // login. A license whose adapter drops the cost keeps its plain token row.
      const claudeReportsCost = reportsCumulativeSessionCost(resolvedEngine);
      const claudeCumulative = claudeReportsCost ? claudeCumulativeSnapshot(result.raw) : null;
      const claudeDelta = claudeCumulative ? claudeSessionDelta(claudeCumulative, latestClaudeSnapshot(db, sessionId)) : null;
      if (claudeDelta) settledFigures = normalizeUsage({ ...normalizedResult, costUSD: claudeDelta.costUSD });
      const { inTok, outTok, costUSD, estimated } = settledFigures;
      const claudeTokens = claudeDelta?.models.length ? { inTok: claudeDelta.tokensIn, outTok: claudeDelta.tokensOut } : null;
      const usageId = Number(insertUsageRun(db, {
        ts: new Date().toISOString(),
        channel_id: channelId || "",
        slug: slug || "",
        author_id: authorId || "",
        engine: resolvedEngine,
        model: currentModel,
        task_kind: taskKind,
        tokens_in: claudeTokens?.inTok ?? inTok,
        tokens_out: claudeTokens?.outTok ?? outTok,
        cost_usd: costUSD,
        cost_estimated: estimated ? 1 : 0,
        duration_ms: result.durationMs ?? null,
        runtime_model: currentModel,
        accounting_status: normalizedResult.usageAccounting?.root || claudeDelta?.models.length
          ? "verified"
          : (engineSupports(resolvedEngine, "realCost") ? "provider-reported" : "unverified"),
        // The ENGINE session this run spent tokens in. Recorded so external-usage.js can tell a
        // transcript the gateway wrote from one a person drove by hand: without it, the two are
        // indistinguishable on disk and outside spend can only be guessed at.
        session_id: sessionId,
        // The CLI's cumulative figures as reported, kept verbatim: the next run of this session
        // differences against them, and a historical repair can always recover the original.
        provider_cost_cumulative: claudeCumulative ? claudeCumulative.costUSD : null,
        provider_model_usage: claudeCumulative ? JSON.stringify(claudeCumulative.models) : "",
      }));
      if (claudeDelta?.models.length) {
        const endedTs = new Date().toISOString();
        const startedTs = Number.isFinite(Number(result.durationMs)) ? new Date(Date.now() - Number(result.durationMs)).toISOString() : "";
        for (const slice of claudeDelta.models) {
          insertComponent(db, usageId, claudeModelComponent(slice, {
            usageId, sessionId, primaryModel: currentModel, startedTs, endedTs, durationMs: result.durationMs ?? null,
          }));
        }
      }
      if (normalizedResult.usageAccounting?.root) {
        const priced = Boolean(engineCostRateKey(resolvedEngine));
        const root = componentRow(normalizedResult.usageAccounting.root, { fallbackModel: currentModel, durationMs: result.durationMs ?? null, priced });
        insertComponent(db, usageId, root);
        for (const child of normalizedResult.usageAccounting.children || []) {
          insertComponent(db, usageId, componentRow(child, {
            priced,
            sourceKind: "subagent",
            parentSourceId: root.providerSessionId,
            fallbackModel: currentModel,
          }));
        }
      }
      return { usageId, inTok, outTok };
    });
    // What the ledger SETTLED on, read back the way every other surface reads it: when the run
    // reported per-component accounting, the CANONICAL cost is the component rollup, not the
    // row's cumulative-token estimate. Reading it here is what stops an API caller and the Audit
    // view from quoting two different costs for the same run.
    try {
      const settled = settledUsageFigures(db, usageId);
      if (settled) {
        return {
          costUSD: settled.cost_usd ?? null,
          costEstimated: Boolean(settled.cost_estimated),
          tokensIn: settled.tokens_in ?? inTok,
          tokensOut: settled.tokens_out ?? outTok,
        };
      }
    } catch {
      /* the read-back is a nicety; the row we just wrote is answer enough */
    }
    return { costUSD: settledFigures.costUSD, costEstimated: settledFigures.estimated, tokensIn: settledFigures.inTok, tokensOut: settledFigures.outTok };
  } catch (err) {
    countDrop("usage", err); // ledger is best-effort, but a silent drop diverges the spend numbers
    return null;
  }
}

// One-shot usage banking for a single run. The engine has already SPENT these tokens the moment
// the run resolves, so every caller records BEFORE the user-visible delivery: a Slack failure (or
// a redelivery on the next boot) must never erase the spend from the ledger. A run settles through
// several branches (delivered, steered, stopped, failed), so the banker is idempotent — the first
// call wins and the rest are no-ops, which is what keeps "record earlier" from becoming "record
// twice". Never throws: accounting is best-effort and must not break a finished answer.
export function createUsageBank(recorder = recordUsage) {
  let banked = false;
  return async (payload) => {
    if (banked) return false;
    banked = true;
    try {
      await recorder(payload);
    } catch {
      /* accounting is best-effort */
    }
    return true;
  };
}

// Everything the gateway spent on AI in [start, end): every run it launched — chats, automations,
// API runs, background jobs, memory reviews — from the same canonical ledger the usage dashboard
// totals ("Chat gateway only"). `channelIds` null = every conversation; otherwise only those.
// Usage the gateway never launched (external_usage) is not ChannelGate's cost and is not counted.
export function gatewaySpend({ start, end, channelIds = null } = {}) {
  const scoped = Array.isArray(channelIds);
  if (scoped && !channelIds.length) return { costUsd: 0, runs: 0, unpricedRuns: 0 };
  const row = ledgerSpend(String(start), String(end), scoped ? JSON.stringify(channelIds) : null);
  return { costUsd: Number((Number(row.cost) || 0).toFixed(4)), runs: Number(row.runs) || 0, unpricedRuns: Number(row.unpriced) || 0 };
}

// Budget admission uses the complete ledger, independent of UI history retention and row limits.
export function monthlyChannelSpend(channelId, now = Date.now()) {
  const date = new Date(now);
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).toISOString();
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString();
  const row = channelSpend(channelId, start, end);
  return { month: start.slice(0, 7), spentUSD: Number(row.spent.toFixed(6)), unpricedRuns: Number(row.unpriced) };
}

// One model, one key. The ledger stores whatever the CLI reported — including a dated snapshot
// (`claude-haiku-4-5-20251001`) — while the transcript scanners fold those onto the family id the
// model is billed under. Merging the two sides without agreeing on a key produced TWO "Haiku 4.5"
// rows on the Models card, one per source, which reads as a bug and breaks the stacked bars (a
// segment looks up its model by key). A CONTEXT variant is deliberately kept distinct: `opus[1m]`
// is the same price but a different configuration, and seeing it separately is the point.
export function mergeModelKey(model) {
  const raw = String(model || "").trim();
  const variant = raw.match(/\[[^\]]*\]$/)?.[0] || "";
  const base = variant ? raw.slice(0, -variant.length) : raw;
  return base.toLowerCase().replace(/-(\d{8}|\d{4}(?:-\d{2}){2})$/, "") + variant.toLowerCase();
}

// Read ledger records (newest-first), optionally filtered. `month` is "YYYY-MM" (default: all).
// Used by the Audit view. Caps at `limit` records.
export async function readUsage({ month = "", channelId = "", authorId = "", limit = 500, historyStart = costHistoryStart() } = {}) {
  // A filter applies when its key is present (see canonicalUsageRows).
  const params = {};
  if (historyStart) params.historyStart = historyStart.toISOString();
  if (month) params.month = month;
  if (channelId) params.channelId = channelId;
  if (authorId) params.authorId = authorId;
  params.limit = Math.max(0, Number(limit) || 0);
  try {
    return canonicalUsageRows(params).map(rowToRecord);
  } catch {
    return [];
  }
}

// Aggregate rollups over the ledger (per channel + per author) for a month. Powers the Audit
// summary table.
export async function usageSummary({ month = "", historyStart = costHistoryStart() } = {}) {
  const recs = await readUsage({ month, limit: 100_000, historyStart });
  const byChannel = new Map();
  const byAuthor = new Map();
  let totalCost = 0;
  let totalRuns = 0;
  let totalTokens = 0;
  const bump = (map, key, r) => {
    const cur = map.get(key) || { key, runs: 0, tokensIn: 0, tokensOut: 0, costUSD: 0, slug: r.slug };
    cur.runs += 1;
    cur.tokensIn += r.tokensIn || 0;
    cur.tokensOut += r.tokensOut || 0;
    cur.costUSD += r.costUSD || 0;
    map.set(key, cur);
  };
  for (const r of recs) {
    bump(byChannel, r.channelId || r.slug || "?", r);
    bump(byAuthor, r.authorId || "?", r);
    totalCost += r.costUSD || 0;
    totalRuns += 1;
    totalTokens += (r.tokensIn || 0) + (r.tokensOut || 0);
  }
  const sortDesc = (m) => [...m.values()].sort((a, b) => b.costUSD - a.costUSD || b.runs - a.runs);
  return { totalRuns, totalTokens, totalCostUSD: Number(totalCost.toFixed(4)), byChannel: sortDesc(byChannel), byAuthor: sortDesc(byAuthor) };
}

// Named dashboard ranges. All boundaries are UTC (stored `ts` is UTC ISO, and we bucket via
// substr(ts, …)), so the window, the series, and the breakdowns always agree. Each resolves to a
// half-open [start, end) window plus a bucket unit chosen to keep the chart readable: hour for a
// single day, day for weeks/months, month for years.
export const DASHBOARD_RANGES = ["today", "last7", "last30", "month", "lastmonth", "year", "lastyear"];
const utcDayStart = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const utcMonthStart = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const utcYearStart = (d) => new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const addMonths = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));

function resolveRange(range, now) {
  const day0 = utcDayStart(now);
  switch (range) {
    case "today":     return { start: day0, end: now, unit: "hour" };
    case "last7":     return { start: addDays(day0, -6), end: now, unit: "day" };
    case "month":     return { start: utcMonthStart(now), end: now, unit: "day" };
    case "lastmonth": return { start: addMonths(utcMonthStart(now), -1), end: utcMonthStart(now), unit: "day" };
    case "year":      return { start: utcYearStart(now), end: now, unit: "month" };
    case "lastyear":  return { start: new Date(Date.UTC(now.getUTCFullYear() - 1, 0, 1)), end: utcYearStart(now), unit: "month" };
    case "last30":
    default:          return { start: addDays(day0, -29), end: now, unit: "day" };
  }
}

// Bucket key length for substr(ts, 1, N): "YYYY-MM-DDTHH" (hour) / "YYYY-MM-DD" (day) / "YYYY-MM".
const bucketLen = { hour: 13, day: 10, month: 7 };
const bucketKey = (d, unit) => d.toISOString().slice(0, bucketLen[unit]);
const stepBucket = (d, unit) => (unit === "hour" ? new Date(d.getTime() + 3600000) : unit === "month" ? addMonths(d, 1) : addDays(d, 1));

// Bucket keys for the `external_usage` table, whose rows are always UTC-hour granular. The window
// is half-open like the ledger's: a range that ends on an exact hour (last month, last year)
// excludes that hour, while one that ends at "now" includes the hour in progress.
function bucketWindow(start, end) {
  const startBucket = start.toISOString().slice(0, 13);
  const endHour = new Date(Math.ceil(end.getTime() / 3600000) * 3600000);
  return { bucketStart: startBucket, bucketEnd: endHour.toISOString().slice(0, 13) };
}

const round4 = (n) => Number((Number(n) || 0).toFixed(4));

// Where usage that did NOT come through chat was driven from. Ordered most-to-least expected so the
// dashboard's breakdown reads the same way every time.
export const USAGE_ORIGINS = ["gateway", "terminal", "vscode", "desktop", "ssh", "headless", "other"];

// Rollups for the Dashboard view over a named `range`. All aggregation is in SQL (cheap even with a
// large ledger). `series` is gap-filled to one point per bucket (zero on quiet buckets) so the
// charts stay stable; KPI totals + per-user/per-channel breakdowns use the same [start, end) window.
//
// Three dimensions scope it:
//   `harness`  all | a harness id (LEDGER_HARNESSES) — which engine's rows count.
//   `source`   all | gateway | external — chat-driven runs, usage the gateway never launched
//              (../gateway/external-usage.js), or both.
//   `range`    the named window.
//
// Every point also carries `models`, a per-model split of that bucket's cost/tokens/runs, which is
// what lets the charts stack by model instead of drawing one undifferentiated line. It is built
// from the store's MODEL_ATTRIBUTION_CTE (so a Codex run's subagent model is its own slice) unioned
// with the external scan's own per-model rows.
export function usageDashboard({ range = "last30", harness = "all", source = "all" } = {}) {
  const r = DASHBOARD_RANGES.includes(range) ? range : "last30";
  const selectedHarness = LEDGER_HARNESSES.includes(harness) ? harness : "all";
  const selectedSource = ["gateway", "external"].includes(source) ? source : "all";
  const withGateway = selectedSource !== "external";
  const withExternal = selectedSource !== "gateway";
  const now = new Date();
  let { start, end, unit } = resolveRange(r, now);
  const historyStart = costHistoryStart(now);
  if (historyStart && start < historyStart) start = historyStart;
  let { bucketStart, bucketEnd } = bucketWindow(start, end);
  // External records are hourly aggregates: exclude a partial hour straddling the cutoff.
  if (historyStart && start.getTime() === historyStart.getTime()) {
    bucketStart = new Date(Math.ceil(start.getTime() / 3600000) * 3600000).toISOString().slice(0, 13);
  }
  // node:sqlite rejects a named parameter the statement does not use, so the two halves carry their
  // own bindings: the ledger filters on the ISO timestamp, `external_usage` on its hour-bucket key.
  const harnessBinding = selectedHarness === "all" ? {} : { harness: selectedHarness };
  const params = { start: start.toISOString(), end: end.toISOString(), ...harnessBinding };
  // Only the MODEL queries bind these (node:sqlite rejects a parameter a statement does not use).
  const assumedBinding = assumedModelBindings(getAssumedModels());
  const modelParams = { ...params, ...assumedBinding };
  const extParams = { bucketStart, bucketEnd, ...harnessBinding };
  const extModelParams = { ...extParams, ...assumedBinding };
  // The ledger statements run only when chat-driven runs are in scope, the outside ones only when
  // outside usage is; a harness narrows a window to that engine id by being among its bindings.
  const keyLength = bucketLen[unit];

  const totals = withGateway ? ledgerTotals(params) : null;
  const extTotals = withExternal ? externalTotals(extParams) : null;

  // ── series, gap-filled, with the per-model split each bucket is stacked by ────────────────────
  const gatewayBuckets = withGateway ? ledgerBucketSums(params, keyLength) : [];
  const externalBuckets = withExternal ? externalBucketSums(extParams, keyLength) : [];
  const gatewayModelBuckets = withGateway ? ledgerModelBucketSums(modelParams, keyLength) : [];
  const externalModelBuckets = withExternal ? externalModelBucketSums(extModelParams, keyLength) : [];

  const totalsByBucket = new Map();
  const addBucket = (row) => {
    const cur = totalsByBucket.get(row.bucket) || { runs: 0, tokens: 0, cost: 0 };
    cur.runs += Number(row.runs) || 0;
    cur.tokens += Number(row.tokens) || 0;
    cur.cost += Number(row.cost) || 0;
    totalsByBucket.set(row.bucket, cur);
  };
  gatewayBuckets.forEach(addBucket);
  externalBuckets.forEach(addBucket);

  const modelsByBucket = new Map();
  const addModelBucket = (row) => {
    const model = mergeModelKey(row.model);
    const forBucket = modelsByBucket.get(row.bucket) || new Map();
    const cur = forBucket.get(model) || { runs: 0, tokens: 0, cost: 0 };
    cur.runs += Number(row.runs) || 0;
    cur.tokens += Number(row.tokens) || 0;
    cur.cost += Number(row.cost) || 0;
    forBucket.set(model, cur);
    modelsByBucket.set(row.bucket, forBucket);
  };
  gatewayModelBuckets.forEach(addModelBucket);
  externalModelBuckets.forEach(addModelBucket);

  const series = [];
  // SQL keeps the exact history cutoff, but gap filling walks calendar buckets. A
  // cutoff midway through a day must still include the current day's partial bucket.
  const seriesStart = unit === "month" ? utcMonthStart(start)
    : unit === "day" ? utcDayStart(start)
    : new Date(Math.floor(start.getTime() / 3600000) * 3600000);
  for (let d = seriesStart; start < end && d < end; d = stepBucket(d, unit)) {
    const key = bucketKey(d, unit);
    const row = totalsByBucket.get(key);
    const models = {};
    for (const [model, value] of modelsByBucket.get(key) || []) {
      models[model] = { runs: value.runs, tokens: value.tokens, cost: round4(value.cost) };
    }
    series.push({ key, runs: row?.runs || 0, tokens: row?.tokens || 0, cost: round4(row?.cost || 0), models });
  }

  // ── per-model totals for the window: the dedicated "which models are we using" chart ─────────
  const byModel = new Map();
  const addModelTotal = (row, sourceKind) => {
    const model = mergeModelKey(row.model);
    const cur = byModel.get(model) || { model, engine: "", runs: 0, tokens: 0, cost: 0, gatewayRuns: 0, externalRuns: 0, unpriced: 0, assumedRuns: 0 };
    cur.runs += Number(row.runs) || 0;
    // How much of this band was FILLED IN rather than measured (see MODEL_ATTRIBUTION_CTE in ./usage-store.ts).
    cur.assumedRuns += Number(row.assumed) || 0;
    cur.tokens += Number(row.tokens) || 0;
    cur.cost += Number(row.cost) || 0;
    cur.unpriced += Number(row.unpriced) || 0;
    cur[sourceKind === "external" ? "externalRuns" : "gatewayRuns"] += Number(row.runs) || 0;
    // One model can only belong to one engine; a mixed answer means the ledger disagrees with
    // itself, so the first engine seen wins rather than the last.
    if (!cur.engine && row.engine) cur.engine = String(row.engine);
    byModel.set(model, cur);
  };
  (withGateway ? ledgerModelTotals(modelParams) : []).forEach((row) => addModelTotal(row, "gateway"));
  (withExternal ? externalModelTotals(extModelParams) : []).forEach((row) => addModelTotal(row, "external"));
  const models = [...byModel.values()]
    // A bucket whose only content was a turn count carries no model; it must not become a slice.
    .filter((m) => m.model || m.tokens > 0 || m.cost > 0)
    .map((m) => ({ ...m, label: modelDisplayLabel(m.model, m.engine), cost: round4(m.cost) }))
    .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens || a.label.localeCompare(b.label));

  // Every breakdown below carries the SAME per-model split the charts stack by, so one colour means
  // one model everywhere on the page — a bar for a user, a channel or an origin reads as "who spent
  // it" AND "on what" at once, instead of needing a second chart to answer the second question.
  const foldModels = (target, row, metric = null) => {
    const model = mergeModelKey(row.model);
    const models = target.models || (target.models = {});
    const cur = models[model] || (models[model] = { runs: 0, tokens: 0, cost: 0 });
    cur.runs += Number(row.runs) || 0;
    cur.tokens += Number(row.tokens) || 0;
    cur.cost += Number(row.cost) || 0;
    return cur;
  };
  const roundModels = (entry) => {
    for (const value of Object.values(entry.models || {})) value.cost = round4(value.cost);
    return entry;
  };

  // ── where it came from: the chat gateway itself, or each way someone drove an engine directly ─
  const byOrigin = new Map();
  const addOrigin = (origin, row) => {
    const cur = byOrigin.get(origin) || { origin, runs: 0, tokens: 0, cost: 0 };
    cur.runs += Number(row.runs) || 0;
    cur.tokens += Number(row.tokens) || 0;
    cur.cost += Number(row.cost) || 0;
    byOrigin.set(origin, cur);
  };
  if (withGateway && totals) addOrigin("gateway", totals);
  // The chat gateway's own bar splits by the models its runs used.
  (withGateway ? ledgerModelSplit(modelParams) : []).forEach((row) => { const o = byOrigin.get("gateway"); if (o) foldModels(o, row); });
  (withExternal ? externalOriginModelSplit(extModelParams) : []).forEach((row) => {
    const origin = String(row.origin || "other");
    addOrigin(origin, row);
    foldModels(byOrigin.get(origin), row);
  });
  const origins = [...byOrigin.values()]
    .map((o) => roundModels({ ...o, cost: round4(o.cost) }))
    .sort((a, b) => USAGE_ORIGINS.indexOf(a.origin) - USAGE_ORIGINS.indexOf(b.origin) || b.cost - a.cost);

  const userTotals = new Map(
    (withGateway ? ledgerUserTotals(params) : []).map((row) => [row.userId, { ...row, cost: round4(row.cost), models: {} }])
  );
  // Outside usage has no author — nobody signed in to a terminal through the gateway — so this
  // table stays chat-driven runs only, and its bars split by the models those runs used.
  (withGateway ? ledgerUserModelSplit(modelParams) : []).forEach((row) => { const u = userTotals.get(row.userId); if (u) foldModels(u, row); });
  const byUser = [...userTotals.values()].map(roundModels);

  // External rows join the per-channel table only when the scan could resolve their working
  // directory to a channel folder; unattributable outside work stays in the totals and the origin
  // breakdown, where it is honest, instead of being charged to a conversation that never ran it.
  const channelTotals = new Map();
  const addChannel = (row) => {
    const id = String(row.channelId || "");
    const cur = channelTotals.get(id) || { channelId: id, slug: row.slug || "", runs: 0, tokens: 0, cost: 0, externalCost: 0 };
    cur.runs += Number(row.runs) || 0;
    cur.tokens += Number(row.tokens) || 0;
    cur.cost += Number(row.cost) || 0;
    if (!cur.slug && row.slug) cur.slug = row.slug;
    channelTotals.set(id, cur);
  };
  (withGateway ? ledgerChannelTotals(params) : []).forEach(addChannel);
  (withExternal ? externalChannelTotals(extParams) : []).forEach((row) => {
    addChannel(row);
    const cur = channelTotals.get(String(row.channelId || ""));
    if (cur) cur.externalCost = round4(cur.externalCost + (Number(row.cost) || 0));
  });
  (withGateway ? ledgerChannelModelSplit(modelParams) : []).forEach((row) => { const c = channelTotals.get(String(row.channelId || "")); if (c) foldModels(c, row); });
  (withExternal ? externalChannelModelSplit(extModelParams) : []).forEach((row) => { const c = channelTotals.get(String(row.channelId || "")); if (c) foldModels(c, row); });
  const byChannel = [...channelTotals.values()]
    .map((c) => roundModels({ ...c, cost: round4(c.cost) }))
    .sort((a, b) => b.runs - a.runs || b.cost - a.cost);

  const gatewayCost = Number(totals?.cost || 0);
  const externalCost = Number(extTotals?.cost || 0);
  // The cost in each harness's bucket, keyed by every harness id. A harness whose turns report no
  // cost (Antigravity) sits at 0 here and its runs count in `unpricedRuns`.
  const harnessCost = Object.fromEntries(LEDGER_HARNESSES.map((id) =>
    [id, round4(Number(totals?.harness_cost?.[id] || 0) + Number(extTotals?.harness_cost?.[id] || 0))]));
  // Beside each harness's cost: its tokens, how many of its runs carry a cost (none: the Overview
  // says "cost not reported" instead of $0) and where its cost comes from — the CLI's own figure
  // ("reported"), an estimate from a rate table ("estimated") or nowhere ("none"), read from the
  // harness adapter's facts.
  const harnessFigure = (figure, id) => Number(totals?.[figure]?.[id] || 0) + Number(extTotals?.[figure]?.[id] || 0);
  const harnessTokens = Object.fromEntries(LEDGER_HARNESSES.map((id) => [id, harnessFigure("harness_tokens", id)]));
  const harnessPricedRuns = Object.fromEntries(LEDGER_HARNESSES.map((id) => [id, harnessFigure("harness_priced", id)]));
  const harnessCostBasis = Object.fromEntries(LEDGER_HARNESSES.map((id) =>
    [id, engineSupports(id, "realCost") ? "reported" : engineCostRateKey(id) ? "estimated" : "none"]));
  return {
    range: r,
    historyDays: historyStart ? 30 : null,
    harness: selectedHarness,
    source: selectedSource,
    unit,
    start: params.start,
    end: params.end,
    totals: {
      runs: (totals?.runs || 0) + (extTotals?.runs || 0),
      tokens: (totals?.tokens || 0) + (extTotals?.tokens || 0),
      tokensIn: (totals?.tokens_in || 0) + (extTotals?.tokens_in || 0),
      tokensOut: (totals?.tokens_out || 0) + (extTotals?.tokens_out || 0),
      cost: round4(gatewayCost + externalCost),
      harnessCost,
      harnessTokens,
      harnessPricedRuns,
      harnessCostBasis,
      // The two fixed fields harnessCost replaces, kept for one release (0.7.3) for older readers.
      claudeCost: harnessCost.claude ?? 0,
      codexCost: harnessCost.codex ?? 0,
      unpricedRuns: (totals?.unpriced_runs || 0) + (extTotals?.unpriced_rows || 0),
      // Runs charted under an assumed model because none was recorded. Reported so the Models card
      // can say which part of a band was filled in rather than measured.
      assumedRuns: models.reduce((sum, m) => sum + (m.assumedRuns || 0), 0),
      users: totals?.users || 0,
      channels: totals?.channels || 0,
      gatewayRuns: totals?.runs || 0,
      gatewayCost: round4(gatewayCost),
      externalRuns: extTotals?.runs || 0,
      externalRequests: extTotals?.requests || 0,
      externalSessions: extTotals?.sessions || 0,
      externalCost: round4(externalCost),
      models: models.length,
    },
    series,
    models,
    origins,
    byUser,
    byChannel,
  };
}
