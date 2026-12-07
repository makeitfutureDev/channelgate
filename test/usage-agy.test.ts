// An Antigravity turn records its tokens and no cost: the CLI reports Google-shaped usage
// (fresh input, cache reads, output and thinking tokens) and no dollar figure, the harness declares
// no rate table (no costRateKey, realCost false), and nothing prices it — neither the Codex
// estimator nor any Anthropic table. Observed in a child process with spies on the two rate tables
// every pricer reads (src/config/settings.js), because module mocks need their own loader.
import test from "node:test";
import { mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";
import { testEnvironment } from "../scripts/test-env.mjs";

type Json = Record<string, any>;
const SELF = fileURLToPath(import.meta.url);
const CHILD = process.env.CG_USAGE_AGY_CHILD || "";

ensureTestEnv();

if (CHILD) await child();
else parent();

async function child(): Promise<void> {
  const calls: string[] = [];
  const settings = await import("../src/config/settings.js");
  mock.module("../src/config/settings.js", { namedExports: {
    ...settings,
    getCodexModelRates: (...args: unknown[]) => { calls.push("getCodexModelRates"); return (settings.getCodexModelRates as (...a: unknown[]) => unknown)(...args); },
    getClaudeModelRates: (...args: unknown[]) => { calls.push("getClaudeModelRates"); return (settings.getClaudeModelRates as (...a: unknown[]) => unknown)(...args); },
  } });
  const { getDb } = await import("../src/db/index.js");
  const usage: Json = await import("../src/gateway/usage.js");
  const db = getDb();
  const out: Json = {};
  const agyUsage = { input_tokens: 1_000, cache_read_tokens: 200, output_tokens: 50, thinking_tokens: 30, total_tokens: 1_280 };
  out.agy = await usage.recordUsage({
    channelId: "C_AGY", slug: "agy-room", authorId: "U_ONE", engine: "agy", model: "gemini-3.1-pro-low",
    result: { sessionId: "conv-1", durationMs: 1_200, costUSD: null, usage: agyUsage },
  });
  out.agyCalls = calls.splice(0);
  // A license of the harness, here one this build has no adapter for (its kind is not available yet).
  out.license = await usage.recordUsage({
    channelId: "C_AGY", engine: "agy-api-0123abcd", model: "gemini-3.1-pro-low",
    result: { sessionId: "conv-2", costUSD: null, usage: agyUsage },
  });
  out.licenseCalls = calls.splice(0);
  out.normalized = usage.normalizeUsage({ engine: "agy", usage: agyUsage });
  out.normalizeCalls = calls.splice(0);
  // The spy is live: a Codex turn does read the rate table.
  await usage.recordUsage({ engine: "codex", model: "gpt-6-sol", result: { usage: { input_tokens: 10, output_tokens: 1 } } });
  out.codexCalls = calls.splice(0);
  out.rows = (db.prepare("SELECT engine, tokens_in, tokens_out, cost_usd, cost_estimated, accounting_status, session_id FROM usage ORDER BY id").all() as Json[]).map((row) => ({ ...row }));
  out.records = (await usage.readUsage({ historyStart: null })).map((record: Json) => [record.engine, record.costUSD, record.costEstimated]);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function parent(): void {
  test("an Antigravity turn writes its tokens with a null cost, and no pricer is called", () => {
    const env = { ...testEnvironment(process.env), CG_USAGE_AGY_CHILD: "1" };
    const text = execFileSync(process.execPath, ["--experimental-test-module-mocks", "--no-warnings", SELF], { env, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
    const line = text.trim().split("\n").filter((entry) => entry.startsWith("{")).at(-1);
    assert.ok(line, `the child printed its record:\n${text}`);
    const out = JSON.parse(line as string) as Json;

    // Fresh input plus cache reads in; output plus thinking out (the ledger has no thinking column).
    assert.deepEqual(out.agy, { costUSD: null, costEstimated: false, tokensIn: 1_200, tokensOut: 80 });
    assert.deepEqual(out.agyCalls, [], "no rate table was read for the Antigravity turn");
    assert.equal(out.license.costUSD, null);
    assert.equal(out.license.costEstimated, false);
    assert.deepEqual(out.licenseCalls, [], "no rate table was read for the Antigravity license");
    assert.deepEqual(out.normalized, { inTok: 1_200, outTok: 80, cachedTok: 200, cacheWriteTok: 0, costUSD: null, estimated: false });
    assert.deepEqual(out.normalizeCalls, []);
    assert.ok(out.codexCalls.includes("getCodexModelRates"), "the spy sees a pricer when one runs");

    assert.deepEqual(out.rows.slice(0, 2).map((row: Json) => ({ ...row, tokens_in: row.engine === "agy" ? row.tokens_in : "-", tokens_out: row.engine === "agy" ? row.tokens_out : "-" })), [
      { engine: "agy", tokens_in: 1_200, tokens_out: 80, cost_usd: null, cost_estimated: 0, accounting_status: "unverified", session_id: "conv-1" },
      { engine: "agy-api-0123abcd", tokens_in: "-", tokens_out: "-", cost_usd: null, cost_estimated: 0, accounting_status: "unverified", session_id: "conv-2" },
    ]);
    // Read back, the cost stays null (shown as not reported), never 0.
    assert.deepEqual(out.records.filter((record: unknown[]) => String(record[0]).startsWith("agy")), [["agy-api-0123abcd", null, false], ["agy", null, false]]);
  });
}
