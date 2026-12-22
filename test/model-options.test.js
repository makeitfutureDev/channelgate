import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { modelOptionsForEngine } = await import("../src/slack/app.js");

test("Slack offers a short Claude list with exact versioned IDs", () => {
  const claudeValues = modelOptionsForEngine("claude").map(({ value }) => value);
  const codexValues = modelOptionsForEngine("codex").map(({ value }) => value);

  assert.deepEqual(claudeValues, ["__default__", "claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  assert.ok(codexValues.includes("gpt-6.3-astra"));
  // Retired models (engines/retired-models.ts) are never offered.
  assert.ok(!codexValues.includes("gpt-6.2-astra"));
  assert.ok(!codexValues.includes("gpt-6.1-sol"));
  assert.ok(codexValues.includes("gpt-6.2-sol"));
  assert.ok(!codexValues.some((value) => /fable/i.test(value)));
  assert.equal(modelOptionsForEngine("claude", "claude-sonnet-5").at(-1).value, "claude-sonnet-5");
  assert.equal(modelOptionsForEngine("claude", "fable").at(-1).label, "Current: fable");
  assert.equal(modelOptionsForEngine("claude", "claude-fable-5-1").at(-1).value, "claude-fable-5-1");
  assert.equal(modelOptionsForEngine("claude", "claude-opus-5-5").length, claudeValues.length);
});

test("admin UI consumes server model manifests and keeps exact versions as its offline fallback", () => {
  const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const modelOptions = source.match(/const MODEL_OPTIONS = \{([\s\S]*?)\n};/)?.[1] || "";
  const claudeList = modelOptions.match(/claude:\s*\[([\s\S]*?)\n\s*\],\n\s*codex:/)?.[1] || "";
  const codexList = modelOptions.match(/codex:\s*\[([\s\S]*?)\n\s*\],/)?.[1] || "";

  assert.match(source, /m\.models \|\| \[\]/);
  assert.match(source, /MODEL_EFFORT_OPTIONS/);
  assert.match(source, /current && modelMatchesEngine\(current, eng\).*options\.push\(\[current, current\]\)/);
  assert.match(claudeList, /\["claude-opus-5-6", "Opus 5\.6"\]/);
  assert.match(claudeList, /\["claude-opus-5-5", "Opus 5\.5"\]/);
  assert.match(claudeList, /\["claude-fable-5-2", "Fable 5\.2"\]/);
  assert.match(claudeList, /\["claude-sonnet-5-6", "Sonnet 5\.6"\]/);
  assert.match(claudeList, /\["claude-sonnet-5-5", "Sonnet 5\.5"\]/);
  assert.doesNotMatch(claudeList, /\["(?:best|fable|opusplan)",/);
  assert.match(codexList, /\["gpt-6\.3-astra", "GPT-6\.3 Astra"\]/);
  assert.doesNotMatch(codexList, /gpt-6\.2-astra|gpt-6\.1-sol|gpt-6-astra|gpt-5\./);
  assert.match(claudeList, /\["claude-haiku-5-5", "Haiku 5\.5"\]/);
  assert.match(codexList, /\["gpt-6\.2-sol", "GPT-6\.2 Sol"\]/);
  assert.doesNotMatch(codexList, /fable/i);
});

const { effortsForModel } = await import("../src/engines/registry.js");

test("GPT-6.2 Sol fallback efforts match the verified Codex 0.170.0 catalog", () => {
  for (const model of ["gpt-6.2-sol"]) {
    assert.deepEqual(effortsForModel("codex", model), ["low", "medium", "high", "xhigh", "max", "ultra"]);
  }
});

test("GPT-6.3 Astra fallback efforts follow OpenAI's model page: low through max", () => {
  assert.deepEqual(effortsForModel("codex", "gpt-6.3-astra"), ["low", "medium", "high", "xhigh", "max", "persistent"]);
});
