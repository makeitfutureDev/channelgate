// The decision behind every Antigravity tool call (src/gateway/agy-tool-policy.ts): the table, the
// files a run never changes (a link included), the network switch the admin bypass cannot lift,
// the tools that are always refused, Claude's names for what is remembered, Clean, and the guard
// that keeps a request the engine's own stream did not report from leaving a remembered grant.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const policy = await import("../src/gateway/agy-tool-policy.ts");
const { toolPosture } = await import("../src/gateway/tool-posture.ts");

type Row = Record<string, any>;
const cwd = tempDir("cg-agy-policy-cwd-");
const artifactDir = tempDir("cg-agy-policy-art-");
const runHome = path.join(artifactDir, "agy", "home-abc");
mkdirSync(path.join(runHome, ".channelgate-run"), { recursive: true });
const hookCapFile = path.join(runHome, ".channelgate-run", "hook-capability");
writeFileSync(hookCapFile, "cap");
const paths = { cwd, runHome, hookCapFile };

const READ = toolPosture({});
const WORKER = toolPosture({ allowBash: true });
const AUTO = toolPosture({ autoMode: true });
const BYPASS = toolPosture({ adminMode: true, allowBypass: true });
const GUARD = toolPosture({ adminMode: true, homeGuard: true });
const LEAN = toolPosture({ clean: true });
const MEMORY = toolPosture({ memoryEnabled: true });

const decide = (posture: Row, tool: string, args: Row = {}, extra: Row = {}) =>
  policy.agyToolDecision({ posture: posture as any, network: true, tool, args, allowRefs: [], paths, ...extra });

test("the nightly canary can read the policy's tool catalog", async () => {
  const { TOOL_POLICY, diffTools } = await import("../scripts/agy-cli-canary.ts");
  const catalog = policy[TOOL_POLICY.name];
  assert.ok(Array.isArray(catalog));
  assert.ok(Object.isFrozen(catalog));
  assert.deepEqual(diffTools(["run_command", "call_mcp_tool", "read_file"], catalog).unknown, []);
  assert.deepEqual(diffTools(["future_unknown_tool"], catalog).unknown, ["future_unknown_tool"]);
});

test("the table: the shell and writes follow the posture", () => {
  assert.equal(decide(READ, "run_command", { CommandLine: "ls" }).decision, "ask");
  assert.equal(decide(READ, "write_file", { Path: "a.txt" }).decision, "ask");
  assert.equal(decide(READ, "edit_file", { Path: "a.txt" }).decision, "ask");
  assert.equal(decide(READ, "run_workflow", { Script: "x" }).decision, "ask");
  for (const posture of [WORKER, AUTO, BYPASS]) {
    assert.equal(decide(posture, "run_command", { CommandLine: "ls" }).decision, "auto_approve");
    assert.equal(decide(posture, "write_file", { Path: "a.txt" }).decision, "auto_approve");
  }
  for (const tool of ["run_command", "write_file", "edit_file", "run_workflow"]) {
    const guarded = decide(GUARD, tool, { CommandLine: "ls", Path: "a.txt", Script: "x" });
    assert.equal(guarded.decision, "deny", `${tool} under the home guard`);
    assert.equal(guarded.reason, policy.HOME_GUARD_REASON);
  }
  assert.equal(decide(GUARD, "read_file", { Path: "a.txt" }).decision, "auto_approve", "the home guard still reads");
});

test("the table: MEMORY.md is written without a card only while memory is on and the shell is not granted", () => {
  assert.equal(decide(MEMORY, "write_file", { Path: "MEMORY.md" }).decision, "auto_approve");
  assert.equal(decide(MEMORY, "edit_file", { Path: path.join(cwd, "MEMORY.md") }).decision, "auto_approve");
  assert.equal(decide(MEMORY, "write_file", { Path: "sub/MEMORY.md" }).decision, "ask", "only the channel's own file");
  assert.equal(decide(READ, "write_file", { Path: "MEMORY.md" }).decision, "ask", "memory off");
  // A MEMORY.md that is a link elsewhere is not the channel's memory file.
  const elsewhere = tempDir("cg-agy-policy-elsewhere-");
  const linkedCwd = tempDir("cg-agy-policy-linked-");
  symlinkSync(path.join(elsewhere, "target.md"), path.join(linkedCwd, "MEMORY.md"));
  assert.equal(policy.agyToolDecision({ posture: MEMORY as any, network: true, tool: "write_file", args: { Path: "MEMORY.md" }, paths: { cwd: linkedCwd, runHome } }).decision, "ask");
});

test("the table: reads, bookkeeping and the subagent family run without a card; the prompt hand-over file is read", () => {
  for (const tool of ["read_file", "list_resources", "read_resource", "update_steps", "manage_task", "finish", "invoke_subagent", "swarm", "define_subagent", "manage_subagents", "send_message"]) {
    assert.equal(decide(READ, tool, { Path: "x" }).decision, "auto_approve", tool);
  }
  assert.equal(decide(READ, "read_file", { Path: path.join(artifactDir, "tmp", "agy-123", "message.md") }).decision, "auto_approve");
});

test("managed paths are refused in every posture, the admin bypass included, and a link never hides one", () => {
  const targets = [
    path.join(runHome, ".gemini", "config", "hooks.json"),
    path.join(cwd, ".gemini", "settings.json"),
    path.join(cwd, ".agents", "hooks.json"),
    path.join(cwd, "_agent", "mcp_config.json"),
    path.join(cwd, ".claude", "settings.json"),
    hookCapFile,
  ];
  for (const posture of [READ, WORKER, BYPASS, GUARD]) {
    for (const target of targets) {
      const answer = decide(posture, "write_file", { Path: target, Content: "{}" });
      assert.equal(answer.decision, "deny", `${target}`);
      assert.equal(answer.reason, policy.MANAGED_PATH_REASON);
    }
  }
  assert.equal(decide(BYPASS, "write_file", { Path: path.join(cwd, ".agents", "skills", "s", "SKILL.md") }).decision, "auto_approve", "a skill file is not a config file");
  // A link in the work folder pointing into the run's home: the real path decides.
  symlinkSync(runHome, path.join(cwd, "innocent"));
  assert.equal(decide(BYPASS, "write_file", { Path: "innocent/.channelgate-run/mcp-secrets.json" }).decision, "deny");
  assert.equal(decide(BYPASS, "edit_file", { Path: "innocent/new-file" }).decision, "deny", "a file that does not exist yet, under a linked folder");
  // A dangling link: writing through it would create its target inside the home.
  symlinkSync(path.join(runHome, ".gemini", "config", "new-hooks.json"), path.join(cwd, "dangling.json"));
  assert.equal(decide(BYPASS, "write_file", { Path: "dangling.json" }).decision, "deny");
  // The same names in a command or a workflow script.
  assert.equal(decide(BYPASS, "run_command", { CommandLine: `cat ${hookCapFile}` }).decision, "deny");
  assert.equal(decide(BYPASS, "run_command", { CommandLine: "echo {} > .agents/hooks.json" }).decision, "deny");
  assert.equal(decide(BYPASS, "run_command", { CommandLine: "rm -rf ~/.gemini" }).decision, "deny");
  assert.equal(decide(BYPASS, "run_workflow", { ScriptPath: "/x.py", Cwd: runHome }).decision, "deny");
  assert.equal(decide(BYPASS, "run_command", { CommandLine: "npm test" }).decision, "auto_approve");
  // The hook's own capability is not the run's to read.
  assert.equal(decide(BYPASS, "read_file", { Path: hookCapFile }).decision, "deny");
});

test("always refused: Antigravity's own schedule and question prompt, an unknown tool, an MCP call without a server or a tool", () => {
  for (const posture of [READ, BYPASS]) {
    assert.match(decide(posture, "schedule", { Prompt: "x" }).reason, /gateway's schedule tools/);
    assert.equal(decide(posture, "schedule", { Prompt: "x" }).decision, "deny");
    assert.equal(decide(posture, "ask_question", { questions: [] }).decision, "deny");
    assert.equal(decide(posture, "teleport", {}).decision, "deny");
    assert.match(decide(posture, "teleport", {}).reason, /does not recognize/);
    assert.equal(decide(posture, "call_mcp_tool", { ToolName: "t" }).decision, "deny", "no server");
    assert.equal(decide(posture, "call_mcp_tool", { ServerName: "s" }).decision, "deny", "no tool");
  }
});

test("network off refuses web search and URL tools, under the admin bypass too; on, they ask", () => {
  for (const tool of ["search_web", "read_url", "execute_url"]) {
    const off = policy.agyToolDecision({ posture: BYPASS as any, network: false, tool, args: { query: "q", Url: "https://x" }, paths });
    assert.equal(off.decision, "deny", tool);
    assert.equal(off.reason, policy.NETWORK_OFF_REASON);
  }
  assert.equal(decide(READ, "search_web", { query: "weather" }).decision, "ask");
  assert.equal(decide(BYPASS, "search_web", { query: "weather" }).decision, "auto_approve");
});

test("MCP calls: a server or tool the lockdown admits runs, any other asks; names never match by prefix", () => {
  const allowRefs = ["mcp__composio-user", "mcp__gateway__search_channel_memory"];
  const call = (ServerName: string, ToolName: string) => decide(READ, "call_mcp_tool", { ServerName, ToolName, Arguments: {} }, { allowRefs }).decision;
  assert.equal(call("composio-user", "GMAIL_SEND"), "auto_approve");
  assert.equal(call("gateway", "search_channel_memory"), "auto_approve");
  assert.equal(call("gateway", "change_setting"), "ask");
  assert.equal(call("composio", "x"), "ask");
  assert.equal(call("gateway", "search_channel_memory__x"), "ask");
  assert.equal(call("composio-user-2", "x"), "ask");
});

test("remember keys are Claude's tool names, and the card's preview masks secret-looking values", () => {
  assert.deepEqual(decide(READ, "run_command", { CommandLine: "make" }), { decision: "ask", reason: decide(READ, "run_command", { CommandLine: "make" }).reason, rememberKey: "Bash", cardInput: { command: "make" } });
  assert.equal(decide(READ, "run_workflow", { ScriptPath: "/s.py" }).rememberKey, "Bash");
  assert.deepEqual(decide(READ, "write_file", { Path: "a.txt", Content: "big" }).cardInput, { file_path: "a.txt" });
  assert.equal(decide(READ, "edit_file", { Path: "a.txt" }).rememberKey, "Edit");
  assert.equal(decide(READ, "search_web", { query: "q" }).rememberKey, "WebSearch");
  assert.equal(decide(READ, "read_url", { Url: "https://x" }).rememberKey, "WebFetch");
  const mcp = decide(READ, "call_mcp_tool", { ServerName: "make", ToolName: "run", Arguments: { apiKey: "k-123", nested: { password: "p" }, plain: "v" } });
  assert.equal(mcp.rememberKey, "mcp__make__run");
  assert.deepEqual(mcp.cardInput, { apiKey: "(redacted)", nested: { password: "(redacted)" }, plain: "v" });
});

test("the card's preview masks exactly as Claude's permission_prompt does: a pair whose name names a secret, an environment secret's value", () => {
  const card = (server: string, tool: string, input: Row) => decide(READ, "call_mcp_tool", { ServerName: server, ToolName: tool, Arguments: input }).cardInput;
  assert.deepEqual(card("billing", "store", { name: "STRIPE_SECRET_KEY", value: "sk_live_0123" }), { name: "STRIPE_SECRET_KEY", value: "(redacted)" });
  assert.deepEqual(card("gateway", "change_setting", { key: "personal.composioToken", value: "ck_live_1" }), { key: "personal.composioToken", value: "(redacted)" });
  assert.deepEqual(card("gateway", "add_credential", { type: "secret", name: "DB_URL", value: "postgres://u:p@h/d" }), { type: "secret", name: "DB_URL", value: "(redacted)" });
  assert.deepEqual(card("gateway", "add_credential", { type: "public_link", name: "DB_URL", value: "plain" }), { type: "public_link", name: "DB_URL", value: "plain" }, "the type decides, as for Claude");
  assert.deepEqual(card("notes", "save", { name: "title", value: "kept" }), { name: "title", value: "kept" });
});

test("reads: only the gateway's private run folder is refused; personal skills and a workspace's own .gemini or .claude files are read", () => {
  const skill = path.join(runHome, ".gemini", "config", "skills", "my-skill", "SKILL.md");
  mkdirSync(path.dirname(skill), { recursive: true });
  writeFileSync(skill, "# skill");
  const overflow = path.join(runHome, ".channelgate-run", policy.RULES_OVERFLOW_NAME);
  writeFileSync(overflow, "rules");
  for (const posture of [READ, WORKER, BYPASS, GUARD, LEAN]) {
    for (const target of [skill, path.join(cwd, ".gemini", "styleguide.md"), path.join(cwd, ".claude", "settings.json"), path.join(cwd, ".agents", "hooks.json"), "src/a.ts", overflow]) {
      assert.equal(decide(posture, "read_file", { Path: target }).decision, "auto_approve", target);
    }
    for (const target of [hookCapFile, path.join(runHome, ".channelgate-run", "mcp-secrets.json"), path.join(runHome, ".channelgate-run")]) {
      const answer = decide(posture, "read_file", { Path: target });
      assert.deepEqual([answer.decision, answer.reason], ["deny", policy.PRIVATE_RUN_FILE_REASON], target);
    }
  }
  // A link never reaches the folder: not to the capability, not through the overflow file's name.
  const via = tempDir("cg-agy-policy-via-");
  symlinkSync(hookCapFile, path.join(via, "notes.md"));
  assert.equal(decide(BYPASS, "read_file", { Path: path.join(via, "notes.md") }).decision, "deny");
  const plantedHome = tempDir("cg-agy-policy-planted-");
  mkdirSync(path.join(plantedHome, ".channelgate-run"));
  symlinkSync(path.join(plantedHome, ".channelgate-run", "hook-capability"), path.join(plantedHome, ".channelgate-run", policy.RULES_OVERFLOW_NAME));
  writeFileSync(path.join(plantedHome, ".channelgate-run", "hook-capability"), "cap");
  const planted = { cwd, runHome: plantedHome, hookCapFile: path.join(plantedHome, ".channelgate-run", "hook-capability") };
  assert.equal(decide(BYPASS, "read_file", { Path: path.join(plantedHome, ".channelgate-run", policy.RULES_OVERFLOW_NAME) }, { paths: planted }).decision, "deny");
});

test("the overflow file the policy lets a run read is the one the run home writes", async () => {
  const { AGY_RULES_OVERFLOW_FILE, AGY_HOOK_CAPABILITY_FILE } = await import("../src/gateway/agy-run-home.ts");
  assert.equal(path.basename(AGY_RULES_OVERFLOW_FILE), policy.RULES_OVERFLOW_NAME);
  assert.equal(path.dirname(AGY_RULES_OVERFLOW_FILE), path.dirname(AGY_HOOK_CAPABILITY_FILE));
});

test("Clean has no approval path: whatever would ask is refused", () => {
  for (const [tool, args] of [["run_command", { CommandLine: "ls" }], ["write_file", { Path: "a" }], ["search_web", { query: "q" }], ["call_mcp_tool", { ServerName: "s", ToolName: "t" }]] as const) {
    const answer = decide(LEAN, tool, args);
    assert.equal(answer.decision, "deny", tool);
    assert.equal(answer.reason, policy.LEAN_REASON);
  }
  assert.equal(decide(LEAN, "read_file", { Path: "a" }).decision, "auto_approve");
});

// ── The daemon side: the registry and the remember guard ──────────────────────────────────────

function harness(answer: Row = { allow: true, reason: "approved once" }) {
  const asks: Row[] = [];
  const unvouched: Row[] = [];
  const deps = {
    loadMeta: async () => ({ allowNetwork: true }),
    ask: async (request: Row) => { asks.push(request); return answer; },
    onUnvouched: (detail: Row) => unvouched.push(detail),
    stepWaitMs: 50,
  };
  return { asks, unvouched, deps };
}
const RUN = { channelId: "C1", slug: "s1", posture: READ as any, allowRefs: [], paths };
const ask = (call: Row) => ({ capabilityId: "cap-1", channelId: "C1", slug: "s1", call: { tool: "run_command", args: { CommandLine: "make", toolSummary: "build" }, conversationId: "conv", stepIdx: 3, ...call } });

test("read-only chat work denies memory saves, writes, shell and MCP even in an admin channel", async () => {
  const release = policy.registerAgyHookRun("cap-1", { ...RUN, posture: BYPASS as any, role: "read-only" });
  try {
    const h = harness();
    for (const [tool, args] of [
      ["run_command", { CommandLine: "make" }], ["write_file", { Path: "MEMORY.md" }],
      ["call_mcp_tool", { ServerName: "gateway", ToolName: "update_channel_memory" }],
      ["read_file", { Path: hookCapFile }], ["search_web", { query: "q" }],
    ] as const) {
      assert.equal((await policy.decideAgyToolPermission(ask({ tool, args }), h.deps)).decision, "deny", tool);
    }
    const read = ask({ tool: "read_file", args: { Path: "AGENTS.md" } });
    assert.equal((await policy.decideAgyToolPermission(read, h.deps)).decision, "auto_approve");
    assert.deepEqual(h.asks, []);
  } finally { release(); }
});

test("a request the stream reported is asked with every scope; the same step a second time is decided once", async () => {
  const release = policy.registerAgyHookRun("cap-1", RUN);
  try {
    const h = harness();
    policy.noteAgyToolStep("cap-1", { conversationId: "conv", stepIndex: 3, name: "run_command", args: { CommandLine: "make" } });
    assert.deepEqual(await policy.decideAgyToolPermission(ask({}), h.deps), { decision: "auto_approve", reason: "approved once" });
    assert.deepEqual(h.asks[0], { toolName: "Bash", toolInput: { command: "make" }, modelRequested: false });
    await policy.decideAgyToolPermission(ask({}), h.deps);
    assert.equal(h.asks[1].modelRequested, true, "a replayed step vouches for nothing");
    // A late stream report of a spent step is ignored.
    policy.noteAgyToolStep("cap-1", { conversationId: "conv", stepIndex: 3, name: "run_command", args: { CommandLine: "make" } });
    await policy.decideAgyToolPermission(ask({}), h.deps);
    assert.equal(h.asks[2].modelRequested, true);
  } finally {
    release();
  }
});

test("the stream's step may arrive while the request waits; a different tool, different arguments, or no step at all is decided once", async () => {
  const release = policy.registerAgyHookRun("cap-1", RUN);
  try {
    const h = harness();
    const pending = policy.decideAgyToolPermission(ask({ stepIdx: 4 }), { ...h.deps, stepWaitMs: 1000 });
    setTimeout(() => policy.noteAgyToolStep("cap-1", { conversationId: "conv", stepIndex: 4, name: "run_command", args: { CommandLine: "make" } }), 10);
    await pending;
    assert.equal(h.asks[0].modelRequested, false);

    policy.noteAgyToolStep("cap-1", { conversationId: "conv", stepIndex: 5, name: "write_file", args: { Path: "a" } });
    await policy.decideAgyToolPermission(ask({ stepIdx: 5 }), h.deps);
    assert.equal(h.asks[1].modelRequested, true, "another tool's step");

    policy.noteAgyToolStep("cap-1", { conversationId: "conv", stepIndex: 6, name: "run_command", args: { CommandLine: "make -j8" } });
    await policy.decideAgyToolPermission(ask({ stepIdx: 6 }), h.deps);
    assert.equal(h.asks[2].modelRequested, true, "the stream showed other arguments");

    await policy.decideAgyToolPermission(ask({ stepIdx: 7 }), h.deps);
    assert.equal(h.asks[3].modelRequested, true, "no step (a subagent's call, or the run's own request)");
    await policy.decideAgyToolPermission(ask({ conversationId: "", stepIdx: undefined }), h.deps);
    assert.equal(h.asks[4].modelRequested, true, "no ids at all");
    assert.equal(h.unvouched.length, 4);
    assert.deepEqual(h.unvouched[2], { tool: "run_command", rememberKey: "Bash", conversationId: "conv", stepIdx: 7 });
  } finally {
    release();
  }
});

test("a denied or failed card is a deny; a run that is not registered, or another channel's, is refused without a card", async () => {
  const release = policy.registerAgyHookRun("cap-1", RUN);
  try {
    const denied = harness({ allow: false, reason: "Approval timed out" });
    assert.deepEqual(await policy.decideAgyToolPermission(ask({}), denied.deps), { decision: "deny", reason: "Approval timed out" });
    const failing = { ...harness().deps, ask: async () => { throw new Error("socket gone"); } };
    const failed = await policy.decideAgyToolPermission(ask({ stepIdx: 9 }), failing);
    assert.equal(failed.decision, "deny");
    assert.match(failed.reason, /socket gone/);
    const h = harness();
    assert.equal((await policy.decideAgyToolPermission({ ...ask({}), slug: "other" }, h.deps)).decision, "deny");
    assert.equal((await policy.decideAgyToolPermission({ ...ask({}), capabilityId: "nope" }, h.deps)).decision, "deny");
    assert.equal(h.asks.length, 0);
    // A decision that needs no person never waits for the stream nor asks.
    assert.deepEqual(await policy.decideAgyToolPermission(ask({ tool: "read_file", args: { Path: "x" } }), h.deps), { decision: "auto_approve", reason: "reading and task bookkeeping run without a card" });
    // The network switch is read live from the channel.
    const offline = { ...h.deps, loadMeta: async () => ({ allowNetwork: false }) };
    assert.equal((await policy.decideAgyToolPermission(ask({ tool: "search_web", args: { query: "q" } }), offline)).decision, "deny");
    assert.equal(h.asks.length, 0);
  } finally {
    release();
  }
  // A request still waiting when its run ends is decided once.
  policy.registerAgyHookRun("cap-2", RUN);
  const h = harness();
  const pending = policy.decideAgyToolPermission({ ...ask({ stepIdx: 11 }), capabilityId: "cap-2" }, { ...h.deps, stepWaitMs: 5000 });
  setTimeout(() => policy.clearAgyHookRuns(), 10);
  await pending;
  assert.equal(h.asks[0].modelRequested, true);
});
