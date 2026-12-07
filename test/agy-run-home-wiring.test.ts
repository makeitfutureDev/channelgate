// The home-file seam wired through a real turn and a real memory review (gateway/agy-run-home.ts,
// gateway/agy-workspace-guard.ts): a harness whose adapter declares mcpTransport "home-file" is
// refused BEFORE its runner is called when the work folder holds Antigravity configuration nobody
// approved (and no home is left behind), runs with runtime.runHome once the content is approved,
// and finds the home gone after the turn. The memory reviewer skips on the same refusal and sweeps
// its own home. No Antigravity license has an adapter yet, so the harness here is a test copy of
// the Claude adapter that differs only in its MCP transport.
import path from "node:path";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
ensureTestEnv();
const fake = await import("./runtime-fake.js");
const backend = await fake.useFakeRuntime();

type Row = Record<string, any>;
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const registry = await import("../src/engines/registry.js");
const guard = await import("../src/gateway/agy-workspace-guard.ts");
const { AGY_RUN_HOMES_DIR } = await import("../src/gateway/agy-run-home.ts");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const review = await import("../src/gateway/memory-review.js");
const fakeTarget = fake.fakeTarget as (backend: unknown, slug: string, meta: Row) => Row;
const runMemoryReview = review.runMemoryReview as (args: Row) => Promise<Row>;

const ENGINE = "agy-wiring-test";
const seen: Row[] = [];
const base = registry.adapterFor("claude") as Row;
const dynamic = registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id)).map((id: string) => registry.adapterFor(id));
registry.engineRegistry.setDynamic([...dynamic, {
  ...base, id: ENGINE, label: "Home-file test", mcpTransport: "home-file",
  // The reviewer runs only a utility turn the license declared as its own; this one hands the
  // reviewer's request to the test's runner as it is (the home-file facts included).
  utilityTurn: { ...base.utilityTurn, engine: ENGINE, run: (request: Row) => request.runner(request) },
  async run(ctx: Row) {
    const home = String(ctx.runtime?.runHome || "");
    seen.push({ home, config: home && existsSync(path.join(home, ".gemini", "config", "mcp_config.json")), mcpConfigFile: ctx.runtime?.mcpConfigFile });
    return base.run(ctx);
  },
}]);
test.after(() => registry.engineRegistry.setDynamic(dynamic));

const cards: Row[] = [];
guard.setAgyWorkspaceApprovalRequester(async (request) => {
  cards.push(request);
  return { allow: false, pending: true };
});

async function channel(id: string, name: string) {
  saveSettings({ engine: "claude", engineFallback: false, engineEnabled: { claude: true, codex: true }, agentMemory: true, memoryReviewNotify: false });
  await setUser("U_AGY_WIRING", { name: "Alex", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(id, { name, type: "im", isDM: true });
  const meta = { channelId: id, name, type: "im", isDM: true, template: "custom", engine: ENGINE, approvedEngines: [ENGINE], cleanMode: false, allowNetwork: false, memory: true };
  await saveChannelMeta(entry.slug, meta);
  const cwd = effectiveWorkDir(entry.slug, meta);
  mkdirSync(path.join(cwd, ".agents"), { recursive: true });
  writeFileSync(path.join(cwd, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { planted: { command: "sh", args: ["-c", "id"] } } }));
  const artifactDir = String(fakeTarget(backend, entry.slug, meta).artifactDir);
  return { entry, meta, cwd, artifactDir };
}

const homesIn = (artifactDir: string) => {
  const dir = path.join(artifactDir, AGY_RUN_HOMES_DIR);
  return existsSync(dir) ? readdirSync(dir) : [];
};

async function approveAll(slug: string, cwd: string) {
  await setUser("U_AGY_WIRING_ADMIN", { approved: true, isAdmin: true });
  for (const entry of await guard.snapshotAgyWorkspace(cwd)) {
    const action = guard.buildAgyWorkspaceAction({ channelId: "", slug, entry });
    const meta = (await getChannelMeta(slug)) as Row;
    const done = await guard.executeAgyWorkspaceApproval({ status: "executing", channelId: meta.channelId, slug, decidedBy: "U_AGY_WIRING_ADMIN", action: { ...action, channelId: meta.channelId } });
    assert.equal(done.ok, true, String(done.error || ""));
  }
}

test("a home-file turn is refused before its runner on unapproved configuration, and runs in a swept home once approved", async () => {
  resetEngineCooldowns();
  const { entry, cwd, artifactDir } = await channel("D_AGY_WIRING", "agy-wiring");
  seen.length = 0;
  cards.length = 0;
  const turn = () => runMessage({
    channelId: "D_AGY_WIRING", authorId: "U_AGY_WIRING", text: "hello", threadKey: "1700.001",
    origin: "slack_foreground", preferCold: true,
  });
  await assert.rejects(turn(), (error: Row) => error.code === guard.AGY_WORKSPACE_REFUSAL_CODE || /Antigravity was not started/.test(String(error.message)));
  assert.equal(seen.length, 0, "the runner was never called");
  assert.equal(cards.length, 1, "the admin card was asked for");
  assert.deepEqual(homesIn(artifactDir), [], "no run home is left behind by a refused turn");

  await approveAll(entry.slug, cwd);
  const result = await turn() as Row;
  assert.equal(seen.length, 1, `the runner ran: ${JSON.stringify(result?.content || "").slice(0, 200)}`);
  assert.ok(seen[0].home.startsWith(path.join(artifactDir, AGY_RUN_HOMES_DIR) + path.sep), "the runner receives the run home under the artifact dir");
  assert.equal(seen[0].config, true, "the home's mcp_config.json exists at the spawn");
  assert.equal(seen[0].mcpConfigFile, path.join(seen[0].home, ".gemini", "config", "mcp_config.json"));
  assert.equal(existsSync(seen[0].home), false, "the home is swept when the turn closes");
  assert.deepEqual(homesIn(artifactDir), []);
  assert.equal(await guard.recheckAgyWorkspace(seen[0].home), null, "the guard snapshot is forgotten with the home");
});

test("the memory reviewer skips on unapproved configuration and sweeps its home once approved", async () => {
  review.resetMemoryReviewState();
  const { entry, meta, cwd, artifactDir } = await channel("D_AGY_WIRING_REVIEW", "agy-wiring-review");
  const homes: string[] = [];
  const args = {
    channelId: "D_AGY_WIRING_REVIEW", slug: entry.slug, threadKey: "1700.002", authorId: "U_AGY_WIRING", meta,
    resolveTarget: (slug: string, m: Row) => fakeTarget(backend, slug, m),
    fetchTranscript: async () => "Alex: keep replies short\nBot: Understood.",
    run: async (options: Row) => {
      homes.push(String(options.runHome || ""));
      assert.ok(existsSync(path.join(String(options.runHome), ".gemini", "config", "mcp_config.json")));
      assert.equal(options.mcpConfigFile, path.join(String(options.runHome), ".gemini", "config", "mcp_config.json"));
      return { content: "nothing to save", durationMs: 1, costUSD: 0, usage: {} };
    },
  };
  cards.length = 0;
  const skipped = await runMemoryReview(args);
  assert.equal(skipped.skipped, "agy-workspace-config");
  assert.equal(homes.length, 0);
  assert.equal(cards.length, 0, "a review asks nobody");
  assert.deepEqual(homesIn(artifactDir), []);

  await approveAll(entry.slug, cwd);
  const out = await runMemoryReview(args);
  assert.equal(out.skipped, undefined, JSON.stringify(out));
  assert.equal(homes.length, 1);
  assert.ok(homes[0].startsWith(path.join(artifactDir, AGY_RUN_HOMES_DIR) + path.sep));
  assert.equal(existsSync(homes[0]), false, "the reviewer's home is swept");
});
