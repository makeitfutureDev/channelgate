// A license taken off a conversation's approved harnesses while a turn on it is running. The egress
// proxy then refuses that login's placeholder for this conversation only, so the running engine
// fails with a 401 the runner reads as an authentication failure. That must end the turn with the
// approved-harness refusal in words — not start the license's gateway-wide authentication
// cooldown (which would pass the login over in every other conversation) and not hand the turn to
// another license (src/gateway/run-attempts/revoked-harness.ts). Drives the real orchestrator
// against the stub CLIs; the revocation is written the moment the engine process is spawned.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const fixtureBin = path.join(projectRoot, "test", "fixtures");
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const backend: any = await useFakeRuntime();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");

const codexChannel = async (id: string, name: string) => {
  const entry = await upsertChannelEntry(id, { name, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, {
    channelId: id, name: entry.name, type: "im", isDM: true, template: "custom",
    engine: "codex", cleanMode: true, allowNetwork: false,
  });
  return entry;
};

// Revoke Codex in `slug` as the engine process starts: after every approval check the turn makes
// before its spawn, before the engine's first provider request comes back.
let revokeIn = "";
const originalSpawn = backend.spawn.bind(backend);
backend.spawn = (target: any, spec: any) => {
  if (revokeIn && /codex$/.test(String(spec?.cmd || ""))) {
    const slug = revokeIn;
    revokeIn = "";
    void getChannelMeta(slug).then((meta: any) => saveChannelMeta(slug, { ...meta, approvedEngines: ["harness:claude"] }));
  }
  return originalSpawn(target, spec);
};

const send = (channelId: string, authorId: string, text: string, threadKey: string) => runMessage({
  channelId, authorId, text, threadKey, origin: "slack_foreground", preferCold: true,
  getFallbackContext: async () => "Conversation context\n\n",
});

test("a license revoked mid-turn ends the turn with the refusal, with no takeover and no gateway-wide cooldown", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  await setUser("U_REVOKED", { name: "Revoked", approved: true, isAdmin: false });
  const revoked = await codexChannel("D_REVOKED_MID", "revoked-mid-turn");
  await codexChannel("D_REVOKED_OTHER", "revoked-other");

  revokeIn = revoked.slug;
  const spawnsBefore = backend.calls.spawn.length;
  // The refusal is the turn's RESULT, the same shape admission returns for a harness the
  // conversation does not approve: said as the answer, never wrapped as a failed run.
  const result: any = await send("D_REVOKED_MID", "U_REVOKED", "CODEX_STUB_AUTH_HANG", "1990.001");
  assert.equal(revokeIn, "", "the revocation was written while the turn ran");
  assert.equal(result.channelEngineRefused, true, `the turn ended with the refusal (${String(result?.content).slice(0, 200)})`);
  assert.equal(result.engineRefused, true);
  assert.equal(result.revokedMidTurn, true);
  assert.equal(result.engineStarted, true, "the attempt did start");
  assert.equal(result.usageRecorded, true, "and banked its own usage, so the refusal adds no row");
  assert.match(String(result.content), /^This turn stopped part-way: Codex is not approved for this conversation\. Approved here: Claude Code \(any license\)\./);
  assert.doesNotMatch(String(result.content), /authentication failed|Something went wrong/i);
  const spawned = backend.calls.spawn.slice(spawnsBefore).map((call: any) => path.basename(String(call.cmd)));
  assert.deepEqual(spawned.filter((cmd: string) => cmd === "claude"), [], "no other license took the turn over");

  // The login itself is fine: another conversation on it is not passed over.
  const elsewhere: any = await send("D_REVOKED_OTHER", "U_REVOKED", "hello", "1990.002");
  assert.equal(elsewhere.engine, "codex", "no authentication cooldown was started for the gateway's Codex login");
  assert.doesNotMatch(String(elsewhere.content), /authentication is unavailable/i);
});

test("the same authentication failure while the license is still approved is still a broken login", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  await setUser("U_REVOKED_CTRL", { name: "Control", approved: true, isAdmin: false });
  await codexChannel("D_REVOKED_CTRL", "revoked-control");
  const result: any = await send("D_REVOKED_CTRL", "U_REVOKED_CTRL", "CODEX_STUB_AUTH_HANG", "1990.003");
  assert.equal(result.engine, "claude");
  assert.match(String(result.content), /Codex authentication failed.*using Claude/i);
  resetEngineCooldowns();
});

// Live QA 2026-12-14 (HARNESS-REVOKED-MID-TURN-01, Codex late leg): revoked AFTER the first tool,
// a Codex sign-in license ends with the terminal `turn.failed` "Failed to refresh token: 400 Bad
// Request" — the proxy closed its stream and the reconnect's refresh was refused. It used to end as
// "Something went wrong running that" and open a diagnosis thread.
const assertRefusal = (result: any, label: string) => {
  assert.equal(result?.channelEngineRefused, true, `${label}: the turn ended with the refusal (${String(result?.content).slice(0, 200)})`);
  assert.equal(result.revokedMidTurn, true, label);
  assert.equal(result.engineStarted, true, label);
  assert.match(String(result.content), /^This turn stopped part-way: Codex is not approved for this conversation\./, label);
  assert.doesNotMatch(String(result.content), /authentication failed|Something went wrong|Failed to refresh/i, label);
};

for (const [label, prompt, thread] of [
  ["a failed token refresh after a tool ran", "CODEX_STUB_REFRESH_FAILED_AFTER_TOOL", "1990.010"],
  ["a failed token refresh before any tool", "CODEX_STUB_REFRESH_FAILED", "1990.011"],
  ["a closed stream after a tool ran", "CODEX_STUB_DISCONNECT_AFTER_TOOL", "1990.012"],
] as const) {
  test(`revoked mid-turn, ${label}: the refusal, no takeover, no cooldown`, async () => {
    resetEngineCooldowns();
    saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
    await setUser("U_REVOKED_LATE", { name: "Late", approved: true, isAdmin: false });
    const channelId = `D_REVOKED_LATE_${thread.replace(".", "_")}`;
    const revoked = await codexChannel(channelId, `revoked-late-${thread.replace(".", "-")}`);
    await codexChannel("D_REVOKED_LATE_OTHER", "revoked-late-other");
    revokeIn = revoked.slug;
    const spawnsBefore = backend.calls.spawn.length;
    // The refusal is the turn's RESULT, not a thrown failure: nothing for the chat surface to word
    // as "Something went wrong", and nothing for it to diagnose.
    const result: any = await send(channelId, "U_REVOKED_LATE", prompt, thread);
    assert.equal(revokeIn, "", "the revocation was written while the turn ran");
    assertRefusal(result, label);
    const spawned = backend.calls.spawn.slice(spawnsBefore).map((call: any) => path.basename(String(call.cmd)));
    assert.deepEqual(spawned.filter((cmd: string) => cmd === "claude"), [], "no other harness took the turn over");
    assert.equal(spawned.filter((cmd: string) => cmd === "codex").length, 1, "and Codex was not retried in place");
    const elsewhere: any = await send("D_REVOKED_LATE_OTHER", "U_REVOKED_LATE", "hello", `${thread}9`);
    assert.equal(elsewhere.engine, "codex", "no authentication cooldown was started for the login");
  });
}

// The same terminal refresh failure while the conversation still approves Codex is a broken login:
// before any tool it is replay-safe and the other harness takes over (with the login's cooldown and
// the "authentication failed" note, as for every other Codex sign-in failure); after a tool it ends
// the turn as an authentication failure — no replay, and no diagnosis thread, because a login is
// not something a reader of this repository can fix.
test("a genuine token-refresh failure on an approved Codex is an authentication failure", async () => {
  const { isDiagnosableRunError } = await import("../src/gateway/diagnosis.js");
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  await setUser("U_REFRESH_CTRL", { name: "Refresh", approved: true, isAdmin: false });
  await codexChannel("D_REFRESH_CTRL", "refresh-control");

  const before: any = await send("D_REFRESH_CTRL", "U_REFRESH_CTRL", "CODEX_STUB_REFRESH_FAILED", "1990.020");
  assert.equal(before.engine, "claude", "nothing ran, so the other harness answered");
  assert.match(String(before.content), /Codex authentication failed.*using Claude/i);
  resetEngineCooldowns();

  const spawnsBefore = backend.calls.spawn.length;
  const failure: any = await send("D_REFRESH_CTRL", "U_REFRESH_CTRL", "CODEX_STUB_REFRESH_FAILED_AFTER_TOOL", "1990.021").then(
    (value) => assert.fail(`expected the turn to fail, got ${JSON.stringify(value).slice(0, 200)}`),
    (error) => error,
  );
  assert.equal(failure.details?.providerKind, "authentication");
  assert.equal(failure.details?.replaySafe, false, "a tool ran: never replayed");
  assert.notEqual(failure.details?.channelEngineRefused, true, "still approved: not the refusal");
  assert.match(String(failure.message), /Failed to refresh token/);
  assert.equal(isDiagnosableRunError(failure), false, "a login failure opens no diagnosis thread");
  const spawned = backend.calls.spawn.slice(spawnsBefore).map((call: any) => path.basename(String(call.cmd)));
  assert.deepEqual(spawned.filter((cmd: string) => cmd === "claude"), [], "no takeover after a tool ran");
  resetEngineCooldowns();
});

// What the rewording leaves alone: an unrelated provider failure while the engine is still
// approved, a stop the person asked for and a failure that is not the provider's.
test("the rewording is only for a provider failure of an engine the conversation no longer approves", async () => {
  const { revokedHarnessRefusal } = await import("../src/gateway/run-attempts/revoked-harness.ts");
  const { isDiagnosableRunError } = await import("../src/gateway/diagnosis.js");
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  await setUser("U_REWORD", { name: "Reword", approved: true, isAdmin: false });
  const approved = await codexChannel("D_REWORD_OK", "reword-approved");
  const closed = await codexChannel("D_REWORD_REVOKED", "reword-revoked");
  await saveChannelMeta(closed.slug, { ...(await getChannelMeta(closed.slug)), approvedEngines: ["harness:claude"] });

  const providerError = () => Object.assign(new Error("stream disconnected before completion"), {
    details: { engine: "codex", providerError: true, providerKind: "transient", replaySafe: false, toolUseCount: 1 },
  });
  assert.equal(await revokedHarnessRefusal(providerError(), { engine: "codex", slug: approved.slug, fallbackMeta: {} }), null, "still approved: read as it always was");
  const reworded: any = await revokedHarnessRefusal(providerError(), { engine: "codex", slug: closed.slug, fallbackMeta: {} });
  assert.equal(reworded?.details?.channelEngineRefused, true, "a transient provider failure of a revoked engine is the refusal");
  assert.equal(reworded.details.providerKind, "engine_not_approved");
  assert.equal(reworded.details.revokedProviderMessage, "stream disconnected before completion");
  assert.equal(isDiagnosableRunError(reworded), false);

  const stopped = Object.assign(new Error("Codex run was stopped before it finished."), { name: "AbortError", details: { engine: "codex", providerError: true, providerKind: "" } });
  assert.equal(await revokedHarnessRefusal(stopped, { engine: "codex", slug: closed.slug, fallbackMeta: {} }), null, "a stop stays a stop");
  const crash = Object.assign(new Error("Codex exited with code 139"), { details: { engine: "codex", processEnded: true, exitCode: 139 } });
  assert.equal(await revokedHarnessRefusal(crash, { engine: "codex", slug: closed.slug, fallbackMeta: {} }), null, "a crash stays a crash");
  const otherEngine = Object.assign(providerError(), { details: { ...providerError().details, engine: "claude" } });
  assert.equal(await revokedHarnessRefusal(otherEngine, { engine: "codex", slug: closed.slug, fallbackMeta: {} }), null, "another engine's failure is not this engine's revocation");
});

// The same closed stream after a tool ran, still approved: an ordinary failure, as before.
test("a closed stream after a tool ran on an approved Codex is still an ordinary provider failure", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  await setUser("U_DISCONNECT_CTRL", { name: "Disconnect", approved: true, isAdmin: false });
  await codexChannel("D_DISCONNECT_CTRL", "disconnect-control");
  const failure: any = await send("D_DISCONNECT_CTRL", "U_DISCONNECT_CTRL", "CODEX_STUB_DISCONNECT_AFTER_TOOL", "1990.030").then(
    (value) => assert.fail(`expected the turn to fail, got ${JSON.stringify(value).slice(0, 200)}`),
    (error) => error,
  );
  assert.equal(failure.details?.providerKind, "transient");
  assert.notEqual(failure.details?.channelEngineRefused, true);
  assert.match(String(failure.message), /stream disconnected/);
});
