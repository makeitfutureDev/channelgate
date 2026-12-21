// A read-only review (`/doctor instructions|prompt-audit|fix`, `/plan`, `/learn`) and every other
// Read-only attempt must be told how THIS harness reads files. Codex has no reader beside its
// shell; told "not a shell command" and "do not run writes", a live `/doctor` review on it answered
// that no permitted file reader was exposed and missed a stale path and a duplicated rule Claude
// found in the same fixture. The difference is an engine fact (`readsFilesWithShell`), never a
// comparison with a harness name outside src/engines/.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { READ_ONLY_FILE_TOOLS, READ_ONLY_SHELL_READS } = await load("../src/gateway/modes.js");
const { postureSwitchesNote, runtimeAccessPreamble } = await load("../src/gateway/runtime-access.js");
const { reviewDirective } = await load("../src/gateway/chat-work.ts");
const { readsFilesWithShell, adapterFor, ENGINE_IDS } = await load("../src/engines/registry.js");
const { validateEngineAdapter } = await load("../src/engines/contract.js");

test("the engine fact: Codex reads files through its shell, Claude Code, Qwen and Antigravity with tools of their own", () => {
  assert.equal(readsFilesWithShell("codex"), true);
  for (const id of ["claude", "qwen", "agy"]) assert.equal(readsFilesWithShell(id), false, id);
  assert.equal(readsFilesWithShell("no-such-engine"), false);
  // Every Codex variant shipped in this build inherits it (by spreading the Codex adapter).
  for (const id of ENGINE_IDS) {
    if (adapterFor(id)?.cli === "codex") assert.equal(readsFilesWithShell(id), true, id);
  }
});

test("a malformed readsFilesWithShell fact does not load", () => {
  const codex = adapterFor("codex");
  assert.throws(() => validateEngineAdapter({ ...codex, readsFilesWithShell: "yes" }), /malformed readsFilesWithShell/);
  const { readsFilesWithShell: _omitted, ...without } = codex;
  assert.doesNotThrow(() => validateEngineAdapter(without));
});

test("a Read-only attempt on a shell-reading harness is told to read with read-only commands, never 'not a shell command'", () => {
  const shell = postureSwitchesNote("read", false, { shellReads: true });
  assert.ok(shell.includes(READ_ONLY_SHELL_READS), shell);
  assert.ok(!shell.includes(READ_ONLY_FILE_TOOLS), shell);
  assert.doesNotMatch(shell, /not a shell command/);
  assert.match(READ_ONLY_SHELL_READS, /read-only shell commands/);
  assert.match(READ_ONLY_SHELL_READS, /Run nothing that writes or changes state/);
  assert.doesNotMatch(READ_ONLY_SHELL_READS, /\b(claude|codex)\b/i);
  // The other harnesses keep the file-tools sentence word for word.
  assert.ok(postureSwitchesNote("read", false).includes(READ_ONLY_FILE_TOOLS));
  assert.ok(postureSwitchesNote("read", false, { shellReads: false }).includes(READ_ONLY_FILE_TOOLS));
  // Outside Read-only with Auto off neither sentence is said.
  for (const [mode, auto] of [["worker", false], ["admin", true], ["read", true]] as const) {
    const note = postureSwitchesNote(mode, auto, { shellReads: true });
    assert.ok(!note.includes(READ_ONLY_SHELL_READS) && !note.includes(READ_ONLY_FILE_TOOLS), `${mode}/${auto}`);
  }
});

test("a request held read-only names the instruction file's switches as the conversation's, not this request's", () => {
  const held = postureSwitchesNote("read", false, { shellReads: true, heldReadOnly: true });
  assert.match(held, /held read-only and without skills or connectors whatever this conversation's switches are/);
  assert.doesNotMatch(held, /These are this conversation's current switches/);
  assert.match(postureSwitchesNote("read", false), /These are this conversation's current switches/);
  const preamble = runtimeAccessPreamble({ backend: "host" }, { clean: true, allowNetwork: true, dangerouslySkip: false, mode: "read", autoMode: false, shellReads: true, heldReadOnly: true });
  assert.ok(preamble.includes(READ_ONLY_SHELL_READS));
  assert.match(preamble, /held read-only/);
  const claude = runtimeAccessPreamble({ backend: "host" }, { clean: true, allowNetwork: true, dangerouslySkip: false, mode: "read", autoMode: false, heldReadOnly: true });
  assert.ok(claude.includes(READ_ONLY_FILE_TOOLS) && !claude.includes(READ_ONLY_SHELL_READS));
});

test("the review directive says what the review may do: read the files it audits, change nothing", () => {
  for (const name of ["doctor", "plan", "learn"]) {
    const text = reviewDirective(name);
    assert.match(text, /^\[Read-only review\. Change nothing: no file writes, no commands that change state and no external actions\./);
    assert.match(text, /Do read what you review: open, list and search the files themselves \(with read-only shell commands where you read files through a shell\)/);
    assert.doesNotMatch(text, /\b(claude|codex)\b(?!\.md)/i);
  }
  assert.match(reviewDirective("doctor"), /Give file and line evidence/);
});
