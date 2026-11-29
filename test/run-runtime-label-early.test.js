// SLK-205: the native status line must carry the configured model from its first write. run.js
// announces the turn's engine/model through onRuntimeResolved; that announcement has to come as
// soon as the engine is final, BEFORE the slow pre-spawn work (the Claude relay, the egress grants
// and the MCP assembly), not after it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/gateway/run.js", import.meta.url), "utf8");
const body = source.slice(source.indexOf("async function runMessageImpl("));

test("the first runtime announcement precedes the relay, egress and MCP setup", () => {
  const first = body.indexOf("onRuntimeResolved?.({ engine, model,");
  assert.ok(first > 0, "the primary announcement exists");
  for (const step of ["await claudeCredentialFor(engine)", "await resolveEgressRunEnv(", "await resolveRunIntegrations("]) {
    const at = body.indexOf(step);
    assert.ok(at > 0, `${step} exists`);
    assert.ok(first < at, `announcement must come before ${step}`);
  }
});

test("the announcement comes after the thread's engine is final", () => {
  const first = body.indexOf("onRuntimeResolved?.({ engine, model,");
  assert.ok(body.indexOf("decideThreadEngine({") < first);
  assert.ok(body.indexOf("engine = picked.engine;") < first);
});

test("the primary announcement is made once, not repeated before the spawn", () => {
  assert.equal(body.split("onRuntimeResolved?.({ engine, model, effort: effortForModel(model)").length - 1, 1);
});
