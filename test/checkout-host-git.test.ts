// The daemon's OWN checkout is a repository an Admin channel whose work folder is that checkout can
// write. Its git calls (updater, dashboard release and diff, landing lock, anchored git objects)
// go through safe-git.ts profile "checkout": the repository's hooks, fsmonitor, pager, external
// diff and signature programs never run. (Filter drivers named through attributes are the
// documented residual of this profile: see safe-git.ts.)
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { hostileRepo } from "./fixtures/hostile-git.ts";

ensureTestEnv();
const { acquireLandingLock, releaseLandingLock } = await import("../scripts/with-landing-lock.mjs");
const { withDashboardCheckout } = await import("../src/gateway/dashboard-update.ts");
const { dashboardChanges } = await import("../src/gateway/dashboard-diff.ts");
const { readAnchoredTree } = await import("../src/web/git-objects.ts");
const { hostGit } = await import("../src/gateway/safe-git.ts");
const { runCommand } = await import("../scripts/update-runner.mjs");

function checkoutRepo() {
  const repo = hostileRepo(tempDir("cg-checkout-git-"));
  rmSync(path.join(repo.root, ".git", "info", "attributes"));
  rmSync(path.join(repo.root, ".gitattributes"));
  return repo;
}

test("landing lock and dashboard checkout check run no hook, fsmonitor or pager of the checkout", async () => {
  const repo = checkoutRepo();
  const head = (await hostGit(["rev-parse", "HEAD"], { cwd: repo.root, profile: "checkout" })).trim();
  const lock = await acquireLandingLock({ cwd: repo.root });
  await releaseLandingLock(lock);
  await withDashboardCheckout(repo.root, head, "main", () => {});
  assert.deepEqual(repo.markers(), []);
});

test("dashboard diff and anchored object reads run nothing the checkout names", async () => {
  const repo = checkoutRepo();
  const head = (await hostGit(["rev-parse", "HEAD"], { cwd: repo.root, profile: "checkout" })).trim();
  dashboardChanges(repo.root, head, head);
  readAnchoredTree(repo.root, head, "", { nameRe: /\.txt$/ });
  assert.deepEqual(repo.markers(), []);
});

test("the update runner's git (log, diff, status) runs no signature program, external diff, hook or fsmonitor", async () => {
  const repo = checkoutRepo();
  for (const args of [["log", "-1", "--format=%h %cd"], ["diff", "HEAD"], ["status", "--porcelain", "--untracked-files=no"], ["symbolic-ref", "--quiet", "--short", "HEAD"]]) {
    await runCommand("git", args, { cwd: repo.root, quiet: true, allowFailure: true });
  }
  assert.deepEqual(repo.markers(), []);
});
