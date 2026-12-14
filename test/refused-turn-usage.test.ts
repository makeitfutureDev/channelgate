// A turn the gateway refused before any engine process started writes no usage row
// (src/gateway/usage.js `isUnspentRefusal`). Live QA found one zero-token, model-less row on the
// refused license for every refused foreground message, schedule fire, loop tick and API run in a
// conversation whose approved harnesses left the thread's harness out. Every surface banks a
// result through recordUsage, so the rule lives there; a failed attempt that DID spawn keeps its
// row, zero tokens or not.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const backend: any = await useFakeRuntime();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { recordUsage, createUsageBank, isUnspentRefusal } = await import("../src/gateway/usage.js") as unknown as {
  recordUsage: (entry: Record<string, any>) => Promise<any>; createUsageBank: (...args: any[]) => any; isUnspentRefusal: (result: unknown) => boolean };

const rowsIn = (slug: string) => (getDb().prepare("SELECT engine, model, tokens_in, tokens_out, task_kind FROM usage WHERE slug = ?").all(slug) as any[]);

test("a turn refused because its harness is not approved here writes no usage row, whichever surface banks it", async () => {
  resetEngineCooldowns();
  saveSettings({ engine: "claude", engineFallback: true, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  await setUser("U_REFUSED_USAGE", { name: "Refused", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry("D_REFUSED_USAGE", { name: "refused-usage", type: "im", isDM: true });
  await saveChannelMeta(entry.slug, {
    channelId: "D_REFUSED_USAGE", name: entry.name, type: "im", isDM: true, template: "custom",
    engine: "codex", cleanMode: true, allowNetwork: false, approvedEngines: ["harness:codex"],
  });
  // The thread's session is on Claude, from before the conversation approved Codex only.
  await saveSession(entry.slug, "2001.001", "11111111-2222-4333-8444-555555555555", "claude");
  const spawnsBefore = backend.calls.spawn.length;
  const result: any = await runMessage({
    channelId: "D_REFUSED_USAGE", authorId: "U_REFUSED_USAGE", text: "hello", threadKey: "2001.001",
    origin: "slack_foreground", preferCold: true,
    getFallbackContext: async () => "",
  } as any);
  assert.equal(result.channelEngineRefused, true, `the turn was refused (${JSON.stringify(result).slice(0, 300)})`);
  assert.match(String(result.content), /not approved for this conversation/);
  assert.equal(backend.calls.spawn.length, spawnsBefore, "no engine process was started");
  assert.equal(isUnspentRefusal(result), true);

  // A foreground message, a schedule fire (and its loop ticks), a background agent and an API
  // run each bank the result they got back with their own task kind.
  for (const taskKind of ["interactive", "scheduled", "background-agent", "api"]) {
    const ledger = await recordUsage({ channelId: "D_REFUSED_USAGE", slug: entry.slug, authorId: "U_REFUSED_USAGE", engine: result.engine, taskKind, result });
    assert.equal(ledger, null, `${taskKind}: no ledger figures for a refusal`);
  }
  assert.equal(await createUsageBank()({ channelId: "D_REFUSED_USAGE", slug: entry.slug, engine: result.engine, taskKind: "scheduled", result }), true);
  assert.deepEqual(rowsIn(entry.slug), [], "the usage ledger has no row for the refused turn");
});

test("the attempt that did start still banks its row; a refusal after a spawned attempt that banked nothing keeps the old row", async () => {
  const entry = await upsertChannelEntry("D_FAILED_USAGE", { name: "failed-usage", type: "im", isDM: true });
  // A failed attempt that spawned (run-attempts/post-run.ts recordFailedTurn): zero tokens, still a row.
  await recordUsage({ channelId: "D_FAILED_USAGE", slug: entry.slug, authorId: "U", engine: "claude", model: "sonnet", taskKind: "interactive",
    result: { usage: { input_tokens: 0, output_tokens: 0 }, costUSD: 0, durationMs: 1200, engine: "claude" } });
  // A spending-limit refusal of a retry after an attempt whose spend nobody banked yet.
  await recordUsage({ channelId: "D_FAILED_USAGE", slug: entry.slug, authorId: "U", engine: "claude", taskKind: "interactive",
    result: { engine: "claude", model: "", budgetRefused: true, spendingRefused: true, engineStarted: true, usage: {}, costUSD: 0 } });
  // The mid-turn refusal: its attempt was banked already (usageRecorded), so the refusal adds none.
  await recordUsage({ channelId: "D_FAILED_USAGE", slug: entry.slug, authorId: "U", engine: "claude", taskKind: "interactive",
    result: { engine: "claude", model: "", engineRefused: true, channelEngineRefused: true, engineStarted: true, usageRecorded: true, usage: {}, costUSD: 0 } });
  // A refusal that somehow carries spend is never dropped.
  await recordUsage({ channelId: "D_FAILED_USAGE", slug: entry.slug, authorId: "U", engine: "claude", taskKind: "interactive",
    result: { engine: "claude", model: "sonnet", engineRefused: true, usage: { input_tokens: 10, output_tokens: 2 }, costUSD: 0.01 } });
  assert.equal(rowsIn(entry.slug).length, 3);
});
