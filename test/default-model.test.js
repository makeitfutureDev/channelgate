// Gateway-wide default model (per engine): resolution, trimming, and the round-trip through
// saveSettings — the setting that keeps gateway runs pinned even when the admin's interactive
// terminal `/model` changes the CLI's own default.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv(); // scratch gateway dir — getSettings() reads no real config

const { getDefaultModel, getDefaultEffort, saveSettings, settingsForApi } = await import("../src/config/settings.js");
const { isValidModel } = await import("../src/slack/util.js");
const { invalidModelOrEffort } = await import("../src/web/routes/helpers.js");

test("unset default model is empty for both engines (CLI default)", () => {
  assert.equal(getDefaultModel("claude"), "");
  assert.equal(getDefaultModel("codex"), "");
});

test("per-engine defaults round-trip through saveSettings and are keyed by engine", () => {
  saveSettings({ defaultClaudeModel: "opus", defaultCodexModel: "gpt-6.9-terra" });
  assert.equal(getDefaultModel("claude"), "opus");
  assert.equal(getDefaultModel("codex"), "gpt-6.9-terra");
  // Any non-"codex" engine value resolves to the Claude default.
  assert.equal(getDefaultModel(""), "opus");
  const api = settingsForApi();
  assert.equal(api.defaultClaudeModel, "opus");
  assert.equal(api.defaultCodexModel, "gpt-6.9-terra");
});

test("values are trimmed and non-strings ignored; blank clears back to CLI default", () => {
  saveSettings({ defaultClaudeModel: "  sonnet  " });
  assert.equal(getDefaultModel("claude"), "sonnet");
  saveSettings({ defaultClaudeModel: 42 });
  assert.equal(getDefaultModel("claude"), ""); // stored garbage never reaches --model
  saveSettings({ defaultClaudeModel: "opus", defaultCodexModel: "" });
  assert.equal(getDefaultModel("codex"), "");
});

test("the admin route's isValidModel guard accepts the intended ids and rejects garbage", () => {
  for (const ok of ["best", "fable", "opus", "sonnet", "haiku", "opus[1m]", "claude-fable-5", "gpt-6-luna", "codex", "o3-mini"]) {
    assert.equal(isValidModel(ok), true, ok);
  }
  for (const bad of ["fable[1m]", "haiku[1m]", "opus; rm -rf /", "my model", "--verbose", "OPUS EXTRA"]) {
    assert.equal(isValidModel(bad), false, bad);
  }
  assert.equal(invalidModelOrEffort({ model: "gpt-6-luna", effort: "ultra" }), "");
  assert.match(invalidModelOrEffort({ effort: "extreme" }), /effort must be one of/);
});


test("default effort is independent per harness, safe for legacy settings, and clearable", async () => {
  const { ENGINE_IDS, requireAdapter } = await import("../src/engines/registry.js");
  for (const id of ENGINE_IDS) {
    const key = requireAdapter(id).defaultEffortKey;
    assert.equal(getDefaultEffort(id), "");
    saveSettings({ [key]: "  HIGH  " });
    assert.equal(getDefaultEffort(id), "high");
    assert.equal(settingsForApi()[key], "high");
    if (id.startsWith("qwen")) assert.equal(settingsForApi().qwenProviders.find((p) => p.id === id).defaultEffort, "high");
    for (const value of ["unsupported", 42, ""]) {
      saveSettings({ [key]: value });
      assert.equal(getDefaultEffort(id), "");
    }
  }
});

test("a license with no default of its own inherits its harness's default model and effort", async () => {
  const { ENGINE_IDS, harnessOf } = await import("../src/engines/registry.js");
  const license = ENGINE_IDS.find((id) => harnessOf(id) === "codex" && id !== "codex");
  if (!license) return;
  saveSettings({ defaultCodexModel: "gpt-6.1-terra", defaultCodexEffort: "high" });
  assert.equal(getDefaultModel(license), "gpt-6.1-terra");
  assert.equal(getDefaultEffort(license), "high");
  saveSettings({ defaultCodexModel: "", defaultCodexEffort: "" });
});
