import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
import { createFakeRuntime } from "./fixtures/fake-runtime-backend.js";

ensureTestEnv();
const { buildClaudeArgs, buildPersistentArgs, buildClaudeEnv, canUseClaudeWarmPool } = await import("../src/engines/claude.js");

// Mirror of codex-args.test.js for the Claude side: these builders assemble the argv that
// decides session identity, lockdown settings, MCP injection, and — most critically — whether
// --dangerously-skip-permissions rides along. A silent regression here means full-permission
// runs for non-admins, so every flag's presence AND absence is pinned.

function argsFor(overrides = {}) {
  return buildClaudeArgs({
    prompt: "check schedules",
    sessionId: "11111111-2222-3333-4444-555555555555",
    isNewSession: true,
    ...overrides,
  });
}

test("Claude startup allows slow MCP handshakes without overriding operator or tool budgets", () => {
  for (const target of [null, createFakeRuntime().target()]) {
    const source = { PATH: "/bin", MCP_TOOL_TIMEOUT: "300000" };
    const env = buildClaudeEnv({ target, extraEnv: { MCP_TIMEOUT: "1" } }, source);
    assert.equal(env.MCP_TIMEOUT, "120000");
    assert.equal(env.MCP_TOOL_TIMEOUT, "300000");
    assert.equal(source.MCP_TIMEOUT, undefined, "never mutate shared operator environment");
    assert.equal(buildClaudeEnv({ target }, { ...source, MCP_TIMEOUT: "45000" }).MCP_TIMEOUT, "45000");
  }
});

test("Claude children pin the CLI's Stop-hook block cap the gateway's Stop hook assumes", async () => {
  const { CLI_DEFAULT_BLOCK_CAP, blockLimit } = await import("../src/gateway/hooks/stop-subagents.mjs");
  for (const target of [null, createFakeRuntime().target()]) {
    const source = { PATH: "/bin" };
    // A channel secret cannot move it (CLAUDE_* is reserved); the hook inherits the CLI's env.
    const env = buildClaudeEnv({ target, extraEnv: { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "1" } }, source);
    assert.equal(env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, String(CLI_DEFAULT_BLOCK_CAP));
    assert.equal(blockLimit(env), CLI_DEFAULT_BLOCK_CAP);
    assert.equal(source.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, undefined, "never mutate shared operator environment");
    // An operator's own daemon-level value is preserved, and the hook follows it.
    const raised = buildClaudeEnv({ target }, { ...source, CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "20" });
    assert.equal(raised.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, "20");
    assert.equal(blockLimit(raised), 20);
  }
});

test("one-shot args carry the stream-json contract and the trimmed prompt", () => {
  const args = argsFor({ prompt: "  check schedules  " });
  assert.deepEqual(args.slice(0, 2), ["-p", "check schedules"]);
  assert.ok(args.includes("--output-format"));
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.ok(args.includes("--verbose"));
  assert.ok(args.includes("--include-partial-messages"));
});

test("new session uses --session-id; resume uses -r — never both", () => {
  const fresh = argsFor({ isNewSession: true });
  assert.equal(fresh[fresh.indexOf("--session-id") + 1], "11111111-2222-3333-4444-555555555555");
  assert.ok(!fresh.includes("-r"));

  const resumed = argsFor({ isNewSession: false });
  assert.equal(resumed[resumed.indexOf("-r") + 1], "11111111-2222-3333-4444-555555555555");
  assert.ok(!resumed.includes("--session-id"));
});

test("a clean run switches the CLI's skills off in both builders, and no other run does", () => {
  const persistent = (overrides = {}) => buildPersistentArgs({ sessionId: "11111111-2222-3333-4444-555555555555", isNewSession: true, ...overrides });
  for (const build of [argsFor, persistent]) {
    assert.equal(build().includes("--disable-slash-commands"), false);
    assert.equal(build({ clean: false, pluginDirs: ["/artifacts/plugin"] }).includes("--disable-slash-commands"), false);
    const clean = build({ clean: true, pluginDirs: ["/artifacts/plugin"] });
    assert.equal(clean.filter((arg) => arg === "--disable-slash-commands").length, 1);
    // The plugin folder still rides along: it also carries the conversation's custom agents.
    assert.equal(clean[clean.indexOf("--plugin-dir") + 1], "/artifacts/plugin");
  }
});

test("a Claude Code license passes a clean turn's flag to the runner", async () => {
  // The live case TYPED-CMD-XPLAT-05 failed on 2026-12-28 because this path left the flag out.
  const source = await (await import("node:fs/promises")).readFile(new URL("../src/engines/license-adapters.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("const claudeRunArgs = "), source.indexOf("providerEnv: access.providerEnv"));
  assert.match(body, /clean: r\.clean === true/);
});

test("--dangerously-skip-permissions is appended ONLY when explicitly requested", () => {
  assert.ok(!argsFor().includes("--dangerously-skip-permissions"), "default must be confined");
  assert.ok(!argsFor({ dangerouslySkip: false }).includes("--dangerously-skip-permissions"));
  assert.ok(argsFor({ dangerouslySkip: true }).includes("--dangerously-skip-permissions"));
});

test("MCP config is a file path with --strict-mcp-config, and strict never appears without it", () => {
  const withMcp = argsFor({ mcpConfig: "/tmp/mcp-run.json", strictMcp: true });
  assert.equal(withMcp[withMcp.indexOf("--mcp-config") + 1], "/tmp/mcp-run.json");
  assert.ok(withMcp.includes("--strict-mcp-config"));

  const noMcp = argsFor({ mcpConfig: null, strictMcp: true });
  assert.ok(!noMcp.includes("--mcp-config"));
  assert.ok(!noMcp.includes("--strict-mcp-config"), "strict without a config would be meaningless");

  const laxMcp = argsFor({ mcpConfig: "/tmp/mcp-run.json", strictMcp: false });
  assert.ok(!laxMcp.includes("--strict-mcp-config"));
});

test("settings/model/effort/permission-prompt flags appear only when provided", () => {
  const bare = argsFor();
  for (const flag of ["--settings", "--model", "--effort", "--permission-prompt-tool"]) {
    assert.ok(!bare.includes(flag), `${flag} must be absent by default`);
  }

  const full = argsFor({
    settingsFile: "/tmp/chan/.claude/settings.json",
    model: "claude-sonnet-5",
    effort: "high",
    permissionPromptTool: "mcp__gateway__permission_prompt",
  });
  assert.equal(full[full.indexOf("--settings") + 1], "/tmp/chan/.claude/settings.json");
  assert.equal(full[full.indexOf("--model") + 1], "claude-sonnet-5");
  assert.equal(full[full.indexOf("--effort") + 1], "high");
  assert.equal(full[full.indexOf("--permission-prompt-tool") + 1], "mcp__gateway__permission_prompt");
});

// QA ADM-008-B (0.7.3): `claude -r <id>` with no --model keeps the model the session last ran on,
// so a cleared gateway default, conversation default or thread pin went on applying to every
// thread that had run on it. A resume or fork with no model asks for the CLI's own default.
const modelOf = (args) => (args.includes("--model") ? args[args.indexOf("--model") + 1] : null);
const modelFlags = (args) => args.filter((arg) => arg === "--model").length;

test("a resumed or forked Claude session with no model runs the CLI default, in both builders", () => {
  assert.equal(modelOf(argsFor({ isNewSession: false })), "default", "cold resume");
  assert.equal(modelOf(argsFor({ isNewSession: false, model: "" })), "default", "an empty model is no model");
  assert.equal(modelOf(argsFor({ isNewSession: true, forkSourceSessionId: "src-session" })), "default", "a fork inherits the source session's model the same way");
  assert.equal(modelOf(argsFor({ isNewSession: true, forkSourceSessionId: "src-session", sideQuestion: true })), "default", "a side question forks too");
  assert.equal(modelOf(buildPersistentArgs({ sessionId: "abc", isNewSession: false })), "default", "warm resume");
  for (const args of [argsFor({ isNewSession: false }), buildPersistentArgs({ sessionId: "abc", isNewSession: false })]) {
    assert.equal(modelFlags(args), 1);
    assert.ok(args.indexOf("--model") > args.indexOf("-r"), "after the session flag, like a resolved model");
  }
});

test("a new Claude session with no model passes no --model; a resolved model is passed unchanged", () => {
  assert.equal(modelOf(argsFor({ isNewSession: true })), null);
  assert.equal(modelOf(buildPersistentArgs({ sessionId: "s", isNewSession: true })), null);
  assert.equal(modelOf(argsFor({ isNewSession: true, sideQuestion: true })), null, "a side question from a text checkpoint is a new session");
  for (const model of ["claude-opus-5-5", "sonnet", "opus[1m]"]) {
    for (const args of [
      argsFor({ isNewSession: true, model }),
      argsFor({ isNewSession: false, model }),
      argsFor({ isNewSession: true, forkSourceSessionId: "src-session", model }),
      buildPersistentArgs({ sessionId: "s", isNewSession: true, model }),
      buildPersistentArgs({ sessionId: "s", isNewSession: false, model }),
    ]) {
      assert.equal(modelOf(args), model);
      assert.equal(modelFlags(args), 1);
    }
  }
});

test("a provider route keeps its resume without a model as it was", () => {
  assert.equal(modelOf(argsFor({ isNewSession: false, resumeTakesCliDefault: false })), null);
  assert.equal(modelOf(argsFor({ isNewSession: true, forkSourceSessionId: "src", resumeTakesCliDefault: false })), null);
  assert.equal(modelOf(buildPersistentArgs({ sessionId: "s", isNewSession: false, resumeTakesCliDefault: false })), null);
  assert.equal(modelOf(argsFor({ isNewSession: false, resumeTakesCliDefault: false, model: "team-large" })), "team-large");
});

test("persistent args feed the prompt over stdin — never on argv — with the same gating", () => {
  const args = buildPersistentArgs({
    sessionId: "11111111-2222-3333-4444-555555555555",
    isNewSession: true,
    mcpConfig: "/tmp/mcp-run.json",
    strictMcp: true,
    dangerouslySkip: false,
    settingsFile: "/tmp/chan/.claude/settings.json",
  });
  assert.ok(!args.includes("check schedules"), "no prompt text may ride on the persistent argv");
  assert.equal(args[args.indexOf("--input-format") + 1], "stream-json");
  assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
  assert.ok(args.includes("--include-partial-messages"));
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  assert.ok(buildPersistentArgs({ sessionId: "s", isNewSession: true, dangerouslySkip: true }).includes("--dangerously-skip-permissions"));
});

test("both builders gate the session flags identically", () => {
  const persistentResume = buildPersistentArgs({ sessionId: "abc", isNewSession: false });
  assert.equal(persistentResume[persistentResume.indexOf("-r") + 1], "abc");
  assert.ok(!persistentResume.includes("--session-id"));
});

test("fresh and resumed Claude launches load isolated user grants as real plugins", () => {
  const pluginDir = "/gateway/run-tmp/grants-a/gateway-run-plugin";
  const fresh = argsFor({ pluginDirs: [pluginDir] });
  const resumed = buildPersistentArgs({
    sessionId: "abc",
    isNewSession: false,
    pluginDirs: [pluginDir],
  });

  assert.equal(fresh[fresh.indexOf("--plugin-dir") + 1], pluginDir);
  assert.equal(resumed[resumed.indexOf("--plugin-dir") + 1], pluginDir);
  assert.equal(canUseClaudeWarmPool({ preferCold: false, claudePluginDirs: [pluginDir], claudePluginEphemeral: true }), false);
  assert.equal(canUseClaudeWarmPool({ preferCold: false, claudePluginDirs: ["/gateway/stable/shared-plugin"], claudePluginEphemeral: false }), true);
  assert.equal(canUseClaudeWarmPool({ preferCold: false, claudePluginDirs: [] }), true);
});

test("Claude launches exclude host-user settings, plugins, and skills", () => {
  for (const args of [
    buildClaudeArgs({ prompt: "hello", sessionId: "s", isNewSession: true }),
    buildPersistentArgs({ sessionId: "s", isNewSession: true }),
  ]) {
    const index = args.indexOf("--setting-sources");
    assert.ok(index >= 0);
    assert.equal(args[index + 1], "");
  }
});

test("Claude receives gateway instructions explicitly and an isolated HOME/config root", () => {
  const instructionFile = "/workspace/CLAUDE.md";
  for (const args of [
    buildClaudeArgs({ prompt: "hello", sessionId: "s", isNewSession: true, instructionFile }),
    buildPersistentArgs({ sessionId: "s", isNewSession: true, instructionFile }),
  ]) {
    assert.equal(args[args.indexOf("--append-system-prompt-file") + 1], instructionFile);
  }

  const env = buildClaudeEnv(
    { home: "/gateway/run/claude-home", configDir: "/gateway/run/claude-home/.claude" },
    { HOME: "/host-home", CLAUDE_CONFIG_DIR: "/host-config", PATH: "/bin" },
  );
  assert.equal(env.HOME, "/gateway/run/claude-home");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/gateway/run/claude-home/.claude");
  assert.equal(env.PATH, "/bin");
});

test("stable isolated state remains warm while private overlays force cold", () => {
  assert.equal(canUseClaudeWarmPool({ preferCold: false, claudeHome: "/gateway/stable/claude-home", claudePluginDirs: [] }), true);
  assert.equal(canUseClaudeWarmPool({ preferCold: false, claudePluginEphemeral: true }), false);
});

test("--disallowedTools rides along only when a denial list is given (the memory reviewer's guard)", () => {
  assert.ok(!argsFor().includes("--disallowedTools"));
  const args = argsFor({ disallowedTools: ["Bash", "Write", "Agent"] });
  const i = args.indexOf("--disallowedTools");
  assert.ok(i > 0);
  assert.equal(args[i + 1], "Bash,Write,Agent");
  const warm = buildPersistentArgs({ sessionId: "s", isNewSession: true, disallowedTools: ["Bash"] });
  assert.equal(warm[warm.indexOf("--disallowedTools") + 1], "Bash");
  assert.ok(!buildPersistentArgs({ sessionId: "s", isNewSession: true }).includes("--disallowedTools"));
});

// Claude Code 2.1.x folds file search into Bash (embedded find/grep) and drops the dedicated Glob
// and Grep tools from a session unless the LAUNCH names one of them in --allowedTools (a settings
// file's permissions.allow does not count). A Read-mode channel has no Bash, so without the opt-in
// a turn had only Read and could not list its own work folder (QA MD-01, 0.7.3).
test("every Claude launch opts in to the dedicated Glob and Grep tools the lockdown allows", () => {
  for (const args of [
    argsFor(),
    argsFor({ isNewSession: false }),
    argsFor({ dangerouslySkip: true }),
    buildPersistentArgs({ sessionId: "s", isNewSession: true }),
    buildPersistentArgs({ sessionId: "s", isNewSession: false, dangerouslySkip: true }),
  ]) {
    const index = args.indexOf("--allowedTools");
    assert.ok(index >= 0, "--allowedTools must be passed");
    assert.equal(args[index + 1], "Glob,Grep");
    assert.equal(args.filter((arg) => arg === "--allowedTools").length, 1);
  }
});

test("the search-tool opt-in grants only the read-only search tools, never a writer or the shell", async () => {
  const { CLAUDE_SEARCH_TOOLS } = await import("../src/engines/claude.js");
  assert.deepEqual([...CLAUDE_SEARCH_TOOLS], ["Glob", "Grep"]);
  for (const args of [argsFor(), buildPersistentArgs({ sessionId: "s", isNewSession: true })]) {
    const granted = args[args.indexOf("--allowedTools") + 1].split(",");
    for (const tool of ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "Read"]) assert.ok(!granted.includes(tool), `${tool} must not ride --allowedTools`);
  }
});

test("a tool the launch disallows is never opted back in", () => {
  const args = argsFor({ disallowedTools: ["Grep", "Bash"] });
  assert.equal(args[args.indexOf("--allowedTools") + 1], "Glob");
  const none = buildPersistentArgs({ sessionId: "s", isNewSession: true, disallowedTools: ["Glob", "Grep"] });
  assert.ok(!none.includes("--allowedTools"));
});
