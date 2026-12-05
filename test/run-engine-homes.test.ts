// Every engine run uses the run's own engine homes, never host-global config or state.
// test/run-grant-isolation.test.js holds this by matching the text of run.js and
// attempt-context.ts. Here a real turn goes through the orchestrator (runMessage) into the fake
// container backend, and the environment the engine process was actually spawned with is read:
// its HOME and its own harness's config directory are the container's, and are none of the
// daemon's own — not the operator's Claude login directory, not the daemon's HOME, not the
// daemon's engine-state tree, not the daemon's Codex home.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = String(ensureTestEnv());
process.env.CG_WORKSPACE_DIR = path.join(scratch, "engine-homes-workspaces");

type Row = Record<string, any>;
const load = (name: string) => import(name);
const { operatorClaudeConfigDir } = await load("../src/gateway/claude-login.js");
{
  const file = path.join(operatorClaudeConfigDir(), ".credentials.json");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-engine-homes-relay", expiresAt: Date.now() + 4 * 3600_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3600_000 } }), { mode: 0o600 });
}
const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { runMessage, setRuntimeResolver } = await load("../src/gateway/run.js");
const { resolveRuntime } = await load("../src/runtimes/resolve.js");
const { createFakeRuntimeBackend, fakeTarget } = await load("./runtime-fake.js");
const { hostClaudeStateDir } = await load("../src/engines/host-state.js");

test.after(() => (setRuntimeResolver as (resolver: null) => void)(null));

// What the image gives a channel container (test/runtime-fake.js prepares the same target facts).
const CONTAINER = { home: "/home/agent", claude: "/home/agent/.claude", codex: "/home/agent/.codex" };
const OWN_HOME_VARIABLE: Record<string, [string, string]> = { claude: ["CLAUDE_CONFIG_DIR", CONTAINER.claude], codex: ["CODEX_HOME", CONTAINER.codex] };

for (const engine of ["claude", "codex"]) {
  test(`${engine}: the engine process is spawned with the container's HOME and its own config directory, none of the daemon's`, async () => {
    saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
    const id = `C_ENGINE_HOMES_${engine.toUpperCase()}`;
    await setUser("U_ENGINE_HOMES", { name: "Engine Homes", approved: true, isAdmin: false });
    const entry = await upsertChannelEntry(id, { name: `engine-homes-${engine}`, type: "channel" });
    const meta = { channelId: id, name: entry.name, type: "channel", template: "custom", engine, allowedMcps: [], platform: "slack" };
    await saveChannelMeta(entry.slug, meta);
    await mkdir(resolveRuntime(entry.slug, meta).cwd, { recursive: true });
    const backend = createFakeRuntimeBackend();
    (setRuntimeResolver as (resolver: (slug: string, meta: Row, options: Row) => unknown) => void)((slug, m, options) => fakeTarget(backend, slug, m, options));

    // A fresh turn and the resumed one after it: both spawns are held to the same homes.
    for (const text of ["hello", "and again"]) {
      const result = await runMessage({ channelId: id, authorId: "U_ENGINE_HOMES", text, threadKey: "9400.001", origin: "slack_foreground", preferCold: true });
      assert.equal(result.engine, engine);
    }
    const spawns = (backend.calls.spawn as Row[]).filter((spawn) => path.basename(String(spawn.cmd)) === engine);
    assert.ok(spawns.length >= 2, `engine spawns: ${backend.calls.spawn.map((spawn: Row) => spawn.cmd).join(", ")}`);
    const [variable, expected] = OWN_HOME_VARIABLE[engine];
    // Everything of the daemon's own that an engine home must never be.
    const daemonOwned = [process.env.HOME, operatorClaudeConfigDir(), hostClaudeStateDir(), process.env.CHANNELGATE_DIR, scratch].filter(Boolean).map((dir) => path.resolve(String(dir)));
    for (const spawn of spawns) {
      assert.equal(spawn.env.HOME, CONTAINER.home, "HOME is the channel container's home volume");
      assert.equal(spawn.env[variable], expected, `${variable} is the container's`);
      for (const value of [spawn.env.HOME, spawn.env[variable]]) {
        for (const dir of daemonOwned) {
          assert.ok(value !== dir && !String(value).startsWith(`${dir}${path.sep}`), `${value} is inside the daemon's ${dir}`);
        }
      }
    }
  });
}
