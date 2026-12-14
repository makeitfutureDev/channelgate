import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const backend = await useFakeRuntime();
const { saveSettings } = await import("../src/config/settings.js");
const { upsertChannelEntry, saveChannelMeta, setUser } = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const { ENGINE_IDS } = await import("../src/engines/registry.js");
const { assertChannelEngineApproved, channelEngineRefusal } = await import("../src/gateway/channel-engines.js");
const { BackgroundJobs } = await import("../src/gateway/background.js");
const { createRunsRouter } = await import("../src/web/routes/runs.js");
const { createLicense, deleteLicense } = await import("../src/config/engine-licenses.js");

const directions = [
  { engine: "codex", approved: "claude", label: "Codex", approvedLabel: "Claude Code" },
  { engine: "claude", approved: "codex", label: "Claude", approvedLabel: "Codex" },
];
const expectedRefusal = ({ label, approvedLabel }) => `${label} is not approved for this conversation. Approved here: ${approvedLabel} (any license). Pick one of those, or ask an Enterprise administrator to change Approved harnesses in the channel settings.`;
let sequence = 0;
// Background work starts only for an author who may talk in the conversation.
await setUser("U_REFUSAL", { name: "Refusal Fixture", approved: true });
async function fixture(direction) {
  saveSettings({ engine: "claude", engineEnabled: Object.fromEntries(ENGINE_IDS.map(id => [id, true])), composioMode: "personal" });
  const channelId = `C_HARNESS_REFUSAL_${++sequence}`;
  const entry = await upsertChannelEntry(channelId, { name: `harness-refusal-${sequence}`, type: "channel" });
  const meta = { channelId, engine: direction.approved, template: "custom", approvedEngines: [`harness:${direction.approved}`] };
  await saveChannelMeta(entry.slug, meta);
  return { channelId, meta };
}

test("harness assertions reuse the unchanged directive refusal and preserve error metadata", () => {
  for (const direction of directions) {
    const meta = { approvedEngines: [`harness:${direction.approved}`] };
    const expected = expectedRefusal(direction);
    assert.equal(channelEngineRefusal(meta, direction.engine), expected);
    assert.throws(() => assertChannelEngineApproved(meta, direction.engine), error => {
      assert.equal(error.message, expected);
      assert.equal(error.status, 403);
      assert.equal(error.statusCode, 403);
      assert.equal(error.code, "channel_engine_not_approved");
      assert.deepEqual(error.details, { channelEngineRefused: true, namedRefusal: true, engine: direction.engine });
      return true;
    });
    assert.equal(channelEngineRefusal(meta, direction.approved), "");
    assert.doesNotThrow(() => assertChannelEngineApproved(meta, direction.approved));
  }
});

test("POST /api/runs names approved harnesses in its 403 body before creating a job or kickoff", async () => {
  const posted = [];
  const app = express();
  app.use("/api/runs", createRunsRouter({ slack: { chat: { postMessage: async args => { posted.push(args); return { ts: "1.1" }; } } } }));
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  try {
    const before = getDb().prepare("SELECT count(*) AS n FROM api_jobs").get().n;
    const spawns = backend.calls.spawn.length;
    for (const direction of directions) {
      const { channelId } = await fixture(direction);
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/runs`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: channelId, harness: direction.engine, message: "Reply APPROVAL-X" }),
      });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { ok: false, error: expectedRefusal(direction) });
    }
    assert.equal(getDb().prepare("SELECT count(*) AS n FROM api_jobs").get().n, before);
    assert.equal(posted.length, 0);
    assert.equal(backend.calls.spawn.length, spawns);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("background-agent admission names approved harnesses without reserving or starting work", async () => {
  const jobs = new BackgroundJobs();
  const before = getDb().prepare("SELECT count(*) AS n FROM bg_jobs").get().n;
  const spawns = backend.calls.spawn.length;
  for (const direction of directions) {
    const { channelId } = await fixture(direction);
    const refused = await jobs.start({ kind: "agent", channelId, authorId: "U_REFUSAL", threadKey: "refused", engine: direction.engine, task: "Reply APPROVAL-X" });
    assert.deepEqual(refused, { ok: false, error: expectedRefusal(direction) });
  }
  assert.equal(jobs.count(), 0);
  assert.equal(getDb().prepare("SELECT count(*) AS n FROM bg_jobs").get().n, before);
  assert.equal(backend.calls.spawn.length, spawns);
});

test("refusals show license labels and omit removed license ids", async () => {
  const license = createLicense({ kind: "claude-login", label: "Team seat" });
  try {
    const meta = { approvedEngines: [license.id, "codex-lic-deadbeef"] };
    const refusal = channelEngineRefusal(meta, "codex");
    assert.match(refusal, /Approved here: Team seat\./);
    assert.doesNotMatch(refusal, /claude-lic-|codex-lic-/);
    assert.throws(() => assertChannelEngineApproved(meta, "codex"), { message: refusal });
  } finally { await deleteLicense(license.id); }
  const meta = { approvedEngines: ["codex-lic-deadbeef"] };
  assert.equal(channelEngineRefusal(meta, "codex"), "Codex is not approved for this conversation. Ask an Enterprise administrator to review Approved harnesses in the channel settings.");
  assert.throws(() => assertChannelEngineApproved(meta, "codex"), { message: channelEngineRefusal(meta, "codex") });
});
