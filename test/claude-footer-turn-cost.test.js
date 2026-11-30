// QA FX-212 (Claude): with "Show cost per message" on, a resumed Claude turn's footer showed the
// SESSION's cumulative `total_cost_usd` ($0.19, $0.24 …) while the ledger correctly recorded the
// turn's own delta ($0.04, $0.05). runMessage now stamps THIS turn's share as `turnCostUSD` before
// any surface banks the run, and the shared footer prefers it.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { recordUsage, claudeTurnCostUSD } = await import("../src/gateway/usage.js");
const { footerText } = await import("../src/gateway/reply-stats.js");

const OPUS = "claude-opus-5-5";
const terminal = (sessionId, cost) => ({
  type: "result", subtype: "success", session_id: sessionId, total_cost_usd: cost,
  usage: { input_tokens: 10, output_tokens: 5 },
  modelUsage: { [OPUS]: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cost, contextWindow: 1_000_000 } },
});
const claudeResult = (sessionId, cost, extra = {}) => ({
  engine: "claude", model: OPUS, effort: "low", sessionId, costUSD: cost, raw: terminal(sessionId, cost),
  usage: { input_tokens: 10, output_tokens: 5 }, contextTokens: 29_000, ...extra,
});
const bank = (channelId, result) => recordUsage({ channelId, slug: channelId, authorId: "U_COST", engine: "claude", result });

test("a resumed Claude turn's cost is its delta against the session's last banked cumulative", async () => {
  const sid = "sess-footer-delta";
  const t1 = claudeResult(sid, 0.1451644);
  assert.equal(claudeTurnCostUSD(t1), 0.1451644, "a new session: the cumulative is the turn");
  await bank("C_COST_DELTA", t1);

  const t2 = claudeResult(sid, 0.189317);
  const turn2 = claudeTurnCostUSD(t2);
  assert.ok(Math.abs(turn2 - 0.0441526) < 1e-9, `turn 2 is its own share, got ${turn2}`);
  const settled = await bank("C_COST_DELTA", t2);
  assert.ok(Math.abs(settled.costUSD - turn2) < 1e-9, "the footer figure equals what the ledger settles on");

  const t3 = claudeResult(sid, 0.2369172);
  assert.ok(Math.abs(claudeTurnCostUSD(t3) - 0.0476002) < 1e-9);
});

test("the cost-on footer shows the turn's share, never the session cumulative", () => {
  saveSettings({ showMessageCost: true });
  try {
    const resumed = claudeResult("sess-footer-render", 0.189317, { turnCostUSD: 0.0441526 });
    const text = footerText(resumed);
    assert.match(text, /\$0\.04/);
    assert.doesNotMatch(text, /\$0\.19/);
    // A Claude result without a stamped share (a harness without totals) keeps its own figure.
    assert.match(footerText(claudeResult("sess-footer-plain", 0.31)), /\$0\.31/);
    // Codex reports no cost: the footer still shows the rate estimate, untouched by the stamp.
    const codex = footerText({ engine: "codex", model: "gpt-6.1-sol", effort: "high", usage: { input_tokens: 20_000, output_tokens: 500 }, contextTokens: 20_000, contextWindow: 475_000 });
    assert.doesNotMatch(codex, /NaN/);
  } finally {
    saveSettings({ showMessageCost: false });
  }
});

test("claudeTurnCostUSD leaves engines without a session cumulative alone", () => {
  assert.equal(claudeTurnCostUSD({ engine: "codex", sessionId: "x", costUSD: 0.5, raw: { total_cost_usd: 0.5 } }), undefined);
  assert.equal(claudeTurnCostUSD({ engine: "claude", sessionId: "x", costUSD: 0.5, raw: {} }), undefined);
  assert.equal(claudeTurnCostUSD({ engine: "claude", sessionId: "x" }), undefined);
});

test("runMessage stamps the turn's share before any surface banks the run", async () => {
  resetEngineCooldowns();
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineFallback: false, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  await setUser("U_COST_RUN", { name: "Cost Run", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry("D_COST_RUN", { name: "cost-run", type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: "D_COST_RUN", name: entry.name, type: "im", isDM: true, template: "custom", engine: "claude", cleanMode: true, allowNetwork: false });
  // The stub CLI reports the same cumulative $0.001 on every turn of a session: turn 1 costs it
  // all, a resumed turn 2 adds nothing — and must not be shown the session's $0.001 again.
  const turn = () => runMessage({ channelId: "D_COST_RUN", authorId: "U_COST_RUN", text: "hello", threadKey: "4001.010", origin: "schedule", preferCold: true });
  const first = await turn();
  assert.equal(first.engine, "claude");
  assert.equal(first.costUSD, 0.001);
  assert.equal(first.turnCostUSD, 0.001, "a new session: the cumulative is the turn");
  await bank("D_COST_RUN", first);

  const second = await turn();
  assert.equal(second.sessionId, first.sessionId, "the thread resumed its session");
  assert.equal(second.costUSD, 0.001, "the harness's own cumulative figure is kept as reported");
  assert.equal(second.turnCostUSD, 0, "the resumed turn's own share, not the session total");
});
