// SLK-205: the native status line must carry the configured model from its first write. The run
// orchestrator announces the turn's engine/model through onRuntimeResolved; that announcement has
// to come as soon as the engine is final, BEFORE the slow pre-spawn work (the Claude relay, the
// egress grants and the MCP assembly), not after it.
import test from "node:test";
import assert from "node:assert/strict";
import { orchestratorSource } from "./run-source.ts";

// The stages of src/gateway/run-stages/ in the order run.js lists them, then runMessageImpl.
const body = orchestratorSource();

test("the first runtime announcement precedes the relay, egress and MCP setup", () => {
  const first = body.indexOf("onRuntimeResolved?.({ engine, model,");
  assert.ok(first > 0, "the primary announcement exists");
  for (const step of ["await claudeCredentialFor(engine)", "await (resolveEgressRunEnv as Untyped)(", "await resolveRunIntegrations("]) {
    const at = body.indexOf(step);
    assert.ok(at > 0, `${step} exists`);
    assert.ok(first < at, `announcement must come before ${step}`);
  }
});

test("the announcement comes after the thread's engine is final", () => {
  const first = body.indexOf("onRuntimeResolved?.({ engine, model,");
  const decided = body.indexOf("seams.decideThreadEngine({");
  assert.ok(decided > 0 && decided < first);
  const picked = body.indexOf("engine = picked.engine;");
  assert.ok(picked > 0 && picked < first);
});

test("the primary announcement is made once, not repeated before the spawn", () => {
  assert.equal(body.split("onRuntimeResolved?.({ engine, model, effort: effortForModel(model)").length - 1, 1);
});
