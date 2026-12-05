#!/usr/bin/env node
// Is HEAD a dashboard-only change of <base>, the kind the updater ships without a restart?
// Usage: node scripts/check-ui-only.mjs <base>   (run inside the checkout)
// Prints `ui-only: yes (<surfaces>)` and exits 0, or `ui-only: no (<first offending path>)` and
// exits 1. The rules are the updater's own (src/gateway/dashboard-diff.ts); a landing that claims
// a dashboard-only release runs this against the commit it lands on.
import { execFileSync } from "node:child_process";
import { explainDashboardChanges } from "../src/gateway/dashboard-diff.ts";

const base = process.argv[2];
if (!base) {
  console.error("usage: node scripts/check-ui-only.mjs <base>");
  process.exit(2);
}
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let repo, from, to;
try {
  repo = git("rev-parse", "--show-toplevel");
  from = git("rev-parse", "--verify", `${base}^{commit}`);
  to = git("rev-parse", "--verify", "HEAD^{commit}");
} catch (error) {
  console.error(`check-ui-only: ${String(error?.stderr || error?.message || error).trim()}`);
  process.exit(2);
}
const result = explainDashboardChanges(repo, from, to);
const surfaces = "changes" in result ? Object.entries(result.changes).filter(([, changed]) => changed).map(([name]) => name) : [];
if (surfaces.length) {
  console.log(`ui-only: yes (${surfaces.join(", ")})`);
} else {
  console.log(`ui-only: no (${"refused" in result ? result.refused : "no served dashboard changes"})`);
  process.exit(1);
}
