// QA FT-02-A (0.7.3, both engines): a Clean conversation's instruction file held only the channel's
// seed — the gateway's managed block (the do-not-edit note, the Mode/Auto/Clean/Network switches and
// the hard rules) was missing. A Clean turn runs in the conversation's Clean workspace under the
// runtime root (cleanWorkspaceFolder), and that folder fell to the custom-project branch of
// ensureInstructionFiles: a create-once copy of the channel's instructions, or of the admin's
// global instructions when the channel had none, never refreshed. Claude reads that file as
// --append-system-prompt-file and Codex through its AGENTS.md link, so neither engine got the rules
// that "ride clean mode too". The Clean workspace is now block-managed like the default workspace,
// with the block Clean is owed: switches and hard rules, never the global instructions.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, testLicenseEnv, clearTestLicense } from "./helpers.js";

ensureTestEnv();
const { ensureChannelFolder, splitGatewayBlock, updateChannelInstructions } = await import("../src/gateway/folders.js");
const { cleanWorkspaceFolder, workspaceFolder } = await import("../src/config/paths.js");
const { saveSettings } = await import("../src/config/settings.js");

type Meta = Record<string, unknown>;
const GLOBAL = "Organization-wide rule: GLOBAL-LEAN-PROBE.";
const read = (dir: string) => readFileSync(path.join(dir, "CLAUDE.md"), "utf8");

// The admin's global instructions are an Enterprise setting; set them for the whole file so every
// case proves they reach a non-Clean run and never a Clean one.
testLicenseEnv({ tier: "enterprise" });
saveSettings({ agentsInstructions: GLOBAL });
test.after(() => {
  saveSettings({ agentsInstructions: "" });
  clearTestLicense();
});

function assertLeanBlock(content: string, label: string) {
  assert.equal(splitGatewayBlock(content).found, true, `${label}: the Clean file carries the managed block`);
  assert.match(content, /This conversation's switches/, label);
  assert.match(content, /Clean: \*\*on\*\*/, label);
  assert.match(content, /Hard rules \(not optional\)/, label);
  assert.doesNotMatch(content, /GLOBAL-LEAN-PROBE/, `${label}: Clean never carries the admin's global instructions`);
}

test("a Clean conversation's workspace file carries the managed block, for both engines, and follows the switches", async () => {
  const slug = "lean-block-probe";
  const meta: Meta = { name: "Clean block probe", allowedMcps: [], allowBash: true, cleanMode: true };
  const { cwd } = await ensureChannelFolder(slug, meta);
  assert.equal(cwd, cleanWorkspaceFolder(slug, undefined), "a Clean turn runs in the Clean workspace");
  let content = read(cwd);
  assertLeanBlock(content, "first turn");
  assert.match(content, /Mode: \*\*worker\*\*/);
  assert.match(content, /Network: \*\*off\*\*/);
  assert.match(splitGatewayBlock(content).rest, /^\s*# Clean block probe/, "the channel's seed stays below the block");
  // Codex reads AGENTS.md in the cwd: the same file through the mirror link.
  assert.equal(lstatSync(path.join(cwd, "AGENTS.md")).isSymbolicLink(), true);
  assert.equal(readlinkSync(path.join(cwd, "AGENTS.md")), "CLAUDE.md");
  // Clean leaves memory out: no memory skill is materialized beside the file.
  assert.equal(existsSync(path.join(cwd, ".claude", "skills", "channel-memory")), false);

  // The default workspace (a non-Clean run's) is unchanged: Clean off and the global instructions in.
  const defaultContent = read(workspaceFolder(slug, undefined));
  assert.equal(splitGatewayBlock(defaultContent).found, true);
  assert.match(defaultContent, /Clean: \*\*off\*\*/);
  assert.match(defaultContent, /GLOBAL-LEAN-PROBE/);

  // A later switch change reaches the Clean file on the next turn, like the default folder's block.
  await ensureChannelFolder(slug, { ...meta, autoMode: true, allowNetwork: true });
  content = read(cwd);
  assertLeanBlock(content, "after a switch change");
  assert.match(content, /Auto: \*\*on\*\*/);
  assert.match(content, /Network: \*\*on\*\*/);
  assert.equal((content.match(/GATEWAY-INSTRUCTIONS:START/g) || []).length, 1, "refreshed in place, never stacked");
});

test("an existing block-less Clean file is migrated: generated text replaced, a person's rule kept", async () => {
  // What the old create-once branch wrote for a channel without its own instructions: the global
  // instructions. It is generated boilerplate and is dropped for the seed.
  const leaked = "lean-legacy-global";
  const leakedDir = cleanWorkspaceFolder(leaked, undefined);
  mkdirSync(leakedDir, { recursive: true });
  writeFileSync(path.join(leakedDir, "CLAUDE.md"), `${GLOBAL}\n`);
  symlinkSync("CLAUDE.md", path.join(leakedDir, "AGENTS.md"));
  await ensureChannelFolder(leaked, { name: "Legacy global", allowedMcps: [], cleanMode: true });
  const migrated = read(leakedDir);
  assertLeanBlock(migrated, "legacy global copy");
  assert.match(splitGatewayBlock(migrated).rest, /^\s*# Legacy global/);
  assert.equal(readlinkSync(path.join(leakedDir, "AGENTS.md")), "CLAUDE.md");

  // A rule someone wrote there is channel content: it is kept below the block.
  const kept = "lean-legacy-rule";
  const keptDir = cleanWorkspaceFolder(kept, undefined);
  mkdirSync(keptDir, { recursive: true });
  writeFileSync(path.join(keptDir, "CLAUDE.md"), "# Legacy rule\n\nAlways answer in French.\n");
  await ensureChannelFolder(kept, { name: "Legacy rule", allowedMcps: [], cleanMode: true });
  const withRule = read(keptDir);
  assertLeanBlock(withRule, "legacy rule");
  assert.match(splitGatewayBlock(withRule).rest, /Always answer in French\.\n$/);
});

test("a /clean thread in a non-Clean conversation gets the Clean block; the shared default folder keeps its own", async () => {
  const slug = "lean-thread-probe";
  const channelMeta: Meta = { name: "Clean thread probe", allowedMcps: [], adminMode: true, allowBash: true };
  const { cwd } = await ensureChannelFolder(slug, channelMeta, { runMeta: { ...channelMeta, cleanMode: true } });
  assert.equal(cwd, cleanWorkspaceFolder(slug, undefined));
  const content = read(cwd);
  assertLeanBlock(content, "/clean thread");
  assert.match(content, /Mode: \*\*admin\*\*/);
  const defaultContent = read(workspaceFolder(slug, undefined));
  assert.match(defaultContent, /Clean: \*\*off\*\*/);
  assert.match(defaultContent, /GLOBAL-LEAN-PROBE/);
});

test("update_channel_instructions on a Clean conversation keeps the Clean file's managed block", async () => {
  const slug = "lean-update-probe";
  const meta: Meta = { name: "Clean update probe", allowedMcps: [], cleanMode: true };
  await ensureChannelFolder(slug, meta);
  const { path: file } = await updateChannelInstructions(slug, meta, { text: "Keep replies short." });
  assert.equal(file, path.join(cleanWorkspaceFolder(slug, undefined), "CLAUDE.md"));
  let content = readFileSync(file, "utf8");
  assertLeanBlock(content, "after append");
  assert.match(content, /Keep replies short\.\n$/);
  await updateChannelInstructions(slug, meta, { text: "Only this rule.", replace: true });
  content = readFileSync(file, "utf8");
  assertLeanBlock(content, "after replace");
  assert.doesNotMatch(content, /Keep replies short/);
  // The next turn keeps the channel's section as written.
  await ensureChannelFolder(slug, meta);
  assert.match(read(cleanWorkspaceFolder(slug, undefined)), /Only this rule\.\n$/);
});
