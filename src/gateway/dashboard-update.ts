import { acquireLandingLock, releaseLandingLock } from "../../scripts/with-landing-lock.mjs";
import { execFileSync } from "node:child_process";
import { activityLayoutFile, buildActivityLayout } from "../web/activity-layout.ts";
import { adminAssetName, adminVersion } from "../web/admin-assets.ts";
import { callsFiles, readDashboardRelease, selectDashboardRelease, useCheckoutCallsRelease, type DashboardSources } from "../web/dashboard-release.ts";
import { buildCallsView } from "../web/calls-view-assets.ts";
import { dashboardChanges, type ViewsChanged } from "./dashboard-diff.ts";

export { isDashboardOnlyUpdate } from "./dashboard-diff.ts";

function git(repo: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 2 * 1024 * 1024 });
}

// Both the installer and parallel development landings may own this checkout.
export async function withDashboardCheckout(repo: string, from: string, branch: string, operation: () => Promise<void> | void) {
  const lock = await acquireLandingLock({ cwd: repo });
  try {
    if (git(repo, "rev-parse", "HEAD").trim() !== from ||
        git(repo, "symbolic-ref", "--short", "HEAD").trim() !== branch ||
        git(repo, "status", "--porcelain", "--untracked-files=no").trim()) {
      throw new Error("Checkout changed during dashboard update; preserving concurrent work.");
    }
    await operation();
  } finally {
    await releaseLandingLock(lock);
  }
}

export function moveDashboardCheckout(repo: string, from: string, to: string, branch: string, restore = false) {
  return withDashboardCheckout(repo, from, branch, () => {
    git(repo, ...(restore ? ["reset", "--keep", to] : ["merge", "--ff-only", to]));
  });
}

interface Snapshot {
  source: DashboardSources;
  revisions: { callsView?: string; adminView?: string; activityLayout?: string };
}

function readAdminSource(repo: string, revision: string) {
  const names = git(repo, "ls-tree", "-z", revision + ":public").split("\0").flatMap(entry => {
    const [meta, name] = entry.split("\t");
    if (!name || !adminAssetName.test(name)) return [];
    if (!meta.startsWith("100644 blob ")) throw new Error("Admin bundle contains a non-regular asset");
    return [name];
  });
  return Object.fromEntries(names.map(name => [name, git(repo, "show", revision + ":public/" + name)]));
}

function loadRelease(repo: string, revision: string, changes: ViewsChanged, pinned?: DashboardSources | null): Snapshot {
  const read = (file: string) => git(repo, "show", revision + ":" + file);
  const snapshot: Snapshot = { source: {}, revisions: {} };
  if (changes.calls) {
    const calls = pinned?.calls ?? { html: read(callsFiles.html), css: read(callsFiles.css), ts: read(callsFiles.ts) };
    snapshot.source.calls = calls;
    snapshot.revisions.callsView = buildCallsView(calls).revision;
  }
  if (changes.layout) {
    const layout = buildActivityLayout(pinned?.activityLayout ?? read(activityLayoutFile));
    snapshot.source.activityLayout = layout.css;
    snapshot.revisions.activityLayout = layout.revision;
  }
  if (changes.admin) {
    const admin = pinned?.admin ?? readAdminSource(repo, revision);
    if (!admin["index.html"]?.includes("<!--ASSET_IMPORTMAP-->") || !admin["index.html"]?.includes("{{ASSET_V}}")) {
      throw new Error("Admin shell is missing its versioned asset entry points");
    }
    snapshot.source.admin = admin;
    snapshot.revisions.adminView = adminVersion(admin);
  }
  return snapshot;
}

interface Health {
  ok?: boolean;
  instanceId?: string;
  revision?: string;
  slack?: { connected?: boolean };
  containerRuntime?: { cli?: { ok?: boolean } };
  callsView?: { session: string; revision: string };
  adminView?: { session: string; revision: string };
  activityLayout?: { session: string; revision: string };
}

export function prepareDashboardUpdate(repo: string, oldRevision: string, targetRevision: string, health: Health, root?: string) {
  const changes = dashboardChanges(repo, oldRevision, targetRevision);
  if (!changes || (!changes.calls && !changes.admin && !changes.layout)) return null;
  const sessions = [changes.calls && health.callsView?.session, changes.admin && health.adminView?.session,
    changes.layout && health.activityLayout?.session].filter(value => value !== false);
  const session = sessions[0];
  if (!session || !sessions.every(value => value === session)) return null;
  // A runner can die after advancing Git while its last verified serving assets stay pinned.
  // Recover every surface in that selector, even if the incoming diff touches another one.
  const priorPin = root ? readDashboardRelease(root, session) : null;
  const affected = {
    calls: changes.calls || Boolean(priorPin?.calls),
    admin: changes.admin || Boolean(priorPin?.admin),
    layout: changes.layout || priorPin?.activityLayout !== undefined,
  };
  const previous = loadRelease(repo, oldRevision, affected, priorPin);
  if (!servesSnapshot(health, previous, session)) throw new Error("Serving dashboard assets do not match the checkout; repair the checkout before updating.");
  return { previous, candidate: loadRelease(repo, targetRevision, affected), session, priorPin };
}

function servesSnapshot(health: Health, snapshot: Snapshot, session: string) {
  return (["callsView", "adminView", "activityLayout"] as const).every(name => {
    const revision = snapshot.revisions[name];
    return revision === undefined || (health[name]?.session === session && health[name]?.revision === revision);
  });
}

type Release = NonNullable<ReturnType<typeof prepareDashboardUpdate>>;
interface UiContext { oldRevision: string; targetRevision: string; baselineHealth: Health; uiRelease: Release }
interface UiOps {
  checkout: () => Promise<unknown>;
  test: () => Promise<unknown>;
  health: () => Promise<Health>;
  restore: () => Promise<unknown>;
  phase: (value: string) => unknown;
  publishAt: (revision: string, publish: () => Promise<void>) => Promise<void>;
}

// Pin a whole view before checking files out. A page sees all three assets from one release.
// The ordinary disk reader resumes once the checkout and the served UI have both been verified.
export async function applyDashboardUpdate(root: string, ctx: UiContext, ops: UiOps) {
  const { previous, candidate, session, priorPin } = ctx.uiRelease;
  const baseline = ctx.baselineHealth;
  const verify = async (snapshot: Snapshot) => {
    const health = await ops.health();
    if (!health.ok || health.instanceId !== baseline.instanceId || health.revision !== baseline.revision ||
        !servesSnapshot(health, snapshot, session) ||
        health.containerRuntime?.cli?.ok === false || (baseline.slack?.connected && !health.slack?.connected)) {
      throw new Error("Dashboard verification failed for the serving gateway instance and selected UI release.");
    }
  };
  selectDashboardRelease(root, session, previous.source);
  let checkedOut = false;
  try {
    ops.phase("checkout");
    await ops.checkout();
    checkedOut = true;
    ops.phase("testing");
    await ops.test();
    ops.phase("verifying");
    await ops.publishAt(ctx.targetRevision, async () => {
      selectDashboardRelease(root, session, candidate.source);
      await verify(candidate);
      useCheckoutCallsRelease(root, session);
      await verify(candidate);
    });
    return { result: "updated", patch: { phase: "complete", changed: true, runningRevision: baseline.revision,
      reason: "Dashboard assets updated and verified on the same gateway instance." } };
  } catch (error) {
    const candidateError = error instanceof Error ? error.message : String(error);
    if (!checkedOut) {
      // A failed git merge must never reset unrelated tracked work.
      // Keep the last verified view available even if checkout failed partway.
      throw error;
    }
    selectDashboardRelease(root, session, previous.source);
    ops.phase("rolling_back");
    try {
      await ops.restore();
      await ops.publishAt(ctx.oldRevision, async () => {
        // The old checkout can contain a release whose validation was interrupted. Restore
        // the exact serving mode that we verified before checkout, including any old pins.
        if (priorPin) selectDashboardRelease(root, session, priorPin);
        else useCheckoutCallsRelease(root, session);
        await verify(previous);
      });
      return { result: "rolled_back", patch: { phase: "complete", changed: true, candidateError, runningRevision: baseline.revision,
        reason: "The previous dashboard release was restored on the same gateway instance." } };
    } catch (rollbackError) {
      selectDashboardRelease(root, session, previous.source);
      return { result: "failed", patch: { phase: "failed", changed: true, candidateError, runningRevision: baseline.revision,
        rollbackError: String(rollbackError), reason: "Dashboard rollback could not be verified." } };
    }
  }
}
