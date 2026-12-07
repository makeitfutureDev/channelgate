// Characterization of the subscription-quota reader and the Subscriptions page's sign-in targets
// over every engine, recorded from the code as it stood before the harness names are taken out of
// src/gateway/subscription-usage.js and subscription-signin.ts. The engine table is every
// registered engine, one license of each kind, two ids of deleted licenses, "" and an unknown id.
// No provider is contacted and no login is read or started: credentials and transport are fakes.
//
// Layout rule: every call into the code under test goes through the `adapter` block below. A
// later slice that changes a signature edits ONLY that block; the expected values are literals
// recorded from the unchanged code and are never recomputed or edited.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

const scratch = String(ensureTestEnv());
// The module builds a default reader at import; keep any transport it captured offline.
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Provider networking is disabled in this fixture"); };
type Loose = Record<string, any>;
const subscriptionUsage: Loose = await import("../src/gateway/subscription-usage.js");
globalThis.fetch = realFetch;
const signIn: Loose = await import("../src/gateway/subscription-signin.ts");
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");

// ── adapter: the only block a later slice may edit ─────────────────────────────────────────────
const adapter = {
  normalize: (provider: string, data: Loose) => subscriptionUsage.normalizeSubscriptionUsage(provider, data),
  // One reading of one engine: the requests it made (in order) and the row it answered.
  read: async (engine: string, credential: (engine: string, usage: Loose) => Loose, respond: (url: string) => Response, now: number) => {
    const requests: { url: string; headers: Loose }[] = [];
    let credentialCalls = 0;
    const read = subscriptionUsage.createSubscriptionUsageReader({
      engines: () => [engine],
      credentials: (id: string, usage: Loose) => { credentialCalls++; return credential(id, usage); },
      fetchImpl: async (url: string, options: Loose) => { requests.push({ url: String(url), headers: { ...options.headers } }); return respond(String(url)); },
      now: () => now,
    });
    const answer = await read();
    assert.equal(answer.subscriptions.length, 1);
    return { requests, credentialCalls, refreshAfterSeconds: answer.refreshAfterSeconds, row: answer.subscriptions[0] };
  },
  // The daemon's credential resolution for one usage declaration, with every login resolver faked.
  daemonCredential: (engine: string, usage: Loose, fakes: Loose) => subscriptionUsage.createDaemonSubscriptionCredentials(fakes)(engine, usage),
  signIn: (engine: string) => {
    const target = signIn.subscriptionSignIn(engine);
    return target ? { ...signIn.publicSignIn(target), harness: target.harness, flow: target.flow } : null;
  },
};
// ── end of adapter ──────────────────────────────────────────────────────────────────────────────

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-subscription-characterization-key-0001";
const add = (input: Loose) => (store.createLicense(input) as unknown as { id: string }).id;
const licenses: Record<string, string> = {
  codexLogin: add({ kind: "codex-login", label: "Quota ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Quota Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Quota OpenAI key", type: "api", apiKey: KEY }),
  codexApiCustom: add({ kind: "codex-api", label: "Quota OpenAI-compatible server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, models: ["team-codex"] }),
  claudeApi: add({ kind: "claude-api", label: "Quota Anthropic key", type: "api", apiKey: KEY, authScheme: "x-api-key" }),
  claudeApiCustom: add({ kind: "claude-api", label: "Quota server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
  goneCodexLogin: add({ kind: "codex-login", label: "Quota deleted ChatGPT", type: "business" }),
  goneClaudeLogin: add({ kind: "claude-login", label: "Quota deleted Claude", type: "business" }),
};
await store.deleteLicense(licenses.goneCodexLogin);
await store.deleteLicense(licenses.goneClaudeLogin);
getSettings();

const BUILTINS = ["claude", "codex", "codex-channel", "codex-eu", "claude-bedrock", "qwen", "qwen-eu"];
const ENGINES: Record<string, string> = {
  ...Object.fromEntries(BUILTINS.map((id) => [id, id])),
  ...licenses,
  empty: "",
  "unknown-engine": "unknown-engine",
};
const ROLES = Object.keys(ENGINES);

// Random license ids, the scratch runtime root and the home directory read as stable names.
function stable<T>(value: T): T {
  let text = JSON.stringify(value) ?? "null";
  for (const [role, id] of Object.entries(licenses)) text = text.replaceAll(id, `<${role}>`);
  text = text.replaceAll(scratch, "<scratch>").replaceAll(os.homedir(), "<home>");
  return JSON.parse(text);
}

test("the table is every registered engine, one license of each kind and four ids no adapter answers to", () => {
  // A license-only template (Antigravity's own id) never runs a turn, so it has no row here.
  assert.deepEqual([...registry.ENGINE_IDS].filter((id: string) => !registry.isLicenseTemplate(id)).sort(), ROLES.map((role) => ENGINES[role]).filter((id) => registry.adapterFor(id)).sort());
  for (const role of ["goneCodexLogin", "goneClaudeLogin", "empty", "unknown-engine"]) assert.equal(registry.adapterFor(ENGINES[role]), null, role);
});

// ── provider payloads ───────────────────────────────────────────────────────────────────────────
const claudePayload = (resetsLeft: number) => ({
  five_hour: { utilization: 25, resets_at: "2027-01-15T17:00:00Z" },
  seven_day: { utilization: 60.5, resets_at: "2027-01-20T00:00:00Z" },
  seven_day_opus: { utilization: 10, resets_at: null },
  seven_day_sonnet: { utilization: "50" },
  limits: [
    { kind: "session", percent: 30, resets_at: "2027-01-15T18:00:00Z" },
    { kind: "weekly_scoped", percent: 45, scope: { model: { display_name: "Fable 5.2" } }, resets_at: "2027-01-21T00:00:00Z" },
    { kind: "weekly_scoped", percent: 5 },
    { kind: "monthly", percent: 1 },
  ],
  cedar_ember: {
    eligible: true,
    grants: [
      { label: "Promo", type: "session", resets_left: resetsLeft, paused: false, usable_now: true, ends_at: "2027-02-01T00:00:00Z", clears: ["five_hour"] },
      { resets_left: resetsLeft, paused: true, usable_now: false, gives_back_weekly: true, ends_at: "2027-02-02T00:00:00Z" },
      { resets_left: 1, paused: false, usable_now: true, clears: ["seven_day", "five_hour"] },
      { resets_left: 0, paused: false, usable_now: true, clears: ["seven_day"] },
    ],
  },
});
const codexPayload = (available: number) => ({
  plan_type: "self_serve_business_prolite",
  email: "usage@example.com",
  rate_limit: {
    primary_window: { used_percent: 12.5, reset_at: 1_800_000_000, limit_window_seconds: 18_000 },
    secondary_window: { used_percent: 80, reset_at: "2027-01-20T00:00:00Z", limit_window_seconds: 604_800 },
  },
  code_review_rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 3_600 } },
  additional_rate_limits: [
    { limit_name: "GPT-6.2 Astra", rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 18_000 } } },
    { metered_feature: "cloud_tasks", rate_limit: { secondary_window: { used_percent: 2 } } },
    { rate_limit: { primary_window: { used_percent: 101 } } },
  ],
  rate_limit_reset_credits: { available_count: available, credits: [] },
});

// Recorded values more than one expectation below shares: the windows each provider's payload
// projects to, and the request headers each provider sends.
const CLAUDE_WINDOWS = [
  { id: "five_hour", label: "Current session (5 hours)", usedPercent: 30, resetsAt: "2027-01-15T18:00:00.000Z" },
  { id: "seven_day", label: "Weekly · all models", usedPercent: 60.5, resetsAt: "2027-01-20T00:00:00.000Z" },
  { id: "seven_day_opus", label: "Weekly · Opus", usedPercent: 10, resetsAt: null },
  { id: "seven_day_fable_5_2", label: "Weekly · Fable 5.2", usedPercent: 45, resetsAt: "2027-01-21T00:00:00.000Z" },
];

const CODEX_WINDOWS = [
  { id: "rate_limit_primary_window", label: "5 hours", usedPercent: 12.5, resetsAt: "2027-01-15T08:00:00.000Z" },
  { id: "rate_limit_secondary_window", label: "Weekly", usedPercent: 80, resetsAt: "2027-01-20T00:00:00.000Z" },
  { id: "code_review_rate_limit_primary_window", label: "Code review · 60 minutes", usedPercent: 3, resetsAt: null },
  { id: "additional_0_primary_window", label: "GPT-6.2 Astra · 5 hours", usedPercent: 40, resetsAt: null },
  { id: "additional_1_secondary_window", label: "cloud_tasks · Secondary limit", usedPercent: 2, resetsAt: null },
];

const CLAUDE_HEADERS = {
  Authorization: "Bearer fixture-subscription-access-token",
  Accept: "application/json",
  "User-Agent": "<claude-cli UA from containers/versions.json>",
  "anthropic-beta": "oauth-2025-04-20",
};

const CODEX_HEADERS = {
  Authorization: "Bearer fixture-subscription-access-token",
  Accept: "application/json",
  "User-Agent": "ChannelGate/subscription-usage",
  "ChatGPT-Account-Id": "acct-fixture",
};

const CODEX_HEADERS_NO_ACCOUNT = { Authorization: "Bearer fixture-subscription-access-token", Accept: "application/json", "User-Agent": "ChannelGate/subscription-usage" };

// ── (a) normalizeSubscriptionUsage ──────────────────────────────────────────────────────────────
const NORMALIZE_EXPECTED = {
  claude: {
    windows: CLAUDE_WINDOWS,
    plan: "",
    resetCredits: {
      available: 5,
      resets: [
        { label: "5-hour reset", expiresAt: "2027-02-01T00:00:00.000Z", remaining: 2, paused: false, usableNow: true },
        { label: "Fable reset", expiresAt: "2027-02-02T00:00:00.000Z", remaining: 2, paused: true, usableNow: false },
        { label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true },
      ],
    },
  },
  claudeNoResets: {
    windows: CLAUDE_WINDOWS,
    plan: "",
    resetCredits: { available: 1, resets: [{ label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true }] },
  },
  codex: { windows: CODEX_WINDOWS, plan: "Business Pro Lite", resetCredits: { available: 3, resets: [] } },
  codexNoResets: { windows: CODEX_WINDOWS, plan: "Business Pro Lite", resetCredits: { available: 0, resets: [] } },
  otherFromClaude: { windows: [], plan: "" },
  otherFromCodex: { windows: [], plan: "", resetCredits: { available: 3, resets: [] } },
};

test("normalizeSubscriptionUsage projects each provider's payload as before", () => {
  const actual = {
    claude: adapter.normalize("claude", claudePayload(2)),
    claudeNoResets: adapter.normalize("claude", claudePayload(0)),
    codex: adapter.normalize("codex", codexPayload(3)),
    codexNoResets: adapter.normalize("codex", codexPayload(0)),
    otherFromClaude: adapter.normalize("other", claudePayload(2)),
    otherFromCodex: adapter.normalize("other", codexPayload(3)),
  };
  check("SUBNORMALIZE", actual, NORMALIZE_EXPECTED);
});

// ── (b) createSubscriptionUsageReader ───────────────────────────────────────────────────────────
const NOW = Date.parse("2027-01-15T12:00:00Z");
const TOKEN = "fixture-subscription-access-token";
const USAGE_URLS: Record<string, string> = {
  "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1": "claude-usage",
  "https://api.anthropic.com/api/oauth/profile": "claude-profile",
  "https://chatgpt.com/backend-api/wham/usage": "codex-usage",
  "https://chatgpt.com/backend-api/wham/accounts/check": "codex-accounts",
  "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits": "codex-resets",
};
// The Claude usage read identifies itself as the CLI version the image pins.
const versions = JSON.parse(readFileSync(new URL("../containers/versions.json", import.meta.url), "utf8"));
const CLAUDE_UA = `claude-cli/${versions.npm["@anthropic-ai/claude-code"]} (external, cli)`;
const requestShape = (request: { url: string; headers: Loose }) => ({
  url: USAGE_URLS[request.url] || request.url,
  headers: Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, value === CLAUDE_UA ? "<claude-cli UA from containers/versions.json>" : value])),
});

type Variant = { profile: boolean; accountId: boolean; resets: number; status: number };
const credentialFor = (variant: Variant) => (_engine: string, usage: Loose) => ({
  kind: "subscription", token: TOKEN, expiresAt: NOW + 86_400_000, plan: "max", source: "fixture",
  account: { email: "credential@example.com", workspace: "Credential workspace" },
  ...(variant.accountId ? { accountId: "acct-fixture" } : {}),
  ...(variant.profile ? { profile: usage?.provider } : {}),
});
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { ...init, headers: { "Content-Type": "application/json", ...(init.headers || {}) } });
const responderFor = (variant: Variant) => (url: string) => {
  const name = USAGE_URLS[url];
  if (name === "claude-usage" || name === "codex-usage") {
    if (variant.status !== 200) return new Response("upstream says no: secret-echo", { status: variant.status, headers: variant.status === 429 ? { "retry-after": "120" } : {} });
    return json(name === "claude-usage" ? claudePayload(variant.resets) : codexPayload(variant.resets));
  }
  if (name === "claude-profile") return json({ account: { email: "profile@example.com" }, organization: { name: "Profile organization" } });
  if (name === "codex-accounts") return json({ accounts: [{ id: "acct-fixture", name: "Workspace One" }, { id: "acct-other", name: "Other" }] });
  if (name === "codex-resets") {
    return json({ available_count: 2, credits: [
      { status: "available", title: "", reset_type: "codex_rate_limits", expires_at: "2027-02-01T00:00:00Z" },
      { status: "available", title: "Weekly gift", expires_at: 1_801_000_000 },
      { status: "used", title: "Spent" },
    ] });
  }
  return new Response("", { status: 404 });
};

const READ_EXPECTED = {
  claude: {
    credentialCalls: 1,
    refreshAfterSeconds: 600,
    requests: [{ url: "claude-usage", headers: CLAUDE_HEADERS }, { url: "claude-profile", headers: CLAUDE_HEADERS }],
    row: {
      account: { email: "profile@example.com", workspace: "Profile organization" },
      provider: "claude",
      harness: "claude",
      kind: "subscription",
      name: "Claude",
      plan: "Max",
      windows: CLAUDE_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 7,
        resets: [
          { label: "5-hour reset", expiresAt: "2027-02-01T00:00:00.000Z", remaining: 3, paused: false, usableNow: true },
          { label: "Fable reset", expiresAt: "2027-02-02T00:00:00.000Z", remaining: 3, paused: true, usableNow: false },
          { label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true },
        ],
      },
      status: "ok",
      message: "",
    },
  },
  codex: {
    credentialCalls: 1,
    refreshAfterSeconds: 600,
    requests: [{ url: "codex-usage", headers: CODEX_HEADERS }, { url: "codex-accounts", headers: CODEX_HEADERS }, { url: "codex-resets", headers: CODEX_HEADERS }],
    row: {
      account: { email: "usage@example.com", workspace: "Workspace One" },
      provider: "codex",
      harness: "codex",
      kind: "subscription",
      name: "Codex",
      plan: "Business Pro Lite",
      windows: CODEX_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 2,
        resets: [{ label: "Full reset", expiresAt: "2027-02-01T00:00:00.000Z" }, { label: "Weekly gift", expiresAt: "2027-01-26T21:46:40.000Z" }],
      },
      status: "ok",
      message: "",
    },
  },
  "codex-channel": {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "codex-channel",
      harness: "codex",
      kind: "unsupported",
      name: "Codex (channel account)",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "unsupported",
      message: "Each channel signs in with its own account, so there is no gateway-wide quota. The account's own usage page shows its limits.",
    },
  },
  "codex-eu": {
    credentialCalls: 1,
    refreshAfterSeconds: 600,
    requests: [{ url: "codex-usage", headers: CODEX_HEADERS }, { url: "codex-accounts", headers: CODEX_HEADERS }, { url: "codex-resets", headers: CODEX_HEADERS }],
    row: {
      account: { email: "usage@example.com", workspace: "Workspace One" },
      provider: "codex-eu",
      harness: "codex",
      kind: "subscription",
      name: "Codex EU",
      plan: "Business Pro Lite",
      windows: CODEX_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 2,
        resets: [{ label: "Full reset", expiresAt: "2027-02-01T00:00:00.000Z" }, { label: "Weekly gift", expiresAt: "2027-01-26T21:46:40.000Z" }],
      },
      status: "ok",
      message: "",
    },
  },
  "claude-bedrock": {
    credentialCalls: 1,
    refreshAfterSeconds: 600,
    requests: [{ url: "claude-usage", headers: CLAUDE_HEADERS }, { url: "claude-profile", headers: CLAUDE_HEADERS }],
    row: {
      account: { email: "profile@example.com", workspace: "Profile organization" },
      provider: "claude-bedrock",
      harness: "claude",
      kind: "subscription",
      name: "Claude Extra",
      plan: "Max",
      windows: CLAUDE_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 7,
        resets: [
          { label: "5-hour reset", expiresAt: "2027-02-01T00:00:00.000Z", remaining: 3, paused: false, usableNow: true },
          { label: "Fable reset", expiresAt: "2027-02-02T00:00:00.000Z", remaining: 3, paused: true, usableNow: false },
          { label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true },
        ],
      },
      status: "ok",
      message: "",
    },
  },
  qwen: {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "qwen",
      harness: "claude",
      kind: "unsupported",
      name: "Qwen (Claude Code)",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "unsupported",
      message: "Subscription quota reporting is not available for this license. Check its provider dashboard for limits and billing.",
    },
  },
  "qwen-eu": {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "qwen-eu",
      harness: "claude",
      kind: "unsupported",
      name: "Qwen EU (Claude Code)",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "unsupported",
      message: "Subscription quota reporting is not available for this license. Check its provider dashboard for limits and billing.",
    },
  },
  codexLogin: {
    credentialCalls: 1,
    refreshAfterSeconds: 600,
    requests: [{ url: "codex-usage", headers: CODEX_HEADERS }, { url: "codex-accounts", headers: CODEX_HEADERS }, { url: "codex-resets", headers: CODEX_HEADERS }],
    row: {
      account: { email: "usage@example.com", workspace: "Workspace One" },
      provider: "<codexLogin>",
      harness: "codex",
      kind: "subscription",
      name: "Codex · Quota ChatGPT",
      plan: "Business Pro Lite",
      windows: CODEX_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 2,
        resets: [{ label: "Full reset", expiresAt: "2027-02-01T00:00:00.000Z" }, { label: "Weekly gift", expiresAt: "2027-01-26T21:46:40.000Z" }],
      },
      status: "ok",
      message: "",
    },
  },
  claudeLogin: {
    credentialCalls: 1,
    refreshAfterSeconds: 600,
    requests: [{ url: "claude-usage", headers: CLAUDE_HEADERS }, { url: "claude-profile", headers: CLAUDE_HEADERS }],
    row: {
      account: { email: "profile@example.com", workspace: "Profile organization" },
      provider: "<claudeLogin>",
      harness: "claude",
      kind: "subscription",
      name: "Claude Code · Quota Claude",
      plan: "Max",
      windows: CLAUDE_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 7,
        resets: [
          { label: "5-hour reset", expiresAt: "2027-02-01T00:00:00.000Z", remaining: 3, paused: false, usableNow: true },
          { label: "Fable reset", expiresAt: "2027-02-02T00:00:00.000Z", remaining: 3, paused: true, usableNow: false },
          { label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true },
        ],
      },
      status: "ok",
      message: "",
    },
  },
  codexApi: {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "<codexApi>",
      harness: "codex",
      kind: "api-key",
      name: "Codex · Quota OpenAI key",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "api-key",
      message: "Billed per use by its provider, so it has no subscription quota. Token usage and estimated costs are on Overview.",
    },
  },
  codexApiCustom: {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "<codexApiCustom>",
      harness: "codex",
      kind: "api-key",
      name: "Codex · Quota OpenAI-compatible server",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "api-key",
      message: "Billed per use by its provider, so it has no subscription quota. Token usage and estimated costs are on Overview.",
    },
  },
  claudeApi: {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "<claudeApi>",
      harness: "claude",
      kind: "api-key",
      name: "Claude Code · Quota Anthropic key",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "api-key",
      message: "Billed per use by its provider, so it has no subscription quota. Token usage and estimated costs are on Overview.",
    },
  },
  claudeApiCustom: {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "<claudeApiCustom>",
      harness: "claude",
      kind: "api-key",
      name: "Claude Code · Quota server",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "api-key",
      message: "Billed per use by its provider, so it has no subscription quota. Token usage and estimated costs are on Overview.",
    },
  },
  goneCodexLogin: {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "<goneCodexLogin>",
      harness: "",
      kind: "unsupported",
      name: "<goneCodexLogin>",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "unsupported",
      message: "Subscription quota reporting is not available for this license. Check its provider dashboard for limits and billing.",
    },
  },
  goneClaudeLogin: {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "<goneClaudeLogin>",
      harness: "",
      kind: "unsupported",
      name: "<goneClaudeLogin>",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "unsupported",
      message: "Subscription quota reporting is not available for this license. Check its provider dashboard for limits and billing.",
    },
  },
  empty: {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "",
      harness: "",
      kind: "unsupported",
      name: "",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "unsupported",
      message: "Subscription quota reporting is not available for this license. Check its provider dashboard for limits and billing.",
    },
  },
  "unknown-engine": {
    credentialCalls: 0,
    refreshAfterSeconds: 600,
    requests: [],
    row: {
      account: { email: "", workspace: "" },
      provider: "unknown-engine",
      harness: "",
      kind: "unsupported",
      name: "unknown-engine",
      plan: "",
      windows: [],
      checkedAt: null,
      updatedAt: null,
      stale: false,
      status: "unsupported",
      message: "Subscription quota reporting is not available for this license. Check its provider dashboard for limits and billing.",
    },
  },
};

test("every engine's reading asks the same endpoints with the same headers and answers the same row", async () => {
  const variant = { profile: true, accountId: true, resets: 3, status: 200 };
  const actual: Loose = {};
  for (const role of ROLES) {
    const { requests, credentialCalls, refreshAfterSeconds, row } = await adapter.read(ENGINES[role], credentialFor(variant), responderFor(variant), NOW);
    actual[role] = stable({ credentialCalls, refreshAfterSeconds, requests: requests.map(requestShape), row });
  }
  check("READ", actual, READ_EXPECTED);
});

// The variant matrix, per provider. Distinct request lists and rows are numbered in order of first
// appearance; each case names the ones it produced.
const MATRIX_EXPECTED = {
  requests: [
    [{ url: "claude-usage", headers: CLAUDE_HEADERS }, { url: "claude-profile", headers: CLAUDE_HEADERS }],
    [{ url: "claude-usage", headers: CLAUDE_HEADERS }],
    [{ url: "codex-usage", headers: CODEX_HEADERS }, { url: "codex-accounts", headers: CODEX_HEADERS }],
    [{ url: "codex-usage", headers: CODEX_HEADERS }],
    [{ url: "codex-usage", headers: CODEX_HEADERS }, { url: "codex-accounts", headers: CODEX_HEADERS }, { url: "codex-resets", headers: CODEX_HEADERS }],
    [{ url: "codex-usage", headers: CODEX_HEADERS_NO_ACCOUNT }],
    [{ url: "codex-usage", headers: CODEX_HEADERS_NO_ACCOUNT }, { url: "codex-resets", headers: CODEX_HEADERS_NO_ACCOUNT }],
    [{ url: "codex-usage", headers: CODEX_HEADERS }, { url: "codex-resets", headers: CODEX_HEADERS }],
  ],
  rows: [
    {
      account: { email: "profile@example.com", workspace: "Profile organization" },
      provider: "claude",
      harness: "claude",
      kind: "subscription",
      name: "Claude",
      plan: "Max",
      windows: CLAUDE_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: { available: 1, resets: [{ label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true }] },
      status: "ok",
      message: "",
    },
    {
      account: { email: "credential@example.com", workspace: "Credential workspace" },
      provider: "claude",
      harness: "claude",
      kind: "subscription",
      name: "Claude",
      plan: "Max",
      windows: [],
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: null,
      stale: false,
      status: "expired",
      message: "The provider rejected this login. An administrator can renew it or sign in again on the Subscriptions page.",
    },
    {
      account: { email: "credential@example.com", workspace: "Credential workspace" },
      provider: "claude",
      harness: "claude",
      kind: "subscription",
      name: "Claude",
      plan: "Max",
      windows: [],
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: null,
      stale: false,
      status: "unavailable",
      message: "This login cannot read subscription usage. Check its subscription and usage permissions.",
    },
    {
      account: { email: "credential@example.com", workspace: "Credential workspace" },
      provider: "claude",
      harness: "claude",
      kind: "subscription",
      name: "Claude",
      plan: "Max",
      windows: [],
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: null,
      stale: false,
      status: "unavailable",
      message: "The provider is rate limiting usage checks. Try again later.",
    },
    {
      account: { email: "profile@example.com", workspace: "Profile organization" },
      provider: "claude",
      harness: "claude",
      kind: "subscription",
      name: "Claude",
      plan: "Max",
      windows: CLAUDE_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 7,
        resets: [
          { label: "5-hour reset", expiresAt: "2027-02-01T00:00:00.000Z", remaining: 3, paused: false, usableNow: true },
          { label: "Fable reset", expiresAt: "2027-02-02T00:00:00.000Z", remaining: 3, paused: true, usableNow: false },
          { label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true },
        ],
      },
      status: "ok",
      message: "",
    },
    {
      account: { email: "credential@example.com", workspace: "Credential workspace" },
      provider: "claude",
      harness: "claude",
      kind: "subscription",
      name: "Claude",
      plan: "Max",
      windows: CLAUDE_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: { available: 1, resets: [{ label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true }] },
      status: "ok",
      message: "",
    },
    {
      account: { email: "credential@example.com", workspace: "Credential workspace" },
      provider: "claude",
      harness: "claude",
      kind: "subscription",
      name: "Claude",
      plan: "Max",
      windows: CLAUDE_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 7,
        resets: [
          { label: "5-hour reset", expiresAt: "2027-02-01T00:00:00.000Z", remaining: 3, paused: false, usableNow: true },
          { label: "Fable reset", expiresAt: "2027-02-02T00:00:00.000Z", remaining: 3, paused: true, usableNow: false },
          { label: "Full reset", expiresAt: null, remaining: 1, paused: false, usableNow: true },
        ],
      },
      status: "ok",
      message: "",
    },
    {
      account: { email: "usage@example.com", workspace: "Workspace One" },
      provider: "codex",
      harness: "codex",
      kind: "subscription",
      name: "Codex",
      plan: "Business Pro Lite",
      windows: CODEX_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: { available: 0, resets: [] },
      status: "ok",
      message: "",
    },
    {
      account: { email: "credential@example.com", workspace: "Credential workspace" },
      provider: "codex",
      harness: "codex",
      kind: "subscription",
      name: "Codex",
      plan: "Max",
      windows: [],
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: null,
      stale: false,
      status: "expired",
      message: "The provider rejected this login. An administrator can renew it or sign in again on the Subscriptions page.",
    },
    {
      account: { email: "credential@example.com", workspace: "Credential workspace" },
      provider: "codex",
      harness: "codex",
      kind: "subscription",
      name: "Codex",
      plan: "Max",
      windows: [],
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: null,
      stale: false,
      status: "unavailable",
      message: "This login cannot read subscription usage. Check its subscription and usage permissions.",
    },
    {
      account: { email: "credential@example.com", workspace: "Credential workspace" },
      provider: "codex",
      harness: "codex",
      kind: "subscription",
      name: "Codex",
      plan: "Max",
      windows: [],
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: null,
      stale: false,
      status: "unavailable",
      message: "The provider is rate limiting usage checks. Try again later.",
    },
    {
      account: { email: "usage@example.com", workspace: "Workspace One" },
      provider: "codex",
      harness: "codex",
      kind: "subscription",
      name: "Codex",
      plan: "Business Pro Lite",
      windows: CODEX_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 2,
        resets: [{ label: "Full reset", expiresAt: "2027-02-01T00:00:00.000Z" }, { label: "Weekly gift", expiresAt: "2027-01-26T21:46:40.000Z" }],
      },
      status: "ok",
      message: "",
    },
    {
      account: { email: "usage@example.com", workspace: "Credential workspace" },
      provider: "codex",
      harness: "codex",
      kind: "subscription",
      name: "Codex",
      plan: "Business Pro Lite",
      windows: CODEX_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: { available: 0, resets: [] },
      status: "ok",
      message: "",
    },
    {
      account: { email: "usage@example.com", workspace: "Credential workspace" },
      provider: "codex",
      harness: "codex",
      kind: "subscription",
      name: "Codex",
      plan: "Business Pro Lite",
      windows: CODEX_WINDOWS,
      checkedAt: "2027-01-15T12:00:00.000Z",
      updatedAt: "2027-01-15T12:00:00.000Z",
      stale: false,
      resetCredits: {
        available: 2,
        resets: [{ label: "Full reset", expiresAt: "2027-02-01T00:00:00.000Z" }, { label: "Weekly gift", expiresAt: "2027-01-26T21:46:40.000Z" }],
      },
      status: "ok",
      message: "",
    },
  ],
  cases: {
    "claude profile account resets=0 http=200": [0, 0],
    "claude profile account resets=0 http=401": [1, 1],
    "claude profile account resets=0 http=403": [1, 2],
    "claude profile account resets=0 http=429": [1, 3],
    "claude profile account resets=3 http=200": [0, 4],
    "claude profile account resets=3 http=401": [1, 1],
    "claude profile account resets=3 http=403": [1, 2],
    "claude profile account resets=3 http=429": [1, 3],
    "claude profile no-account resets=0 http=200": [0, 0],
    "claude profile no-account resets=0 http=401": [1, 1],
    "claude profile no-account resets=0 http=403": [1, 2],
    "claude profile no-account resets=0 http=429": [1, 3],
    "claude profile no-account resets=3 http=200": [0, 4],
    "claude profile no-account resets=3 http=401": [1, 1],
    "claude profile no-account resets=3 http=403": [1, 2],
    "claude profile no-account resets=3 http=429": [1, 3],
    "claude no-profile account resets=0 http=200": [1, 5],
    "claude no-profile account resets=0 http=401": [1, 1],
    "claude no-profile account resets=0 http=403": [1, 2],
    "claude no-profile account resets=0 http=429": [1, 3],
    "claude no-profile account resets=3 http=200": [1, 6],
    "claude no-profile account resets=3 http=401": [1, 1],
    "claude no-profile account resets=3 http=403": [1, 2],
    "claude no-profile account resets=3 http=429": [1, 3],
    "claude no-profile no-account resets=0 http=200": [1, 5],
    "claude no-profile no-account resets=0 http=401": [1, 1],
    "claude no-profile no-account resets=0 http=403": [1, 2],
    "claude no-profile no-account resets=0 http=429": [1, 3],
    "claude no-profile no-account resets=3 http=200": [1, 6],
    "claude no-profile no-account resets=3 http=401": [1, 1],
    "claude no-profile no-account resets=3 http=403": [1, 2],
    "claude no-profile no-account resets=3 http=429": [1, 3],
    "codex profile account resets=0 http=200": [2, 7],
    "codex profile account resets=0 http=401": [3, 8],
    "codex profile account resets=0 http=403": [3, 9],
    "codex profile account resets=0 http=429": [3, 10],
    "codex profile account resets=3 http=200": [4, 11],
    "codex profile account resets=3 http=401": [3, 8],
    "codex profile account resets=3 http=403": [3, 9],
    "codex profile account resets=3 http=429": [3, 10],
    "codex profile no-account resets=0 http=200": [5, 12],
    "codex profile no-account resets=0 http=401": [5, 8],
    "codex profile no-account resets=0 http=403": [5, 9],
    "codex profile no-account resets=0 http=429": [5, 10],
    "codex profile no-account resets=3 http=200": [6, 13],
    "codex profile no-account resets=3 http=401": [5, 8],
    "codex profile no-account resets=3 http=403": [5, 9],
    "codex profile no-account resets=3 http=429": [5, 10],
    "codex no-profile account resets=0 http=200": [3, 12],
    "codex no-profile account resets=0 http=401": [3, 8],
    "codex no-profile account resets=0 http=403": [3, 9],
    "codex no-profile account resets=0 http=429": [3, 10],
    "codex no-profile account resets=3 http=200": [7, 13],
    "codex no-profile account resets=3 http=401": [3, 8],
    "codex no-profile account resets=3 http=403": [3, 9],
    "codex no-profile account resets=3 http=429": [3, 10],
    "codex no-profile no-account resets=0 http=200": [5, 12],
    "codex no-profile no-account resets=0 http=401": [5, 8],
    "codex no-profile no-account resets=0 http=403": [5, 9],
    "codex no-profile no-account resets=0 http=429": [5, 10],
    "codex no-profile no-account resets=3 http=200": [6, 13],
    "codex no-profile no-account resets=3 http=401": [5, 8],
    "codex no-profile no-account resets=3 http=403": [5, 9],
    "codex no-profile no-account resets=3 http=429": [5, 10],
  },
};

test("each provider answers every login shape and HTTP outcome as before", async () => {
  const actual: Loose = { requests: [], rows: [], cases: {} };
  const indexOf = (list: unknown[], value: unknown) => {
    const text = JSON.stringify(value);
    let index = list.findIndex((entry) => JSON.stringify(entry) === text);
    if (index < 0) index = list.push(value) - 1;
    return index;
  };
  for (const engine of ["claude", "codex"]) {
    for (const profile of [true, false]) for (const accountId of [true, false]) for (const resets of [0, 3]) for (const status of [200, 401, 403, 429]) {
      const variant = { profile, accountId, resets, status };
      const { requests, row } = await adapter.read(engine, credentialFor(variant), responderFor(variant), NOW);
      const key = `${engine} ${profile ? "profile" : "no-profile"} ${accountId ? "account" : "no-account"} resets=${resets} http=${status}`;
      actual.cases[key] = [indexOf(actual.requests, requests.map(requestShape)), indexOf(actual.rows, stable(row))];
    }
  }
  check("MATRIX", actual, MATRIX_EXPECTED);
});

// ── (c) createDaemonSubscriptionCredentials ─────────────────────────────────────────────────────
// Every resolver is a fake that writes down what it was asked and answers from that, so the answer
// shows which login directory each declaration was routed to.
const jwt = (claims: Loose) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
function fakes(overrides: Loose = {}) {
  const calls: unknown[] = [];
  const log = (name: string, ...args: unknown[]) => calls.push([name, ...args]);
  const base = {
    resolveClaude: () => { log("resolveClaude"); return { kind: "operator", configDir: "/fake/operator/.claude" }; },
    readClaude: (login: unknown) => {
      log("readClaude", login);
      return { token: "fake-claude-token", expiresAt: 1_900_000_000_000, subscriptionType: "max", rateLimitTier: "default_claude_max_20x" };
    },
    claudeToken: () => { log("claudeToken"); return "fake-setup-token"; },
    resolveExtraClaude: (options?: Loose) => {
      log("resolveExtraClaude", options ?? null);
      return { kind: "subscription", configured: true, login: { file: `${options?.configDir || "/fake/extra-default"}/.credentials.json` } };
    },
    resolveCodex: (options: Loose) => { log("resolveCodex", options); return { kind: "chatgpt", file: options?.candidates?.[0] || "/fake/codex-home/auth.json" }; },
    readCodex: (login: unknown) => {
      log("readCodex", login);
      return {
        token: jwt({ sub: "user-1", email: "jwt@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-jwt" } }),
        idToken: jwt({ sub: "user-1", email: "id@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-fixture", organizations: [{ id: "acct-fixture", title: "Fixture organization" }] } }),
        expiresAt: 1_900_000_000_000, planType: "pro", accountId: "acct-fixture",
      };
    },
    euHome: () => { log("euHome"); return "/fake/codex-eu"; },
    env: {},
  };
  return { fakes: { ...base, ...overrides }, calls };
}

const DAEMON_EXPECTED = {
  "claude default": {
    credential: { kind: "subscription", token: "fake-claude-token", expiresAt: 1900000000000, plan: "Max 20x", source: "operator", profile: "claude" },
    calls: [["resolveClaude"], ["readClaude", { kind: "operator", configDir: "/fake/operator/.claude" }]],
  },
  "claude setup token": {
    credential: { kind: "subscription", token: "fake-setup-token", expiresAt: 0, plan: "", source: "settings", profile: "claude" },
    calls: [["claudeToken"]],
  },
  "claude api key": { credential: { kind: "api-key" }, calls: [] },
  "claude-bedrock subscription": {
    credential: { kind: "subscription", token: "fake-claude-token", expiresAt: 1900000000000, plan: "Max 20x", source: "claude-bedrock", profile: "claude" },
    calls: [["resolveExtraClaude", null], ["readClaude", "/fake/extra-default/.credentials.json"]],
  },
  "claude-bedrock on Bedrock": { credential: { kind: "api-key" }, calls: [] },
  "claude sign-in license": {
    credential: { kind: "subscription", token: "fake-claude-token", expiresAt: 1900000000000, plan: "Max 20x", source: "<claudeLogin>", profile: "claude" },
    calls: [
      ["resolveExtraClaude", { configDir: "<scratch>/engine-state/licenses/<claudeLogin>" }],
      ["readClaude", "<scratch>/engine-state/licenses/<claudeLogin>/.credentials.json"],
    ],
  },
  "claude deleted sign-in license": {
    credential: { kind: "subscription", token: "fake-claude-token", expiresAt: 1900000000000, plan: "Max 20x", source: "<goneClaudeLogin>", profile: "claude" },
    calls: [
      ["resolveExtraClaude", { configDir: "<scratch>/engine-state/licenses/<goneClaudeLogin>" }],
      ["readClaude", "<scratch>/engine-state/licenses/<goneClaudeLogin>/.credentials.json"],
    ],
  },
  "claude other login": { credential: { kind: "none" }, calls: [] },
  "codex default": {
    credential: {
      kind: "subscription",
      token: "e30.eyJzdWIiOiJ1c2VyLTEiLCJlbWFpbCI6Imp3dEBleGFtcGxlLmNvbSIsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vYXV0aCI6eyJjaGF0Z3B0X2FjY291bnRfaWQiOiJhY2N0LWp3dCJ9fQ.sig",
      expiresAt: 1900000000000,
      plan: "pro",
      accountId: "acct-fixture",
      source: "chatgpt",
      account: { email: "jwt@example.com", workspace: "Fixture organization" },
      profile: "codex",
    },
    calls: [["resolveCodex", {}], ["readCodex", { kind: "chatgpt", file: "/fake/codex-home/auth.json" }]],
  },
  "codex api key": { credential: { kind: "api-key" }, calls: [] },
  "codex-eu": {
    credential: {
      kind: "subscription",
      token: "e30.eyJzdWIiOiJ1c2VyLTEiLCJlbWFpbCI6Imp3dEBleGFtcGxlLmNvbSIsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vYXV0aCI6eyJjaGF0Z3B0X2FjY291bnRfaWQiOiJhY2N0LWp3dCJ9fQ.sig",
      expiresAt: 1900000000000,
      plan: "pro",
      accountId: "acct-fixture",
      source: "codex-eu",
      account: { email: "jwt@example.com", workspace: "Fixture organization" },
      profile: "codex",
    },
    calls: [["euHome"], ["resolveCodex", { env: {}, candidates: ["/fake/codex-eu/auth.json"] }], ["readCodex", { kind: "chatgpt", file: "/fake/codex-eu/auth.json" }]],
  },
  "codex-eu signed out": { credential: { kind: "none" }, calls: [["euHome"]] },
  "codex sign-in license": {
    credential: {
      kind: "subscription",
      token: "e30.eyJzdWIiOiJ1c2VyLTEiLCJlbWFpbCI6Imp3dEBleGFtcGxlLmNvbSIsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vYXV0aCI6eyJjaGF0Z3B0X2FjY291bnRfaWQiOiJhY2N0LWp3dCJ9fQ.sig",
      expiresAt: 1900000000000,
      plan: "pro",
      accountId: "acct-fixture",
      source: "<codexLogin>",
      account: { email: "jwt@example.com", workspace: "Fixture organization" },
      profile: "codex",
    },
    calls: [
      ["resolveCodex", { env: {}, candidates: ["<scratch>/engine-state/licenses/<codexLogin>/auth.json"] }],
      ["readCodex", { kind: "chatgpt", file: "<scratch>/engine-state/licenses/<codexLogin>/auth.json" }],
    ],
  },
  "codex deleted sign-in license": {
    credential: {
      kind: "subscription",
      token: "e30.eyJzdWIiOiJ1c2VyLTEiLCJlbWFpbCI6Imp3dEBleGFtcGxlLmNvbSIsImh0dHBzOi8vYXBpLm9wZW5haS5jb20vYXV0aCI6eyJjaGF0Z3B0X2FjY291bnRfaWQiOiJhY2N0LWp3dCJ9fQ.sig",
      expiresAt: 1900000000000,
      plan: "pro",
      accountId: "acct-fixture",
      source: "<goneCodexLogin>",
      account: { email: "jwt@example.com", workspace: "Fixture organization" },
      profile: "codex",
    },
    calls: [
      ["resolveCodex", { env: {}, candidates: ["<scratch>/engine-state/licenses/<goneCodexLogin>/auth.json"] }],
      ["readCodex", { kind: "chatgpt", file: "<scratch>/engine-state/licenses/<goneCodexLogin>/auth.json" }],
    ],
  },
};

test("the daemon resolves each subscription declaration to the same login", () => {
  const cases: [string, string, Loose, Loose][] = [
    ["claude default", "claude", { provider: "claude" }, {}],
    ["claude setup token", "claude", { provider: "claude" }, { resolveClaude: () => ({ kind: "settings" }) }],
    ["claude api key", "claude", { provider: "claude" }, { resolveClaude: () => ({ kind: "api-key" }) }],
    ["claude-bedrock subscription", "claude-bedrock", { provider: "claude", login: "claude-bedrock" }, {}],
    ["claude-bedrock on Bedrock", "claude-bedrock", { provider: "claude", login: "claude-bedrock" }, { resolveExtraClaude: () => ({ kind: "bedrock", configured: true }) }],
    ["claude sign-in license", licenses.claudeLogin, { provider: "claude", login: licenses.claudeLogin }, {}],
    ["claude deleted sign-in license", licenses.goneClaudeLogin, { provider: "claude", login: licenses.goneClaudeLogin }, {}],
    ["claude other login", "claude", { provider: "claude", login: "codex-eu" }, {}],
    ["codex default", "codex", { provider: "codex" }, {}],
    ["codex api key", "codex", { provider: "codex" }, { resolveCodex: () => ({ kind: "none" }), env: { OPENAI_API_KEY: "sk-fixture" } }],
    ["codex-eu", "codex-eu", { provider: "codex", login: "codex-eu" }, {}],
    ["codex-eu signed out", "codex-eu", { provider: "codex", login: "codex-eu" }, { resolveCodex: () => ({ kind: "none" }) }],
    ["codex sign-in license", licenses.codexLogin, { provider: "codex", login: licenses.codexLogin }, {}],
    ["codex deleted sign-in license", licenses.goneCodexLogin, { provider: "codex", login: licenses.goneCodexLogin }, {}],
  ];
  const actual = Object.fromEntries(cases.map(([label, engine, usage, overrides]) => {
    const { fakes: injected, calls } = fakes(overrides);
    return [label, stable({ credential: adapter.daemonCredential(engine, usage, injected), calls })];
  }));
  check("DAEMON", actual, DAEMON_EXPECTED);
});

// ── (d) subscriptionSignIn ──────────────────────────────────────────────────────────────────────
const SIGNIN_EXPECTED = {
  claude: {
    flow: "claude-code",
    command: "CLAUDE_CONFIG_DIR='<scratch>/claude-home/.claude' claude auth login",
    note: "Signs in the gateway host's own Claude Code login (the one a terminal on the host uses). Every license that uses the default Claude sign-in runs on the account you choose.",
    renewable: true,
    harness: "claude",
  },
  codex: {
    flow: "codex-device",
    command: "codex login --device-auth",
    note: "Signs in the gateway's own Codex login with ChatGPT. Every license that uses the default Codex sign-in runs on the account you choose.",
    renewable: true,
    harness: "codex",
  },
  "codex-channel": null,
  "codex-eu": {
    flow: "codex-device",
    command: "install -d -m 700 '<scratch>/engine-state/codex-eu-login' && CODEX_HOME='<scratch>/engine-state/codex-eu-login' codex -c 'cli_auth_credentials_store=\"file\"' login --device-auth",
    note: "Signs Codex EU in with ChatGPT. Choose the intended ChatGPT workspace when asked.",
    renewable: true,
    harness: "codex",
  },
  "claude-bedrock": {
    flow: "claude-code",
    command: "install -d -m 700 '<scratch>/engine-state/claude-bedrock' && CLAUDE_CONFIG_DIR='<scratch>/engine-state/claude-bedrock' claude auth login",
    note: "Signs this license in to the Claude account you choose. Its directory is used by this license only.",
    renewable: true,
    harness: "claude",
  },
  qwen: null,
  "qwen-eu": null,
  codexLogin: {
    flow: "codex-device",
    command: "install -d -m 700 '<scratch>/engine-state/licenses/<codexLogin>' && CODEX_HOME='<scratch>/engine-state/licenses/<codexLogin>' codex -c cli_auth_credentials_store='\"file\"' login --device-auth",
    note: "Signs this license in with ChatGPT. Choose the intended ChatGPT workspace when asked.",
    renewable: true,
    harness: "codex",
  },
  claudeLogin: {
    flow: "claude-code",
    command: "install -d -m 700 '<scratch>/engine-state/licenses/<claudeLogin>' && CLAUDE_CONFIG_DIR='<scratch>/engine-state/licenses/<claudeLogin>' claude auth login",
    note: "Signs this license in to the Claude account you choose. Its directory is used by this license only.",
    renewable: true,
    harness: "claude",
  },
  codexApi: null,
  codexApiCustom: null,
  claudeApi: null,
  claudeApiCustom: null,
  goneCodexLogin: null,
  goneClaudeLogin: null,
  empty: null,
  "unknown-engine": null,
};

test("each engine offers the same sign-in target on the Subscriptions page", () => {
  const actual = Object.fromEntries(ROLES.map((role) => [role, stable(adapter.signIn(ENGINES[role]))]));
  check("SIGNIN", actual, SIGNIN_EXPECTED);
});

function check(name: string, actual: unknown, expected: unknown) {
  assert.deepEqual(actual, expected, name);
}
