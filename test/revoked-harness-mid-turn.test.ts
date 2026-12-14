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
