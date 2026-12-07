// Session adoption, a plugin package's declared engines and the /model wizard's legacy picker
// values read harness facts (src/engines/license-state.js HARNESSES), not harness names. Each is
// compared here with the expression it replaced: the truth tables are unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const { HARNESS_IDS } = await import("../src/engines/license-state.js");
const adopt = await import("../src/gateway/session-adopt.js");
const { pluginSummaryFromMetadata } = await import("../src/gateway/skills/plugin-summary.js");

// ── The /model wizard's legacy picker values ──────────────────────────────────────────────────
// The engine table of test/engine-capacity-facts.test.ts: every registered engine (the built-ins
// and their variants, plus one license of each kind) and two ids no adapter answers to.
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-picker-facts-key-0001";
const add = (input: Record<string, unknown>) => (store.createLicense(input) as unknown as { id: string }).id;
for (const input of [
  { kind: "codex-login", label: "Picker ChatGPT", type: "business" },
  { kind: "claude-login", label: "Picker Claude", type: "business" },
  { kind: "codex-api", label: "Picker OpenAI key", type: "api", apiKey: KEY },
  { kind: "claude-api", label: "Picker server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] },
]) add(input);
getSettings();
const engines = [...registry.ENGINE_IDS, "", "unknown-engine"];

// The list and expression src/slack/model-wizard.js held before this change.
const OLD_LEGACY = new Set(["best", "opus", "opus[1m]", "sonnet", "sonnet[1m]", "haiku", "fable", "opusplan"]);
const oldIsLegacy = (engine: string, value: string) => registry.harnessOf(engine) === "claude" && OLD_LEGACY.has(value);

test("isLegacyPickerModel decides as the wizard's old harness comparison did", () => {
  assert.ok(engines.some((id) => registry.adapterFor(id)?.modelFamily === "qwen"), "a qwen engine is registered");
  for (const kind of ["claude-lic-", "codex-lic-", "claude-api-", "codex-api-"]) assert.ok(engines.some((id) => id.startsWith(kind)), kind);
  for (const engine of engines) {
    for (const value of [...OLD_LEGACY, "gpt-6.2-sol", "claude-opus-5", ""]) {
      assert.equal(registry.isLegacyPickerModel(engine, value), oldIsLegacy(engine, value), `${engine || "(empty)"} / ${value || "(empty)"}`);
    }
  }
  assert.equal(registry.isLegacyPickerModel("claude", "opusplan"), true);
  assert.equal(registry.isLegacyPickerModel("codex", "opus"), false);
});

// ── Plugin package engines ────────────────────────────────────────────────────────────────────
// The old filter: `value === "claude" || value === "codex"`.
const oldPluginEngines = (values: unknown[]) => values.filter((value) => value === "claude" || value === "codex");

test("a plugin package's engines keep the same values the old filter kept", () => {
  const declared = ["claude", "codex", "qwen", "", 1, null, "Claude", "codex"];
  const summary = pluginSummaryFromMetadata({ plugin: { kind: "plugin", engines: declared } });
  assert.deepEqual(summary?.engines, oldPluginEngines(declared));
  assert.deepEqual(pluginSummaryFromMetadata({ plugin: { kind: "plugin", engines: ["claude", "codex", "qwen", "", 1] } })?.engines, ["claude", "codex"]);
  assert.deepEqual(pluginSummaryFromMetadata({ plugin: { kind: "plugin", engines: "claude" } })?.engines, []);
});

// ── Session adoption ──────────────────────────────────────────────────────────────────────────
// Each harness reads its own transcript store: a Claude session is found as a Claude session only,
// a Codex rollout as a Codex session only, and an engine with no adoptable harness finds nothing.
const STATE = tempDir("cg-picker-facts-state-");
const CODEX_STATE = path.join(STATE, "codex");
const WORK = tempDir("cg-picker-facts-work-");
const CLAUDE_ID = "0b4f1c6e-2a3d-4c5b-9e8f-7a6b5c4d3e21";
const CODEX_ID = "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b";
{
  const dir = path.join(STATE, "projects", adopt.claudeProjectDirName(WORK));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${CLAUDE_ID}.jsonl`), `${JSON.stringify({ type: "user", sessionId: CLAUDE_ID, cwd: WORK })}\n`);
  const rollouts = path.join(CODEX_STATE, "sessions", "2026", "12", "06");
  mkdirSync(rollouts, { recursive: true });
  writeFileSync(path.join(rollouts, `rollout-2026-12-06T10-00-00-${CODEX_ID}.jsonl`), `${JSON.stringify({ type: "session_meta", payload: { id: CODEX_ID, cwd: WORK } })}\n`);
}
const dirs = { claude: STATE, codex: CODEX_STATE };
const locate = (engine: string, id: string) => adopt.locateSession(engine, id, { dirs });

test("every runnable harness has a session locator, in the bare-id search order", () => {
  // Antigravity is declared before it can run: nothing of it can be adopted yet.
  assert.deepEqual(Object.keys(adopt.SESSION_LOCATORS), HARNESS_IDS.filter((id: string) => id !== "agy"));
  assert.ok(Object.isFrozen(adopt.SESSION_LOCATORS));
});

test("each harness finds its own sessions and only those", async () => {
  const claude = await locate("claude", CLAUDE_ID);
  assert.equal(claude?.cwd, WORK);
  assert.equal(claude?.store, "host");
  assert.equal(claude?.projectDir, adopt.claudeProjectDirName(WORK));
  const codex = await locate("codex", CODEX_ID);
  assert.equal(codex?.cwd, WORK);
  assert.equal(codex?.store, "host");
  assert.equal(codex?.projectDir, "");
  assert.equal(await locate("claude", CODEX_ID), null);
  assert.equal(await locate("codex", CLAUDE_ID), null);
  for (const engine of ["", "unknown-engine"]) assert.equal(await locate(engine, CLAUDE_ID), null, engine || "(empty)");
});

test("a bare id is searched in the thread's harness first, then the other one", async () => {
  for (const [threadEngine, id, engine] of [["claude", CODEX_ID, "codex"], ["codex", CLAUDE_ID, "claude"], ["claude", CLAUDE_ID, "claude"], ["codex", CODEX_ID, "codex"]]) {
    const plan = await adopt.planSessionAdoption({ arg: id, slug: "acme", threadKey: "1700000000.000200", workDir: WORK, threadEngine, dirs });
    assert.equal(plan.ok, true, `${threadEngine} thread, ${engine} session`);
    assert.equal(plan.engine, engine);
  }
});
