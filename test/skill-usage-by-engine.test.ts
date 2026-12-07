// Skill usage is grouped by harness from the harness list (engines/license-state.js HARNESS_IDS):
// `byEngine` carries one key per harness — Claude Code, Codex and Antigravity — and a license's uses
// count under its harness, the way the usage ledger buckets spend; an engine that is no harness's
// counts in the total only.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { HARNESS_IDS } = await import("../src/engines/license-state.js");
// The catalog modules are plain JavaScript: their inferred parameter types are narrower than what they accept.
const { recordSkillUsage, usageSummary, usageCountsBySlug }: Record<string, any> = await import("../src/gateway/skills/catalog.js");
const { skillUsageReport }: Record<string, any> = await import("../src/gateway/skills/usage.js");

test("byEngine has three keys, one per harness, and licenses count under their harness", () => {
  const ts = new Date(Date.now() - 1_000).toISOString();
  for (const engine of ["claude", "claude-lic-abc12345", "codex", "agy", "agy-api-0123abcd", "agy", "gemini-live"]) {
    recordSkillUsage({ ts, slug: "by-engine-skill", engine, signal: "inferred" });
  }
  recordSkillUsage({ ts, slug: "codex-only-skill", engine: "codex", signal: "exact" });

  const rows = usageSummary({ since: new Date(Date.now() - 60_000).toISOString() }) as Array<Record<string, any>>;
  const row = rows.find((entry) => entry.slug === "by-engine-skill");
  assert.ok(row);
  assert.deepEqual(Object.keys(row.byEngine), [...HARNESS_IDS]);
  assert.deepEqual(Object.keys(row.byEngine), ["claude", "codex", "agy"]);
  assert.deepEqual(row.byEngine, { claude: 2, codex: 1, agy: 3 });
  assert.equal(row.total, 7, "the voice engine counts in the total only");
  assert.deepEqual(rows.find((entry) => entry.slug === "codex-only-skill")?.byEngine, { claude: 0, codex: 1, agy: 0 });

  // The engine filter is the harness's bucket too: its own id and its licenses (the Overview's harness scope).
  assert.equal(usageCountsBySlug({ engine: "agy" }).get("by-engine-skill").total, 3);
  assert.equal(usageCountsBySlug({ engine: "claude" }).get("by-engine-skill").total, 2);
  assert.equal(usageCountsBySlug({ engine: "codex" }).get("codex-only-skill").total, 1);
  // The report passes the same map on.
  const report = skillUsageReport({ days: 1 }) as Record<string, any>;
  assert.deepEqual(report.used.find((entry: Record<string, any>) => entry.slug === "by-engine-skill")?.byEngine, { claude: 2, codex: 1, agy: 3 });
});
