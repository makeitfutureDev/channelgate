// Provider subscription quotas, separate from the gateway's token/cost ledger. This reader
// never refreshes credentials or starts an engine turn. Access tokens stay in daemon memory.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { codexEuLoginHome } from "./channel-codex-paths.js";
import { adapterFor, engineDisplayName } from "../engines/registry.js";
import { isProviderKind, licenseKindOfId, licenseLoginHome } from "../engines/license-state.js";
import { BEDROCK_ENGINE_ID, resolveExtraClaudeProvider } from "../engines/bedrock.js";
import { resolveClaudeLogin } from "./claude-login.js";
import { readDaemonClaudeAccessToken } from "./claude-token-relay.js";
import { resolveCodexLogin, readDaemonCodexAccessToken } from "./codex-token-relay.js";
import { getEnabledEngines, getContainerClaudeOauthToken } from "../config/settings.js";
import { readBoundedBytes } from "../util/bounded-bytes.js";

const ENDPOINTS = Object.freeze({
  claude: "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
  codex: "https://chatgpt.com/backend-api/wham/usage",
});
const CODEX_ACCOUNTS_ENDPOINT = "https://chatgpt.com/backend-api/wham/accounts/check";
const CLAUDE_PROFILE_ENDPOINT = "https://api.anthropic.com/api/oauth/profile";
const CODEX_RESETS_ENDPOINT = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CACHE_MS = 600_000;
const text = (value) => typeof value === "string" ? value.slice(0, 80) : "";
const percent = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
// A provider's raw plan id ("self_serve_business_prolite") as words a badge can show.
export function planLabel(value) {
  const raw = text(value).trim();
  if (!raw || /\s/.test(raw) || !/[_-]|^[a-z0-9]+$/.test(raw)) return raw;
  const words = raw.replace(/^self_serve_/i, "").split(/[_-]+/).filter(Boolean);
  const known = { prolite: "Pro Lite", edu: "Education", k12: "K-12" };
  return words.map((word) => known[word.toLowerCase()] || word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(" ");
}
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

const identityText = (value, max = 160) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, max) : "";
function publicAccount(value) {
  return { email: identityText(value?.email, 254), workspace: identityText(value?.workspace) };
}
function tokenClaims(token) {
  try {
    const payload = String(token || "").split(".")[1];
    return payload && payload.length <= 64 * 1024 ? JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) : null;
  } catch { return null; }
}
// Display facts only. Claims are never authentication authority, and an unselected/default
// organization must not be labelled as the selected ChatGPT workspace.
export function codexSubscriptionAccount(current) {
  const access = tokenClaims(current?.token), id = tokenClaims(current?.idToken);
  const auth = access?.["https://api.openai.com/auth"];
  const idAuth = id?.["https://api.openai.com/auth"];
  const selected = current?.accountId || auth?.chatgpt_account_id;
  const sameLogin = access?.sub && id?.sub === access.sub && idAuth?.chatgpt_account_id === selected;
  const organization = sameLogin && Array.isArray(idAuth?.organizations)
    ? idAuth.organizations.find((entry) => entry?.id === selected) : null;
  return publicAccount({ email: access?.email || access?.["https://api.openai.com/profile"]?.email || (sameLogin ? id?.email : ""), workspace: organization?.title });
}

export function codexSubscriptionWorkspace(payload, accountId) {
  if (typeof accountId !== "string" || !accountId) return "";
  if (Array.isArray(payload?.accounts)) {
    const matches = payload.accounts.slice(0, 100).filter((account) => account?.id === accountId);
    return matches.length === 1 ? identityText(matches[0].name) : "";
  }
  if (!payload?.accounts || typeof payload.accounts !== "object") return "";
  const matches = Object.values(payload.accounts).slice(0, 100).map((entry) => entry?.account).filter((account) => account?.account_id === accountId);
  return matches.length === 1 ? identityText(matches[0].name) : "";
}

// Anthropic answers the reset-grant block (`cedar_ember`) only to the Claude Code CLI surface at a
// current version: any other User-Agent gets `eligible:false` with no grants (reason "surface" or
// "cli_version"). The login is a Claude Code login, so the read identifies itself as the CLI the
// gateway runs — the image's pinned version, which is bumped with every toolchain update.
const CLAUDE_CLI_FALLBACK_VERSION = "2.1.318";
export function claudeUsageUserAgent(versionsJson) {
  let version = "";
  try { version = JSON.parse(versionsJson)?.npm?.["@anthropic-ai/claude-code"]; } catch { /* fall back below */ }
  return `claude-cli/${typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version : CLAUDE_CLI_FALLBACK_VERSION} (external, cli)`;
}
let claudeUserAgent;
function daemonClaudeUserAgent() {
  if (claudeUserAgent === undefined) {
    let raw = "";
    try { raw = readFileSync(new URL("../../containers/versions.json", import.meta.url), "utf8"); } catch { /* fallback version */ }
    claudeUserAgent = claudeUsageUserAgent(raw);
  }
  return claudeUserAgent;
}

// The official Claude CLI reads this optional grant projection from the usage response. A block
// the provider marks ineligible says nothing about the account's resets, so it is not "0".
function normalizeClaudeResets(status) {
  if (!status || status.eligible === false || !Array.isArray(status.grants)) return null;
  const available = status.grants.slice(0, 100).filter((grant) => grant && count(grant.resets_left) !== null && grant.resets_left > 0);
  const total = available.reduce((sum, grant) => sum + grant.resets_left, 0);
  if (!Number.isSafeInteger(total)) return null;
  // One row per kind, expiry and state, as the provider's own usage page groups them
  // ("Fable reset · 2 · all expire …"); the provider's promotional labels are not shown.
  const rows = new Map();
  for (const grant of available) {
    const clears = Array.isArray(grant.clears) ? grant.clears : [];
    const session = clears.includes("five_hour"), weekly = clears.some((key) => key !== "five_hour");
    const kind = grant.gives_back_weekly === true ? "fable" : ["session", "weekly", "full"].includes(grant.type) ? grant.type : session && weekly ? "full" : session ? "session" : weekly ? "weekly" : "unknown";
    const label = { session: "5-hour reset", weekly: "Weekly reset", full: "Full reset", fable: "Fable reset" }[kind] || text(grant.label) || "Usage reset";
    const row = { label, expiresAt: iso(grant.ends_at), remaining: grant.resets_left, paused: grant.paused === true, usableNow: grant.usable_now === true };
    const key = JSON.stringify([row.label, row.expiresAt, row.paused, row.usableNow]);
    const existing = rows.get(key);
    if (existing) existing.remaining += row.remaining; else rows.set(key, row);
  }
  return { available: total, resets: [...rows.values()] };
}

export function normalizeResetCredits(data) {
  if (count(data?.available_count) === null) return null;
  const resets = (Array.isArray(data.credits) ? data.credits : []).slice(0, 100)
    .filter((credit) => credit?.status === "available")
    .map((credit) => ({ label: text(credit.title) || (credit.reset_type === "codex_rate_limits" ? "Full reset" : "Usage reset"), expiresAt: iso(credit.expires_at) }));
  return { available: data.available_count, resets };
}

function iso(value) {
  if (value == null || value === "") return null;
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : null;
}

export function normalizeSubscriptionUsage(provider, data) {
  const windows = [];
  if (provider === "claude") {
    for (const [key, label] of Object.entries({ five_hour: "Current session (5 hours)", seven_day: "Weekly · all models", seven_day_fable: "Weekly · Fable", seven_day_opus: "Weekly · Opus", seven_day_sonnet: "Weekly · Sonnet", seven_day_oauth_apps: "Weekly · OAuth apps", seven_day_cowork: "Weekly · Cowork", seven_day_overage_included: "Weekly · included overage" })) {
      const window = data?.[key];
      if (percent(window?.utilization) !== null) windows.push({ id: key, label, usedPercent: percent(window.utilization), resetsAt: iso(window.resets_at) });
    }
    // Current Claude payloads include model-scoped limits here rather than a new flat key.
    // Project only known window kinds, bounded display names and numeric percentages.
    const indexed = new Map(windows.map((window) => [window.id, window]));
    for (const limit of (Array.isArray(data?.limits) ? data.limits : []).slice(0, 50)) {
      const usedPercent = percent(limit?.percent);
      if (usedPercent === null) continue;
      const model = text(limit.scope?.model?.display_name);
      const scoped = limit.kind === "weekly_scoped" && model;
      const id = limit.kind === "session" ? "five_hour" : limit.kind === "weekly_all" ? "seven_day" : scoped ? `seven_day_${model.toLowerCase().replace(/[^a-z0-9]+/g, "_")}` : "";
      if (!id) continue;
      indexed.set(id, { id, label: scoped ? `Weekly · ${model}` : id === "five_hour" ? "Current session (5 hours)" : "Weekly · all models", usedPercent, resetsAt: iso(limit.resets_at) });
    }
    windows.splice(0, windows.length, ...indexed.values());
  } else if (provider === "codex") {
    const groups = [["rate_limit", "", data?.rate_limit], ["code_review_rate_limit", "Code review · ", data?.code_review_rate_limit]];
    if (Array.isArray(data?.additional_rate_limits)) {
      data.additional_rate_limits.slice(0, 50).forEach((limit, index) => {
        groups.push([`additional_${index}`, `${text(limit?.limit_name) || text(limit?.metered_feature) || "Additional limit"} · `, limit?.rate_limit]);
      });
    }
    for (const [group, prefix, limits] of groups) {
      for (const key of ["primary_window", "secondary_window"]) {
        const window = limits?.[key];
        if (percent(window?.used_percent) === null) continue;
        const seconds = window.limit_window_seconds;
        const duration = seconds === 18_000 ? "5 hours" : seconds === 604_800 ? "Weekly" : typeof seconds === "number" && seconds > 0 ? `${Math.round(seconds / 60)} minutes` : key === "primary_window" ? "Primary limit" : "Secondary limit";
        windows.push({ id: `${group}_${key}`, label: prefix + duration, usedPercent: percent(window.used_percent), resetsAt: iso(window.reset_at) });
      }
    }
  }
  const resetCredits = provider === "claude" ? normalizeClaudeResets(data?.cedar_ember) : normalizeResetCredits(data?.rate_limit_reset_credits);
  return { windows, plan: provider === "codex" ? planLabel(data?.plan_type) : "", ...(resetCredits ? { resetCredits } : {}) };
}

export function createDaemonSubscriptionCredentials({ resolveClaude = resolveClaudeLogin, readClaude = readDaemonClaudeAccessToken,
  claudeToken = getContainerClaudeOauthToken, resolveCodex = resolveCodexLogin, readCodex = readDaemonCodexAccessToken,
  euHome = codexEuLoginHome, resolveExtraClaude = resolveExtraClaudeProvider, env = process.env } = {}) {
  const claudePlan = (current) => current?.subscriptionType === "max" && /max_(5|20)x$/.test(current?.rateLimitTier || "") ? `Max ${current.rateLimitTier.match(/max_(5|20)x$/)[1]}x` : current?.subscriptionType || "";
  return (engine, usage) => {
    // A dedicated Claude sign-in — Claude Extra or an admin-added Claude license — reports ITS
    // account's windows, read from its own directory and never from the gateway's login.
    if (usage.provider === "claude" && usage.login) {
      const licensed = licenseKindOfId(usage.login)?.id === "claude-login";
      if (!licensed && usage.login !== BEDROCK_ENGINE_ID) return { kind: "none" };
      const provider = licensed ? resolveExtraClaude({ configDir: licenseLoginHome(usage.login) }) : resolveExtraClaude();
      if (provider?.kind === "bedrock" && !licensed) return { kind: provider.configured ? "api-key" : "none" };
      if (provider?.kind !== "subscription" || !provider.configured || !provider.login?.file) return { kind: "none" };
      const current = readClaude(provider.login.file);
      return { kind: "subscription", token: current?.token || "", expiresAt: current?.expiresAt || 0, plan: claudePlan(current), source: usage.login, profile: "claude" };
    }
    if (usage.provider === "claude") {
      const login = resolveClaude();
      if (login.kind === "api-key" || login.kind === "none") return { kind: login.kind };
      const current = login.kind === "settings" ? { token: claudeToken() } : readClaude(login);
      return { kind: "subscription", token: current?.token || "", expiresAt: current?.expiresAt || 0, plan: claudePlan(current), source: login.kind, profile: "claude" };
    }
    // A dedicated login — Codex EU or an admin-added Codex license — reports ITS account's windows.
    const licensed = licenseKindOfId(usage.login)?.id === "codex-login";
    const dedicated = usage.login === "codex-eu" || licensed;
    const login = resolveCodex(dedicated ? { env: {}, candidates: [path.join(licensed ? licenseLoginHome(usage.login) : euHome(), "auth.json")] } : {});
    if (dedicated && login.kind !== "chatgpt") return { kind: "none" };
    if (login.kind !== "chatgpt") return { kind: login.kind === "none" && env.OPENAI_API_KEY ? "api-key" : login.kind };
    const current = readCodex(login);
    return { kind: "subscription", token: current?.token || "", expiresAt: current?.expiresAt || 0, plan: current?.planType || "", accountId: current?.accountId || "", source: dedicated ? usage.login : "chatgpt", account: codexSubscriptionAccount(current), profile: "codex" };
  };
}
const daemonCredentials = createDaemonSubscriptionCredentials();

// Dependency injection keeps provider fixtures entirely offline and outside real login state.
export function createSubscriptionUsageReader({ credentials = daemonCredentials, engines = getEnabledEngines, adapter = adapterFor, displayName = (engine) => (adapterFor(engine) ? engineDisplayName(engine) : ""), fetchImpl = fetch, now = Date.now, timeoutMs = 10_000 } = {}) {
  const cache = new Map();
  async function readProvider(engine) {
    const manifest = adapter(engine);
    const usage = manifest?.subscriptionUsage;
    const provider = usage?.provider;
    const base = { account: publicAccount(null), provider: engine, harness: manifest?.cli || "", kind: "unsupported", name: displayName(engine) || manifest?.label || engine, plan: "", windows: [], checkedAt: null, updatedAt: null, stale: false };
    if (!Object.hasOwn(ENDPOINTS, provider || "")) {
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
        const headers = { Authorization: `Bearer ${credential.token}`, Accept: "application/json", "User-Agent": provider === "claude" ? daemonClaudeUserAgent() : "ChannelGate/subscription-usage" };
        if (provider === "claude") headers["anthropic-beta"] = "oauth-2025-04-20";
        if (provider === "codex" && credential.accountId) headers["ChatGPT-Account-Id"] = credential.accountId;
        const response = await fetchImpl(ENDPOINTS[provider], { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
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
          const normalized = normalizeSubscriptionUsage(provider, payload);
          // /usage returns the identity of this exact authenticated Codex request. Prefer it to
          // a saved ID-token email, and never publish the provider's account/user identifiers.
          if (provider === "codex" && typeof payload?.email === "string") base.account = publicAccount({ ...base.account, email: payload.email });
          if (provider === "codex" && credential.profile === "codex" && credential.accountId) {
            try {
              const accountsResponse = await fetchImpl(CODEX_ACCOUNTS_ENDPOINT, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
              if (accountsResponse.ok) {
                const accountBytes = await readBoundedBytes(accountsResponse, 256 * 1024);
                const workspace = codexSubscriptionWorkspace(JSON.parse(accountBytes.toString("utf8")), credential.accountId);
                if (workspace) base.account = publicAccount({ ...base.account, workspace });
              } else await accountsResponse.body?.cancel?.();
            } catch { /* Email and quotas remain available when workspace metadata cannot be read. */ }
          }
          if (provider === "claude" && credential.profile === "claude") {
            try {
              const profileResponse = await fetchImpl(CLAUDE_PROFILE_ENDPOINT, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
              if (profileResponse.ok) {
                const profileBytes = await readBoundedBytes(profileResponse, 256 * 1024);
                const profile = JSON.parse(profileBytes.toString("utf8"));
                // This profile is bound to the same bearer used for usage, including setup-token
                // logins. Do not substitute the operator's possibly unrelated saved CLI account.
                base.account = publicAccount({ email: profile?.account?.email, workspace: profile?.organization?.name });
              } else await profileResponse.body?.cancel?.();
            } catch { /* Valid quota data remains usable when account metadata is unavailable. */ }
          }
          // Reset allowances have a separate read-only endpoint. A failure there must never
          // hide valid quota windows or leak a response body. Share the main per-harness cache.
          if (provider === "codex" && normalized.resetCredits?.available > 0) {
            try {
              const resetResponse = await fetchImpl(CODEX_RESETS_ENDPOINT, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
              if (resetResponse.ok) {
                const resetBytes = await readBoundedBytes(resetResponse, 256 * 1024);
                const details = normalizeResetCredits(JSON.parse(resetBytes.toString("utf8")));
                if (details) normalized.resetCredits = details;
              } else await resetResponse.body?.cancel?.();
            } catch { /* The usage summary still reports the available count. */ }
          }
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
  return async () => {
    const enabled = [...new Set(engines())];
    for (const engine of cache.keys()) if (!enabled.includes(engine)) cache.delete(engine);
    return { subscriptions: await Promise.all(enabled.map(readProvider)), refreshAfterSeconds: CACHE_MS / 1000 };
  };
}

// One daemon-wide cache for admin and every Activity viewer, including manual refreshes.
// Keep this singleton: constructing a reader per request defeats caching and coalescing.
export const readSubscriptionUsage = createSubscriptionUsageReader();
