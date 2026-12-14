#!/usr/bin/env node
// Provider-free compatibility probe for the pinned real Codex CLI used by the nightly workflow.
// It checks the command surface the adapter depends on without needing credentials or spending.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { processFailureMessage } from "../src/util/process-outcome.js";

function probe(args, expected) {
  const result = spawnSync("codex", args, { encoding: "utf8" });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  if (result.error) throw new Error(processFailureMessage("Codex CLI compatibility check", { spawnError: result.error }));
  if (result.status !== 0 || result.signal) {
    throw new Error(processFailureMessage(`Codex CLI compatibility check (${args.join(" ")})`, {
      code: result.status,
      signal: result.signal,
      diagnostic: output,
    }));
  }
  for (const pattern of expected) {
    if (!pattern.test(output)) throw new Error(`codex ${args.join(" ")} no longer exposes ${pattern}: ${output}`);
  }
}

probe(["--version"], [/codex/i]);
probe(["exec", "--help"], [/--json/, /--skip-git-repo-check/, /--output-last-message|\s-o,?/]);
probe(["exec", "resume", "--help"], [/resume/i, /--json/]);

// Since codex 0.175, `-c` accepts only the keys the CLI still lists and refuses any other with
// "unknown configuration field" — every turn would then fail before it starts. Hand the CLI every
// `-c` override set the argv builder emits (each entry of the recorded matrix,
// test/fixtures/codex-args-argv.json) to a config-only command, in an empty CODEX_HOME. The
// fixture's provider entries are a synthetic shape, not a routable provider, so their
// `model_provider*` keys are left out (docs/COMPATIBILITY.md records the real provider routes).
const argvMatrix = JSON.parse(readFileSync(new URL("../test/fixtures/codex-args-argv.json", import.meta.url), "utf8"));
const overrideSets = new Map();
for (const entry of Object.values(argvMatrix)) {
  const args = Array.isArray(entry?.args) ? entry.args : [];
  const set = [];
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === "-c" && !String(args[i + 1]).startsWith("model_provider")) set.push("-c", String(args[i + 1]));
  }
  if (set.length) overrideSets.set(JSON.stringify(set), set);
}
const scratchHome = mkdtempSync(path.join(os.tmpdir(), "cg-codex-canary-"));
try {
  process.env.CODEX_HOME = scratchHome;
  for (const set of overrideSets.values()) probe([...set, "mcp", "list", "--json"], [/\[/]);
  // The skill-description override must not only parse but take effect: `features list` names the
  // feature and its value (the argv builder's CODEX_KEEP_SKILL_DESCRIPTIONS).
  probe(["-c", "features.omit_skill_descriptions=false", "features", "list"], [/^omit_skill_descriptions\s+\S+(?:\s\S+)*\s+false\s*$/m]);
} finally {
  rmSync(scratchHome, { recursive: true, force: true });
}
console.log(`Pinned Codex CLI command surface is compatible (${overrideSets.size} recorded -c override sets accepted).`);
