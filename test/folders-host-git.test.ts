// folders.js asks git whether a custom work folder's repository tracks CLAUDE.md / AGENTS.md. The
// folder is the agent's, so that git runs through safe-git.ts: nothing the repository names runs,
// and a .git that links out of the folder is not asked at all.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { hostileRepo } from "./fixtures/hostile-git.ts";

ensureTestEnv();
const { projectInstructionsLayout } = await import("../src/gateway/folders.js");

test("projectInstructionsLayout in a hostile repository answers and runs nothing it names", async () => {
  const repo = hostileRepo(tempDir("cg-folders-git-"));
  writeFileSync(path.join(repo.root, "f.txt"), "dirty\n");
  assert.equal(await projectInstructionsLayout(repo.root), true);
  repo.git(["add", "-f", "AGENTS.md"]);
  writeFileSync(path.join(repo.root, "CLAUDE.md"), "own\n");
  repo.git(["-c", "core.fsmonitor=false", "add", "CLAUDE.md"]);
  repo.clearMarkers();
  assert.equal(await projectInstructionsLayout(repo.root), false); // the project's own tracked CLAUDE.md
  assert.deepEqual(repo.markers(), []);
});

test("the daemon's inherited GIT_DIR does not choose another repository for the probe", async () => {
  const repo = hostileRepo(tempDir("cg-folders-git-"), { arm: false });
  const other = hostileRepo(tempDir("cg-folders-git-"), { arm: false });
  writeFileSync(path.join(other.root, "CLAUDE.md"), "x\n");
  other.git(["add", "CLAUDE.md"]);
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(other.root, ".git");
  try {
    assert.equal(await projectInstructionsLayout(repo.root), true);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
});

test("a .git that links outside the folder is not treated as the project's repository", async () => {
  const outside = hostileRepo(tempDir("cg-folders-out-"));
  const root = path.join(tempDir("cg-folders-in-"), "folder");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "AGENTS.md"), "guide\n");
  symlinkSync(path.join(outside.root, ".git"), path.join(root, ".git"));
  assert.equal(await projectInstructionsLayout(root), false);
  assert.deepEqual(outside.markers(), []);
});
