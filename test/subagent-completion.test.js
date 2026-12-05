// Regression for the Slack incident where a parent turn posted "waiting on an agent" and ended,
// orphaning its background subagents (the engine process exits/idles out with the turn). The
// contract is now MECHANICAL, not instructional: a Stop hook in every generated channel settings
// file blocks a Claude turn from ending while background subagents are running, and durable
// delegation goes through the daemon's run_agent_in_background job (which re-invokes the thread).
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();

const [{ decide, blockLimit, CLI_DEFAULT_BLOCK_CAP }, { buildSettings, STOP_SUBAGENTS_HOOK }, { IMAGE_HELPERS }] = await Promise.all([
  import("../src/gateway/hooks/stop-subagents.mjs"),
  import("../src/gateway/folders.js"),
  import("../src/runtimes/container/image-paths.js"),
]);

const runningTask = { id: "t1", type: "subagent", status: "running", description: "research X" };

test("stop hook blocks while a background subagent is running", () => {
  const counterDir = tempDir("cg-hook-");
  const out = decide({ session_id: "s1", background_tasks: [runningTask] }, { counterDir });
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /background subagent/i);
  assert.match(out.reason, /research X/);
});

test("native background join resets the orchestrator's held redaction prefix", async () => {
  const { useFakeRuntime } = await import("./runtime-fake.js");
  await useFakeRuntime();
  process.env.PATH = `${fileURLToPath(new URL("./fixtures", import.meta.url))}${path.delimiter}${process.env.PATH || ""}`;
  process.env.SESSION_KEEPALIVE = "0";
  const { saveSettings } = await import("../src/config/settings.js");
  const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
  const { runMessage } = await import("../src/gateway/run.js");
  saveSettings({ engine: "claude", defaultClaudeModel: "sonnet", engineFallback: false, composioMode: "personal" });
  await setUser("U_JOIN", { name: "Join test", approved: true });
  const entry = await upsertChannelEntry("D_JOIN", { name: "join", type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: "D_JOIN", name: "join", type: "im", isDM: true, template: "custom",
    engine: "claude", allowNetwork: false,
    env: { HIDDEN_API_KEY: { provider: "local", value: ")join-secret-fixture", exposure: "hidden" } },
  });
  const chunks = [];
  const result = await runMessage({ channelId: "D_JOIN", authorId: "U_JOIN", text: "CLAUDE_STUB_BACKGROUND_JOIN",
    threadKey: "2000.01", origin: "slack_foreground", preferCold: true,
    onDelta: chunk => chunks.push(chunk),
    onEvent: event => { if (event.kind === "answer_reset") chunks.length = 0; },
  });
  assert.deepEqual(chunks, ["JOIN-OK"], "neither narration nor its held ')' survives the replacement");
  assert.equal(result.content, "JOIN-OK");
});

test("stop hook blocks while a background workflow is running", () => {
  // A Workflow is model-owned in-engine work exactly like a subagent — the harness just reports it
  // as type "workflow" — so letting the turn end orphans it the same way.
  const counterDir = tempDir("cg-hook-");
  const workflow = { id: "w1", type: "workflow", status: "in_progress", description: "migrate the docs" };
  const out = decide({ session_id: "w", background_tasks: [workflow] }, { counterDir });
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /migrate the docs/);
  // Mixed lists count both kinds.
  const both = decide({ session_id: "w2", background_tasks: [runningTask, workflow] }, { counterDir });
  assert.match(both.reason, /^2 background/);
});

test("stop hook allows when no subagent is running (and on completed/foreign task types)", () => {
  const counterDir = tempDir("cg-hook-");
  assert.equal(decide({ session_id: "s2", background_tasks: [] }, { counterDir }), null);
  assert.equal(decide({ session_id: "s2" }, { counterDir }), null);
  assert.equal(decide({ session_id: "s2", background_tasks: [{ ...runningTask, status: "completed" }] }, { counterDir }), null);
  assert.equal(decide({ session_id: "s2", background_tasks: [{ id: "w", type: "workflow", status: "completed" }] }, { counterDir }), null);
  // Background SHELL tasks must not block — a deliberately long-lived process (dev server) would
  // wedge the turn forever; durable shell work is the daemon run_in_background tool's job.
  assert.equal(decide({ session_id: "s2", background_tasks: [{ ...runningTask, type: "shell" }] }, { counterDir }), null);
});

// A transcript fixture: the hook reads only what was appended since its last block, looking for an
// assistant tool_use entry (the CLI resets its own consecutive count on a tool call too).
function transcript() {
  const file = path.join(tempDir("cg-hook-transcript-"), "session.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "user", message: { role: "user", content: "start" } })}\n`);
  return {
    file,
    text: (text) => appendFileSync(file, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`),
    toolCall: () => appendFileSync(file, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "TaskOutput", input: {} }] } })}\n`),
  };
}

// Attempts until the first release; returns the number of blocks before it and the release.
function blocksUntilRelease(input, opts, between = () => {}) {
  for (let blocks = 0; blocks < 100; blocks++) {
    between();
    const out = decide(input, opts);
    if (out?.decision !== "block") return { blocks, released: out };
  }
  throw new Error("never released");
}

test("stop hook block count is bounded and resets on a clean allow", () => {
  const counterDir = tempDir("cg-hook-");
  const input = { session_id: "s3", background_tasks: [runningTask] };
  // A hung subagent must not wedge the thread forever.
  assert.equal(blocksUntilRelease(input, { counterDir, env: {} }).blocks, 8);
  decide(input, { counterDir, env: {} });
  // A clean allow (no running tasks) clears the counter, so the next stall blocks again.
  decide({ session_id: "s3", background_tasks: [] }, { counterDir });
  assert.equal(blocksUntilRelease(input, { counterDir, env: {} }).blocks, 8);
});

test("the safety valve never releases silently — it names the abandoned tasks", () => {
  const counterDir = tempDir("cg-hook-");
  const input = { session_id: "s4", background_tasks: [runningTask, { id: "w1", type: "workflow", status: "running", description: "long workflow" }] };
  const { released } = blocksUntilRelease(input, { counterDir, env: {} });
  assert.equal(released?.decision, undefined); // the stop goes through…
  assert.match(released.systemMessage, /safety valve/i);
  assert.match(released.systemMessage, /2 background/); // …but says how much work it just dropped
  assert.match(released.systemMessage, /research X/);
  assert.match(released.systemMessage, /long workflow/);
  // The release clears the state: a warm session's NEXT turn blocks again instead of releasing at once.
  assert.equal(existsSync(path.join(counterDir, "cg-stop-subagents-s4")), false);
  assert.equal(decide(input, { counterDir, env: {} })?.decision, "block");
  // A clean allow stays silent — nothing was abandoned.
  assert.equal(decide({ session_id: "s4", background_tasks: [] }, { counterDir }), null);
});

test("the hook entry point honours the CLI's cap from its environment and releases on stdout and stderr", (t) => {
  const hook = fileURLToPath(new URL("../src/gateway/hooks/stop-subagents.mjs", import.meta.url));
  const session = `cli-${randomUUID()}`; // the CLI uses the real tmpdir, so keep the counter unique
  t.after(() => rmSync(path.join(os.tmpdir(), `cg-stop-subagents-${session}`), { force: true }));
  const input = JSON.stringify({ session_id: session, background_tasks: [runningTask] });
  const env = { ...process.env, CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "3" };
  const run = () => spawnSync(process.execPath, [hook], { input, encoding: "utf8", env });

  for (let i = 0; i < 3; i++) {
    const blocked = run();
    assert.equal(blocked.status, 0); // a hook that exits non-zero would wedge the turn
    assert.equal(JSON.parse(blocked.stdout).decision, "block");
    assert.equal(blocked.stderr, ""); // an ordinary block is not a user-facing warning
  }
  const released = run(); // the 4th block would be the CLI's override under a cap of 3
  assert.equal(released.status, 0);
  assert.equal(JSON.parse(released.stdout).decision, undefined); // the stop is allowed…
  assert.match(released.stdout, /safety valve/); // …loudly, on both channels
  assert.match(released.stderr, /safety valve: releasing this turn after 3 blocked stops/);
  assert.match(released.stderr, /1 background/);
});

test("the valve limit follows the Claude CLI's consecutive-block cap", () => {
  // Claude CLI 2.1.318: CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, default 8; a block beyond the cap is
  // overridden by the CLI; 0 or negative disables the CLI cap. The hook's own bound stays 30.
  assert.equal(blockLimit({}), 8);
  assert.equal(blockLimit({ CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "8" }), 8);
  assert.equal(blockLimit({ CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "3" }), 3);
  assert.equal(blockLimit({ CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "100" }), 30);
  for (const off of ["0", "-4"]) assert.equal(blockLimit({ CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: off }), 30, off);
  for (const bad of ["", "nope", "3x"]) assert.equal(blockLimit({ CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: bad }), 8, bad);
  assert.equal(CLI_DEFAULT_BLOCK_CAP, 8);
});

test("a parent that only retries the stop is released before the CLI's override (default cap)", () => {
  // The live failure: 9 blocks in a row, then the CLI's "overriding and ending turn" — the hook's
  // 30-block valve and its notice never ran and the thread got a generic answerless notice. Now the
  // hook blocks 8 times and releases the 9th attempt itself, with its notice.
  const counterDir = tempDir("cg-hook-");
  const t = transcript();
  const input = { session_id: "s5", transcript_path: t.file, background_tasks: [runningTask] };
  const { blocks, released } = blocksUntilRelease(input, { counterDir, env: {} }, () => t.text("Done."));
  assert.equal(blocks, 8);
  assert.match(released.systemMessage, /after 8 blocked stops \(8 in a row without a tool call\)/);
});

test("a parent that polls with a tool call between stops keeps the full 30-block budget", () => {
  const counterDir = tempDir("cg-hook-");
  const t = transcript();
  const input = { session_id: "s6", transcript_path: t.file, background_tasks: [runningTask] };
  const { blocks, released } = blocksUntilRelease(input, { counterDir, env: {} }, () => t.toolCall());
  assert.equal(blocks, 30);
  assert.match(released.systemMessage, /after 30 blocked stops while/);

  // Mixed: 7 bare retries, one poll, then the consecutive count restarts and allows 8 more.
  const mixed = { ...input, session_id: "s7" };
  for (let i = 0; i < 7; i++) assert.equal(decide(mixed, { counterDir, env: {} }).decision, "block");
  t.toolCall();
  assert.equal(blocksUntilRelease(mixed, { counterDir, env: {} }).blocks, 8);

  // With the CLI cap disabled only the total applies.
  assert.equal(blocksUntilRelease({ ...input, session_id: "s8" }, { counterDir, env: { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "0" } }).blocks, 30);
});

test("tool-call detection reads only what was appended since the last block, bounded", () => {
  const counterDir = tempDir("cg-hook-");
  const t = transcript();
  t.toolCall(); // before the first block: not a reset
  const input = { session_id: "s9", transcript_path: t.file, background_tasks: [runningTask] };
  for (let i = 0; i < 7; i++) {
    t.text('a "tool_use" mentioned in prose is not a tool call');
    assert.equal(decide(input, { counterDir, env: {} }).decision, "block");
  }
  assert.equal(decide(input, { counterDir, env: {} }).decision, "block"); // the 8th
  // A tool call beyond the 1 MiB scan bound is not seen: the hook stays on the early, visible side.
  t.text("x".repeat(1100 * 1024));
  t.toolCall();
  assert.match(decide(input, { counterDir, env: {} })?.systemMessage || "", /safety valve/);
  // An unreadable transcript is treated the same way.
  const missing = { session_id: "s10", transcript_path: path.join(counterDir, "nope.jsonl"), background_tasks: [runningTask] };
  assert.equal(blocksUntilRelease(missing, { counterDir, env: {} }).blocks, 8);
  // A bare count left by the previous hook version still bounds the turn.
  writeFileSync(path.join(counterDir, "cg-stop-subagents-s11"), "8");
  assert.match(decide({ ...input, session_id: "s11" }, { counterDir, env: {} })?.systemMessage || "", /safety valve/);
});

test("stop hook is malformed-input safe", () => {
  const counterDir = tempDir("cg-hook-");
  assert.equal(decide(null, { counterDir }), null);
  assert.equal(decide({ background_tasks: "not-an-array" }, { counterDir }), null);
  assert.equal(decide({ session_id: "../../etc", background_tasks: [] }, { counterDir }), null);
});

test("every generated channel settings variant installs the Stop hook", async () => {
  // The hook runs INSIDE the channel container, so the command names the copy baked into the
  // image (src/runtimes/container/image-paths.js) — never this checkout's script, which is a
  // path the engine cannot open from the other side of the boundary.
  const { command, args } = IMAGE_HELPERS["stop-subagents-hook"];
  const expected = [command, ...args].join(" ");
  assert.match(expected, /^node \/opt\/channelgate\//);
  for (const meta of [
    { _slug: "hook-default", allowedMcps: [] },
    { _slug: "hook-clean", cleanMode: true, allowedMcps: [] },
    { _slug: "hook-auto", autoMode: true, allowBash: true, allowedMcps: [] },
    { _slug: "hook-admin", adminMode: true, allowBash: true, allowedMcps: [] },
  ]) {
    for (const allowBypass of [false, true]) {
      const settings = await buildSettings(meta, { allowBypass });
      const stop = settings.hooks?.Stop?.[0]?.hooks?.[0];
      assert.equal(stop?.type, "command", `${meta._slug} missing Stop hook`);
      assert.equal(stop.command, expected, `${meta._slug} hook command wrong`);
      assert.equal(stop.command.includes(STOP_SUBAGENTS_HOOK), false, `${meta._slug} names the checkout script`);
    }
  }
});

test("the injected instruction rule is gone — enforcement is the hook + daemon jobs", () => {
  const source = readFileSync(new URL("../src/gateway/run.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /SUBAGENT_COMPLETION_RULE|withSubagentCompletionRule/);
  // The turn's text is taken as is by the stage that resolves who and where the turn is.
  const stage = readFileSync(new URL("../src/gateway/run-stages/origin.ts", import.meta.url), "utf8");
  assert.doesNotMatch(stage, /SUBAGENT_COMPLETION_RULE|withSubagentCompletionRule/);
  assert.match(stage, /const turnText = String\(text \?\? ""\)/);
});

test("gateway-usage guide routes outliving work to the daemon tools", () => {
  const skill = readFileSync(new URL("../src/gateway/gateway-usage/SKILL.md", import.meta.url), "utf8");
  const jobs = readFileSync(new URL("../src/gateway/gateway-usage/references/background-jobs.md", import.meta.url), "utf8");

  assert.match(skill, /run_agent_in_background/);
  assert.match(skill, /posts the agent's\s+final report directly/i);
  assert.match(skill, /do NOT use the\s+engine's Agent\/Task/i);
  assert.match(skill, /Stop hook/);
  assert.match(jobs, /run_agent_in_background/);
  assert.match(jobs, /complete, self-contained brief/);
  assert.match(jobs, /Mandatory routing decision/i);
  assert.match(jobs, /No second parent-model turn is required/i);
  assert.match(jobs, /STOP and end your turn/);
  assert.match(jobs, /Never restart the gateway with a background/);
  assert.match(jobs, /restart_gateway/);
});

// Live QA (ART-005 / CTO-04): the harness's OWN backgrounding is reachable inside a gateway turn,
// and both engines used it — Claude ran Bash(run_in_background: true) and said "I'll report back
// when it finishes"; Codex faked a watch loop with sequential sleeps. Both processes die with the
// headless turn, so the promised report never arrives and the user waits for a message that does
// not exist. The guide has to name the dead ends and the three durable mechanisms.
test("the guide names the harness's own backgrounding as a dead end and forbids promising a follow-up with it", () => {
  const skill = readFileSync(new URL("../src/gateway/gateway-usage/SKILL.md", import.meta.url), "utf8");
  const jobs = readFileSync(new URL("../src/gateway/gateway-usage/references/background-jobs.md", import.meta.url), "utf8");
  const loops = readFileSync(new URL("../src/gateway/gateway-usage/references/loops.md", import.meta.url), "utf8");

  // The exact mechanism a model reaches for, named so it is recognizable.
  for (const text of [skill, jobs, loops]) assert.match(text, /run_in_background: true/);
  assert.match(jobs, /dead ends/i);
  assert.match(jobs, /killed with it the moment your reply is posted/i);
  assert.match(jobs, /I'll report back when it finishes.*only these three can keep/is);
  assert.match(loops, /Never fake a loop inside one turn/i);
  assert.match(loops, /burns the turn's silence budget/i);

  // The only three things that actually survive the turn.
  for (const durable of [/run_shell_in_background|run_in_background/, /run_agent_in_background/, /create_schedule/]) {
    assert.match(jobs, durable);
  }
  // And the honest fallback when the channel's mode allows none of them.
  assert.match(jobs, /say that plainly/i);
  assert.match(skill, /say so plainly instead of promising/i);
  assert.match(loops, /instead of pretending to loop/i);
});
