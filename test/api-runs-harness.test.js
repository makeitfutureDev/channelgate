// HTTP callers can select the same separate harnesses as chat, with the legacy engine alias.
// Exercise admission plus the real route/driver/registry seam using only CLI fixtures.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import express from "express";
import { ensureTestEnv, clearTestLicense } from "./helpers.js";

const scratch = ensureTestEnv();
const root = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(root, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_WORKSPACE_DIR = path.join(scratch, "api-harness-workspaces");

const { upsertChannelEntry, saveChannelMeta, patchChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { ENGINE_IDS } = await import("../src/engines/registry.js");
const { channelCodexHome } = await import("../src/gateway/channel-codex-auth.js");
const { startApiRun, getApiJob, stopApiRun } = await import("../src/gateway/api-runs.js");
const { createRunsRouter } = await import("../src/web/routes/runs.js");
const { setRuntimeResolver } = await import("../src/gateway/run.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");

let sequence = 0;
async function fixture({ connected = false, approvedEngines = null } = {}) {
  saveSettings({ engine: "claude", engineEnabled: Object.fromEntries(ENGINE_IDS.map(id => [id, true])), engineFallback: false, memoryReviewEvery: 0, composioMode: "personal" });
  const channelId = `C_API_HARNESS_${++sequence}`;
  const entry = await upsertChannelEntry(channelId, { name: `api-harness-${sequence}`, type: "channel" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "channel", platform: "slack", template: "custom", engine: "claude", allowedMcps: [], ...(connected ? { codexAuthSource: "channel" } : {}) });
  if (connected) {
    const home = channelCodexHome(channelId);
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { refresh_token: "test-channel-refresh-token" } }), { mode: 0o600 });
  }
  if (approvedEngines) await patchChannelMeta(entry.slug, { approvedEngines });
  return { channelId, entry };
}
const noEngine = job => { job.status = "completed"; };
test.afterEach(() => setRuntimeResolver(null));

test("harness aliases engine and preserves existing callers and per-run pinning", async () => {
  const f = await fixture({ connected: true });
  for (const fields of [{ harness: "codex-channel" }, { engine: "codex-channel" }, { engine: " CODEX-CHANNEL ", harness: "codex-channel" }, { engine: "codex" }]) {
    const started = await startApiRun({ message: "Review changes", channel: f.channelId, ...fields, driver: noEngine });
    assert.equal(started.ok, true, started.error);
    const expected = fields.harness || fields.engine;
    assert.equal(started.harness, expected);
    assert.equal(started.engine, expected);
    assert.equal(getApiJob(started.jobId).overrides.engine, expected, "the selected harness reaches the ordinary per-run pin");
  }
});

test("the Run API accepts Clean and the legacy preset with the same effect", async () => {
  const f = await fixture();
  const { applyRunOverrides } = await import("../src/gateway/run.js");
  const run = (mode) => startApiRun({ message: "Review changes", channel: f.channelId, mode, driver: noEngine });
  for (const mode of ["clean", "lean"]) {
    const started = await run(mode);
    assert.equal(started.ok, true, started.error);
    const effective = applyRunOverrides({ allowBash: true, autoMode: true }, getApiJob(started.jobId).overrides);
    assert.deepEqual([effective.cleanMode, effective.allowBash, effective.autoMode], [true, false, false]);
  }
  const rejected = await run("missing");
  assert.equal(rejected.code, 400);
  assert.match(rejected.error, /read, worker, auto, full, clean/);
  assert.doesNotMatch(rejected.error, /\blean\b/i);
});

test("invalid or conflicting harness names are refused before reserving a job", async () => {
  const f = await fixture();
  let started = 0;
  for (const fields of [{ harness: "missing" }, { engine: "codex", harness: "codex-channel" }]) {
    const result = await startApiRun({ message: "Review changes", channel: f.channelId, ...fields, driver: () => { started++; } });
    assert.equal(result.ok, false);
    assert.equal(result.code, 400);
    assert.match(result.error, /harness/);
  }
  assert.equal(started, 0);
});

test("channel-account API selection requires the target's account and harness approval", async () => {
  // Connecting one conversation never makes its account selectable from a different target.
  await fixture({ connected: true });
  const unconnected = await fixture();
  let started = 0;
  const missing = await startApiRun({ message: "Review changes", channel: unconnected.channelId, harness: "codex-channel", driver: () => { started++; } });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /channel account|connect|sign.in|configured/i);

  const restricted = await fixture({ connected: true, approvedEngines: ["claude"] });
  const refused = await startApiRun({ message: "Review changes", channel: restricted.channelId, harness: "codex-channel", driver: () => { started++; } });
  assert.equal(refused.code, 403);
  assert.match(refused.error, /not an approved harness/);
  assert.equal(started, 0);
});

test("disabled and unlicensed channel-account API requests start no job", async () => {
  const f = await fixture({ connected: true });
  let started = 0;
  const input = { message: "Review changes", channel: f.channelId, harness: "codex-channel", driver: () => { started++; } };
  saveSettings({ engineEnabled: { "codex-channel": false } });
  const disabled = await startApiRun(input);
  assert.equal(disabled.ok, false);
  assert.match(disabled.error, /disabled/);
  saveSettings({ engineEnabled: { "codex-channel": true } });
  clearTestLicense();
  try {
    const unlicensed = await startApiRun(input);
    assert.equal(unlicensed.ok, false);
    assert.match(unlicensed.error, /Enterprise/);
    assert.equal(started, 0);
  } finally { ensureTestEnv(); }
});

test("a named model the license cannot serve is refused before a job starts", async () => {
  const f = await fixture();
  let started = 0;
  const run = (fields) => startApiRun({ message: "Review changes", channel: f.channelId, ...fields, driver: (job) => { started++; job.status = "completed"; } });
  // A model of the other harness, with the harness named and with the channel's default (Claude).
  for (const fields of [{ harness: "claude", model: "gpt-5.4" }, { harness: "codex", model: "claude-opus-4-8" }, { model: "gpt-5.4" }, { harness: "claude", licenses: "any", model: "gpt-5.4" }]) {
    const refused = await run(fields);
    assert.equal(refused.ok, false, JSON.stringify(fields));
    assert.equal(refused.code, 400);
    assert.match(refused.error, /^Model "[^"]+" cannot run on (Claude Code|Codex)\b/);
    assert.match(refused.error, /`harness`/, "the caller is told which field picks the license");
  }
  assert.equal(started, 0, "no job, kickoff or in-flight slot for a refused model");
  // The license's own models still start, and the model reaches the per-run pin.
  for (const fields of [{ harness: "claude", model: "claude-opus-4-8" }, { harness: "codex", model: "gpt-5.4" }, { model: "claude-opus-4-8" }, { harness: "codex" }]) {
    const accepted = await run(fields);
    assert.equal(accepted.ok, true, accepted.error);
    assert.equal(getApiJob(accepted.jobId).overrides.model, fields.model);
  }
  assert.equal(started, 4);
});

test("a license with its own model list names what it serves when it refuses a model", async () => {
  const f = await fixture();
  const { createLicense, deleteLicense } = await import("../src/config/engine-licenses.js");
  const license = createLicense({ kind: "claude-api", label: "Team server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: "test-run-api-model-key", authScheme: "bearer", models: ["glm-4.6", "llama3.1:70b"] });
  saveSettings({ engineEnabled: { [license.id]: true } });
  try {
    let started = 0;
    const run = (model) => startApiRun({ message: "Review changes", channel: f.channelId, harness: license.id, model, driver: (job) => { started++; job.status = "completed"; } });
    const refused = await run("claude-opus-4-8");
    assert.equal(refused.code, 400, "a Claude model is not this server's model");
    assert.match(refused.error, /cannot run on Claude Code · Team server\. It serves: glm-4\.6, llama3\.1:70b\./);
    assert.equal(started, 0);
    const accepted = await run("glm-4.6");
    assert.equal(accepted.ok, true, accepted.error);
    assert.equal(started, 1);
  } finally {
    await deleteLicense(license.id);
  }
});

test("a reused conversation's job fails by name when its license cannot serve the model", async () => {
  const f = await fixture();
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
  const { runMessage } = await import("../src/gateway/run.js");
  await assert.rejects(
    runMessage({ channelId: f.channelId, authorId: "api", text: "Review changes", threadKey: "1700000000.000100", overrides: { model: "gpt-5.4" }, untrustedPrincipal: true, origin: "api_foreground" }),
    /Model "gpt-5\.4" cannot run on Claude Code\..*`harness`/,
  );
  assert.equal(backend.calls.spawn.filter((call) => call.cmd === "claude" || call.cmd === "codex").length, 0, "no engine was started with a different model");
});

test("a running API job reports the resolved default-failover harness before completion", async () => {
  const f = await fixture();
  saveSettings({ engineFallback: true });
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
  const started = await startApiRun({ channel: f.channelId, message: "CLAUDE_STUB_LIMIT_FAIL_SAFE CODEX_STUB_WAIT_FOR_CANCEL" });
  assert.equal(started.harness, "claude", "admission starts from the channel default");
  try {
    const deadline = Date.now() + 10_000;
    while (!backend.calls.spawn.some(call => call.cmd === "codex")) {
      assert.ok(Date.now() < deadline, getApiJob(started.jobId)?.error || "fallback did not start");
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    const running = getApiJob(started.jobId);
    assert.equal(running.status, "running");
    assert.equal(running.engine, "codex", "status/list harness aliases now reflect the actual live runtime");
  } finally {
    stopApiRun(started.jobId);
    const deadline = Date.now() + 5_000;
    while (["running", "queued"].includes(getApiJob(started.jobId)?.status)) {
      assert.ok(Date.now() < deadline, "the stopped fixture settles");
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  }
});

test("POST, idempotent retries and GET detail/list identify the actual channel Codex harness", async () => {
  const f = await fixture({ connected: true });
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug, meta, options) => fakeTarget(backend, slug, meta, options));
  const app = express();
  app.use("/api/runs", createRunsRouter());
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/runs`;
  const post = body => fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const input = { message: "Review changes", channel: f.channelId, harness: "codex-channel", idempotencyKey: "api-channel-harness-event" };
    const response = await post(input);
    assert.equal(response.status, 202);
    const first = await response.json();
    assert.equal(first.harness, "codex-channel");
    assert.equal(first.engine, first.harness);
    const deadline = Date.now() + 15_000;
    while (["running", "queued"].includes(getApiJob(first.jobId)?.status)) {
      assert.ok(Date.now() < deadline, "the fixture run settles");
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    const detail = await (await fetch(`${base}/${first.jobId}`)).json();
    assert.equal(detail.status, "completed", detail.error);
    assert.match(detail.result, /Codex stub reply/);
    assert.equal(detail.harness, "codex-channel", "completion preserves the separate account harness identity");
    const listing = await (await fetch(base)).json();
    const listed = listing.jobs.find(job => job.jobId === first.jobId);
    assert.equal(listed.harness, detail.harness);
    assert.equal(listed.engine, detail.harness);
    const retry = await post({ ...input, harness: "claude" });
    assert.equal(retry.status, 200);
    const duplicate = await retry.json();
    assert.equal(duplicate.jobId, first.jobId);
    assert.equal(duplicate.harness, "codex-channel", "an event retry reports the original job rather than switching its harness");
    assert.equal(duplicate.reused, true);
    const conflicting = await post({ message: "Review changes", channel: f.channelId, engine: "codex", harness: "codex-channel" });
    assert.equal(conflicting.status, 400);
    assert.equal(backend.calls.spawn.length, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
