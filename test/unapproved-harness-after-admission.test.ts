// A conversation's approved harnesses changed AFTER a turn was admitted, before its attempt
// starts. The approval is asked again at the attempt's start (run-attempts/prepare.ts,
// attempt.ts) and at a takeover candidate's (takeover.ts); before this fix the error it throws
// reached the person as "Something went wrong running that." and opened a diagnosis thread. Now
// every one of them ends the turn with the same refusal RESULT the admission stage returns
// (run.ts, run-attempts/revoked-harness.ts `notApprovedResult`): the sentence as the answer, no
// diagnosis, no cooldown, no other harness, no retry. Claude and Codex, defaulted and pinned.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
const root = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(root, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const { useFakeRuntime } = await import("./runtime-fake.js");
const backend: any = await useFakeRuntime();
const { ENGINE_IDS } = await import("../src/engines/registry.js");
const { setUser, upsertChannelEntry, saveChannelMeta, patchChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { setThreadEngine } = await import("../src/gateway/thread-engine.js");
const { assertChannelEngineApproved } = await import("../src/gateway/channel-engines.js");
const { isDiagnosableRunError } = await import("../src/gateway/diagnosis.js");
const { decideFailureAction } = await import("../src/gateway/run-attempts/failover.ts");
const { runAdmissionRefusalKind } = await import("../src/gateway/run-admission-result.js");

let counter = 0;
async function conversation(engine: string, approvedEngines: string[]) {
  testLicenseEnv({ tier: "enterprise" });
  saveSettings({ licenseKey: "", engine: "claude", engineFallback: true, engineEnabled: Object.fromEntries(ENGINE_IDS.map((id: string) => [id, true])), composioMode: "personal" });
  await setUser("U_AFTER_ADMISSION", { name: "After admission", approved: true });
  const channelId = `D_AFTER_ADMISSION_${++counter}`;
  const entry = await upsertChannelEntry(channelId, { name: `after-admission-${counter}`, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "im", isDM: true, template: "custom", engine, approvedEngines, cleanMode: true, allowNetwork: false });
  return { channelId, entry };
}
const run = (f: { channelId: string }, extra: Record<string, unknown> = {}) => runMessage({
  channelId: f.channelId, authorId: "U_AFTER_ADMISSION", threadKey: "thread", text: "hello", origin: "slack_foreground", preferCold: true,
  getFallbackContext: async () => "", ...extra,
} as any);

// Change the list once the runtime is up: after admission, before the attempt's own check.
async function revokedWhileStarting(slug: string, patch: Record<string, unknown>, turn: () => Promise<any>) {
  const original = backend.ensureUp;
  let revoked = false;
  backend.ensureUp = async (...args: unknown[]) => {
    const result = await original(...args);
    if (!revoked) { revoked = true; await patchChannelMeta(slug, patch); }
    return result;
  };
  try { return await turn(); } finally { backend.ensureUp = original; }
}

for (const [engine, other, otherLabel] of [["claude", "codex", "Codex"], ["codex", "claude", "Claude"]] as const) {
  test(`${engine}: revoked between admission and the attempt's start, the turn ends with the refusal result`, async () => {
    resetEngineCooldowns();
    const f = await conversation(engine, [engine, other]);
    const spawnsBefore = backend.calls.spawn.length;
    const result: any = await revokedWhileStarting(f.entry.slug, { approvedEngines: [other], engine: other }, () => run(f));
    assert.equal(result.channelEngineRefused, true, `a refusal result (${JSON.stringify(result).slice(0, 300)})`);
    assert.equal(result.engineStarted, false);
    assert.equal(runAdmissionRefusalKind(result), "engine_disabled", "filed by schedules and API runs as the admission refusal it is");
    assert.match(String(result.content), new RegExp(`is not approved for this conversation\\. Approved here: ${otherLabel}\\.`));
    assert.doesNotMatch(String(result.content), /Something went wrong/);
    assert.deepEqual(backend.calls.spawn.slice(spawnsBefore), [], "neither harness was started");

    // No cooldown: the same login answers in another conversation at once.
    const elsewhere = await conversation(engine, [engine]);
    const answered: any = await run(elsewhere);
    assert.equal(answered.engine, engine);
    assert.doesNotMatch(String(answered.content), /unavailable right now|usage limit/i);
  });

  test(`${engine}: a thread pinned to it and revoked before its attempt ends the same way`, async () => {
    resetEngineCooldowns();
    const f = await conversation(other, [engine, other]);
    await setThreadEngine(f.entry.slug, "thread", engine);
    const spawnsBefore = backend.calls.spawn.length;
    const result: any = await revokedWhileStarting(f.entry.slug, { approvedEngines: [other] }, () => run(f));
    assert.equal(result.channelEngineRefused, true, `a refusal result (${JSON.stringify(result).slice(0, 300)})`);
    assert.match(String(result.content), /is not approved for this conversation/);
    assert.deepEqual(backend.calls.spawn.slice(spawnsBefore), [], "the pinned harness was not traded for the approved one");
  });
}

test("the approval check's error is a named refusal: never diagnosed, never retried or handed over", () => {
  let error: any;
  try { assertChannelEngineApproved({ approvedEngines: ["harness:codex"] }, "claude"); } catch (caught) { error = caught; }
  assert.equal(error?.code, "channel_engine_not_approved");
  assert.equal(isDiagnosableRunError(error), false, "no root-cause thread");
  const decision = decideFailureAction(error, {
    engine: "claude", model: "sonnet", gatewayDefaultModel: "sonnet", nativeCompact: false, sideQuestion: false, aborted: false, fresh: false, forking: false,
    modelPinnedByUser: false, runtimePinned: false, hasPool: true, plan: { fallbackOn: true } as any,
  }, {
    capacityContinuation: () => true, gatewayDefaultModel: () => "opus", forkUnavailable: () => true,
    replaySafeFallbackKind: () => "authentication", transientProviderFailure: () => "transient",
  } as any);
  assert.deepEqual(decision, { action: "fail", markPinned: false });
});

test("a takeover candidate revoked before its spawn is passed over; the turn's own failure stays the answer", async () => {
  resetEngineCooldowns();
  const f = await conversation("claude", ["claude", "codex"]);
  const original = backend.spawn.bind(backend);
  let revoked = false;
  backend.spawn = (target: any, spec: any) => {
    if (!revoked && /claude$/.test(String(spec?.cmd || ""))) {
      revoked = true;
      void patchChannelMeta(f.entry.slug, { approvedEngines: ["claude"] });
    }
    return original(target, spec);
  };
  const spawnsBefore = backend.calls.spawn.length;
  try {
    await assert.rejects(run(f, { text: "CLAUDE_STUB_LIMIT_FAIL_SAFE" }), (error: any) => {
      assert.doesNotMatch(String(error?.code || ""), /channel_engine_not_approved/, "the turn's own limit stays the error");
      assert.match(String(error?.message), /limit|usage/i);
      return true;
    });
  } finally { backend.spawn = original; }
  assert.equal(revoked, true);
  const spawned = backend.calls.spawn.slice(spawnsBefore).map((call: any) => path.basename(String(call.cmd)));
  assert.deepEqual(spawned.filter((cmd: string) => cmd === "codex"), [], "the revoked candidate never started");
});
