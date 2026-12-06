// Older gateway tool names and the gate decisions they carry.
//
// When tools are merged, an older name stays callable for one release through the alias table
// (src/mcp/tool-names.ts): a saved approval card, a skill or a guide override can still name it.
// What this file holds the change to:
//   1. the gate decides every sample call of test/fixtures/gate-decisions-base.json exactly as it
//      did when the base was frozen — through the alias table when the tool was renamed since;
//   2. the matrix covers every gated tool, so a new gate entry cannot slip past the comparison.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { GATE_BASE_FILE, decisionKey, gateDecisions, gatedTools, type GateDecision } from "./fixtures/gate-decision-matrix.ts";

ensureTestEnv();

// ── 1. The frozen gate ───────────────────────────────────────────────────────────────────────

test("every gate decision of the frozen base is made the same way today", async () => {
  const current = await gateDecisions();
  if (process.env.WRITE_GATE_DECISIONS_BASE === "1") writeFileSync(GATE_BASE_FILE, `${JSON.stringify(current, null, 1)}\n`);
  const base: GateDecision[] = JSON.parse(readFileSync(GATE_BASE_FILE, "utf8"));
  assert.ok(base.length >= 500, `the base holds the matrix (${base.length} rows)`);
  const now = new Map(current.map((row) => [decisionKey(row), row]));
  const changed: string[] = [];
  for (const row of base) {
    const today = now.get(decisionKey(row));
    if (JSON.stringify(today) !== JSON.stringify(row)) changed.push(`${decisionKey(row)}\n  base:  ${JSON.stringify(row)}\n  today: ${JSON.stringify(today)}`);
  }
  assert.deepEqual(changed, [], "a gate decision changed");
  assert.equal(current.length, base.length, "the matrix gained or lost rows: regenerate the base only for a reviewed gate change");
});

test("the matrix samples every tool the gate holds", async () => {
  const sampled = new Set((await gateDecisions()).map((row) => row.tool));
  assert.deepEqual((await gatedTools()).filter((tool) => !sampled.has(tool)), [], "a gated tool has no sample call in test/fixtures/gate-decision-matrix.ts");
});
