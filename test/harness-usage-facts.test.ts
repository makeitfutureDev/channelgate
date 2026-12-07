// The usage ledger, the outside-usage scan and the run label read harness FACTS
// (src/engines/harness-usage.ts over license-state.js HARNESSES) instead of comparing harness names.
// Each fact is checked against the expression it replaced, over every registered engine, one
// license of each kind, two ids of deleted licenses, "" and an unknown id; the money figures
// themselves are pinned in test/harness-usage-characterization.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const { HARNESSES, HARNESS_IDS } = await import("../src/engines/license-state.js");
const facts = await import("../src/engines/harness-usage.ts");
type Loose = Record<string, any>;
const external: Loose = await import("../src/gateway/external-usage.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-usage-facts-key-0001";
const add = (input: Loose) => (store.createLicense(input) as unknown as { id: string }).id;
const licenses: Record<string, string> = {
  codexLogin: add({ kind: "codex-login", label: "Facts ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Facts Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Facts OpenAI key", type: "api", apiKey: KEY }),
  codexApiCustom: add({ kind: "codex-api", label: "Facts OpenAI-compatible server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, models: ["team-codex"] }),
  claudeApi: add({ kind: "claude-api", label: "Facts Anthropic key", type: "api", apiKey: KEY, authScheme: "x-api-key" }),
  claudeApiCustom: add({ kind: "claude-api", label: "Facts server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
  goneCodexLogin: add({ kind: "codex-login", label: "Facts deleted ChatGPT", type: "business" }),
  goneClaudeLogin: add({ kind: "claude-login", label: "Facts deleted Claude", type: "business" }),
};
await store.deleteLicense(licenses.goneCodexLogin);
await store.deleteLicense(licenses.goneClaudeLogin);
getSettings();
const ENGINES = [...new Set([...registry.ENGINE_IDS, ...Object.values(licenses), "", "unknown-engine"])];

test("the engine table covers every registered engine and ids no adapter answers to", () => {
  for (const id of registry.ENGINE_IDS) assert.ok(ENGINES.includes(id), id);
  for (const id of [licenses.goneCodexLogin, licenses.goneClaudeLogin, "", "unknown-engine"]) assert.equal(registry.adapterFor(id), null, id);
  // The trap the token shape avoids: a deleted license still has a harness by its id's prefix.
  assert.equal(registry.harnessOf(licenses.goneCodexLogin), "codex");
});

test("every harness declares the usage facts, and the outside-usage table has one entry per scanned harness in order", () => {
  // Antigravity is declared before it can run, and its outside usage is not scanned.
  assert.deepEqual(Object.keys(external.HARNESS_USAGE_SOURCES), HARNESS_IDS.filter((id: string) => id !== "agy"));
  for (const harness of HARNESSES as readonly Loose[]) {
    assert.ok(typeof harness.historyDir === "string" && harness.historyDir, `${harness.id} historyDir`);
    assert.ok(["anthropic", "openai", "google"].includes(harness.tokenShape), `${harness.id} tokenShape`);
    assert.equal(typeof harness.cumulativeSessionCost, "boolean", `${harness.id} cumulativeSessionCost`);
    assert.ok(["reported", "catalog-first"].includes(harness.defaultModel), `${harness.id} defaultModel`);
    assert.ok(Array.isArray(harness.modelAliases), `${harness.id} modelAliases`);
  }
  for (const [harness, source] of Object.entries(external.HARNESS_USAGE_SOURCES as Record<string, Loose>)) {
    for (const key of ["hostStateDir", "scanHost", "rates", "price", "tokenColumns"]) assert.equal(typeof source[key], "function", `${harness} ${key}`);
    assert.ok(source.reducer.url instanceof URL && source.reducer.exportName && source.reducer.operation, `${harness} reducer`);
  }
});

test("the facts hold today's values", () => {
  assert.deepEqual(HARNESS_IDS.map((id: string) => facts.historyDirOf(id)), ["projects", "sessions", "conversations"]);
  for (const other of ["qwen", "", "unknown-engine", undefined, null]) assert.equal(facts.historyDirOf(other), "");
  // The container's state directory comes from the engine's own adapter: the same keys the scan named by hand.
  assert.deepEqual(HARNESS_IDS.map((id: string) => registry.engineSessionState(id)?.containerDirKey), ["claudeConfigDir", "codexHome", undefined], "Antigravity has no adapter yet");
  const reducers = Object.fromEntries(Object.entries(external.HARNESS_USAGE_SOURCES as Record<string, Loose>)
    .map(([harness, source]) => [harness, [source.reducer.url.pathname.split("/src/")[1], source.reducer.exportName, source.reducer.operation]]));
  assert.deepEqual(reducers, { claude: ["gateway/claude-usage.js", "reduceClaudeUsage", "scan"], codex: ["engines/codex-usage.js", "reduceCodexUsage", "external"] });
});

test("the token shape is the CLI that ran: exactly the old codex test, deleted licenses keeping the Claude shape", () => {
  const usage = { input_tokens: 1_200, prompt_tokens: 9, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 800, output_tokens: 450, cached_input_tokens: 400, cache_write_input_tokens: 70 };
  // A license-only template (Antigravity's own id) postdates the old test: its CLI's own token shape
  // (cache_read_tokens, no cache writes) is pinned in test/agy-adapter.test.ts.
  for (const engine of ENGINES.filter((id: string) => !registry.isLicenseTemplate(id))) {
    const adapter: Loose | null = registry.adapterFor(engine);
    const old = engine === "codex" || adapter?.modelFamily === "codex" || adapter?.cli === "codex";
    assert.equal(old, adapter?.cli === "codex", `equivalence for ${engine || "(empty)"}`);
    const figures = facts.engineTokenFigures(engine, usage);
    assert.deepEqual(figures, old
      ? { inTok: 1_200, outTok: 450, cachedTok: 400, cacheWriteTok: 70 }
      : { inTok: 32_000, outTok: 450, cachedTok: 30_000, cacheWriteTok: 800 }, engine || "(empty)");
  }
  assert.deepEqual(facts.engineTokenFigures(licenses.goneCodexLogin, { input_tokens: 5, output_tokens: 1 }), { inTok: 5, outTok: 1, cachedTok: 0, cacheWriteTok: 0 });
  assert.deepEqual(facts.engineTokenFigures("claude", { prompt_tokens: 7, completion_tokens: 3 }), { inTok: 7, outTok: 3, cachedTok: 0, cacheWriteTok: 0 });
});

test("the cumulative-session cost, the catalog-first model and the CLI model alias decide as the names did", () => {
  for (const engine of ENGINES) {
    const label = engine || "(empty)";
    assert.equal(facts.reportsCumulativeSessionCost(engine), registry.adapterFor(engine)?.cli === "claude" && registry.engineSupports(engine, "realCost"), label);
    assert.equal(facts.runsCatalogFirstModel(engine), registry.harnessOf(engine) === "codex", label);
  }
  for (const model of ["codex", "", "gpt-6.2-sol", "claude-opus-5-5", "codex-mini", "projects"]) assert.equal(facts.isCliModelAlias(model), model === "codex", model);
});

test("the shared-history check is self-contained: it runs from its own text, with the history folder as data", () => {
  const mount = (target: string) => `101 42 0:1 /source ${target} rw - ext4 /dev/example rw`;
  const source = `const shared = (${external.hasSharedHistoryMount.toString()});
process.stdout.write(JSON.stringify([
  shared(${JSON.stringify(mount("/home/agent/.claude/projects"))}, "/home/agent/.claude", "projects"),
  shared(${JSON.stringify(mount("/home/agent/.codex/sessions"))}, "/home/agent/.codex", "sessions"),
  shared(${JSON.stringify(mount("/home/agent/.codex/sessions"))}, "/home/agent/.codex", ""),
]));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [true, true, false]);
});

test("a harness without an outside-usage source is refused, never read with another harness's prices", async () => {
  const { getDb } = await import("../src/db/index.js");
  assert.throws(() => external.saveScopeSessions(getDb(), { scope: "host", scopeKey: "", engine: "qwen", sessions: [], index: [] }), /no outside-usage source/);
  assert.throws(() => external.saveScopeSessions(getDb(), { scope: "host", scopeKey: "", engine: "constructor", sessions: [], index: [] }), /no outside-usage source/);
});
