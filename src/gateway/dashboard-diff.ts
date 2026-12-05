// Which files changed between two revisions, and whether that diff is a dashboard-only update
// (only served browser assets and the project records). Node built-ins and git only, on purpose:
// scripts/update-runner.mjs imports this to accept a daemon still serving its boot revision after
// an earlier dashboard-only update, and the runner must load with no node_modules at all. The
// building and publishing half, which does need them, stays in ./dashboard-update.ts.
import { execFileSync } from "node:child_process";
import { adminModuleName } from "../web/admin-module-names.ts";

// The served dashboard files. The stores read these paths from an anchor commit
// (src/web/dashboard-release.ts); they are named here so this module imports no store.
export const callsFiles = {
  html: "public/activity/call-history.html",
  css: "public/activity/call-history.css",
  ts: "public/activity/call-history.ts",
} as const;
export const activityLayoutFile = "public/activity/dashboard.css";

const records = ["CHANGELOG.md", "FEATURES.md", "TEST-PLAN.md"];
const callsAssets: string[] = Object.values(callsFiles);
// Only independently served browser files. Server-imported modules and sign-in assets keep
// their ordinary tested deployment. New files require review before joining the allowlist.
const adminAssets = [
  "public/admin-access.js", "public/admin-api.js", "public/admin-composio-policy.js",
  "public/admin-composio.js", "public/admin-conversation-templates.js", "public/admin-custom-mcps.js",
  "public/admin-email-accounts.js", "public/admin-events.js", "public/admin-licenses.js",
  "public/admin-organization-grants.js", "public/admin-schedules.js", "public/admin-secrets.js",
  "public/admin-settings-navigation.js", "public/admin-settings-search.js", "public/admin-skills.js",
  "public/admin-state.js", "public/admin-subscriptions.js", "public/admin-system-health.js",
  "public/admin-teams-doctor.js", "public/admin-user-picker.js", "public/admin-view.js", "public/app.js",
  "public/index.html", "public/plugin-summary.js", "public/skill-assignment-picker.js",
  "public/skills-catalog-filters.js", "public/styles.css",
];


// The daemon also calls this on a request path (a pin's check), so a git that hangs is killed.
function git(repo: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 2 * 1024 * 1024,
    timeout: 10_000, killSignal: "SIGKILL" });
}

// A new typed module is eligible only when both regular files exist at the target. The
// type-check gate verifies its committed browser output with the pinned compiler.
function isTypedAsset(repo: string, to: string, file: string) {
  const match = /^(?:ui\/admin\/([a-z0-9-]+)\.ts|public\/([a-z0-9-]+)\.js)$/.exec(file);
  const name = match?.[1] ?? match?.[2];
  if (!name || !adminModuleName.test(name)) return false;
  const pair = git(repo, "ls-tree", "-r", "-z", to, "--", `ui/admin/${name}.ts`, `public/${name}.js`).split("\0").filter(Boolean);
  return pair.length === 2 && pair.every(entry => entry.startsWith("100644 blob "));
}

export interface ViewsChanged { calls: boolean; admin: boolean; layout: boolean }
export function dashboardChanges(repo: string, from: string, to: string): ViewsChanged | null {
  if (![from, to].every(value => /^[0-9a-f]{40}$/.test(value)) || from === to) return null;
  try {
    git(repo, "merge-base", "--is-ancestor", from, to);
    const entries = git(repo, "diff", "--no-ext-diff", "--raw", "--no-renames", "-z", from, to).split("\0");
    entries.pop();
    const changes = { calls: false, admin: false, layout: false };
    for (let i = 0; i < entries.length; i += 2) {
      const mode = entries[i], file = entries[i + 1];
      const edit = /^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(mode);
      const add = /^:000000 100644 [0-9a-f]+ [0-9a-f]+ A$/.test(mode);
      if (edit && records.includes(file)) continue;
      if (edit && callsAssets.includes(file)) changes.calls = true;
      else if (edit && file === activityLayoutFile) changes.layout = true;
      else if (edit && adminAssets.includes(file)) changes.admin = true;
      else if ((edit || add) && isTypedAsset(repo, to, file)) changes.admin = true;
      else return null;
    }
    return changes;
  } catch {
    return null;
  }
}

export function isDashboardOnlyUpdate(repo: string, from: string, to: string, allowRevertedAssets = false) {
  const changes = dashboardChanges(repo, from, to);
  return Boolean(changes && (changes.calls || changes.admin || changes.layout || allowRevertedAssets));
}
