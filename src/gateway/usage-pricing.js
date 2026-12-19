// One-time Codex pricing refreshes. The usage ledger stores token evidence and an estimated
// Standard API-equivalent dollar value; when OpenAI changes a published rate, updating only the
// forward estimator leaves the dashboard's existing period internally inconsistent. This module
// reprices the requested historical window from the stored component/request evidence, backs up
// the database first, and records a basis marker. The October 22 basis requires manual approval
// after an impact audit. The November Terra basis uses the backed-up automatic upgrade path.
import { CODEX_PRICING_BASIS, estimateCodexCost } from "./usage.js";
import { backupGatewayDb } from "./usage-repair.js";
import { DEFAULT_CODEX_RATES, getCodexModelRates } from "../config/settings.js";

export const CODEX_PRICING_HISTORY_SINCE = "2026-07-13T00:00:00.000Z";
export const CODEX_SOL_PRICE_CUTOVER = "2026-08-21T00:00:00.000Z";
export const CODEX_TERRA_LUNA_PRICE_CUTOVER = "2026-07-30T00:00:00.000Z";
export const CODEX_61_TERRA_LAUNCH = "2026-10-26T00:00:00.000Z";
export const CODEX_63_ASTRA_LAUNCH = "2026-12-11T00:00:00.000Z";
export const CODEX_62_LAUNCH = "2026-11-17T00:00:00.000Z";
export const CODEX_63_ASTRA_LAUNCH = "2026-12-11T00:00:00.000Z";
export const CODEX_61_SOL_LAUNCH = "2026-09-29T00:00:00.000Z";
export const CODEX_PRICING_META_KEY = "codex_usage_pricing_basis";

// This correction requires a ledger-impact audit and explicit manual apply before boot may
// refresh history. Pin the exact basis so a future, separately reviewed basis can choose its policy.
const AUDIT_REQUIRED_BASIS = "openai-standard-effective-dates-2026-10-22";
const HISTORICAL_RATES = [
  { keys: ["gpt-5.6-sol", "gpt-5.6"], until: CODEX_SOL_PRICE_CUTOVER,
    rate: { input: 5, cachedInput: 0.5, output: 30 } },
  { keys: ["gpt-5.6-terra"], until: CODEX_TERRA_LUNA_PRICE_CUTOVER,
    rate: { input: 2.5, cachedInput: 0.25, output: 15 } },
  { keys: ["gpt-5.6-luna"], until: CODEX_TERRA_LUNA_PRICE_CUTOVER,
    rate: { input: 1, cachedInput: 0.1, output: 6 } },
];

const tokenUsage = (row = {}) => ({
  input_tokens: Number(row.tokens_in) || 0,
  cached_input_tokens: Number(row.tokens_cached) || 0,
  cache_write_input_tokens: Number(row.tokens_cache_write) || 0,
  output_tokens: Number(row.tokens_out) || 0,
  reasoning_output_tokens: Number(row.reasoning_tokens) || 0,
});

const fixed = (value) => Number(Number(value || 0).toFixed(6));

const sameRate = (left, right) => (
  left?.input === right?.input
  && left?.cachedInput === right?.cachedInput
  && left?.output === right?.output
);

function codexRatesAt(ts) {
  const current = getCodexModelRates();
  const historical = { ...current };
  for (const [key, launch] of [["gpt-6.3-astra", CODEX_63_ASTRA_LAUNCH], ["gpt-6.2-astra", CODEX_62_LAUNCH], ["gpt-6.2-sol", CODEX_62_LAUNCH], ["gpt-6.1-sol", CODEX_61_SOL_LAUNCH], ["gpt-6.1-terra", CODEX_61_TERRA_LAUNCH]]) {
    if (String(ts || "") < launch && sameRate(current[key], DEFAULT_CODEX_RATES[key])) {
      delete historical[key];
    }
  }
  for (const { keys, until, rate } of HISTORICAL_RATES) {
    if (String(ts || "") >= until) continue;
    for (const key of keys) {
      // Respect genuine admin overrides; only substitute an unchanged shipped default.
      if (sameRate(current[key], DEFAULT_CODEX_RATES[key])) historical[key] = rate;
    }
  }
  return historical;
}

export function pendingCodexPricingRefresh(db, { basis = CODEX_PRICING_BASIS } = {}) {
  const appliedBasis = String(db.prepare("SELECT value FROM _meta WHERE key = ?").get(CODEX_PRICING_META_KEY)?.value || "");
  if (appliedBasis !== basis) return { pending: true, appliedBasis, basis };
  // A manual refresh can race an older daemon that is still recording turns. Once the marker is
  // current, cheaply inspect only components written with another basis and refresh again if one
  // of their models is now priceable. Permanently-unpriced internal pseudo-models stay ignored.
  const stale = db.prepare(
    `SELECT c.model, c.tokens_in, c.tokens_cached, c.tokens_cache_write, c.tokens_out, c.reasoning_tokens,
            u.ts AS usage_ts
       FROM usage_components c
       JOIN usage u ON u.id = c.usage_id
      WHERE u.engine = 'codex' AND u.ts >= ? AND c.pricing_basis != ?`
  ).all(CODEX_PRICING_HISTORY_SINCE, basis);
  const rateableStaleComponent = stale.some((component) => (
    estimateCodexCost(tokenUsage(component), component.model, [], {
      rates: codexRatesAt(component.usage_ts),
    }).costUSD != null
  ));
  return { pending: rateableStaleComponent, appliedBasis, basis };
}

export function buildCodexPricingRefresh({
  db,
  since = CODEX_PRICING_HISTORY_SINCE,
  basis = CODEX_PRICING_BASIS,
} = {}) {
  const components = db.prepare(
    `SELECT c.*, u.ts AS usage_ts
       FROM usage_components c
       JOIN usage u ON u.id = c.usage_id
      WHERE u.engine = 'codex' AND u.ts >= ?
      ORDER BY c.id`
  ).all(since);
  const requests = db.prepare(
    `SELECT r.*
       FROM usage_requests r
       JOIN usage_components c ON c.id = r.component_id
       JOIN usage u ON u.id = c.usage_id
      WHERE u.engine = 'codex' AND u.ts >= ?
      ORDER BY r.component_id, r.request_index`
  ).all(since);
  const requestsByComponent = new Map();
  for (const request of requests) {
    const list = requestsByComponent.get(Number(request.component_id)) || [];
    list.push(request);
    requestsByComponent.set(Number(request.component_id), list);
  }

  const componentUpdates = [];
  const usageCosts = new Map();
  const models = new Map();
  let storedEstimatedValue = 0;
  let repricedEstimatedValue = 0;
  let unpricedComponents = 0;
  for (const component of components) {
    const rates = codexRatesAt(component.usage_ts);
    const detail = requestsByComponent.get(Number(component.id)) || [];
    const requestEvidence = detail.map((request) => ({
      model: request.model || component.model,
      usage: tokenUsage(request),
    }));
    const estimate = estimateCodexCost(tokenUsage(component), component.model, requestEvidence, { rates });
    const requestUpdates = detail.map((request) => ({
      id: Number(request.id),
      costUSD: estimateCodexCost(tokenUsage(request), request.model || component.model, [{
        model: request.model || component.model,
        usage: tokenUsage(request),
      }], { rates }).costUSD,
    }));
    const update = {
      id: Number(component.id),
      usageId: Number(component.usage_id),
      model: String(component.model || ""),
      costUSD: estimate.costUSD,
      costEstimated: estimate.estimated,
      pricingBasis: estimate.estimated ? basis : "unpriced",
      requestUpdates,
    };
    componentUpdates.push(update);

    const usage = usageCosts.get(update.usageId) || { costUSD: 0, pricedComponents: 0 };
    if (update.costUSD != null) {
      usage.costUSD += update.costUSD;
      usage.pricedComponents += 1;
      repricedEstimatedValue += update.costUSD;
    } else {
      unpricedComponents += 1;
    }
    usageCosts.set(update.usageId, usage);

    const model = models.get(update.model) || { components: 0, storedValue: 0, repricedValue: 0, unpricedComponents: 0 };
    model.components += 1;
    if (component.cost_usd != null) {
      const old = Number(component.cost_usd) || 0;
      storedEstimatedValue += old;
      model.storedValue += old;
    }
    if (update.costUSD == null) model.unpricedComponents += 1;
    else model.repricedValue += update.costUSD;
    models.set(update.model, model);
  }

  const usageUpdates = [...usageCosts].map(([id, value]) => ({
    id,
    costUSD: value.pricedComponents ? fixed(value.costUSD) : null,
    costEstimated: value.pricedComponents > 0,
  }));
  const modelSummary = Object.fromEntries([...models].map(([model, value]) => [model, {
    components: value.components,
    storedValue: fixed(value.storedValue),
    repricedValue: fixed(value.repricedValue),
    delta: fixed(value.repricedValue - value.storedValue),
    unpricedComponents: value.unpricedComponents,
  }]));

  return {
    basis,
    since,
    usageRows: usageUpdates.length,
    components: componentUpdates.length,
    requests: requests.length,
    unpricedComponents,
    storedEstimatedValue: fixed(storedEstimatedValue),
    repricedEstimatedValue: fixed(repricedEstimatedValue),
    delta: fixed(repricedEstimatedValue - storedEstimatedValue),
    models: modelSummary,
    componentUpdates,
    usageUpdates,
  };
}

export function summarizeCodexPricingRefresh(plan = {}) {
  const {
    basis = CODEX_PRICING_BASIS,
    since = CODEX_PRICING_HISTORY_SINCE,
    usageRows = 0,
    components = 0,
    requests = 0,
    unpricedComponents = 0,
    storedEstimatedValue = 0,
    repricedEstimatedValue = 0,
    delta = 0,
    models = {},
  } = plan;
  return { basis, since, usageRows, components, requests, unpricedComponents, storedEstimatedValue, repricedEstimatedValue, delta, models };
}

export function applyCodexPricingRefresh(db, plan) {
  const updateRequest = db.prepare("UPDATE usage_requests SET cost_usd = ? WHERE id = ?");
  const updateComponent = db.prepare(
    "UPDATE usage_components SET cost_usd = ?, cost_estimated = ?, pricing_basis = ? WHERE id = ?"
  );
  const updateUsage = db.prepare("UPDATE usage SET cost_usd = ?, cost_estimated = ? WHERE id = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const component of plan.componentUpdates || []) {
      for (const request of component.requestUpdates || []) updateRequest.run(request.costUSD, request.id);
      updateComponent.run(component.costUSD, component.costEstimated ? 1 : 0, component.pricingBasis, component.id);
    }
    for (const usage of plan.usageUpdates || []) updateUsage.run(usage.costUSD, usage.costEstimated ? 1 : 0, usage.id);
    db.prepare(
      "INSERT INTO _meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(CODEX_PRICING_META_KEY, plan.basis || CODEX_PRICING_BASIS);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw error;
  }
  return summarizeCodexPricingRefresh(plan);
}

export async function autoRefreshCodexPricing({ db, makeBackup, log = console } = {}) {
  const handle = db || (await import("../db/index.js")).getDb();
  const state = pendingCodexPricingRefresh(handle);
  if (!state.pending) return { applied: false, basis: state.basis };
  if (state.basis === AUDIT_REQUIRED_BASIS && state.appliedBasis !== state.basis) {
    log.log?.(`[usage] Codex pricing refresh ${state.basis} deferred: audit ledger impact, then explicitly apply with npm run usage:reprice -- --apply`);
    return { applied: false, deferred: true, basis: state.basis };
  }
  const plan = buildCodexPricingRefresh({ db: handle });
  const backupPath = plan.usageRows ? await (makeBackup || backupGatewayDb)() : "";
  const summary = applyCodexPricingRefresh(handle, plan);
  log.log?.(`[usage] Codex pricing refresh ${summary.basis}: ${summary.usageRows} run(s), ${summary.components} component(s), ${summary.requests} request(s); value ${summary.storedEstimatedValue} → ${summary.repricedEstimatedValue}${backupPath ? `; backup ${backupPath}` : ""}`);
  return { applied: true, backupPath, ...summary };
}
