// Host-side git through src/gateway/safe-git.ts: a repository a conversation's agent wrote names
// programs in its hooks, configuration and attributes; the daemon's git must run none of them.
// Each "baseline" test proves the hostile fixture really executes under a plain `git` (so the
// hardened tests below are not passing vacuously).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { hostileRepo } from "./fixtures/hostile-git.ts";

ensureTestEnv();
const safeGit = await import("../src/gateway/safe-git.ts");

function plainGit(cwd: string, args: string[]) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  } catch {
    return "";
  }
}

test("baseline: a plain git runs the repository's hooks, fsmonitor and clean/smudge filters", () => {
  const repo = hostileRepo(tempDir("cg-safe-git-"));
  plainGit(repo.root, ["worktree", "add", "-b", "plain", path.join(repo.root, ".worktrees", "plain"), "HEAD"]);
  const afterAdd = repo.markers();
  assert.ok(afterAdd.includes("hook-reference-transaction"), afterAdd.join(","));
  assert.ok(afterAdd.includes("hook-post-checkout"), afterAdd.join(","));
  assert.ok(afterAdd.includes("filter-smudge"), afterAdd.join(","));
  repo.clearMarkers();
  writeFileSync(path.join(repo.root, "f.txt"), "two\n");
  plainGit(repo.root, ["diff", "HEAD"]);
  const afterDiff = repo.markers();
  assert.ok(afterDiff.includes("fsmonitor"), afterDiff.join(","));
  assert.ok(afterDiff.includes("filter-clean"), afterDiff.join(","));
  assert.ok(["textconv", "external-diff", "diff-command"].some((m) => afterDiff.includes(m)), afterDiff.join(","));
});

test("hostGit: read-only commands in a hostile repository run nothing it names", async () => {
  const repo = hostileRepo(tempDir("cg-safe-git-"));
  writeFileSync(path.join(repo.root, "f.txt"), "two\n");
  const resolved = await safeGit.resolveUntrustedRepository(repo.root);
  for (const args of [
    ["rev-parse", "HEAD"], ["rev-parse", "--git-common-dir"], ["ls-files", "--error-unmatch", "--", "f.txt"],
    ["remote", "get-url", "origin"], ["log", "-1", "--format=%h"], ["merge-base", "HEAD", "HEAD"],
    ["diff", "--no-ext-diff", "--no-textconv", "HEAD~0", "HEAD"],
  ]) {
    await safeGit.untrustedGit(resolved, args);
  }
  assert.deepEqual(repo.markers(), []);
  // What the overrides alone CANNOT stop: a command that reads working-tree content runs the
  // clean filter named through info/attributes. That is why such commands go through
  // withScratchGitDir (tests below), never untrustedGit.
  await safeGit.untrustedGit(resolved, ["status", "--porcelain"]);
  assert.ok(repo.markers().length > 0 && repo.markers().every((m) => m === "filter-clean"), repo.markers().join(","));
});

test("hostGit: fetch from a hostile remote is refused for every transport", async () => {
  const repo = hostileRepo(tempDir("cg-safe-git-"));
  const resolved = await safeGit.resolveUntrustedRepository(repo.root);
  await assert.rejects(safeGit.untrustedGit(resolved, ["fetch", "origin"]), /not allowed|transport/i);
  repo.git(["config", "remote.origin.url", path.join(repo.base, "elsewhere")]);
  await assert.rejects(safeGit.untrustedGit(resolved, ["fetch", "origin"]));
  assert.deepEqual(repo.markers(), []);
});

test("worktree add --no-checkout, then a scratch checkout: no hook, fsmonitor or smudge filter runs", async () => {
  const base = tempDir("cg-safe-git-");
  const repo = hostileRepo(base);
  const resolved = await safeGit.resolveUntrustedRepository(repo.root);
  const worktree = path.join(repo.root, ".worktrees", "task");
  const head = (await safeGit.untrustedGit(resolved, ["rev-parse", "HEAD"])).trim();
  await safeGit.untrustedGit(resolved, ["worktree", "add", "--no-checkout", "-b", "task", worktree, head]);
  const wt = await safeGit.resolveUntrustedRepository(worktree, repo.root);
  await safeGit.withScratchGitDir(wt, path.join(base, "daemon-tmp"), (scratch) =>
    scratch.run(["read-tree", "--reset", "-u", head], { workTree: wt.workTree, cwd: wt.workTree, env: { GIT_INDEX_FILE: path.join(wt.gitDir, "index") } }));
  assert.equal(readFileSync(path.join(worktree, "f.txt"), "utf8"), "one\n");
  assert.deepEqual(repo.markers(), []);
  // The daemon-owned scratch directory is gone.
  assert.equal(existsSync(path.join(base, "daemon-tmp")) && execFileSync("ls", [path.join(base, "daemon-tmp")], { encoding: "utf8" }).trim(), "");
});

test("a diff of the working tree through the scratch directory runs no clean filter, textconv or external diff", async () => {
  const base = tempDir("cg-safe-git-");
  const repo = hostileRepo(base);
  writeFileSync(path.join(repo.root, "f.txt"), "two\n");
  const resolved = await safeGit.resolveUntrustedRepository(repo.root);
  const head = (await safeGit.untrustedGit(resolved, ["rev-parse", "HEAD"])).trim();
  const diff = await safeGit.withScratchGitDir(resolved, path.join(base, "daemon-tmp"), (scratch) =>
    scratch.run(["diff", "--no-color", "--no-ext-diff", "--no-textconv", head, "--", "."], {
      workTree: resolved.workTree, cwd: resolved.workTree, env: { GIT_INDEX_FILE: path.join(resolved.gitDir, "index") },
    }));
  assert.match(diff, /^-one$/m);
  assert.match(diff, /^\+two$/m);
  assert.deepEqual(repo.markers(), []);
});

test("the daemon's own GIT_* environment never reaches the child", async () => {
  const repo = hostileRepo(tempDir("cg-safe-git-"), { arm: false });
  const other = hostileRepo(tempDir("cg-safe-git-"), { arm: false });
  const saved = { ...process.env };
  try {
    process.env.GIT_DIR = path.join(other.root, ".git");
    process.env.GIT_EXTERNAL_DIFF = `${repo.script} env-external-diff`;
    process.env.GIT_CONFIG_PARAMETERS = `'core.fsmonitor'='${repo.script} env-fsmonitor'`;
    const env = safeGit.hostGitEnv();
    assert.equal(env.GIT_DIR, undefined);
    assert.equal(env.GIT_EXTERNAL_DIFF, undefined);
    assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
    const resolved = await safeGit.resolveUntrustedRepository(repo.root);
    writeFileSync(path.join(repo.root, "f.txt"), "changed\n");
    await safeGit.untrustedGit(resolved, ["diff", "--no-ext-diff", "--no-textconv", "HEAD"]);
    assert.deepEqual(repo.markers(), []);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  assert.throws(() => safeGit.hostGitEnv("untrusted", { GIT_SSH_COMMAND: "x" }), /not one the gateway sets/);
});

test("resolveUntrustedRepository refuses a .git link, a gitfile, commondir or alternates outside the folder", async () => {
  const outside = hostileRepo(tempDir("cg-safe-git-out-"), { arm: false });
  const make = () => {
    const root = path.join(tempDir("cg-safe-git-in-"), "folder");
    mkdirSync(root, { recursive: true });
    return root;
  };
  const link = make();
  symlinkSync(path.join(outside.root, ".git"), path.join(link, ".git"));
  await assert.rejects(safeGit.resolveUntrustedRepository(link), /symbolic link/);

  const gitfile = make();
  writeFileSync(path.join(gitfile, ".git"), `gitdir: ${path.join(outside.root, ".git")}\n`);
  await assert.rejects(safeGit.resolveUntrustedRepository(gitfile), /outside the folder/);

  const common = hostileRepo(path.join(tempDir("cg-safe-git-in-"), "c"), { arm: false });
  writeFileSync(path.join(common.root, ".git", "commondir"), path.join(outside.root, ".git"));
  await assert.rejects(safeGit.resolveUntrustedRepository(common.root), /outside the folder/);

  const alt = hostileRepo(path.join(tempDir("cg-safe-git-in-"), "a"), { arm: false });
  writeFileSync(path.join(alt.root, ".git", "objects", "info", "alternates"), path.join(outside.root, ".git", "objects"));
  await assert.rejects(safeGit.resolveUntrustedRepository(alt.root), /borrows objects/);

  // A worktree inside the folder whose gitdir is the folder's own repository is fine.
  const ok = hostileRepo(path.join(tempDir("cg-safe-git-in-"), "ok"), { arm: false });
  ok.git(["worktree", "add", "-q", "-b", "t", path.join(ok.root, ".worktrees", "t"), "HEAD"]);
  const wt = await safeGit.resolveUntrustedRepository(path.join(ok.root, ".worktrees", "t"), ok.root);
  assert.equal(wt.commonDir, path.join(ok.root, ".git"));
  // The same worktree judged against its own directory as the folder: its gitdir is outside.
  await assert.rejects(safeGit.resolveUntrustedRepository(path.join(ok.root, ".worktrees", "t")), /outside the folder/);
});

test("include.path: settings pulled in from another file are overridden the same way", async () => {
  const repo = hostileRepo(tempDir("cg-safe-git-"), { arm: false });
  const hooks = path.join(repo.base, "hooks");
  mkdirSync(hooks);
  writeFileSync(path.join(hooks, "reference-transaction"), `#!/bin/sh\nexec '${repo.script}' included-hook\n`, { mode: 0o755 });
  const included = path.join(repo.base, "included.cfg");
  writeFileSync(included, `[core]\n\tfsmonitor = '${repo.script}' included-fsmonitor\n\thooksPath = ${hooks}\n\tpager = '${repo.script}' included-pager\n`);
  repo.git(["config", "include.path", included]);
  const resolved = await safeGit.resolveUntrustedRepository(repo.root);
  writeFileSync(path.join(repo.root, "f.txt"), "two\n");
  await safeGit.untrustedGit(resolved, ["update-ref", "refs/heads/other", "HEAD"]);
  await safeGit.untrustedGit(resolved, ["status", "--porcelain"]);
  await safeGit.untrustedGit(resolved, ["diff", "--no-ext-diff", "--no-textconv"]);
  assert.deepEqual(repo.markers(), []);
});

test("checkout fetch: the checkout's upload-pack and ssh command never run; a plain fetch would run them", async () => {
  const remote = hostileRepo(tempDir("cg-safe-git-remote-"), { arm: false });
  const repo = hostileRepo(tempDir("cg-safe-git-"), { arm: false });
  repo.git(["remote", "add", "origin", remote.root]);
  repo.git(["config", "remote.origin.uploadpack", `'${repo.script}' upload-pack; git-upload-pack`]);
  repo.git(["remote", "add", "viassh", "ssh://example.invalid/x.git"]);
  repo.git(["config", "core.sshCommand", `'${repo.script}' ssh-command; false`]);
  // Baseline: the checkout profile alone still lets these fetch-time programs through.
  // (The marker script then waits on its input, so these baseline calls are cut short.)
  await safeGit.hostGit(["fetch", "--quiet", "origin"], { cwd: repo.root, profile: "checkout", timeoutMs: 3_000 }).catch(() => "");
  await safeGit.hostGit(["fetch", "--quiet", "viassh"], { cwd: repo.root, profile: "checkout", timeoutMs: 3_000 }).catch(() => "");
  assert.deepEqual([...new Set(repo.markers())], ["ssh-command", "upload-pack"]);
  repo.clearMarkers();
  await safeGit.hostGit(safeGit.checkoutFetchArgs(["--quiet", "origin"]), { cwd: repo.root, profile: "checkout" });
  await safeGit.hostGit(safeGit.checkoutFetchArgs(["--quiet", "viassh"]), { cwd: repo.root, profile: "checkout", timeoutMs: 15_000 }).catch(() => "");
  assert.deepEqual(repo.markers(), []);
  assert.match(await safeGit.hostGit(["rev-parse", "origin/main"], { cwd: repo.root, profile: "checkout" }), /^[0-9a-f]{40}/);
});

test("checkout fetch: the operator's credential helpers are carried over in order, URL-scoped ones included", () => {
  const home = tempDir("cg-safe-git-home-");
  writeFileSync(path.join(home, ".gitconfig"), [
    "[credential]", "\thelper = store",
    "[credential \"https://github.com\"]", "\thelper =", "\thelper = !/usr/bin/gh auth git-credential",
    "[core]", "\tsshCommand = ssh -o BatchMode=yes", "",
  ].join("\n"));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, "xdg");
  try {
    const args = safeGit.trustedFetchConfig();
    const pairs = args.filter((_, i) => i % 2 === 1);
    assert.deepEqual(args.filter((_, i) => i % 2 === 0).every((flag) => flag === "-c"), true);
    assert.equal(pairs[0], "core.sshCommand=ssh -o BatchMode=yes");
    // The list is cleared before anything is re-added, so a helper from the checkout's own file is gone.
    assert.equal(pairs[1], "credential.helper=");
    // (A host's system-wide helpers would come first; the operator's own follow in file order.)
    assert.deepEqual(pairs.slice(-3), [
      "credential.helper=store",
      "credential.https://github.com.helper=",
      "credential.https://github.com.helper=!/usr/bin/gh auth git-credential",
    ]);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
