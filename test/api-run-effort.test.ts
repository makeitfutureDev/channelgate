// The HTTP run API refuses an `effort` the model that will run does not offer, before any job,
// kickoff or file exists — instead of starting and quietly running on the default effort (QA case
// CAP-API-CONTROLS-01: `effort: "ludicrous"` launched Claude at high and Codex at medium).
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

const scratch = String(ensureTestEnv());
const root = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(root, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_WORKSPACE_DIR = path.join(scratch, "api-effort-workspaces");

const { upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { ENGINE_IDS } = await import("../src/engines/registry.js");
const { startApiRun, getApiJob } = await import("../src/gateway/api-runs.js");
const { apiRunEffortRefusal } = await import("../src/gateway/api-run-effort.ts");
const { setRuntimeResolver, runMessage } = await import("../src/gateway/run.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");

let sequence = 0;
async function fixture() {
  saveSettings({ engine: "claude", engineEnabled: Object.fromEntries(ENGINE_IDS.map((id: string) => [id, true])), engineFallback: false, memoryReviewEvery: 0, composioMode: "personal" });
  const channelId = `C_API_EFFORT_${++sequence}`;
  const entry = await upsertChannelEntry(channelId, { name: `api-effort-${sequence}`, type: "channel" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "channel", platform: "slack", template: "custom", engine: "claude", allowedMcps: [] });
  return { channelId };
}

test.afterEach(() => setRuntimeResolver(null));

test("an effort the model that will run does not offer is refused before a job starts", async () => {
  const f = await fixture();
  let started = 0;
  const run = (fields: Record<string, unknown>) => startApiRun({ message: "Review changes", channel: f.channelId, ...fields, driver: (job: { status: string }) => { started++; job.status = "completed"; } });
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ harness: "claude", effort: "ludicrous" }, /^Effort "ludicrous" is not offered by Claude Code's default model\. It offers: low, medium, high, xhigh\./],
    [{ harness: "codex", effort: "ludicrous" }, /^Effort "ludicrous" is not offered by Codex's default model\. It offers: none, low, /],
    // The channel's default harness (Claude) has no "ultra"; Codex has it, but not on every model.
    [{ effort: "ultra" }, /^Effort "ultra" is not offered by Claude Code's default model\./],
    [{ harness: "codex", model: "gpt-6.3-astra", effort: "ultra" }, /^Effort "ultra" is not offered by model "gpt-6\.3-astra" on Codex\. It offers: low, medium, high, xhigh, max, persistent\./],
    [{ harness: "claude", licenses: "any", effort: "ludicrous" }, /^Effort "ludicrous" is not offered by Claude Code's default model\./],
  ];
  for (const [fields, sentence] of cases) {
    const refused = await run({ ...fields, idempotencyKey: `effort-refused-${JSON.stringify(fields)}` });
    assert.equal(refused.ok, false, JSON.stringify(fields));
    assert.equal(refused.code, 400);
    assert.match(refused.error, sentence);
    assert.match(refused.error, /Name an offered effort in `effort`, or omit `effort` to use the default\.$/);
  }
  assert.equal(started, 0, "no job, kickoff or in-flight slot for a refused effort");
});

test("an offered effort still starts, with or without a model, and a replay returns the same job", async () => {
  const f = await fixture();
  let started = 0;
  const run = (fields: Record<string, unknown>) => startApiRun({ message: "Review changes", channel: f.channelId, ...fields, driver: (job: { status: string }) => { started++; job.status = "completed"; } });
  for (const [fields, stored] of [
    [{ harness: "claude", effort: "high" }, "high"],
    [{ effort: "HIGH" }, "high"],
    [{ harness: "codex", effort: "ultra" }, "ultra"],
    [{ harness: "codex", model: "gpt-6.2-astra", effort: "ultra" }, "ultra"],
  ] as [Record<string, unknown>, string][]) {
    const accepted = await run(fields);
    assert.equal(accepted.ok, true, accepted.error);
    assert.equal(getApiJob(accepted.jobId).overrides.effort, stored, "the effort judged is the effort the run gets");
  }
  assert.equal(started, 4);
  const first = await run({ harness: "codex", effort: "low", idempotencyKey: "effort-replay" });
  const again = await run({ harness: "codex", effort: "low", idempotencyKey: "effort-replay" });
  assert.equal(first.ok, true, first.error);
  assert.equal(again.jobId, first.jobId, "the replay of an accepted request returns the original job");
  assert.equal(started, 5);
});

test("before the license is known, only an effort no license offers is refused", () => {
  assert.match(apiRunEffortRefusal("ludicrous", "", null), /^Effort "ludicrous" is not offered by any harness of this gateway\./);
  assert.equal(apiRunEffortRefusal("ultra", "", null), "", "Codex offers it: the turn judges it on its own model");
  assert.equal(apiRunEffortRefusal("ultra", "codex", null), "", "a thread's own model may offer it");
  assert.match(apiRunEffortRefusal("ultra", "claude", null), /^Effort "ultra" is not offered by Claude Code\. It offers:/);
  assert.equal(apiRunEffortRefusal("", "claude", ""), "", "no effort named: nothing to judge");
});

test("a continued conversation's job fails by name when the model it resolves does not offer the effort", async () => {
  const f = await fixture();
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug: string, meta: Record<string, unknown>, options: Record<string, unknown>) => fakeTarget(backend, slug, meta, options));
  for (const [overrides, sentence] of [
    [{ effort: "ludicrous" }, /Effort "ludicrous" is not offered by Claude Code's default model\./],
    [{ engine: "codex", model: "gpt-6.3-astra", effort: "ultra" }, /Effort "ultra" is not offered by model "gpt-6\.3-astra" on Codex\./],
  ] as [Record<string, string>, RegExp][]) {
    await assert.rejects(
      runMessage({ channelId: f.channelId, authorId: "api", text: "Review changes", threadKey: `1700000000.00${++sequence}`, overrides, untrustedPrincipal: true, origin: "api_foreground" }),
      sentence,
    );
  }
  assert.equal(backend.calls.spawn.filter((call: { cmd: string }) => call.cmd === "claude" || call.cmd === "codex").length, 0, "no engine was started on a different effort");
});
