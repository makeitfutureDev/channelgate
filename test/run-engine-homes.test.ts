// Every engine run uses the run's own engine homes, never host-global config or state.
// test/run-grant-isolation.test.js holds this by matching the text of run.js and
// attempt-context.ts. Here real turns go through the orchestrator (runMessage) and two things are
// read at each attempt: the context the harness's runner is handed, and the environment the
// engine process was actually spawned with.
//
// In a channel container (the fake container backend) both are the container's: HOME and the
// harness's config directory are the image's, no host Codex state directory is named at all, and
// none of them is the daemon's own — not the operator's Claude login directory, not the daemon's
// HOME, not the daemon's engine-state tree, not the daemon's Codex home.
//
// In a direct-host `/sudo` thread the homes are, on purpose, the daemon account's native ones
// (src/engines/host-state.js): that turn is outside the container by an admin's decision. The
// runner is handed exactly those, and the process is started with them.
//
// Either way the runner is handed what the turn's grant artifacts named for the target it runs
// on (engineHomesFor), which is the sentence the source-text test matches.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

type Row = Record<string, any>;

// What each attempt hands its runner. The adapters are frozen, so the seam is the one
// test/run-attempt-context.test.ts uses: the contract check every context passes through on its
// way to `adapter.run`, in a copy of that module which also records its argument.
const handed: Row[] = [];
(globalThis as any).__cgEngineHomesContexts = handed;
const VALIDATE = "export function validateRunContext(context) {";
let patched = false;
(nodeModule as any).registerHooks({
  load(url: string, context: unknown, nextLoad: (url: string, context: unknown) => { source?: unknown }) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/src/engines/contract.js")) return result;
    const source = String(result.source);
    if (!source.includes(VALIDATE)) throw new Error("validateRunContext moved: update the capture seam of this test");
    patched = true;
    return { ...result, source: source.replace(VALIDATE, `${VALIDATE}\n  globalThis.__cgEngineHomesContexts?.push(context);`) };
  },
});

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const fixtures = path.join(projectRoot, "test", "fixtures");
process.env.SESSION_KEEPALIVE = "0";
const scratch = String(ensureTestEnv());
process.env.CG_WORKSPACE_DIR = path.join(scratch, "engine-homes-workspaces");

// The stub CLIs behind a wrapper that writes down the homes its process was started with. A
// direct-host turn spawns the CLI itself, with no backend in between to ask.
const started = path.join(scratch, "engine-homes-started.tsv");
{
  const bin = path.join(scratch, "engine-homes-bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "codex"]) {
    writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\t%s\\t%s\\t%s\\n' ${name} "$HOME" "$CLAUDE_CONFIG_DIR" "$CODEX_HOME" >> '${started}'\nexec '${path.join(fixtures, name)}' "$@"\n`, { mode: 0o755 });
  }
  process.env.PATH = `${bin}${path.delimiter}${fixtures}${path.delimiter}${process.env.PATH || ""}`;
}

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
const { hostClaudeStateDir, hostCodexStateDir } = await load("../src/engines/host-state.js");
const { engineHomesFor } = await load("../src/gateway/run-grant-artifacts.js");
const { setThreadSudo } = await load("../src/gateway/thread-engine.js");

const useRuntime = setRuntimeResolver as (resolver: ((slug: string, meta: Row, options: Row) => unknown) | null) => void;
// The three homes a runner reads from the context it is handed.
const handedHomes = (context: Row) => ({ claudeHome: context.runtime.claudeHome, claudeConfigDir: context.runtime.claudeConfigDir, codexStateDir: context.runtime.codexStateDir });
const namedByGrants = (target: Row) => {
  const homes = engineHomesFor(target);
  return { claudeHome: homes.claudeHome, claudeConfigDir: homes.claudeConfigDir, codexStateDir: homes.codexStateDir };
};

test.after(() => useRuntime(null));

// What the image gives a channel container (test/runtime-fake.js prepares the same target facts).
const CONTAINER = { home: "/home/agent", claude: "/home/agent/.claude", codex: "/home/agent/.codex" };
const OWN_HOME_VARIABLE: Record<string, [string, string]> = { claude: ["CLAUDE_CONFIG_DIR", CONTAINER.claude], codex: ["CODEX_HOME", CONTAINER.codex] };

for (const engine of ["claude", "codex"]) {
  test(`${engine}: in a container the runner is handed, and the process is spawned with, the container's homes and none of the daemon's`, async () => {
    saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
    const id = `C_ENGINE_HOMES_${engine.toUpperCase()}`;
    await setUser("U_ENGINE_HOMES", { name: "Engine Homes", approved: true, isAdmin: false });
    const entry = await upsertChannelEntry(id, { name: `engine-homes-${engine}`, type: "channel" });
    const meta = { channelId: id, name: entry.name, type: "channel", template: "custom", engine, allowedMcps: [], platform: "slack" };
    await saveChannelMeta(entry.slug, meta);
    await mkdir(resolveRuntime(entry.slug, meta).cwd, { recursive: true });
    const backend = createFakeRuntimeBackend();
    useRuntime((slug, m, options) => fakeTarget(backend, slug, m, options));
    handed.length = 0;

    // A fresh turn and the resumed one after it: both spawns are held to the same homes.
    for (const text of ["hello", "and again"]) {
      const result = await runMessage({ channelId: id, authorId: "U_ENGINE_HOMES", text, threadKey: "9400.001", origin: "slack_foreground", preferCold: true });
      assert.equal(result.engine, engine);
    }
    const spawns = (backend.calls.spawn as Row[]).filter((spawn) => path.basename(String(spawn.cmd)) === engine);
    assert.ok(spawns.length >= 2, `engine spawns: ${backend.calls.spawn.map((spawn: Row) => spawn.cmd).join(", ")}`);
    const [variable, expected] = OWN_HOME_VARIABLE[engine];
    // Everything of the daemon's own that an engine home must never be.
    const daemonOwned = [process.env.HOME, operatorClaudeConfigDir(), hostClaudeStateDir(), hostCodexStateDir(), process.env.CHANNELGATE_DIR, scratch].filter(Boolean).map((dir) => path.resolve(String(dir)));
    const notTheDaemons = (value: unknown) => {
      for (const dir of daemonOwned) assert.ok(value !== dir && !String(value).startsWith(`${dir}${path.sep}`), `${value} is inside the daemon's ${dir}`);
    };
    for (const spawn of spawns) {
      assert.equal(spawn.env.HOME, CONTAINER.home, "HOME is the channel container's home volume");
      assert.equal(spawn.env[variable], expected, `${variable} is the container's`);
      for (const value of [spawn.env.HOME, spawn.env[variable]]) notTheDaemons(value);
    }

    // What the runner was handed, before it built that environment: the homes the turn's grant
    // artifacts named for this container, and no host directory to read Codex state from.
    assert.ok(patched, "the capture seam was installed before the contract module loaded");
    assert.equal(handed.length, 2, "one attempt per turn");
    for (const context of handed) {
      assert.equal(context.target.backend, "container");
      assert.deepEqual(handedHomes(context), { claudeHome: CONTAINER.home, claudeConfigDir: CONTAINER.claude, codexStateDir: "" });
      assert.deepEqual(handedHomes(context), namedByGrants(context.target));
      for (const value of [context.runtime.claudeHome, context.runtime.claudeConfigDir]) notTheDaemons(value);
    }
  });
}

// The one turn that is outside the container on purpose: an organization admin's `/sudo` thread.
for (const engine of ["claude", "codex"]) {
  test(`${engine}: a direct-host /sudo turn is handed, and spawned with, the daemon account's native homes`, async (t) => {
    saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
    const id = `D_ENGINE_HOMES_${engine.toUpperCase()}`;
    const threadKey = "9400.002";
    await setUser("U_ENGINE_HOMES_ADMIN", { name: "Engine Homes Admin", approved: true, isAdmin: true });
    const entry = await upsertChannelEntry(id, { name: `engine-homes-host-${engine}`, type: "im", isDM: true });
    await saveChannelMeta(entry.slug, { channelId: id, name: entry.name, type: "im", isDM: true, template: "custom", engine, allowedMcps: [], platform: "slack" });
    useRuntime(null);
    await setThreadSudo(entry.slug, threadKey, true);
    writeFileSync(started, "");
    handed.length = 0;
    // The daemon's two variables spelled with a trailing separator for this turn, so that "the
    // directory the grant artifacts resolved" and "whatever the daemon's environment says" are
    // different strings: a runner handed the second one fails here.
    const spelled = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
    t.after(() => Object.assign(process.env, spelled));
    const native = { claudeHome: os.homedir(), claudeConfigDir: hostClaudeStateDir(), codexStateDir: hostCodexStateDir() };
    process.env.CLAUDE_CONFIG_DIR = `${native.claudeConfigDir}${path.sep}`;
    process.env.CODEX_HOME = `${native.codexStateDir}${path.sep}`;

    const result = await runMessage({ channelId: id, authorId: "U_ENGINE_HOMES_ADMIN", text: "hello", threadKey, origin: "slack_foreground", preferCold: true });
    assert.equal(result.engine, engine);

    assert.equal(handed.length, 1, "one attempt");
    assert.equal(handed[0].target.backend, "host");
    assert.deepEqual(handedHomes(handed[0]), native);
    assert.deepEqual(handedHomes(handed[0]), namedByGrants(handed[0].target));

    const processes = readFileSync(started, "utf8").split("\n").filter(Boolean).map((line) => line.split("\t")).filter(([name]) => name === engine);
    assert.ok(processes.length >= 1, `no ${engine} process was started on the host`);
    for (const [, home, claudeConfigDir, codexHome] of processes) {
      assert.equal(home, native.claudeHome, "HOME is the daemon account's own");
      // Claude's directory is set from what the runner was handed; Codex's default login reads the
      // variable the daemon itself runs with, which names the same directory.
      if (engine === "claude") assert.equal(claudeConfigDir, native.claudeConfigDir);
      else assert.equal(path.resolve(codexHome), native.codexStateDir);
    }
  });
}
