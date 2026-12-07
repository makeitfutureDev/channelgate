// Characterization of the usage ledger, Codex pricing, the runtime label and the outside-usage
// scan over every engine, recorded from the code as it stood before the harness names are taken
// out of src/gateway/usage.js, external-usage.js and model-info.js. The engine table is every
// registered engine, one license of each kind, two ids of deleted licenses, "" and an unknown id.
//
// Layout rule: every call into the code under test goes through the `adapter` block below. A
// later slice that changes a signature edits ONLY that block; the expected values are literals
// recorded from the unchanged code and are never recomputed or edited.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const { getDb } = await import("../src/db/index.js");
type Loose = Record<string, any>;
// Plain JavaScript modules: their inferred parameter types are narrower than what they accept.
const usageModule: Loose = await import("../src/gateway/usage.js");
const externalModule: Loose = await import("../src/gateway/external-usage.js");
const modelInfo: Loose = await import("../src/gateway/model-info.js");

// ── adapter: the only block a later slice may edit ─────────────────────────────────────────────
const harnessUsage: Loose = await import("../src/engines/harness-usage.ts");
const adapter = {
  normalize: (engine: string, usage: Loose, extra: Loose = {}) => usageModule.normalizeUsage({ engine, usage, ...extra }),
  estimateCodex: (usage: Loose, model: string, requests: Loose[], rates: Loose) => usageModule.estimateCodexCost(usage, model, requests, { rates }),
  turnCost: (engine: string, result: Loose) => usageModule.claudeTurnCostUSD({ ...result, engine }),
  record: async (engine: string, args: Loose) => {
    const settled = await usageModule.recordUsage({ ...args, engine });
    const row = getDb().prepare("SELECT tokens_in, tokens_out, cost_usd, cost_estimated, accounting_status FROM usage WHERE session_id = ? ORDER BY id DESC LIMIT 1").get(String(args.result?.sessionId || "")) as Loose;
    return { settled, row: { ...row } };
  },
  statusLabel: (engine: string, model: string) => modelInfo.runtimeStatusLabel({ engine, model }),
  priceClaude: (usage: Loose, model: string, rates: Loose) => externalModule.priceClaudeTokens(usage, model, rates),
  priceCodex: (usage: Loose, model: string, rates: Loose) => externalModule.priceCodexTokens(usage, model, rates),
  saveScope: (engine: string, args: Loose) => {
    const db = getDb();
    externalModule.saveScopeSessions(db, { ...args, engine });
    return (db.prepare("SELECT * FROM external_usage WHERE scope_key = ? AND engine = ? ORDER BY bucket, model").all(args.scopeKey, engine) as Loose[])
      .map(({ id: _id, ...row }) => ({ ...row }));
  },
  shared: (engine: string, mountInfo: string, stateDir: string) => externalModule.hasSharedHistoryMount(mountInfo, stateDir, harnessUsage.historyDirOf(engine)),
  fingerprint: () => externalModule.externalScanFingerprint(),
};
// ── end of adapter ──────────────────────────────────────────────────────────────────────────────

// Fixed rates, so a change to a shipped price does not move a figure recorded here. The stored
// overrides replace the shipped rate of these models only (settings.js getCodexModelRates /
// getClaudeModelRates); every other model keeps its shipped default.
const CODEX_RATE = { input: 3, cachedInput: 0.3, output: 12 };
const CLAUDE_RATE = { input: 6, cacheWrite5m: 7.5, cacheWrite1h: 12, cacheRead: 0.6, output: 30 };
saveSettings({
  engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true },
  codexRatePer1MTokens: 0, codexModelRates: { "gpt-6.2-sol": CODEX_RATE }, claudeModelRates: { "claude-opus-5-5": CLAUDE_RATE },
});
const KEY = "fixture-usage-characterization-key-0001";
const add = (input: Loose) => (store.createLicense(input) as unknown as { id: string }).id;
const licenses: Record<string, string> = {
  codexLogin: add({ kind: "codex-login", label: "Usage ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Usage Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Usage OpenAI key", type: "api", apiKey: KEY }),
  codexApiCustom: add({ kind: "codex-api", label: "Usage OpenAI-compatible server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, models: ["team-codex"] }),
  claudeApi: add({ kind: "claude-api", label: "Usage Anthropic key", type: "api", apiKey: KEY, authScheme: "x-api-key" }),
  claudeApiCustom: add({ kind: "claude-api", label: "Usage server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
  goneCodexLogin: add({ kind: "codex-login", label: "Usage deleted ChatGPT", type: "business" }),
  goneClaudeLogin: add({ kind: "claude-login", label: "Usage deleted Claude", type: "business" }),
};
await store.deleteLicense(licenses.goneCodexLogin);
await store.deleteLicense(licenses.goneClaudeLogin);
getSettings();

// Role → engine id. The built-ins are their own role; a license is named by what it is.
const BUILTINS = ["claude", "codex", "codex-channel", "codex-eu", "claude-bedrock", "qwen", "qwen-eu"];
const ENGINES: Record<string, string> = {
  ...Object.fromEntries(BUILTINS.map((id) => [id, id])),
  ...licenses,
  empty: "",
  "unknown-engine": "unknown-engine",
};
const ROLES = Object.keys(ENGINES);
const eachEngine = <T>(fn: (engine: string, role: string) => T): Record<string, T> =>
  Object.fromEntries(ROLES.map((role) => [role, fn(ENGINES[role], role)]));

test("the table is every registered engine, one license of each kind and four ids no adapter answers to", () => {
  // A license-only template (Antigravity's own id) never runs a turn, so it has no row here.
  assert.deepEqual([...registry.ENGINE_IDS].filter((id: string) => !registry.isLicenseTemplate(id)).sort(), ROLES.map((role) => ENGINES[role]).filter((id) => registry.adapterFor(id)).sort());
  for (const role of ["goneCodexLogin", "goneClaudeLogin", "empty", "unknown-engine"]) assert.equal(registry.adapterFor(ENGINES[role]), null, role);
  assert.match(licenses.goneCodexLogin, /^codex-lic-/);
  assert.match(licenses.goneClaudeLogin, /^claude-lic-/);
});

// ── (a) normalizeUsage ──────────────────────────────────────────────────────────────────────────
const CLAUDE_SHAPE = { input_tokens: 1_200, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 800, output_tokens: 450 };
const CODEX_SHAPE = { input_tokens: 50_000, cached_input_tokens: 20_000, cache_write_input_tokens: 1_000, output_tokens: 700 };
const NORMALIZE_CASES: [string, Loose][] = [
  ["", {}], ["codex", {}], ["gpt-6.2-sol", {}],
  ["", { costUSD: 0.4321 }], ["codex", { costUSD: 0.4321 }], ["gpt-6.2-sol", { costUSD: 0.4321 }],
];
// One tuple per case: [inTok, outTok, cachedTok, cacheWriteTok, costUSD, estimated].
const tuple = (value: Loose) => {
  assert.deepEqual(Object.keys(value).sort(), ["cacheWriteTok", "cachedTok", "costUSD", "estimated", "inTok", "outTok"]);
  return [value.inTok, value.outTok, value.cachedTok, value.cacheWriteTok, value.costUSD, value.estimated];
};

const NORMALIZE_EXPECTED = {
  claude: {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  codex: {
    claudeShape: [
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, 0.009, true],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, 0.10515, true],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
    ],
  },
  "codex-channel": {
    claudeShape: [
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, 0.009, true],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, 0.10515, true],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
    ],
  },
  "codex-eu": {
    claudeShape: [
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, 0.009, true],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, 0.10515, true],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
    ],
  },
  "claude-bedrock": {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  qwen: {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  "qwen-eu": {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  codexLogin: {
    claudeShape: [
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, 0.009, true],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, 0.10515, true],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
    ],
  },
  claudeLogin: {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  codexApi: {
    claudeShape: [
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, 0.009, true],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, 0.10515, true],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
    ],
  },
  codexApiCustom: {
    claudeShape: [
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, null, false],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
      [1200, 450, 0, 0, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, null, false],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
      [50000, 700, 20000, 1000, 0.4321, false],
    ],
  },
  claudeApi: {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  claudeApiCustom: {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  goneCodexLogin: {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  goneClaudeLogin: {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  empty: {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
  "unknown-engine": {
    claudeShape: [
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, null, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
      [32000, 450, 30000, 800, 0.4321, false],
    ],
    codexShape: [
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, null, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
      [50000, 700, 0, 0, 0.4321, false],
    ],
  },
};

test("normalizeUsage gives every engine the token shape and cost it gave before", () => {
  const actual = eachEngine((engine) => Object.fromEntries(([["claudeShape", CLAUDE_SHAPE], ["codexShape", CODEX_SHAPE]] as [string, Loose][])
    .map(([name, usage]) => [name, NORMALIZE_CASES.map(([model, extra]) => tuple(adapter.normalize(engine, usage, { model, ...extra })))])));
  check("NORMALIZE", actual, NORMALIZE_EXPECTED);
});

// ── (b) estimateCodexCost ───────────────────────────────────────────────────────────────────────
const RATES = { "gpt-6.2-sol": CODEX_RATE, "gpt-5.3-codex": { input: 1.75, cachedInput: 0.175, output: 14 } };
const SHORT = { input_tokens: 100_000, cached_input_tokens: 40_000, cache_write_input_tokens: 10_000, output_tokens: 5_000 };
const LONG = { input_tokens: 300_000, cached_input_tokens: 100_000, cache_write_input_tokens: 0, output_tokens: 8_000 };
const ESTIMATE_MODELS = ["", "codex", "gpt-6.2-sol", "gpt-6.2-sol-2026-11-01", "gpt-5.3-codex-spark", "unknown-model-9"];
// Per model: [aggregate short, aggregate long, detail [short], detail [long], detail [short, long]].
const ESTIMATE_CASES: [Loose, Loose[]][] = [
  [SHORT, []], [LONG, []], [SHORT, [{ usage: SHORT }]], [LONG, [{ usage: LONG }]], [{}, [{ usage: SHORT }, { usage: LONG }]],
];
const pair = (value: Loose) => {
  assert.deepEqual(Object.keys(value).sort(), ["costUSD", "estimated"]);
  return [value.costUSD, value.estimated];
};

const ESTIMATE_EXPECTED = {
  flatRateUnset: {
    "": [[null, false], [null, false], [null, false], [null, false], [null, false]],
    codex: [[null, false], [null, false], [null, false], [null, false], [null, false]],
    "gpt-6.2-sol": [[0.2595, true], [0.726, true], [0.2595, true], [1.404, true], [1.6635, true]],
    "gpt-6.2-sol-2026-11-01": [[0.2595, true], [0.726, true], [0.2595, true], [1.404, true], [1.6635, true]],
    "gpt-5.3-codex-spark": [[null, false], [null, false], [null, false], [null, false], [null, false]],
    "unknown-model-9": [[null, false], [null, false], [null, false], [null, false], [null, false]],
  },
  flatRateSet: {
    "": [[0.2625, true], [0.77, true], [null, false], [null, false], [null, false]],
    codex: [[0.2625, true], [0.77, true], [null, false], [null, false], [null, false]],
    "gpt-6.2-sol": [[0.2595, true], [0.726, true], [0.2595, true], [1.404, true], [1.6635, true]],
    "gpt-6.2-sol-2026-11-01": [[0.2595, true], [0.726, true], [0.2595, true], [1.404, true], [1.6635, true]],
    "gpt-5.3-codex-spark": [[0.2625, true], [0.77, true], [null, false], [null, false], [null, false]],
    "unknown-model-9": [[0.2625, true], [0.77, true], [null, false], [null, false], [null, false]],
  },
};

test("estimateCodexCost prices each model, request detail and the flat fallback rate as before", () => {
  const actual: Loose = {};
  for (const [label, flat] of [["flatRateUnset", 0], ["flatRateSet", 2.5]] as [string, number][]) {
    saveSettings({ codexRatePer1MTokens: flat });
    actual[label] = Object.fromEntries(ESTIMATE_MODELS.map((model) => [model, ESTIMATE_CASES.map(([usage, requests]) => pair(adapter.estimateCodex(usage, model, requests, RATES)))]));
  }
  saveSettings({ codexRatePer1MTokens: 0 });
  check("ESTIMATE", actual, ESTIMATE_EXPECTED);
});

// ── (c) claudeTurnCostUSD and recordUsage ───────────────────────────────────────────────────────
// Three sessions per engine. `cumulative`: a Claude Code session's cumulative report on its first
// and second turn (the second adds Opus work and a Haiku helper, $0.20 in all). `aggregate`: a
// Codex-shaped turn with no cumulative and no request detail. `accounted`: a Codex-shaped turn
// carrying per-request accounting for its root thread.
const TURN_SETS: Record<string, Loose[]> = {
  cumulative: [
    {
      usage: { input_tokens: 1_000, output_tokens: 200, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 300, cached_input_tokens: 400 },
      raw: { total_cost_usd: 0.3, modelUsage: { "claude-opus-5-5": { inputTokens: 1_000, outputTokens: 200, cacheReadInputTokens: 5_000, cacheCreationInputTokens: 300, costUSD: 0.3 } } },
      durationMs: 1_500,
    },
    {
      usage: { input_tokens: 500, output_tokens: 150, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 0, cached_input_tokens: 100 },
      raw: {
        total_cost_usd: 0.5,
        modelUsage: {
          "claude-opus-5-5": { inputTokens: 1_500, outputTokens: 350, cacheReadInputTokens: 9_000, cacheCreationInputTokens: 300, costUSD: 0.45 },
          "claude-haiku-4-5": { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.05 },
        },
      },
      durationMs: 900,
    },
  ],
  aggregate: [{ usage: CODEX_SHAPE, raw: { type: "turn.completed" }, durationMs: 700 }],
  accounted: [{
    usage: CODEX_SHAPE, raw: { type: "turn.completed" }, durationMs: 800,
    usageAccounting: { root: { model: "gpt-6.2-sol", usage: CODEX_SHAPE, requests: [{ usage: CODEX_SHAPE, model: "gpt-6.2-sol" }] }, children: [] },
  }],
};

// One tuple per turn: [claudeTurnCostUSD, then what recordUsage returned (costUSD, costEstimated,
// tokensIn, tokensOut), then the stored row (tokens_in, tokens_out, cost_usd, cost_estimated,
// accounting_status)]. An undefined turn cost is written "undefined".
const recordTuple = (turnCost: unknown, settled: Loose, row: Loose) => {
  assert.deepEqual(Object.keys(settled).sort(), ["costEstimated", "costUSD", "tokensIn", "tokensOut"]);
  return [turnCost === undefined ? "undefined" : turnCost, settled.costUSD, settled.costEstimated, settled.tokensIn, settled.tokensOut,
    row.tokens_in, row.tokens_out, row.cost_usd, row.cost_estimated, row.accounting_status];
};

const RECORD_EXPECTED = {
  claude: {
    cumulative: [[0.3, 0.3, false, 6300, 200, 6300, 200, 0.3, 0, "verified"], [0.2, 0.2, false, 4600, 170, 4600, 170, 0.2, 0, "verified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "provider-reported"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  codex: {
    cumulative: [["undefined", null, false, 1000, 200, 1000, 200, null, 0, "unverified"], ["undefined", null, false, 500, 150, 500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "unverified"]],
    accounted: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "verified"]],
  },
  "codex-channel": {
    cumulative: [["undefined", null, false, 1000, 200, 1000, 200, null, 0, "unverified"], ["undefined", null, false, 500, 150, 500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "unverified"]],
    accounted: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "verified"]],
  },
  "codex-eu": {
    cumulative: [["undefined", null, false, 1000, 200, 1000, 200, null, 0, "unverified"], ["undefined", null, false, 500, 150, 500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "unverified"]],
    accounted: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "verified"]],
  },
  "claude-bedrock": {
    cumulative: [["undefined", null, false, 6300, 200, 6300, 200, null, 0, "unverified"], ["undefined", null, false, 4500, 150, 4500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  qwen: {
    cumulative: [["undefined", null, false, 6300, 200, 6300, 200, null, 0, "unverified"], ["undefined", null, false, 4500, 150, 4500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  "qwen-eu": {
    cumulative: [["undefined", null, false, 6300, 200, 6300, 200, null, 0, "unverified"], ["undefined", null, false, 4500, 150, 4500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  codexLogin: {
    cumulative: [["undefined", null, false, 1000, 200, 1000, 200, null, 0, "unverified"], ["undefined", null, false, 500, 150, 500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "unverified"]],
    accounted: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "verified"]],
  },
  claudeLogin: {
    cumulative: [[0.3, 0.3, false, 6300, 200, 6300, 200, 0.3, 0, "verified"], [0.2, 0.2, false, 4600, 170, 4600, 170, 0.2, 0, "verified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "provider-reported"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  codexApi: {
    cumulative: [["undefined", null, false, 1000, 200, 1000, 200, null, 0, "unverified"], ["undefined", null, false, 500, 150, 500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "unverified"]],
    accounted: [["undefined", 0.10515, true, 50000, 700, 50000, 700, 0.10515, 1, "verified"]],
  },
  codexApiCustom: {
    cumulative: [["undefined", null, false, 1000, 200, 1000, 200, null, 0, "unverified"], ["undefined", null, false, 500, 150, 500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  claudeApi: {
    cumulative: [[0.3, 0.3, false, 6300, 200, 6300, 200, 0.3, 0, "verified"], [0.2, 0.2, false, 4600, 170, 4600, 170, 0.2, 0, "verified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "provider-reported"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  claudeApiCustom: {
    cumulative: [["undefined", null, false, 6300, 200, 6300, 200, null, 0, "unverified"], ["undefined", null, false, 4500, 150, 4500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  goneCodexLogin: {
    cumulative: [["undefined", null, false, 6300, 200, 6300, 200, null, 0, "unverified"], ["undefined", null, false, 4500, 150, 4500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  goneClaudeLogin: {
    cumulative: [["undefined", null, false, 6300, 200, 6300, 200, null, 0, "unverified"], ["undefined", null, false, 4500, 150, 4500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  empty: {
    cumulative: [["undefined", null, false, 6300, 200, 6300, 200, null, 0, "unverified"], ["undefined", null, false, 4500, 150, 4500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
  "unknown-engine": {
    cumulative: [["undefined", null, false, 6300, 200, 6300, 200, null, 0, "unverified"], ["undefined", null, false, 4500, 150, 4500, 150, null, 0, "unverified"]],
    aggregate: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "unverified"]],
    accounted: [["undefined", null, false, 50000, 700, 50000, 700, null, 0, "verified"]],
  },
};

test("claudeTurnCostUSD and the stored ledger row are what they were for every engine, turn after turn", async () => {
  const actual: Loose = {};
  for (const role of ROLES) {
    const engine = ENGINES[role];
    actual[role] = {};
    for (const [set, turns] of Object.entries(TURN_SETS)) {
      const sessionId = `hz-usage-${set}-${role}`;
      const recorded = [];
      for (const turn of turns) {
        // Each engine's root thread is its own component (the source key is unique ledger-wide).
        const accounting = turn.usageAccounting && { ...turn.usageAccounting, root: { ...turn.usageAccounting.root, sourceId: `codex-root:${sessionId}`, sessionId } };
        const result = { ...turn, ...(accounting ? { usageAccounting: accounting } : {}), sessionId, model: "gpt-6.2-sol" };
        const turnCost = adapter.turnCost(engine, result);
        const { settled, row } = await adapter.record(engine, { channelId: `C_HZ_${role}`, slug: `hz-${role}`, authorId: "U_HZ", model: "gpt-6.2-sol", result });
        recorded.push(recordTuple(turnCost, settled, row));
      }
      actual[role][set] = recorded;
    }
  }
  check("RECORD", actual, RECORD_EXPECTED);
});

// ── (d) runtimeStatusLabel ──────────────────────────────────────────────────────────────────────
const LABEL_EXPECTED = {
  claude: ["", "Opus 5.5 (high)", "gpt-6.2-sol (high)"],
  codex: ["gpt-6.2-astra (medium)", "Opus 5.5 (medium)", "gpt-6.2-sol (medium)"],
  "codex-channel": ["gpt-6.2-astra (medium)", "Opus 5.5 (medium)", "gpt-6.2-sol (medium)"],
  "codex-eu": ["gpt-6.2-astra (medium)", "Opus 5.5 (medium)", "gpt-6.2-sol (medium)"],
  "claude-bedrock": ["", "Opus 5.5 (high)", "gpt-6.2-sol (high)"],
  qwen: ["", "Opus 5.5 (high)", "gpt-6.2-sol (high)"],
  "qwen-eu": ["", "Opus 5.5 (high)", "gpt-6.2-sol (high)"],
  codexLogin: ["gpt-6.2-astra (medium)", "Opus 5.5 (medium)", "gpt-6.2-sol (medium)"],
  claudeLogin: ["", "Opus 5.5 (high)", "gpt-6.2-sol (high)"],
  codexApi: ["gpt-6.2-astra (medium)", "Opus 5.5 (medium)", "gpt-6.2-sol (medium)"],
  codexApiCustom: ["team-codex (medium)", "Opus 5.5 (medium)", "gpt-6.2-sol (medium)"],
  claudeApi: ["", "Opus 5.5 (high)", "gpt-6.2-sol (high)"],
  claudeApiCustom: ["", "Opus 5.5 (high)", "gpt-6.2-sol (high)"],
  goneCodexLogin: ["", "Opus 5.5", "gpt-6.2-sol"],
  goneClaudeLogin: ["", "Opus 5.5", "gpt-6.2-sol"],
  empty: ["", "Opus 5.5", "gpt-6.2-sol"],
  "unknown-engine": ["", "Opus 5.5", "gpt-6.2-sol"],
};

test("runtimeStatusLabel names the same model and effort for every engine", () => {
  const actual = eachEngine((engine) => ["", "claude-opus-5-5", "gpt-6.2-sol"].map((model) => adapter.statusLabel(engine, model)));
  check("LABEL", actual, LABEL_EXPECTED);
});

// ── (e) the outside-usage scan ──────────────────────────────────────────────────────────────────
const FIXED_CLAUDE_RATES = { "claude-opus-5-5": CLAUDE_RATE, "claude-haiku-4-5": { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 } };
const CLAUDE_TOKENS = { input_tokens: 10_000, cached_input_tokens: 200_000, cache_write_5m_tokens: 3_000, cache_write_1h_tokens: 2_000, output_tokens: 4_000 };
const CODEX_TOKENS = { input_tokens: 400_000, cached_input_tokens: 150_000, cache_write_input_tokens: 5_000, output_tokens: 9_000 };

const PRICE_EXPECTED = {
  claude: { "claude-opus-5-5": 0.3465, "claude-opus-5-5-20261101": 0.3465, "claude-haiku-4-5": 0.05775, opus: null, "unknown-model-9": null, "": null },
  codex: {
    "gpt-6.2-sol": 0.90675,
    "gpt-6.2-sol-2026-11-01": 0.90675,
    "GPT-6.2-SOL": 0.90675,
    "gpt-5.3-codex": 0.591938,
    "gpt-5.3-codex-spark": null,
    codex: null,
    "unknown-model-9": null,
    "": null,
  },
};

test("outside usage is priced from the rate tables as before", () => {
  const actual = {
    claude: Object.fromEntries(["claude-opus-5-5", "claude-opus-5-5-20261101", "claude-haiku-4-5", "opus", "unknown-model-9", ""]
      .map((model) => [model, adapter.priceClaude(CLAUDE_TOKENS, model, FIXED_CLAUDE_RATES)])),
    codex: Object.fromEntries(["gpt-6.2-sol", "gpt-6.2-sol-2026-11-01", "GPT-6.2-SOL", "gpt-5.3-codex", "gpt-5.3-codex-spark", "codex", "unknown-model-9", ""]
      .map((model) => [model, adapter.priceCodex(CODEX_TOKENS, model, RATES)])),
  };
  check("PRICE", actual, PRICE_EXPECTED);
});

const NOW = 1_800_000_000_000;
const outsideSession = (sessionId: string, model: string, usage: Loose) => ({
  sessionId, cwd: "/work/hz-outside", origin: "terminal", size: 321, mtimeMs: NOW - 5_000,
  buckets: [
    { bucket: "2027-01-15T08", model, requests: 3, turns: 1, usage },
    { bucket: "2027-01-15T09", model: "", requests: 0, turns: 2, usage: {} },
  ],
});

const SCOPE_EXPECTED = {
  claude: [
    {
      scope: "host",
      scope_key: "hz-claude-scope",
      engine: "claude",
      session_id: "hz-outside-claude",
      bucket: "2027-01-15T08",
      model: "claude-opus-5-5",
      origin: "terminal",
      cwd: "/work/hz-outside",
      channel_id: "",
      slug: "",
      turns: 1,
      requests: 3,
      tokens_in: 215000,
      tokens_cached: 200000,
      tokens_cache_write: 5000,
      tokens_out: 4000,
      cost_usd: 0.3465,
      cost_estimated: 1,
      updated_ms: 1800000000000,
    },
  ],
  codex: [
    {
      scope: "host",
      scope_key: "hz-codex-scope",
      engine: "codex",
      session_id: "hz-outside-codex",
      bucket: "2027-01-15T08",
      model: "gpt-6.2-sol",
      origin: "terminal",
      cwd: "/work/hz-outside",
      channel_id: "",
      slug: "",
      turns: 1,
      requests: 3,
      tokens_in: 400000,
      tokens_cached: 150000,
      tokens_cache_write: 5000,
      tokens_out: 9000,
      cost_usd: 0.90675,
      cost_estimated: 1,
      updated_ms: 1800000000000,
    },
  ],
};

test("a saved outside session writes the same rows for each engine", () => {
  const actual = {
    claude: adapter.saveScope("claude", { scope: "host", scopeKey: "hz-claude-scope", sessions: [outsideSession("hz-outside-claude", "claude-opus-5-5", CLAUDE_TOKENS)], index: [], now: NOW }),
    codex: adapter.saveScope("codex", { scope: "host", scopeKey: "hz-codex-scope", sessions: [outsideSession("hz-outside-codex", "gpt-6.2-sol", CODEX_TOKENS)], index: [], now: NOW }),
  };
  check("SCOPE", actual, SCOPE_EXPECTED);
});

const SHARED_EXPECTED = {
  claude: { projects: true, sessions: false, both: true, none: false },
  codex: { projects: false, sessions: true, both: true, none: false },
  qwen: { projects: false, sessions: false, both: false, none: false },
  empty: { projects: false, sessions: false, both: false, none: false },
};

test("a shared history mount is recognised for the same engines and folders", () => {
  const stateDir = "/home/agent/.engine-state";
  const line = (mount: string) => `101 42 0:1 /source ${mount} rw - ext4 /dev/example rw`;
  const mounts = { projects: line(`${stateDir}/projects`), sessions: line(`${stateDir}/sessions`), both: `${line(`${stateDir}/projects`)}\n${line(`${stateDir}/sessions`)}`, none: line("/home/agent") };
  const actual = Object.fromEntries(["claude", "codex", "qwen", ""].map((engine) => [engine || "empty",
    Object.fromEntries(Object.entries(mounts).map(([name, mountInfo]) => [name, adapter.shared(engine, mountInfo, stateDir)]))]));
  check("SHARED", actual, SHARED_EXPECTED);
});

const FINGERPRINT_EXPECTED = "v2:12698653b917abcf";

test("the outside-scan fingerprint of the fixed rates is unchanged", () => {
  // A deliberate change to a SHIPPED rate table moves this string (and makes every deployment
  // reprocess its outside usage); a harness-name refactor must not.
  check("FINGERPRINT", adapter.fingerprint(), FINGERPRINT_EXPECTED);
});

function check(name: string, actual: unknown, expected: unknown) {
  assert.deepEqual(actual, expected, name);
}
