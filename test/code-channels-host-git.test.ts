// Code channels run git on the HOST in the origin folder, which the conversation's agent writes
// from its container. A hostile repository there (hooks, fsmonitor, clean/smudge filters,
// textconv, external diff, pager, credential helper, ...) must run nothing when the daemon creates
// the task worktree, publishes its diff or reads the remote.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { hostileRepo } from "./fixtures/hostile-git.ts";

ensureTestEnv();
const core = await import("../src/gateway/code-channels.js");

test("prepareCodeChannelWorktree in a hostile repository: worktree created, nothing it names runs", async () => {
  const repo = hostileRepo(tempDir("cg-cc-hostile-"));
  const result = await core.prepareCodeChannelWorktree({ root: repo.root, slug: "task" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(readFileSync(path.join(result.worktree, "f.txt"), "utf8"), "one\n");
  assert.deepEqual(repo.markers(), []);
  // .worktrees/ excluded in the repository's own exclude file, as before.
  assert.match(readFileSync(path.join(repo.root, ".git", "info", "exclude"), "utf8"), /^\.worktrees\/$/m);
});

test("computeCodeChannelDiff of a hostile worktree: the diff is right and no clean, textconv, external diff or pager runs", async () => {
  const repo = hostileRepo(tempDir("cg-cc-hostile-"));
  const result = await core.prepareCodeChannelWorktree({ root: repo.root, slug: "diff" });
  assert.equal(result.ok, true, JSON.stringify(result));
  writeFileSync(path.join(result.worktree, "f.txt"), "two\n");
  // The agent re-arms the worktree's own attributes too.
  writeFileSync(path.join(result.worktree, ".gitattributes"), "* filter=evil diff=evil\n");
  const diff = await core.computeCodeChannelDiff({ worktree: result.worktree, baseRef: result.baseRef, branch: result.branch });
  assert.equal(diff.ok, true, JSON.stringify(diff));
  assert.match(diff.diff, /^-one$/m);
  assert.match(diff.diff, /^\+two$/m);
  assert.deepEqual(repo.markers(), []);
});

test("describeRepository of a hostile repository reads the URL and runs nothing", async () => {
  const repo = hostileRepo(tempDir("cg-cc-hostile-"));
  repo.git(["config", "remote.origin.url", "https://github.com/acme/widgets.git"]);
  const described = await core.describeRepository(repo.root);
  assert.equal(described.label, "acme/widgets");
  assert.deepEqual(repo.markers(), []);
});

test("a repository whose .git points outside the origin folder is refused, not operated on", async () => {
  const outside = hostileRepo(tempDir("cg-cc-outside-"));
  const root = path.join(tempDir("cg-cc-folder-"), "folder");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, ".git"), `gitdir: ${path.join(outside.root, ".git")}\n`);
  const result = await core.prepareCodeChannelWorktree({ root, slug: "escape" });
  assert.equal(result.ok, false);
  assert.match(result.error, /outside the folder/);
  assert.deepEqual(outside.markers(), []);

  const linked = path.join(tempDir("cg-cc-folder-"), "folder");
  mkdirSync(linked, { recursive: true });
  symlinkSync(path.join(outside.root, ".git"), path.join(linked, ".git"));
  const viaLink = await core.prepareCodeChannelWorktree({ root: linked, slug: "escape" });
  assert.equal(viaLink.ok, false);
  assert.match(viaLink.error, /symbolic link/);
  assert.deepEqual(outside.markers(), []);
});
