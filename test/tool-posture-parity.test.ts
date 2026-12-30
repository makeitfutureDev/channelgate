// One mode, one meaning, whichever harness runs the turn. Claude Code reads the tool posture as its
// lockdown file (gateway/folders.js buildSettings); Antigravity reads the same posture
// (gateway/tool-posture.ts) in its approval hook's policy (gateway/agy-tool-policy.ts). For every
// posture a channel can be in, the shell, a file write, the channel's MEMORY.md and a gateway tool
// must get the same answer from both: run without a card, ask a person, or be refused.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { buildSettings, lockdownMcpToolRefs } = await import("../src/gateway/folders.js");
const { memoryEnabled } = await import("../src/gateway/channel-memory.js");
const { toolPosture } = await import("../src/gateway/tool-posture.ts");
const { agyToolDecision } = await import("../src/gateway/agy-tool-policy.ts");

type Row = Record<string, any>;
type Outcome = "allow" | "ask" | "deny";

const cwd = tempDir("cg-posture-cwd-");
const runHome = path.join(tempDir("cg-posture-art-"), "agy", "home-x");
mkdirSync(runHome, { recursive: true });

// What Claude Code does with a tool call under these settings, headless: `deny` wins, then `ask`,
// then `allow`; a call that is not pre-approved goes to the permission tool, which a Clean run does
// not have (its MCP payload is empty), so there it is refused.
function claudeOutcome(settings: Row, rule: string, clean: boolean): Outcome {
  const p = settings.permissions;
  const bare = rule.replace(/\(.*$/, "");
  if ((p.deny || []).includes(bare) || (p.deny || []).includes(rule)) return "deny";
  if ((p.ask || []).includes(bare) || (p.ask || []).includes(rule)) return clean ? "deny" : "ask";
  if ((p.allow || []).includes(bare) || (p.allow || []).includes(rule)) return "allow";
  return clean ? "deny" : "ask";
}

const agyOutcome = (decision: string): Outcome => (decision === "auto_approve" ? "allow" : decision === "deny" ? "deny" : "ask");

const POSTURES: Array<[string, Row, { allowBypass?: boolean; homeGuard?: boolean }]> = [
  ["read", { memory: false }, {}],
  ["worker", { allowBash: true, memory: false }, {}],
  ["auto", { autoMode: true, memory: false }, {}],
  ["admin, member author", { adminMode: true, memory: false }, {}],
  ["admin, admin author (bypass)", { adminMode: true, memory: false }, { allowBypass: true }],
  ["home guard", { adminMode: true, memory: true }, { homeGuard: true }],
  ["home guard, read", { memory: true }, { homeGuard: true }],
  ["lean", { cleanMode: true, memory: true }, {}],
  ["memory on", { memory: true }, {}],
  ["memory off", { memory: false }, {}],
  ["worker, memory on", { allowBash: true, memory: true }, {}],
];

for (const [label, flags, variant] of POSTURES) {
  test(`parity: ${label}`, async () => {
    const meta: Row = { _slug: "parity", allowedMcps: [], ...flags };
    const clean = Boolean(meta.cleanMode);
    const settings = await buildSettings(meta, variant);
    const posture = toolPosture({
      allowBash: meta.allowBash, autoMode: meta.autoMode, adminMode: meta.adminMode,
      allowBypass: Boolean(variant.allowBypass), homeGuard: Boolean(variant.homeGuard), memoryEnabled: Boolean(memoryEnabled(meta)), clean,
    });
    const allowRefs = await lockdownMcpToolRefs(meta);
    const decide = (tool: string, args: Row) => agyOutcome(agyToolDecision({ posture, network: true, tool, args, allowRefs, paths: { cwd, runHome } }).decision);

    assert.equal(decide("run_command", { CommandLine: "ls -la" }), claudeOutcome(settings, "Bash", clean), "the shell");
    assert.equal(decide("run_workflow", { Script: "print(1)" }), claudeOutcome(settings, "Bash", clean), "a workflow script is the shell");
    // Claude Code's Monitor runs a shell command under its own rules: it must get Bash's answer.
    assert.equal(claudeOutcome(settings, "Monitor", clean), claudeOutcome(settings, "Bash", clean), "Monitor is the shell");
    assert.equal(decide("run_command", { CommandLine: "tail -f build.log" }), claudeOutcome(settings, "Monitor", clean), "a watched command is the shell");
    assert.equal(decide("write_file", { Path: path.join(cwd, "notes.txt"), Content: "x" }), claudeOutcome(settings, "Write", clean), "a file write");
    assert.equal(decide("edit_file", { Path: path.join(cwd, "notes.txt") }), claudeOutcome(settings, "Edit", clean), "a file edit");
    const memoryRule = (settings.permissions.allow || []).includes("Write(MEMORY.md)") ? "Write(MEMORY.md)" : "Write";
    assert.equal(decide("write_file", { Path: path.join(cwd, "MEMORY.md"), Content: "fact" }), claudeOutcome(settings, memoryRule, clean), "the channel's MEMORY.md");
    assert.equal(decide("read_file", { Path: path.join(cwd, "notes.txt") }), claudeOutcome(settings, "Read", clean), "a read");
    const gatewayTool = "mcp__gateway__search_channel_memory";
    assert.equal(decide("call_mcp_tool", { ServerName: "gateway", ToolName: "search_channel_memory", Arguments: {} }), claudeOutcome(settings, gatewayTool, clean), "a gateway tool the lockdown names");
  });
}

test("the posture function is the one buildSettings reads: its fields follow the rule", () => {
  assert.deepEqual(toolPosture({}), { bashy: false, askShell: true, homeGuardDeny: false, memoryWrite: false, auto: false, bypass: false, clean: false });
  assert.equal(toolPosture({ allowBash: true }).bashy, true);
  assert.equal(toolPosture({ autoMode: true }).bashy, true);
  assert.equal(toolPosture({ adminMode: true }).bashy, true);
  assert.equal(toolPosture({ allowBypass: true }).bypass, true);
  const guarded = toolPosture({ adminMode: true, autoMode: true, homeGuard: true, memoryEnabled: true });
  assert.deepEqual([guarded.bashy, guarded.askShell, guarded.homeGuardDeny, guarded.memoryWrite], [false, false, true, false], "the home guard refuses, never asks, and grants no memory write");
  assert.equal(toolPosture({ memoryEnabled: true }).memoryWrite, true);
  assert.equal(toolPosture({ memoryEnabled: true, allowBash: true }).memoryWrite, false, "a bash channel writes MEMORY.md with its general write grant");
  assert.equal(toolPosture({ clean: true }).clean, true);
});
