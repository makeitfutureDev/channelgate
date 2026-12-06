// The provider protocols that read a subscription login's quota, keyed by the provider id an
// engine adapter declares in its manifest (`subscriptionUsage: { provider, login? }`). The usage
// reader (subscription-usage.js) dispatches on that id through this ONE table instead of naming a
// harness; the Subscriptions page's sign-in targets are keyed the same way in subscription-signin.ts.
// Every provider id a registered adapter declares has an entry here and every entry is declared by
// some adapter (test/subscription-providers.test.ts). Access tokens stay in daemon memory, and no
// upstream body or header is ever passed on.
import { readFileSync } from "node:fs";
import path from "node:path";
import { licenseKindOfId, licenseLoginHome } from "../engines/license-state.js";
import { BEDROCK_ENGINE_ID } from "../engines/bedrock.js";
import { readBoundedBytes } from "../util/bounded-bytes.js";

// Provider payloads and login records are untrusted, loosely shaped JSON: every field is checked
// where it is read.
type Loose = Record<string, any>;
type Fetch = (url: string, init: Loose) => Promise<Response>;
export type SubscriptionUsage = { provider: string; login?: string };
export type UsageWindow = { id: string; label: string; usedPercent: number | null; resetsAt: string | null };
export type ResetCredits = { available: number; resets: Loose[] };
export type NormalizedUsage = { windows: UsageWindow[]; plan: string; resetCredits?: ResetCredits };
// The daemon's login resolvers, injected by createDaemonSubscriptionCredentials (tests fake them).
export type CredentialDeps = {
  resolveClaude: () => Loose;
  readClaude: (login: unknown) => Loose | null | undefined;
  claudeToken: () => unknown;
  resolveCodex: (options: Loose) => Loose;
  readCodex: (login: Loose) => Loose | null | undefined;
  euHome: () => string;
  resolveExtraClaude: (options?: Loose) => Loose | null | undefined;
  env: Record<string, string | undefined>;
};
export type EnrichInput = {
  base: Loose; payload: Loose; credential: Loose; headers: Record<string, string>;
  fetchImpl: Fetch; timeoutMs: number; normalized: NormalizedUsage;
};
export type SubscriptionProvider = {
  endpoint: string;
  userAgent: () => string;
  headers: (credential: Loose) => Record<string, string>;
  normalize: (data: Loose) => NormalizedUsage;
  // Reads after the usage answer (account identity, reset details) into `base` and `normalized`.
  enrich: (input: EnrichInput) => Promise<void>;
  credentials: (usage: SubscriptionUsage, deps: CredentialDeps) => Loose;
};

const CODEX_ACCOUNTS_ENDPOINT = "https://chatgpt.com/backend-api/wham/accounts/check";
const CLAUDE_PROFILE_ENDPOINT = "https://api.anthropic.com/api/oauth/profile";
const CODEX_RESETS_ENDPOINT = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const text = (value: unknown) => typeof value === "string" ? value.slice(0, 80) : "";
const percent = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
// A provider's raw plan id ("self_serve_business_prolite") as words a badge can show.
export function planLabel(value: unknown): string {
  const raw = text(value).trim();
  if (!raw || /\s/.test(raw) || !/[_-]|^[a-z0-9]+$/.test(raw)) return raw;
  const words = raw.replace(/^self_serve_/i, "").split(/[_-]+/).filter(Boolean);
  const known: Record<string, string> = { prolite: "Pro Lite", edu: "Education", k12: "K-12" };
  return words.map((word) => known[word.toLowerCase()] || word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(" ");
}
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;

const identityText = (value: unknown, max = 160) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, max) : "";
export function publicAccount(value: Loose | null | undefined) {
  return { email: identityText(value?.email, 254), workspace: identityText(value?.workspace) };
}
function tokenClaims(token: unknown): Loose | null {
  try {
    const payload = String(token || "").split(".")[1];
    return payload && payload.length <= 64 * 1024 ? JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) : null;
  } catch { return null; }
}
// Display facts only. Claims are never authentication authority, and an unselected/default
// organization must not be labelled as the selected ChatGPT workspace.
export function codexSubscriptionAccount(current: Loose | null | undefined) {
  const access = tokenClaims(current?.token), id = tokenClaims(current?.idToken);
  const auth = access?.["https://api.openai.com/auth"];
  const idAuth = id?.["https://api.openai.com/auth"];
  const selected = current?.accountId || auth?.chatgpt_account_id;
  const sameLogin = access?.sub && id?.sub === access.sub && idAuth?.chatgpt_account_id === selected;
  const organization = sameLogin && Array.isArray(idAuth?.organizations)
    ? idAuth.organizations.find((entry: Loose) => entry?.id === selected) : null;
  return publicAccount({ email: access?.email || access?.["https://api.openai.com/profile"]?.email || (sameLogin ? id?.email : ""), workspace: organization?.title });
}

export function codexSubscriptionWorkspace(payload: Loose | null | undefined, accountId: unknown): string {
  if (typeof accountId !== "string" || !accountId) return "";
  if (Array.isArray(payload?.accounts)) {
    const matches = payload.accounts.slice(0, 100).filter((account: Loose) => account?.id === accountId);
    return matches.length === 1 ? identityText(matches[0].name) : "";
  }
  if (!payload?.accounts || typeof payload.accounts !== "object") return "";
  const matches = Object.values(payload.accounts as Record<string, Loose>).slice(0, 100).map((entry) => entry?.account).filter((account) => account?.account_id === accountId);
  return matches.length === 1 ? identityText(matches[0].name) : "";
}

// Anthropic answers the reset-grant block (`cedar_ember`) only to the Claude Code CLI surface at a
// current version: any other User-Agent gets `eligible:false` with no grants (reason "surface" or
// "cli_version"). The login is a Claude Code login, so the read identifies itself as the CLI the
// gateway runs — the image's pinned version, which is bumped with every toolchain update.
const CLAUDE_CLI_FALLBACK_VERSION = "2.1.318";
export function claudeUsageUserAgent(versionsJson: string): string {
  let version: unknown = "";
  try { version = JSON.parse(versionsJson)?.npm?.["@anthropic-ai/claude-code"]; } catch { /* fall back below */ }
  return `claude-cli/${typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version : CLAUDE_CLI_FALLBACK_VERSION} (external, cli)`;
}
let claudeUserAgent: string | undefined;
function daemonClaudeUserAgent(): string {
  if (claudeUserAgent === undefined) {
    let raw = "";
    try { raw = readFileSync(new URL("../../containers/versions.json", import.meta.url), "utf8"); } catch { /* fallback version */ }
    claudeUserAgent = claudeUsageUserAgent(raw);
  }
  return claudeUserAgent;
}

// The official Claude CLI reads this optional grant projection from the usage response. A block
// the provider marks ineligible says nothing about the account's resets, so it is not "0".
function normalizeClaudeResets(status: Loose | null | undefined): ResetCredits | null {
  if (!status || status.eligible === false || !Array.isArray(status.grants)) return null;
  const available = status.grants.slice(0, 100).filter((grant: Loose) => grant && count(grant.resets_left) !== null && grant.resets_left > 0);
  const total = available.reduce((sum: number, grant: Loose) => sum + grant.resets_left, 0);
  if (!Number.isSafeInteger(total)) return null;
  // One row per kind, expiry and state, as the provider's own usage page groups them
  // ("Fable reset · 2 · all expire …"); the provider's promotional labels are not shown.
  const rows = new Map<string, Loose>();
  for (const grant of available) {
    const clears: unknown[] = Array.isArray(grant.clears) ? grant.clears : [];
    const session = clears.includes("five_hour"), weekly = clears.some((key) => key !== "five_hour");
    const kind = grant.gives_back_weekly === true ? "fable" : ["session", "weekly", "full"].includes(grant.type) ? grant.type : session && weekly ? "full" : session ? "session" : weekly ? "weekly" : "unknown";
    const label = ({ session: "5-hour reset", weekly: "Weekly reset", full: "Full reset", fable: "Fable reset" } as Record<string, string>)[kind] || text(grant.label) || "Usage reset";
    const row = { label, expiresAt: iso(grant.ends_at), remaining: grant.resets_left, paused: grant.paused === true, usableNow: grant.usable_now === true };
    const key = JSON.stringify([row.label, row.expiresAt, row.paused, row.usableNow]);
    const existing = rows.get(key);
    if (existing) existing.remaining += row.remaining; else rows.set(key, row);
  }
  return { available: total, resets: [...rows.values()] };
}

export function normalizeResetCredits(data: Loose | null | undefined): ResetCredits | null {
  if (count(data?.available_count) === null) return null;
  const resets = (Array.isArray(data!.credits) ? data!.credits : []).slice(0, 100)
    .filter((credit: Loose) => credit?.status === "available")
    .map((credit: Loose) => ({ label: text(credit.title) || (credit.reset_type === "codex_rate_limits" ? "Full reset" : "Usage reset"), expiresAt: iso(credit.expires_at) }));
  return { available: data!.available_count, resets };
}

function iso(value: unknown): string | null {
  if (value == null || value === "") return null;
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value as string);
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : null;
}

const claudePlan = (current: Loose | null | undefined) => current?.subscriptionType === "max" && /max_(5|20)x$/.test(current?.rateLimitTier || "") ? `Max ${current.rateLimitTier.match(/max_(5|20)x$/)[1]}x` : current?.subscriptionType || "";

// Anthropic's OAuth usage protocol (a Claude Code login).
function claudeProvider(id: string): SubscriptionProvider {
  return {
    endpoint: "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
    userAgent: daemonClaudeUserAgent,
    headers: () => ({ "anthropic-beta": "oauth-2025-04-20" }),
    normalize(data) {
      const windows: UsageWindow[] = [];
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
      const resetCredits = normalizeClaudeResets(data?.cedar_ember);
      return { windows, plan: "", ...(resetCredits ? { resetCredits } : {}) };
    },
    async enrich({ base, credential, headers, fetchImpl, timeoutMs }) {
      if (credential.profile !== id) return;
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
    },
    credentials(usage, { resolveClaude, readClaude, claudeToken, resolveExtraClaude }) {
      // A dedicated Claude sign-in — Claude Extra or an admin-added Claude license — reports ITS
      // account's windows, read from its own directory and never from the gateway's login.
      if (usage.login) {
        const licensed = licenseKindOfId(usage.login)?.id === "claude-login";
        if (!licensed && usage.login !== BEDROCK_ENGINE_ID) return { kind: "none" };
        const provider = licensed ? resolveExtraClaude({ configDir: licenseLoginHome(usage.login) }) : resolveExtraClaude();
        if (provider?.kind === "bedrock" && !licensed) return { kind: provider.configured ? "api-key" : "none" };
        if (provider?.kind !== "subscription" || !provider.configured || !provider.login?.file) return { kind: "none" };
        const current = readClaude(provider.login.file);
        return { kind: "subscription", token: current?.token || "", expiresAt: current?.expiresAt || 0, plan: claudePlan(current), source: usage.login, profile: id };
      }
      const login = resolveClaude();
      if (login.kind === "api-key" || login.kind === "none") return { kind: login.kind };
      const current = login.kind === "settings" ? { token: claudeToken() } : readClaude(login);
      return { kind: "subscription", token: current?.token || "", expiresAt: current?.expiresAt || 0, plan: claudePlan(current), source: login.kind, profile: id };
    },
  };
}

// ChatGPT's usage protocol (a Codex sign-in with ChatGPT).
function codexProvider(id: string): SubscriptionProvider {
  return {
    endpoint: "https://chatgpt.com/backend-api/wham/usage",
    userAgent: () => "ChannelGate/subscription-usage",
    headers: (credential): Record<string, string> => credential.accountId ? { "ChatGPT-Account-Id": credential.accountId } : {},
    normalize(data) {
      const windows: UsageWindow[] = [];
      const groups: [string, string, Loose | undefined][] = [["rate_limit", "", data?.rate_limit], ["code_review_rate_limit", "Code review · ", data?.code_review_rate_limit]];
      if (Array.isArray(data?.additional_rate_limits)) {
        data.additional_rate_limits.slice(0, 50).forEach((limit: Loose, index: number) => {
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
      const resetCredits = normalizeResetCredits(data?.rate_limit_reset_credits);
      return { windows, plan: planLabel(data?.plan_type), ...(resetCredits ? { resetCredits } : {}) };
    },
    async enrich({ base, payload, credential, headers, fetchImpl, timeoutMs, normalized }) {
      // /usage returns the identity of this exact authenticated Codex request. Prefer it to
      // a saved ID-token email, and never publish the provider's account/user identifiers.
      if (typeof payload?.email === "string") base.account = publicAccount({ ...base.account, email: payload.email });
      if (credential.profile === id && credential.accountId) {
        try {
          const accountsResponse = await fetchImpl(CODEX_ACCOUNTS_ENDPOINT, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
          if (accountsResponse.ok) {
            const accountBytes = await readBoundedBytes(accountsResponse, 256 * 1024);
            const workspace = codexSubscriptionWorkspace(JSON.parse(accountBytes.toString("utf8")), credential.accountId);
            if (workspace) base.account = publicAccount({ ...base.account, workspace });
          } else await accountsResponse.body?.cancel?.();
        } catch { /* Email and quotas remain available when workspace metadata cannot be read. */ }
      }
      // Reset allowances have a separate read-only endpoint. A failure there must never
      // hide valid quota windows or leak a response body. Share the main per-harness cache.
      if ((normalized.resetCredits?.available ?? 0) > 0) {
        try {
          const resetResponse = await fetchImpl(CODEX_RESETS_ENDPOINT, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
          if (resetResponse.ok) {
            const resetBytes = await readBoundedBytes(resetResponse, 256 * 1024);
            const details = normalizeResetCredits(JSON.parse(resetBytes.toString("utf8")));
            if (details) normalized.resetCredits = details;
          } else await resetResponse.body?.cancel?.();
        } catch { /* The usage summary still reports the available count. */ }
      }
    },
    credentials(usage, { resolveCodex, readCodex, euHome, env }) {
      // A dedicated login — Codex EU or an admin-added Codex license — reports ITS account's windows.
      const licensed = licenseKindOfId(usage.login)?.id === "codex-login";
      const dedicated = usage.login === "codex-eu" || licensed;
      const login = resolveCodex(dedicated ? { env: {}, candidates: [path.join(licensed ? licenseLoginHome(usage.login!) : euHome(), "auth.json")] } : {});
      if (dedicated && login.kind !== "chatgpt") return { kind: "none" };
      if (login.kind !== "chatgpt") return { kind: login.kind === "none" && env.OPENAI_API_KEY ? "api-key" : login.kind };
      const current = readCodex(login);
      return { kind: "subscription", token: current?.token || "", expiresAt: current?.expiresAt || 0, plan: current?.planType || "", accountId: current?.accountId || "", source: dedicated ? usage.login : "chatgpt", account: codexSubscriptionAccount(current), profile: id };
    },
  };
}

// Keyed by the provider ids the manifests declare; each entry is built with its own id.
const BUILDERS = { claude: claudeProvider, codex: codexProvider };
export type SubscriptionProviderId = keyof typeof BUILDERS;
export const SUBSCRIPTION_PROVIDERS: Readonly<Record<SubscriptionProviderId, Readonly<SubscriptionProvider>>> = Object.freeze(
  Object.fromEntries(Object.entries(BUILDERS).map(([id, build]) => [id, Object.freeze(build(id))])) as Record<SubscriptionProviderId, SubscriptionProvider>,
);

// The table entry a declared provider id names, or null (an own-property lookup only).
export function subscriptionProvider(provider: unknown): Readonly<SubscriptionProvider> | null {
  return typeof provider === "string" && Object.hasOwn(SUBSCRIPTION_PROVIDERS, provider)
    ? SUBSCRIPTION_PROVIDERS[provider as SubscriptionProviderId] : null;
}

// Before the table, credential resolution treated every provider that is not Claude's as Codex's;
// a provider id no entry declares keeps resolving that way.
export const FALLBACK_CREDENTIAL_PROVIDER: Readonly<SubscriptionProvider> = SUBSCRIPTION_PROVIDERS.codex;
