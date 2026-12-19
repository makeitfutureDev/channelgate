// Retired models (src/engines/retired-models.ts): a stored model the gateway no longer offers reads,
// runs and is shown as its successor wherever it was stored, and is never offered again; a provider
// license's own model ids are left exactly as its administrator entered them.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { RETIRED_MODELS, currentModel, isRetiredModel } = await import("../src/engines/retired-models.ts");
const { adapterFor, modelsForEngine, createEngineModelCatalog } = await import("../src/engines/registry.js");
const { saveSettings, getDefaultModel, getModelShortcuts, getUtilityTurnModel } = await import("../src/config/settings.js");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { setThreadEngine, setThreadModel, getThreadModel, setThreadRuntimeOverrides, threadRuntimeRows } = await import("../src/gateway/thread-engine.js");
const { skillModelPreference } = await import("../src/gateway/skill-runtime.js");

test("every replacement is a model the harness offers today, and no offered model is retired", () => {
  for (const [harness, table] of Object.entries(RETIRED_MODELS)) {
    if (!Object.keys(table).length) continue;
    const offered = adapterFor(harness).models.map((entry: { value: string }) => entry.value);
    for (const [old, replacement] of Object.entries(table)) {
      assert.ok(offered.includes(replacement), `${old} → ${replacement} must be in the ${harness} catalog`);
      assert.ok(!offered.includes(old), `${old} must not be offered by ${harness}`);
    }
    for (const value of modelsForEngine(harness).map((entry: { value: string }) => entry.value)) {
      assert.equal(isRetiredModel(value, harness), false, `${value} is offered but retired`);
    }
  }
});

test("the agreed replacements", () => {
  assert.equal(currentModel("gpt-6.2-astra", "codex"), "gpt-6.3-astra");
  assert.equal(currentModel("gpt-6-astra", "codex"), "gpt-6.3-astra");
  assert.equal(currentModel("gpt-6.1-sol", "codex"), "gpt-6.2-sol");
  assert.equal(currentModel("gpt-6-sol", "codex-eu"), "gpt-6.2-sol");
  assert.equal(currentModel("gpt-5.6-luna", "codex"), "gpt-6-luna");
  assert.equal(currentModel("claude-haiku-4-5", "claude"), "claude-haiku-5-5");
  assert.equal(currentModel("claude-opus-4-8", "claude"), "claude-opus-5-5");
  assert.equal(currentModel("claude-sonnet-4-6", ""), "claude-sonnet-5-5");
  assert.equal(currentModel("claude-fable-5-1", "claude-lic-0123abcd"), "claude-fable-5-2");
});

test("current models, aliases, unknown ids and other harnesses' engines are left alone", () => {
  for (const value of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "codex", "opus", "haiku", "claude-mythos-5-1", "gpt-6.9-sol", ""]) {
    assert.equal(currentModel(value, "codex"), value);
  }
  assert.equal(currentModel("gpt-6-astra", "claude"), "gpt-6-astra", "a Claude engine never rewrites a Codex id");
});

test("a provider license keeps the model ids its administrator entered", () => {
  assert.equal(currentModel("gpt-6-astra", "codex-api-0123abcd"), "gpt-6-astra");
  assert.equal(currentModel("claude-opus-4-8", "claude-aws-0123abcd"), "claude-opus-4-8");
  assert.equal(isRetiredModel("gpt-6-astra", "codex-api-0123abcd"), false);
});

test("live discovery never offers a retired model", async () => {
  const adapter = adapterFor("codex");
  const registry = {
    ids: ["codex"],
    require: () => ({ ...adapter, discoverModels: async () => [
      { value: "gpt-6.3-astra" }, { value: "gpt-6.2-astra" }, { value: "gpt-6.2-sol" }, { value: "gpt-6.1-sol" }, { value: "gpt-6-astra" }, { value: "gpt-6-luna" },
    ] }),
    manifests: () => [],
  };
  const catalog = createEngineModelCatalog(registry, { log: () => {} });
  await catalog.refresh("codex");
  assert.deepEqual(catalog.snapshot("codex").models.map((entry: { value: string }) => entry.value), ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"]);
});

test("a thread pinned to a retired model reads as its successor, and a writer's compare agrees", async () => {
  const slug = "retired-thread";
  await setThreadEngine(slug, "t1", "codex");
  await setThreadModel(slug, "t1", "gpt-6-astra");
  assert.equal(await getThreadModel(slug, "t1"), "gpt-6.3-astra");
  const rows = threadRuntimeRows(slug, "t1");
  assert.equal(rows.model, "gpt-6.3-astra");
  // A writer that read the rows above saves without a stale-settings refusal.
  setThreadRuntimeOverrides(slug, "t1", { engine: "codex", model: "gpt-6.2-sol", effort: "" }, { expected: { engine: rows.engine, model: rows.model, effort: rows.effort } });
  assert.equal(await getThreadModel(slug, "t1"), "gpt-6.2-sol");
});

test("a conversation default, the gateway default, shortcuts and the review model follow the table", async () => {
  const entry = await upsertChannelEntry("C_RETIRED", { name: "retired", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { channelId: "C_RETIRED", name: entry.name, type: "channel", isDM: false, engine: "codex", model: "gpt-6.1-sol" });
  assert.equal((await getChannelMeta(entry.slug)).model, "gpt-6.2-sol");

  saveSettings({
    defaultCodexModel: "gpt-6.1-sol",
    defaultClaudeModel: "claude-haiku-4-5",
    memoryReviewCodexModel: "gpt-5.6-luna",
    modelShortcuts: { old: { engine: "codex", model: "gpt-6-astra" }, quick: { engine: "claude", model: "claude-sonnet-4-6" } },
  });
  assert.equal(getDefaultModel("codex"), "gpt-6.2-sol");
  assert.equal(getDefaultModel("claude"), "claude-haiku-5-5");
  assert.equal(getUtilityTurnModel("codex"), "gpt-6-luna");
  assert.deepEqual(getModelShortcuts(), {
    old: { engine: "codex", model: "gpt-6.3-astra" },
    quick: { engine: "claude", model: "claude-sonnet-5-5" },
  });
});

test("a skill written for a retired model prefers its successor", () => {
  assert.deepEqual(skillModelPreference({ meta: { model: "gpt-6.1-sol" } }), { model: "gpt-6.2-sol", engine: "codex" });
  assert.deepEqual(skillModelPreference({ meta: { model: "claude-opus-4-8" } }), { model: "claude-opus-5-5", engine: "claude" });
});
