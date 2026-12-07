import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
import { uiReleaseFiles } from "./ui-release-fixture.ts";
ensureTestEnv();
const { buildCallsView, createCallsViewAssets } = await import("../src/web/calls-view-assets.ts");
const { callsFiles, callsReleaseSession, pinDashboardAnchor, useDashboardSource } = await import("../src/web/dashboard-release.ts");
const { gatewayRoot } = await import("../src/config/paths.js");

test("a Calls shell and its script stay paired through release and rollback", () => {
  const first = { html: "<section>Calls</section>", css: "section{margin:0}", ts: "const first: number = 1;" };
  const second = { ...first, ts: "const second: number = 2;" };
  let active = first;
  const assets = createCallsViewAssets(() => active);
  const original = assets.current();
  assert.doesNotMatch(original.script, /: number/);
  active = second;
  const next = assets.current();
  assert.notEqual(next.revision, original.revision);
  assert.equal(assets.script(original.revision), original.script);
  assert.equal(assets.script(next.revision), next.script);
  assert.equal(assets.script("unknown"), undefined);
  active = first;
  assert.equal(assets.current(), original);
  assert.equal(assets.script(next.revision), next.script);
  for (const part of ["html", "css", "ts"] as const) {
    assert.notEqual(buildCallsView({ ...first, [part]: first[part] + "\n" }).revision, original.revision);
  }
});

test("incompatible browser module syntax fails before a Calls view is activated", () => {
  assert.throws(() => buildCallsView({ html: "", css: "", ts: 'import "/unknown.js";' }), SyntaxError);
});

test("the served Calls view is the anchor commit's, never the working tree's", t => {
  const repo = mkdtempSync(path.join(tmpdir(), "cg-calls-anchor-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  const write = (source: { html: string; css: string; ts: string }) => {
    mkdirSync(path.join(repo, "public/activity"), { recursive: true });
    for (const part of ["html", "css", "ts"] as const) writeFileSync(path.join(repo, callsFiles[part]), source[part]);
    // A pin is accepted only when every served surface of its commit verifies.
    mkdirSync(path.join(repo, "public/ui/activity"), { recursive: true });
    for (const [name, bytes] of Object.entries(uiReleaseFiles({ files: { "activity/layout.css": ".layout{}", "activity/theme.css": ":root{}" }, activity: [] }))) writeFileSync(path.join(repo, "public/ui", name), bytes);
  };
  const commit = () => { git("add", "-A"); git("commit", "-qm", "release"); return git("rev-parse", "HEAD"); };
  const first = { html: "<section>Calls</section>", css: "section{margin:0}", ts: "const first: number = 1;" };
  write(first);
  const boot = commit();
  write({ ...first, ts: "const second: number = 2;" });
  const next = commit();
  t.after(useDashboardSource({ repo, boot }));
  t.after(() => rmSync(path.join(gatewayRoot(), "activity-calls-release.json"), { force: true }));
  const assets = createCallsViewAssets();
  const original = assets.current();
  assert.equal(original.revision, buildCallsView(first).revision);
  write({ ...first, ts: "globalThis.edited = true;" });
  assert.equal(assets.current(), original, "an uncommitted edit is not served");
  pinDashboardAnchor(gatewayRoot(), callsReleaseSession, next);
  assert.match(assets.current().script, /const second\s+= 2;/);
  assert.equal(assets.script(original.revision), original.script);
});
