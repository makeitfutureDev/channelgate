// The run orchestrator's capacity and fallback rules read engine facts (src/engines/), not harness
// names. Each helper is compared here with the literal expression it replaced in
// src/gateway/run.js, over every registered engine (the built-ins and their variants, plus one
// license of each kind below) and two ids no adapter answers to: the truth tables are unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const { validateEngineAdapter } = await import("../src/engines/contract.js");
const { BUILTIN_ENGINE_ADAPTERS } = await import("../src/engines/adapters.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-capacity-facts-key-0001";
const add = (input: Record<string, unknown>) => (store.createLicense(input) as unknown as { id: string }).id;
const licenses = {
  codexLogin: add({ kind: "codex-login", label: "Capacity ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Capacity Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Capacity OpenAI key", type: "api", apiKey: KEY }),
  claudeApi: add({ kind: "claude-api", label: "Capacity server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
};
getSettings();
const engines = [...registry.ENGINE_IDS, "", "unknown-engine"];

// The expressions as run.js wrote them before this change.
const oldContinues = (engine: string) => (registry.adapterFor(engine)?.modelFamily || engine) === "codex";
const oldAlternatives = (current: string) => registry.modelsForEngine("codex")
  .map((entry: { value?: string }) => String(entry.value || ""))
  .filter((value: string) => value && value !== "codex" && value !== current);
const oldFellBackToCodex = (id: string) => id === "codex";

test("the table covers each harness, a qwen engine and one license of every kind", () => {
  for (const id of ["claude", "codex", ...Object.values(licenses)]) assert.ok(engines.includes(id), `${id} is registered`);
  assert.ok(engines.some((id) => registry.adapterFor(id)?.modelFamily === "qwen"), "a qwen engine is registered");
  assert.match(licenses.codexLogin, /^codex-lic-/);
  assert.match(licenses.claudeLogin, /^claude-lic-/);
  assert.match(licenses.codexApi, /^codex-api-/);
  assert.match(licenses.claudeApi, /^claude-api-/);
});

test("continuesAfterCapacity decides as the old model-family comparison did", () => {
  for (const engine of engines) assert.equal(registry.continuesAfterCapacity(engine), oldContinues(engine), engine || "(empty)");
  assert.equal(registry.continuesAfterCapacity("codex"), true);
  assert.equal(registry.continuesAfterCapacity(licenses.codexLogin), true, "a ChatGPT sign-in license keeps the CLI's session");
  assert.equal(registry.continuesAfterCapacity(licenses.codexApi), false, "a provider license does not");
  assert.equal(registry.continuesAfterCapacity("claude"), false);
});

test("capacityAlternativeModels is the old list for every current model", () => {
  const catalog = registry.modelsForEngine("codex").map((entry: { value?: string }) => String(entry.value || ""));
  assert.ok(catalog.length > 1, "the Codex catalog has models to move to");
  for (const current of ["", "codex", "unknown-model", ...catalog]) {
    assert.deepEqual(registry.capacityAlternativeModels(current), oldAlternatives(current), current || "(empty)");
  }
});

test("isBuiltinCodex is true for the built-in Codex sign-in only", () => {
  for (const engine of engines) assert.equal(registry.isBuiltinCodex(engine), oldFellBackToCodex(engine), engine || "(empty)");
  assert.equal(registry.isBuiltinCodex(licenses.codexLogin), false);
});

test("a capacityContinuation fact that is not a boolean does not load", () => {
  const codex = BUILTIN_ENGINE_ADAPTERS.find((adapter: { id: string }) => adapter.id === "codex");
  assert.throws(() => validateEngineAdapter({ ...codex, id: "capacity-probe", capacityContinuation: "yes" }), /malformed capacityContinuation/);
  assert.doesNotThrow(() => validateEngineAdapter({ ...codex, id: "capacity-probe", capacityContinuation: false }));
});
