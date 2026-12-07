// Provider subscription quotas, separate from the gateway's token/cost ledger. This reader
// never refreshes credentials or starts an engine turn. Access tokens stay in daemon memory.
import { createHash } from "node:crypto";
import { codexEuLoginHome } from "./channel-codex-paths.js";
import { adapterFor, engineDisplayName } from "../engines/registry.js";
import { HARNESSES, isProviderKind, licenseKindOfId } from "../engines/license-state.js";
import { resolveExtraClaudeProvider } from "../engines/bedrock.js";
import { resolveClaudeLogin } from "./claude-login.js";
import { readDaemonClaudeAccessToken } from "./claude-token-relay.js";
import { resolveCodexLogin, readDaemonCodexAccessToken } from "./codex-token-relay.js";
import { getEnabledEngines, getContainerClaudeOauthToken } from "../config/settings.js";
import { readBoundedBytes } from "../util/bounded-bytes.js";
import {
  FALLBACK_CREDENTIAL_PROVIDER, SUBSCRIPTION_PROVIDERS, normalizeResetCredits, planLabel, publicAccount, subscriptionProvider,
} from "./subscription-providers.ts";

// What each provider protocol does (endpoint, headers, payload projection, follow-up reads and
// credential resolution) is declared once in subscription-providers.ts, keyed by the provider id
// an adapter's manifest declares; this module dispatches on that id and owns the cache.
export {
  claudeUsageUserAgent, codexSubscriptionAccount, codexSubscriptionWorkspace, normalizeResetCredits, planLabel,
} from "./subscription-providers.ts";
const CACHE_MS = 600_000;

export function normalizeSubscriptionUsage(provider, data) {
  const entry = subscriptionProvider(provider);
  if (entry) return entry.normalize(data);
  // A provider no entry declares has no windows and no plan; its resets read the generic way.
  const resetCredits = normalizeResetCredits(data?.rate_limit_reset_credits);
  return { windows: [], plan: "", ...(resetCredits ? { resetCredits } : {}) };
}

export function createDaemonSubscriptionCredentials({ resolveClaude = resolveClaudeLogin, readClaude = readDaemonClaudeAccessToken,
  claudeToken = getContainerClaudeOauthToken, resolveCodex = resolveCodexLogin, readCodex = readDaemonCodexAccessToken,
  euHome = codexEuLoginHome, resolveExtraClaude = resolveExtraClaudeProvider, env = process.env } = {}) {
  const deps = { resolveClaude, readClaude, claudeToken, resolveCodex, readCodex, euHome, resolveExtraClaude, env };
  return (engine, usage) => (subscriptionProvider(usage.provider) || FALLBACK_CREDENTIAL_PROVIDER).credentials(usage, deps);
}
const daemonCredentials = createDaemonSubscriptionCredentials();

// Dependency injection keeps provider fixtures entirely offline and outside real login state.
export function createSubscriptionUsageReader({ credentials = daemonCredentials, engines = getEnabledEngines, adapter = adapterFor, displayName = (engine) => (adapterFor(engine) ? engineDisplayName(engine) : ""), fetchImpl = fetch, now = Date.now, timeoutMs = 10_000 } = {}) {
  const cache = new Map();
  async function readProvider(engine) {
    const manifest = adapter(engine);
    const usage = manifest?.subscriptionUsage;
    const protocol = Object.hasOwn(SUBSCRIPTION_PROVIDERS, usage?.provider || "") ? SUBSCRIPTION_PROVIDERS[usage.provider] : null;
    const base = { account: publicAccount(null), provider: engine, harness: manifest?.cli || "", kind: "unsupported", name: displayName(engine) || manifest?.label || engine, plan: "", windows: [], checkedAt: null, updatedAt: null, stale: false };
    if (!protocol) {
      cache.delete(engine);
      // Say WHY there is nothing to show: a per-channel account and a pay-per-use key have no
      // gateway-wide subscription window at all.
      if (manifest?.channelScoped) return { ...base, status: "unsupported", message: "Each channel signs in with its own account, so there is no gateway-wide quota. The account's own usage page shows its limits." };
      if (isProviderKind(licenseKindOfId(engine)?.id)) return { ...base, kind: "api-key", status: "api-key", message: "Billed per use by its provider, so it has no subscription quota. Token usage and estimated costs are on Overview." };
      return { ...base, status: "unsupported", message: "Subscription quota reporting is not available for this license. Check its provider dashboard for limits and billing." };
    }
    let credential;
    try { credential = credentials(engine, usage); } catch { return { ...base, status: "unavailable", message: "Could not read the gateway login. Check engine settings." }; }
    base.account = publicAccount(credential.account);
    base.kind = credential.kind === "subscription" ? "subscription" : credential.kind === "api-key" ? "api-key" : "none";
    if (credential.kind !== "subscription" || !credential.token) {
      base.account = publicAccount(null);
      cache.delete(engine);
      return { ...base, status: credential.kind === "api-key" ? "api-key" : "not-connected", message: credential.kind === "api-key" ? "API-key billing has no subscription quota. View token usage and estimated costs on Overview." : "No subscription login is available. An administrator can sign it in on the Subscriptions page." };
    }
    base.plan = planLabel(credential.plan);
    if (credential.expiresAt && credential.expiresAt <= now()) {
      cache.delete(engine);
      return { ...base, status: "expired", message: "The access token has expired. The next turn on this license renews it, or an administrator can renew it or sign in again on the Subscriptions page." };
    }
    // Bound to the actual token/account: a login change must never show the previous account's
    // cached usage. Only one entry per harness is retained; hashes never leave this closure.
    const key = createHash("sha256").update(JSON.stringify([credential.token, credential.accountId, credential.plan, credential.source, base.account])).digest("hex");
    let entry = cache.get(engine);
    if (entry?.key === key && entry.pending) return entry.pending;
    if (entry?.key === key && now() - entry.at < entry.ttl) return entry.value;
    const previous = entry?.key === key ? entry.good : null;
    entry = { key, at: 0, value: null, good: previous, pending: null, ttl: CACHE_MS };
    cache.set(engine, entry);
    entry.pending = Promise.resolve().then(async () => {
      const checkedAt = new Date(now()).toISOString();
      let result;
      try {
        const headers = { Authorization: `Bearer ${credential.token}`, Accept: "application/json", "User-Agent": protocol.userAgent(), ...protocol.headers(credential) };
        const response = await fetchImpl(protocol.endpoint, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
        if (!response.ok) {
          // Never pass upstream error text/headers to an API caller or log: it may echo secrets.
          const status = response.status;
          if (status === 429) {
            const retry = response.headers?.get?.("retry-after");
            const retryMs = /^\d+$/.test(retry || "") ? Number(retry) * 1000 : Date.parse(retry) - now();
            if (Number.isFinite(retryMs)) entry.ttl = Math.max(CACHE_MS, Math.min(3_600_000, retryMs));
          }
          await response.body?.cancel?.();
          result = { ...base, status: status === 401 ? "expired" : "unavailable", message: status === 401 ? "The provider rejected this login. An administrator can renew it or sign in again on the Subscriptions page." : status === 403 ? "This login cannot read subscription usage. Check its subscription and usage permissions." : status === 429 ? "The provider is rate limiting usage checks. Try again later." : "The provider could not return usage. Try again later." };
        } else {
          const bytes = await readBoundedBytes(response, 256 * 1024);
          const payload = JSON.parse(bytes.toString("utf8"));
          const normalized = protocol.normalize(payload);
          // Follow-up reads bound to the same bearer (account identity, reset details): a failure
          // there never hides valid quota windows or leaks a response body.
          await protocol.enrich({ base, payload, credential, headers, fetchImpl, timeoutMs, normalized });
          result = { ...base, ...normalized, plan: normalized.plan || base.plan, status: normalized.windows.length ? "ok" : "unavailable", message: normalized.windows.length ? "" : "The provider returned no supported usage windows." };
        }
      } catch {
        result = { ...base, status: "unavailable", message: "Could not reach the provider or read its usage response. Try again later." };
      }
      result.checkedAt = checkedAt;
      if (result.status === "ok") {
        result.updatedAt = checkedAt;
        entry.good = result;
      } else if (result.status === "expired") {
        entry.good = null;
      } else if (previous && result.status !== "expired") {
        result = { ...result, windows: previous.windows, account: previous.account, plan: previous.plan, ...(previous.resetCredits ? { resetCredits: previous.resetCredits } : {}), updatedAt: previous.updatedAt, stale: true };
      }
      entry.at = now();
      entry.value = result;
      entry.pending = null;
      return result;
    });
    return entry.pending;
  }
  /** @returns {Promise<{ subscriptions: any[], refreshAfterSeconds: number, harnesses?: Array<{ id: string, label: string, shortLabel: string }> }>} */
  return async () => {
    const enabled = [...new Set(engines())];
    for (const engine of cache.keys()) if (!enabled.includes(engine)) cache.delete(engine);
    // The harnesses' names, for the pages that head their groups with them: the harness label and
    // the shorter one its own adapter ships with (from the harness list, never written in a page).
    const harnesses = HARNESSES.map((entry) => ({ id: entry.id, label: entry.label, shortLabel: adapter(entry.id)?.label || entry.label }));
    return { subscriptions: await Promise.all(enabled.map(readProvider)), refreshAfterSeconds: CACHE_MS / 1000, harnesses };
  };
}

// One daemon-wide cache for admin and every Activity viewer, including manual refreshes.
// Keep this singleton: constructing a reader per request defeats caching and coalescing.
export const readSubscriptionUsage = createSubscriptionUsageReader();
