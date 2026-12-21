// A channel's monthly spending limit is asked again before EVERY attempt of a turn, not only at
// admission: a retry in place, the retry on the gateway default model and the cross-harness
// takeover of an unpinned default each start a new engine process, and each must be refused when
// the limit was reached (or the month's usage became unverifiable) while the first attempt ran.
// The first attempt's spawn is where the limit is reached here: the fake runtime backend records
// it, then a usage row is written, exactly as a concurrent turn's spend would land.
import assert from "node:assert/strict";
import path from "node:path";
import test, { beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

type Row = Record<string, any>;
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
ensureTestEnv();
testLicenseEnv({ tier: "enterprise", limits: { conversations: null, messagesPerConversationPerMonth: null } });
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_TRANSIENT_RETRY_DELAY_MS = "0";

const { useFakeRuntime } = await import("./runtime-fake.js") as unknown as { useFakeRuntime: () => Promise<Row> };
const backend = await useFakeRuntime();
const { getDb } = await import("../src/db/index.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { saveSettings } = await import("../src/config/settings.js") as unknown as Record<string, (...args: any[]) => any>;
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js") as unknown as Record<string, (...args: any[]) => any>;

// Every engine process the turn starts, by harness binary.
const engineSpawns = () => (backend.calls.spawn as Row[]).filter((call) => /(?:^|\/)(?:claude|codex)$/.test(String(call.cmd)));
const harnessOf = (call: Row) => path.basename(String(call.cmd));

// While the turn's FIRST engine process starts, the channel's month reaches its limit (`cost`) or
// gains a run whose price is unknown (`cost: null`).
let spendOnFirstSpawn: { channelId: string; cost: number | null } | null = null;
const originalSpawn = backend.spawn;
backend.spawn = function (target: Row, spec: Row) {
  const pending = spendOnFirstSpawn;
  if (pending && /(?:^|\/)(?:claude|codex)$/.test(String(spec.cmd))) {
    spendOnFirstSpawn = null;
    getDb().prepare("INSERT INTO usage(channel_id, ts, cost_usd, task_kind) VALUES(?, ?, ?, 'interactive')").run(pending.channelId, new Date().toISOString(), pending.cost);
  }
  return originalSpawn.call(this, target, spec);
};

beforeEach(() => { resetEngineCooldowns(); spendOnFirstSpawn = null; });

async function budgetChannel(id: string, meta: Row) {
  await setUser(`U_${id}`, { name: id, approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(`D_${id}`, { name: id.toLowerCase(), type: "im", isDM: true });
  await saveChannelMeta(entry.slug, {
    channelId: `D_${id}`, name: entry.name, type: "im", isDM: true, template: "custom",
    cleanMode: true, allowNetwork: false, monthlySpendingLimitUSD: 1, ...meta,
  });
  return { channelId: `D_${id}`, authorId: `U_${id}` };
}

async function refusedAfterFirstAttempt(channel: { channelId: string; authorId: string }, text: string, threadKey: string, cost: number | null) {
  const before = engineSpawns().length;
  spendOnFirstSpawn = { channelId: channel.channelId, cost };
  const result = await runMessage({ ...channel, text, threadKey, origin: "slack_foreground", preferCold: true,
    getFallbackContext: async () => "Conversation context\n\n" });
  assert.equal(spendOnFirstSpawn, null, "the first attempt started");
  return { result, spawns: engineSpawns().slice(before) };
}

test("a retry in place of a transient failure rechecks the limit before its spawn and is refused", async () => {
  saveSettings({ engine: "claude", engineFallback: false, composioMode: "personal" });
  const channel = await budgetChannel("BUDGET_RETRY", { engine: "claude" });
  const { result, spawns } = await refusedAfterFirstAttempt(channel, "CLAUDE_STUB_TRANSIENT_TWICE", "2201.100", 1);
  assert.equal(spawns.length, 1, "no second engine process");
  assert.equal(result.budgetRefused, true);
  assert.match(result.content, /spending limit/);
  assert.doesNotMatch(result.content, /Stub engine reply/);
});

test("the retry on the gateway default model rechecks the limit before its spawn and is refused", async () => {
  saveSettings({ engine: "claude", defaultClaudeModel: "sonnet", engineFallback: false, composioMode: "personal" });
  const channel = await budgetChannel("BUDGET_MODEL", { engine: "claude", model: "opus" });
  const { result, spawns } = await refusedAfterFirstAttempt(channel, "CLAUDE_STUB_REJECT_MODEL", "2201.200", 1);
  assert.equal(spawns.length, 1, "the gateway default model is never started");
  assert.equal(result.budgetRefused, true);
  assert.match(result.content, /spending limit/);
  assert.doesNotMatch(result.content, /using gateway default/);
});

test("the cross-harness takeover of an unpinned default rechecks the limit before its spawn and is refused", async () => {
  saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const channel = await budgetChannel("BUDGET_TAKEOVER", { engine: "codex" });
  const { result, spawns } = await refusedAfterFirstAttempt(channel, "CODEX_STUB_LIMIT_FAIL_SAFE", "2201.300", 1);
  assert.deepEqual(spawns.map(harnessOf), ["codex"], "Claude is never started");
  assert.equal(result.budgetRefused, true);
  assert.notEqual(result.fellBack, true, "no fallback success is reported");
  assert.match(result.content, /spending limit/);
  assert.doesNotMatch(result.content, /using Claude|Stub engine reply/);
});

test("usage whose price is unknown, landing between attempts, fails the takeover closed too", async () => {
  saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const channel = await budgetChannel("BUDGET_UNPRICED", { engine: "codex" });
  const { result, spawns } = await refusedAfterFirstAttempt(channel, "CODEX_STUB_LIMIT_FAIL_SAFE", "2201.400", null);
  assert.deepEqual(spawns.map(harnessOf), ["codex"]);
  assert.equal(result.budgetRefused, true);
  assert.notEqual(result.fellBack, true);
});

test("control: with no spend between attempts the same failures are recovered", async () => {
  saveSettings({ engine: "codex", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  const takeover = await budgetChannel("BUDGET_CONTROL_TAKEOVER", { engine: "codex" });
  const before = engineSpawns().length;
  const taken = await runMessage({ ...takeover, text: "CODEX_STUB_LIMIT_FAIL_SAFE", threadKey: "2201.500", origin: "slack_foreground", preferCold: true,
    getFallbackContext: async () => "Conversation context\n\n" });
  assert.deepEqual(engineSpawns().slice(before).map(harnessOf), ["codex", "claude"]);
  assert.equal(taken.engine, "claude");
  assert.notEqual(taken.budgetRefused, true);

  saveSettings({ engine: "claude", engineFallback: false, composioMode: "personal" });
  const retry = await budgetChannel("BUDGET_CONTROL_RETRY", { engine: "claude" });
  const start = engineSpawns().length;
  const retried = await runMessage({ ...retry, text: "CLAUDE_STUB_TRANSIENT_TWICE", threadKey: "2201.600", origin: "slack_foreground", preferCold: true });
  assert.ok(engineSpawns().length - start >= 2, "the retry in place started again");
  assert.notEqual(retried.budgetRefused, true);
});
