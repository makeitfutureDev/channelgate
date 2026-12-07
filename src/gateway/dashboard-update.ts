import { acquireLandingLock, releaseLandingLock } from "../../scripts/with-landing-lock.mjs";
import { execFileSync } from "node:child_process";
import { buildActivityLayout } from "../web/activity-layout.ts";
import { adminVersion } from "../web/admin-assets.ts";
import { pinDashboardAnchor, readDashboardSources, type AdminSource, type CallsSource } from "../web/dashboard-release.ts";
import { buildCallsView } from "../web/calls-view-assets.ts";
import { buildUiRelease, uiRevision, type UiRelease } from "../web/ui-assets.ts";
import { dashboardChanges } from "./dashboard-diff.ts";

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

// One anchor commit's dashboards, and the revisions health reports while it is served. `ui` is
// null (and its revision null) when the commit has no versioned release.
interface Snapshot {
  anchor: string;
  source: { calls: CallsSource; admin: AdminSource; activityLayout: string; ui: UiRelease | null };
  revisions: { callsView: string; adminView: string; activityLayout: string; uiView: string | null };
}

// Read from verified Git objects exactly as a daemon booted from `boot` serves `anchor`.
function loadRelease(repo: string, boot: string, anchor: string): Snapshot {
  const source = readDashboardSources(repo, boot, anchor);
  if (!source.admin["index.html"]?.includes("<!--ASSET_IMPORTMAP-->") || !source.admin["index.html"]?.includes("{{ASSET_V}}")) {
    throw new Error("Admin shell is missing its versioned asset entry points");
  }
  const ui = source.ui.size ? buildUiRelease(source.ui) : null;
  // The legacy Activity pages inline the shared theme as well as the layout: a candidate without a
  // valid one is refused here, before it is pinned.
  buildActivityLayout(source.activityTheme);
  return { anchor, source: { calls: source.calls, admin: source.admin, activityLayout: source.activityLayout, ui }, revisions: {
    callsView: buildCallsView(source.calls).revision,
    adminView: adminVersion(source.admin),
    activityLayout: buildActivityLayout(source.activityLayout).revision,
    uiView: ui?.revision ?? null,
  } };
}

interface Surface { session: string; revision?: string | null; refused?: boolean; error?: string; epoch?: number }
interface Health {
  ok?: boolean;
  instanceId?: string;
  revision?: string;
  slack?: { connected?: boolean };
  containerRuntime?: { cli?: { ok?: boolean } };
  dashboard?: { session: string; anchor: string; refused?: boolean; error?: string };
  callsView?: Surface | null;
  adminView?: Surface | null;
  activityLayout?: Surface | null;
  uiView?: Surface | null;
}

const surfaces = ["callsView", "adminView", "activityLayout", "uiView"] as const;

// The dashboard path ships a target only from the anchor the daemon serves now, and only a target
// the daemon will accept as a pin. Anything else returns null, so the full update runs; `skipped`
// hears why. It never throws for a refused or stale serving state, which would block the full
// update as well.
export function prepareDashboardUpdate(repo: string, _oldRevision: string, targetRevision: string, health: Health, _root?: string,
  skipped: (reason: string) => void = () => {}) {
  const skip = (reason: string) => { skipped(reason); return null; };
  const served = health.dashboard;
  if (!served?.session || !served.anchor) return skip("The gateway does not report which commit its dashboards come from.");
  if (served.refused) return skip(`The gateway refused its pinned dashboard: ${served.error || "unknown reason"}`);
  if (health.uiView?.refused) return skip(`The gateway refused its dashboard release: ${health.uiView.error || "unknown reason"}`);
  const session = served.session, boot = health.revision ?? "";
  if (!boot || !surfaces.every(name => health[name]?.session === session)) return skip("The dashboard surfaces do not report one serving session.");
  if (served.anchor === targetRevision) return skip("The gateway already serves the target commit's dashboards.");
  const changes = dashboardChanges(repo, served.anchor, targetRevision);
  if (!changes) return skip("The update changes more than the served dashboards.");
  if (!changes.calls && !changes.admin && !changes.ui) return skip("The update changes no served dashboard.");
  // The daemon accepts a pin only as a dashboard-only change of the commit it booted from.
  if (targetRevision !== boot && !dashboardChanges(repo, boot, targetRevision)) return skip("The update changes more than dashboards since the gateway started.");
  let previous: Snapshot, candidate: Snapshot;
  try {
    previous = loadRelease(repo, boot, served.anchor);
    candidate = loadRelease(repo, boot, targetRevision);
  } catch (error) {
    return skip(`A dashboard release failed verification: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!servesSnapshot(health, previous, session)) return skip("The served dashboards do not match their anchor commit.");
  // A security epoch only rises: an older epoch would serve revisions a release revoked.
  if ((candidate.source.ui?.epoch ?? 0) < (health.uiView?.epoch ?? 0)) return skip("The update would lower the dashboard release's security epoch.");
  // Admin modules whose bytes change; publication fetches each of them back from the daemon.
  const modules = [...new Set([...Object.keys(previous.source.admin), ...Object.keys(candidate.source.admin)])]
    .filter(name => /\.(?:js|css)$/.test(name) && previous.source.admin[name] !== candidate.source.admin[name]).sort();
  return { previous, candidate, session, modules, changes };
}

function servesSnapshot(health: Health, snapshot: Snapshot, session: string) {
  return health.dashboard?.session === session && health.dashboard.anchor === snapshot.anchor && !health.dashboard.refused &&
    surfaces.every(name => health[name]?.session === session && health[name]?.revision === snapshot.revisions[name]);
}

type Release = NonNullable<ReturnType<typeof prepareDashboardUpdate>>;
interface UiContext { oldRevision: string; targetRevision: string; baselineHealth: Health; uiRelease: Release }
interface UiOps {
  checkout: () => Promise<unknown>;
  test: () => Promise<unknown>;
  health: () => Promise<Health>;
  // An admin module's bytes as the daemon serves them at a stamped version.
  fetchAdmin: (name: string, version: string) => Promise<string>;
  // A versioned release file's bytes as the daemon serves them at /ui/<revision>/<path>.
  fetchUi: (revision: string, path: string) => Promise<Uint8Array>;
  restore: () => Promise<unknown>;
  phase: (value: string) => unknown;
  publishAt: (revision: string, publish: () => Promise<void>) => Promise<void>;
}

// The served anchor stays pinned while the checkout moves and the candidate is tested: nothing the
// daemon serves is read from the working tree. Publication pins the candidate commit and proves,
// on the same daemon instance, that it is what health and the module URLs now serve.
export async function applyDashboardUpdate(root: string, ctx: UiContext, ops: UiOps) {
  const { previous, candidate, session, modules } = ctx.uiRelease;
  const baseline = ctx.baselineHealth;
  const verify = async (snapshot: Snapshot) => {
    const health = await ops.health();
    if (!health.ok || health.instanceId !== baseline.instanceId || health.revision !== baseline.revision ||
        !servesSnapshot(health, snapshot, session) ||
        health.containerRuntime?.cli?.ok === false || (baseline.slack?.connected && !health.slack?.connected)) {
      throw new Error("Dashboard verification failed for the serving gateway instance and selected UI release.");
    }
    for (const name of modules) {
      if (!Object.hasOwn(snapshot.source.admin, name)) continue;
      if (await ops.fetchAdmin(name, snapshot.revisions.adminView) !== snapshot.source.admin[name]) {
        throw new Error(`Dashboard verification failed: the served ${name} does not match the selected UI release.`);
      }
    }
    // Every file of a changed release, fetched back: their revision must be the release's.
    const ui = snapshot.source.ui;
    if (ui && previous.revisions.uiView !== candidate.revisions.uiView) {
      const fetched = new Map<string, Uint8Array>();
      for (const name of ui.files.keys()) fetched.set(name, await ops.fetchUi(ui.revision, name));
      if (uiRevision(fetched) !== ui.revision) {
        throw new Error("Dashboard verification failed: the served dashboard release does not match the selected UI release.");
      }
    }
  };
  pinDashboardAnchor(root, session, previous.anchor);
  let checkedOut = false;
  try {
    ops.phase("checkout");
    await ops.checkout();
    checkedOut = true;
    ops.phase("testing");
    await ops.test();
    ops.phase("verifying");
    await ops.publishAt(ctx.targetRevision, async () => {
      pinDashboardAnchor(root, session, candidate.anchor);
      await verify(candidate);
      await verify(candidate);
    });
    return { result: "updated", patch: { phase: "complete", changed: true, runningRevision: baseline.revision, dashboardAnchor: candidate.anchor,
      reason: "Dashboard assets updated and verified on the same gateway instance." } };
  } catch (error) {
    const candidateError = error instanceof Error ? error.message : String(error);
    pinDashboardAnchor(root, session, previous.anchor);
    if (!checkedOut) {
      // A failed git merge must never reset unrelated tracked work.
      throw error;
    }
    ops.phase("rolling_back");
    try {
      await ops.restore();
      await ops.publishAt(ctx.oldRevision, async () => {
        pinDashboardAnchor(root, session, previous.anchor);
        await verify(previous);
      });
      return { result: "rolled_back", patch: { phase: "complete", changed: true, candidateError, runningRevision: baseline.revision,
        dashboardAnchor: previous.anchor, reason: "The previous dashboard release was restored on the same gateway instance." } };
    } catch (rollbackError) {
      pinDashboardAnchor(root, session, previous.anchor);
      return { result: "failed", patch: { phase: "failed", changed: true, candidateError, runningRevision: baseline.revision,
        rollbackError: String(rollbackError), reason: "Dashboard rollback could not be verified." } };
    }
  }
}
