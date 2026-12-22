import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("public contributor instructions retain dual-engine evidence without private account requirements", async () => {
  const agents = await readFile(new URL("../AGENTS.md", import.meta.url), "utf8");
  const gitignore = await readFile(new URL("../.gitignore", import.meta.url), "utf8");

  // AGENTS.md is the one tracked guide; CLAUDE.md and AGENTS.override.md are per-deployment entry
  // points (the gateway assembles them), and the private rules file is never committed.
  for (const entry of ["/CLAUDE.md", "/AGENTS.override.md", "/AGENTS.local.md", "/CLAUDE.local.md"]) {
    assert.ok(gitignore.split("\n").includes(entry), `.gitignore lists ${entry}`);
  }
  assert.match(agents, /ln -s AGENTS\.md CLAUDE\.md/, "a local Claude Code session is told how to load the guide");
  assert.match(agents, /when that file\s+exists, read it before starting any task/, "AGENTS.local.md is read by both engines");
  assert.match(agents, /Behavior changes need acceptance evidence/);
  assert.match(agents, /Claude and Codex/);
  assert.match(agents, /Contributors need\s+no private QA service access/);
  assert.match(agents, /fixtures, setup, prompt\/action, expected evidence and pass/);
  assert.match(agents, /AGENTS.local.md/);
});

// Codex loads at most 32 KiB (32,768 bytes) of project instructions and drops the rest, and the
// gateway assembles this guide, the deployment's private rules and the channel's own rules into
// the one file both harnesses read. At 142 KB a Codex session received the first quarter of that
// file: no rules, no worktree protocol, no channel rules. The guide therefore keeps a budget that
// leaves room for the rules appended after it; module detail belongs in docs/CODE-MAP.md.
test("the guide fits the project instruction budget every harness loads in full", async () => {
  const agents = await readFile(new URL("../AGENTS.md", import.meta.url));
  const map = await readFile(new URL("../docs/CODE-MAP.md", import.meta.url), "utf8");
  assert.ok(agents.byteLength < 26_000, `AGENTS.md is ${agents.byteLength} bytes; move detail to docs/CODE-MAP.md`);
  const guide = agents.toString("utf8");
  assert.match(guide, /docs\/CODE-MAP\.md/, "the guide points at the code map");
  for (const heading of ["## Where things live", "## The rules in detail"]) {
    assert.ok(map.includes(`\n${heading}\n`), `docs/CODE-MAP.md keeps "${heading}"`);
  }
  // The cut that fits the budget must not be made by dropping rules.
  const rules = [...guide.matchAll(/^- \*\*([^*]+?)[.:]?\*\*/gm)].map((m) => m[1]);
  assert.ok(rules.length >= 20, "the guide still lists its rules");
});
