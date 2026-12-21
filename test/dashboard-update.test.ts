import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { explainDashboardChanges } from "../src/gateway/dashboard-diff.ts";
import { applyDashboardUpdate, isDashboardOnlyUpdate, moveDashboardCheckout, prepareDashboardUpdate, withDashboardCheckout } from "../src/gateway/dashboard-update.ts";
import { activityLayout, activityLayoutFile, activityThemeCss, buildActivityLayout } from "../src/web/activity-layout.ts";
import { adminVersion, createAdminAssets } from "../src/web/admin-assets.ts";
import { buildCallsView } from "../src/web/calls-view-assets.ts";
import { callsFiles, dashboardState, KEEP_ANCHORS, pinDashboardAnchor, readDashboardView, recentAdminSources, recordServedAnchors, servedAnchors,
  useDashboardSource } from "../src/web/dashboard-release.ts";
import { anchoredUiSource, createUiAssets, uiRevision, uiViewHealth } from "../src/web/ui-assets.ts";
import { UI_API_VERSION } from "../src/web/ui-contract.ts";
import { asMap, uiReleaseFiles } from "./ui-release-fixture.ts";

const SESSION = "boot";
const layoutName = activityLayoutFile.slice("public/ui/".length);
// A release holding only the common Activity stylesheet, as a commit before any page ships.
const themeFile = { "activity/theme.css": ":root{}" };
const layoutRelease = (css: string) => uiReleaseFiles({ files: { [layoutName]: css, ...themeFile }, activity: [] });
const layoutRevision = uiRevision(asMap(layoutRelease(".layout{}")));
const shell = '<!--ASSET_IMPORTMAP--><link href="/styles.css?v={{ASSET_V}}">';

// A checkout with every served dashboard surface, booted (served) at its first commit.
function fixture(t: TestContext) {
  const repo = mkdtempSync(path.join(tmpdir(), "cg-dashboard-git-"));
  const root = mkdtempSync(path.join(tmpdir(), "cg-dashboard-root-"));
  t.after(() => { for (const dir of [repo, root]) rmSync(dir, { recursive: true, force: true }); });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "deployment"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  const write = (file: string, value: string) => { mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); writeFileSync(path.join(repo, file), value); };
  const read = (file: string) => readFileSync(path.join(repo, file), "utf8");
  const commit = () => { git("add", "."); git("commit", "-qm", "fixture"); return git("rev-parse", "HEAD"); };
  const initial = { ts: 'const fixture: string = "A";', css: ".a{}", html: "<div>A</div>" };
  for (const key of Object.keys(callsFiles) as (keyof typeof callsFiles)[]) write(callsFiles[key], initial[key]);
  // The common Activity stylesheet ships in the versioned release, with its manifest.
  for (const [name, bytes] of Object.entries(layoutRelease(".layout{}"))) write(`public/ui/${name}`, String(bytes));
  write("public/index.html", shell); write("public/styles.css", ".alpha{}"); write("public/app.js", "// app A");
  write("public/login.html", "<form>{{ASSET_V}}</form>"); write("public/login.js", "// sign in"); write("public/passkeys.js", "// passkeys");
  write("src/server.js", "// server");
  for (const record of ["CHANGELOG.md", "FEATURES.md", "TEST-PLAN.md"]) write(record, `# ${record}\n`);
  const oldRevision = commit();
  write(callsFiles.html, "<div>B</div>");
  const targetRevision = commit();
  git("reset", "-q", "--hard", oldRevision);
  let boot = oldRevision;
  const restore = useDashboardSource({ repo, boot });
  t.after(restore);
  // A new daemon process booted from `commit` (its session stays SESSION for these fixtures).
  const reboot = (commit: string) => { boot = commit; useDashboardSource({ repo, boot }); };
  const ui = createUiAssets({ anchorSource: anchoredUiSource(root, SESSION) });
  // What the daemon's /api/health reports, computed by the real store from the served anchor.
  const health = (session = SESSION) => readDashboardView(view => ({
    ok: true, instanceId: "daemon", revision: boot, dashboard: dashboardState(root, session),
    callsView: { session, revision: buildCallsView(view.calls()).revision },
    adminView: { session, revision: adminVersion(view.admin()) },
    activityLayout: { session, revision: buildActivityLayout(view.activityLayout()).revision },
    uiView: uiViewHealth(ui, session),
  }), root, session);
  const admin = createAdminAssets(() => readDashboardView(view => view.admin(), root, SESSION), () => recentAdminSources(root));
  const served = () => readDashboardView(view => view.calls(), root, SESSION);
  return { repo, root, git, write, read, commit, initial, oldRevision, targetRevision, health, admin, served, ui, reboot };
}

type Fixture = ReturnType<typeof fixture>;
const ops = (f: Fixture, extra: Partial<Parameters<typeof applyDashboardUpdate>[2]> = {}): Parameters<typeof applyDashboardUpdate>[2] => ({
  phase: () => {},
  publishAt: (_revision, publish) => publish(),
  checkout: async () => { f.git("merge", "-q", "--ff-only", f.targetRevision); },
  restore: async () => { f.git("reset", "-q", "--keep", f.oldRevision); },
  test: async () => {},
  health: async () => f.health(),
  fetchAdmin: async (name, version) => f.admin.asset(name, version) ?? "",
  fetchUi: async (revision, name) => f.ui.file(revision, name)?.bytes ?? Buffer.alloc(0),
  ...extra,
});

test("only existing regular Calls assets qualify, rollback to equivalent content does not strand the next update", t => {
  const f = fixture(t);
  assert.ok(isDashboardOnlyUpdate(f.repo, f.oldRevision, f.targetRevision));
  const release = prepareDashboardUpdate(f.repo, f.oldRevision, f.targetRevision, f.health());
  assert.ok(release);
  assert.equal(release.previous.anchor, f.oldRevision);
  assert.equal(release.candidate.anchor, f.targetRevision);
  const reasons: string[] = [];
  assert.equal(prepareDashboardUpdate(f.repo, f.oldRevision, f.targetRevision, {}, f.root, reason => reasons.push(reason)), null);
  assert.equal(prepareDashboardUpdate(f.repo, f.oldRevision, f.targetRevision,
    { ...f.health(), callsView: { session: SESSION, revision: "wrong" } }, f.root, reason => reasons.push(reason)), null);
  assert.match(reasons.join("\n"), /does not report which commit[\s\S]*do not match their anchor/);
  f.git("reset", "-q", "--hard", f.targetRevision);
  f.write(callsFiles.html, f.initial.html);
  const back = f.commit();
  assert.equal(isDashboardOnlyUpdate(f.repo, f.oldRevision, back), false);
  assert.ok(isDashboardOnlyUpdate(f.repo, f.oldRevision, back, true));
  f.write("backend.js", "// changed");
  assert.equal(isDashboardOnlyUpdate(f.repo, f.oldRevision, f.commit(), true), false);
});

for (const mode of ["success", "validation failure", "changed instance", "rollback failure"]) {
  test(`dashboard checkout, publication and rollback: ${mode}`, async t => {
    const f = fixture(t);
    const ctx = { ...f, baselineHealth: f.health(), uiRelease: prepareDashboardUpdate(f.repo, f.oldRevision, f.targetRevision, f.health())! };
    assert.deepEqual(ctx.uiRelease.modules, []);
    let healthReads = 0, restores = 0;
    const result = await applyDashboardUpdate(f.root, ctx, ops(f, {
      test: async () => {
        // The checkout moved; what is served did not.
        assert.equal(f.git("rev-parse", "HEAD"), f.targetRevision);
        assert.deepEqual(f.served(), f.initial);
        assert.deepEqual(f.health(), ctx.baselineHealth);
        if (mode === "validation failure" || mode === "rollback failure") throw new Error("validation failed");
      },
      restore: async () => {
        restores++;
        if (mode === "rollback failure") throw new Error("checkout unavailable");
        f.git("reset", "-q", "--keep", f.oldRevision);
      },
      health: async () => ({ ...f.health(), instanceId: ++healthReads === 1 && mode === "changed instance" ? "other" : "daemon" }),
    }));
    assert.equal(result.result, mode === "success" ? "updated" : mode === "rollback failure" ? "failed" : "rolled_back");
    assert.equal(restores, mode === "success" ? 0 : 1);
    assert.equal(f.served().html, mode === "success" ? "<div>B</div>" : f.initial.html);
    assert.equal(f.health().dashboard.anchor, mode === "success" ? f.targetRevision : f.oldRevision);
    assert.equal(result.patch.runningRevision, f.oldRevision);
  });
}

test("publication fetches each changed admin module back and rolls back when the served bytes differ", async t => {
  const f = fixture(t);
  f.git("reset", "-q", "--hard", f.targetRevision);
  f.write("public/app.js", "// app B");
  f.write("public/styles.css", ".beta{}");
  const target = f.commit();
  f.git("reset", "-q", "--hard", f.oldRevision);
  const uiRelease = prepareDashboardUpdate(f.repo, f.oldRevision, target, f.health())!;
  assert.deepEqual(uiRelease.modules, ["app.js", "styles.css"]);
  const fetched: string[] = [];
  for (const forged of [true, false]) {
    const result = await applyDashboardUpdate(f.root, { oldRevision: f.oldRevision, targetRevision: target, baselineHealth: f.health(), uiRelease }, ops(f, {
      checkout: async () => { f.git("merge", "-q", "--ff-only", target); },
      fetchAdmin: async (name, version) => {
        fetched.push(`${name}@${version}`);
        const bytes = f.admin.asset(name, version) ?? "";
        return forged && version === uiRelease.candidate.revisions.adminView ? bytes + "// stale cache" : bytes;
      },
    }));
    assert.equal(result.result, forged ? "rolled_back" : "updated");
    assert.equal(f.admin.current().source["app.js"], forged ? "// app A" : "// app B");
  }
  assert.ok(fetched.includes(`app.js@${uiRelease.previous.revisions.adminView}`), "a rollback verifies the restored modules");
  assert.ok(fetched.includes(`styles.css@${uiRelease.candidate.revisions.adminView}`));
});

test("admin and Calls changes activate as one release while sign-in and server-imported changes require a full update", t => {
  const f = fixture(t);
  const before = f.oldRevision;
  f.write("public/styles.css", ".beta{}");
  f.write(callsFiles.ts, "const second: number = 2;");
  const candidate = f.commit();
  assert.ok(isDashboardOnlyUpdate(f.repo, before, candidate));
  assert.equal(prepareDashboardUpdate(f.repo, before, candidate, { ...f.health(), adminView: undefined }), null);
  const update = prepareDashboardUpdate(f.repo, before, candidate, f.health())!;
  assert.equal(update.previous.source.admin["styles.css"], ".alpha{}");
  assert.equal(update.candidate.source.admin["styles.css"], ".beta{}");
  assert.equal(update.candidate.source.calls.ts, "const second: number = 2;");
  pinDashboardAnchor(f.root, SESSION, candidate);
  assert.equal(f.admin.current().source["styles.css"], ".beta{}");
  assert.equal(f.served().ts, "const second: number = 2;");
  for (const name of ["public/subscription-ui.js", "public/login.js", "src/server.js"]) {
    f.write(name, "// changed");
    const after = f.commit();
    assert.equal(isDashboardOnlyUpdate(f.repo, candidate, after), false, name);
    f.git("reset", "-q", "--hard", candidate);
  }
});

test("the Teams doctor module ships on the dashboard path", t => {
  const f = fixture(t);
  f.write("public/admin-teams-doctor.js", "export const doctor = 1;");
  const added = f.commit();
  f.write("public/admin-teams-doctor.js", "export const doctor = 2;");
  const changed = f.commit();
  assert.equal(isDashboardOnlyUpdate(f.repo, added, changed), true);
  // A daemon booted with the module accepts the edited one as its pin.
  useDashboardSource({ repo: f.repo, boot: added });
  pinDashboardAnchor(f.root, SESSION, changed);
  assert.equal(f.health().dashboard.anchor, changed);
  assert.equal(f.admin.current().source["admin-teams-doctor.js"], "export const doctor = 2;");
});

test("the admin router ships on the dashboard path now that the server no longer imports it", t => {
  const f = fixture(t);
  f.write("public/admin-routes.js", 'export const ADMIN_VIEWS = { dashboard: { path: "/overview" } };');
  const added = f.commit();
  f.write("public/admin-routes.js", 'export const ADMIN_VIEWS = { dashboard: { path: "/overview" }, roi: { path: "/roi" } };');
  const changed = f.commit();
  assert.deepEqual(explainDashboardChanges(f.repo, added, changed), { changes: { calls: false, admin: true, ui: false } });
  useDashboardSource({ repo: f.repo, boot: added });
  pinDashboardAnchor(f.root, SESSION, changed);
  assert.equal(f.health().dashboard.anchor, changed);
  assert.match(f.admin.current().source["admin-routes.js"], /roi/);
  // Its removal still needs the ordinary update, like every deleted admin module.
  f.git("rm", "-q", "public/admin-routes.js");
  assert.equal(isDashboardOnlyUpdate(f.repo, changed, f.commit()), false);
});

for (const interference of ["dirty file", "new commit", "different branch"]) {
  test(`dashboard activation preserves concurrent checkout changes: ${interference}`, async t => {
    const f = fixture(t);
    const branch = f.git("symbolic-ref", "--short", "HEAD");
    const uiRelease = prepareDashboardUpdate(f.repo, f.oldRevision, f.targetRevision, f.health())!;
    let actualHead = "";
    const result = await applyDashboardUpdate(f.root, { ...f, baselineHealth: f.health(), uiRelease }, ops(f, {
      checkout: () => moveDashboardCheckout(f.repo, f.oldRevision, f.targetRevision, branch),
      restore: () => moveDashboardCheckout(f.repo, f.targetRevision, f.oldRevision, branch, true),
      publishAt: (rev, publish) => withDashboardCheckout(f.repo, rev, branch, publish),
      test: async () => {
        if (interference === "different branch") f.git("switch", "-q", "-c", "other-work");
        else f.write(callsFiles.css, "/* concurrent */");
        if (interference === "new commit") f.commit();
        actualHead = f.git("rev-parse", "HEAD");
      },
      health: async () => { throw new Error("guard should run before activation"); },
    }));
    assert.equal(result.result, "failed");
    assert.match(result.patch.candidateError ?? "", /preserving concurrent work/);
    assert.deepEqual(f.served(), f.initial);
    assert.equal(f.git("rev-parse", "HEAD"), actualHead);
    if (interference === "different branch") assert.equal(f.git("symbolic-ref", "--short", "HEAD"), "other-work");
    else assert.equal(f.read(callsFiles.css), "/* concurrent */");
  });
}

test("browser-only typed modules ship at their .js URL and new modules require a complete pair", t => {
  const f = fixture(t);
  f.write("ui/admin/admin-ui-test.ts", 'export const title: string = "Test";');
  const incomplete = f.commit();
  assert.equal(isDashboardOnlyUpdate(f.repo, f.oldRevision, incomplete), false);
  f.write("public/admin-ui-test.js", 'export const title = "Test";');
  const complete = f.commit();
  assert.equal(isDashboardOnlyUpdate(f.repo, f.oldRevision, complete), true);
  f.write("ui/admin/admin-routes.ts", 'export const path = "/test";');
  f.write("public/admin-routes.js", 'export const path = "/test";');
  assert.equal(isDashboardOnlyUpdate(f.repo, complete, f.commit()), false);
});

test("the common Activity stylesheet can release alone and must match its serving session", t => {
  const f = fixture(t);
  for (const [name, bytes] of Object.entries(layoutRelease(".top{color:blue}"))) f.write(`public/ui/${name}`, String(bytes));
  const target = f.commit();
  assert.equal(isDashboardOnlyUpdate(f.repo, f.oldRevision, target), true);
  assert.equal(prepareDashboardUpdate(f.repo, f.oldRevision, target, { ...f.health(), activityLayout: { session: "other", revision: "x" } }), null);
  const release = prepareDashboardUpdate(f.repo, f.oldRevision, target, f.health());
  assert.equal(release?.candidate.source.activityLayout, ".top{color:blue}");
  assert.notEqual(release?.candidate.revisions.activityLayout, release?.previous.revisions.activityLayout);
  assert.equal(release?.candidate.revisions.callsView, release?.previous.revisions.callsView);
  assert.throws(() => buildActivityLayout("/* </style> */"), /Invalid Activity layout/);
});

test("a candidate without the shared Activity theme is refused before it is pinned", t => {
  const f = fixture(t);
  // A release whose manifest no longer lists the theme, and the theme deleted: the diff alone is
  // dashboard-only, but the legacy Activity pages inline that file.
  for (const [name, bytes] of Object.entries(uiReleaseFiles({ files: { [layoutName]: ".layout{}" }, activity: [] }))) f.write(`public/ui/${name}`, String(bytes));
  f.git("rm", "-q", "public/ui/activity/theme.css");
  const target = f.commit();
  assert.equal(isDashboardOnlyUpdate(f.repo, f.oldRevision, target), true);
  const reasons: string[] = [];
  assert.equal(prepareDashboardUpdate(f.repo, f.oldRevision, target, f.health(), f.root, why => reasons.push(why)), null);
  assert.match(reasons.join("\n"), /failed verification: public\/ui\/activity\/theme\.css is missing/);
  // And a pin to it is refused by the daemon too.
  pinDashboardAnchor(f.root, SESSION, target);
  assert.equal(f.health().dashboard.refused, true);
  assert.match(f.health().dashboard.error ?? "", /theme\.css is missing/);
});

test("the shared Activity stylesheets are read on their own, so an unreadable release file elsewhere leaves them served", t => {
  const f = fixture(t);
  f.write("public/ui/activity/x.css", ".x{}\n");
  f.git("add", ".");
  f.git("update-index", "--chmod=+x", "public/ui/activity/x.css");
  f.git("commit", "-qm", "executable release file");
  const executable = f.git("rev-parse", "HEAD");
  f.reboot(executable);
  assert.throws(() => readDashboardView(view => view.ui(), f.root, SESSION), /not a regular file/);
  const styles = readDashboardView(view => ({ layout: activityLayout(view).css, theme: activityThemeCss(view) }), f.root, SESSION);
  assert.deepEqual(styles, { layout: ".layout{}", theme: ":root{}" });
  assert.equal(f.health().activityLayout.revision, buildActivityLayout(".layout{}").revision);
});

test("a working-tree edit after checkout never changes what is served", t => {
  const f = fixture(t);
  const before = f.health();
  for (const file of ["public/app.js", "public/index.html", callsFiles.ts, activityLayoutFile, "public/login.js"]) {
    f.write(file, "/* edited in place, not committed */");
  }
  assert.deepEqual(f.health(), before);
  assert.equal(f.admin.asset("app.js"), "// app A");
  f.git("merge", "-q", "--ff-only", f.targetRevision);
  assert.deepEqual(f.health(), before, "a checkout of another commit is not served either");
});

test("a pin outside the boot commit's dashboard-only descendants is refused, served from boot and skipped by prepare", t => {
  const f = fixture(t);
  f.write("src/server.js", "// server B");
  f.write(callsFiles.html, "<div>forged</div>");
  const forged = f.commit();
  pinDashboardAnchor(f.root, SESSION, forged);
  const health = f.health();
  assert.equal(health.dashboard.anchor, f.oldRevision);
  assert.equal(health.dashboard.refused, true);
  assert.match(health.dashboard.error ?? "", /not a dashboard-only change/);
  assert.deepEqual(f.served(), f.initial);
  const reasons: string[] = [];
  assert.doesNotThrow(() => assert.equal(prepareDashboardUpdate(f.repo, f.oldRevision, f.targetRevision, health, f.root, reason => reasons.push(reason)), null));
  assert.match(reasons[0], /refused its pinned dashboard/);
  // A pin that cannot be read, or names something else, is refused the same way.
  writeFileSync(path.join(f.root, "activity-calls-release.json"), "{");
  assert.equal(f.health().dashboard.refused, true);
  pinDashboardAnchor(f.root, SESSION, f.oldRevision);
  assert.equal(f.health().dashboard.refused, undefined);
  // A pin written for another daemon process is not this one's.
  pinDashboardAnchor(f.root, "another-boot", f.targetRevision);
  assert.equal(f.health().dashboard.anchor, f.oldRevision);
});

test("a served anchor older than an up-to-date HEAD takes the dashboard path", async t => {
  const f = fixture(t);
  // A UI-only commit landed in the served checkout: HEAD already equals the upstream target.
  f.git("merge", "-q", "--ff-only", f.targetRevision);
  const head = f.targetRevision;
  const uiRelease = prepareDashboardUpdate(f.repo, head, head, f.health())!;
  assert.ok(uiRelease, "the served anchor is older than HEAD");
  assert.equal(uiRelease.previous.anchor, f.oldRevision);
  const branch = f.git("symbolic-ref", "--short", "HEAD");
  const result = await applyDashboardUpdate(f.root, { oldRevision: head, targetRevision: head, baselineHealth: f.health(), uiRelease }, ops(f, {
    checkout: () => moveDashboardCheckout(f.repo, head, head, branch),
    restore: () => moveDashboardCheckout(f.repo, head, head, branch, true),
    publishAt: (rev, publish) => withDashboardCheckout(f.repo, rev, branch, publish),
  }));
  assert.equal(result.result, "updated");
  assert.equal(f.health().dashboard.anchor, head);
  assert.equal(f.served().html, "<div>B</div>");
  const reasons: string[] = [];
  assert.equal(prepareDashboardUpdate(f.repo, head, head, f.health(), f.root, reason => reasons.push(reason)), null, "nothing is left to ship");
  assert.deepEqual(reasons, ["The gateway already serves the target commit's dashboards."]);
});

test("the last four served anchors persist, and a restarted store still answers their versions", t => {
  const f = fixture(t);
  recordServedAnchors(); // As the serving web app does.
  f.git("reset", "-q", "--hard", f.targetRevision);
  const versions = [f.admin.current().version];
  const anchors = [f.oldRevision];
  for (let i = 0; i < KEEP_ANCHORS + 1; i++) {
    f.write("public/app.js", `// app ${i}`);
    const anchor = f.commit();
    pinDashboardAnchor(f.root, SESSION, anchor);
    assert.equal(f.health().dashboard.anchor, anchor);
    versions.push(f.admin.current().version);
    anchors.push(anchor);
  }
  assert.deepEqual(servedAnchors(f.root), anchors.slice(-KEEP_ANCHORS).reverse()
    .map(anchor => ({ anchor, boot: f.oldRevision, version: versions[anchors.indexOf(anchor)], ui: layoutRevision })));
  assert.equal(statSync(path.join(f.root, "dashboard-anchors.json")).mode & 0o777, 0o600);
  // A new process booted from the checkout's HEAD: its own session, a fresh store, nothing in memory.
  useDashboardSource({ repo: f.repo, boot: anchors.at(-1)! });
  const restarted = createAdminAssets(() => readDashboardView(view => view.admin(), f.root, "next-boot"), () => recentAdminSources(f.root));
  assert.equal(restarted.current().version, versions.at(-1));
  for (const [i, version] of versions.entries()) {
    const kept = i >= versions.length - KEEP_ANCHORS;
    assert.equal(restarted.asset("app.js", version), kept ? (i === 0 ? "// app A" : `// app ${i - 1}`) : undefined, `version ${i}`);
  }
  // Sign-in files are the boot commit's whichever anchor a version came from.
  assert.equal(restarted.asset("login.js", versions.at(-1)), "// sign in");
});

test("a restart that also changes a sign-in file still answers the versions served before it", t => {
  const f = fixture(t);
  recordServedAnchors();
  const before = f.admin.current().version;
  f.git("reset", "-q", "--hard", f.targetRevision);
  f.write("public/app.js", "// app pinned");
  const pinned = f.commit();
  pinDashboardAnchor(f.root, SESSION, pinned);
  const pinnedVersion = f.admin.current().version;
  // Sign-in changes travel on the restart path: the next boot commit changes login.js and a server file.
  f.write("public/login.js", "// sign in v2");
  f.write("src/server.js", "// server v2");
  const nextBoot = f.commit();
  useDashboardSource({ repo: f.repo, boot: nextBoot });
  const restarted = createAdminAssets(() => readDashboardView(view => view.admin(), f.root, "next-boot"), () => recentAdminSources(f.root));
  assert.notEqual(restarted.current().version, pinnedVersion);
  // Each retained version is rebuilt with the boot commit that served it, sign-in files included.
  assert.equal(restarted.asset("app.js", before), "// app A");
  assert.equal(restarted.asset("login.js", before), "// sign in");
  assert.equal(restarted.asset("app.js", pinnedVersion), "// app pinned");
  assert.equal(restarted.asset("login.js", restarted.current().version), "// sign in v2");
  assert.deepEqual(servedAnchors(f.root), [{ anchor: nextBoot, boot: nextBoot, version: restarted.current().version, ui: layoutRevision },
    { anchor: pinned, boot: f.oldRevision, version: pinnedVersion, ui: layoutRevision }, { anchor: f.oldRevision, boot: f.oldRevision, version: before, ui: layoutRevision }]);
});

// A page of the versioned release, committed as the build will commit it: the typed source, its
// browser module, the page declaration, a stylesheet, the generated manifest and a browser test.
const pageModules = { "activity/pages/x.js": "export const mount = (root) => root.append(document.createElement(\"div\"));\n", "activity/x.css": ".x{}\n" };
function writeUiPage(f: Fixture, { epoch = 0, css = ".x{}\n" } = {}) {
  const release = uiReleaseFiles({ files: { ...pageModules, "activity/x.css": css, [layoutName]: ".layout{}", ...themeFile }, epoch });
  for (const [name, bytes] of Object.entries(release)) f.write(`public/ui/${name}`, String(bytes));
  f.write("ui/activity/pages/x.ts", "export const mount = (root: HTMLElement) => root.append(document.createElement(\"div\"));\n");
  f.write("ui/activity/pages/x.page.json", JSON.stringify({ view: "x", label: "X", order: 1, paths: ["x"], requires: [] }) + "\n");
}

test("a release of pages, styles, manifest, a browser test and the records ships on the dashboard path", async t => {
  const f = fixture(t);
  writeUiPage(f);
  f.write("test/x-ui-browser.test.ts", "// browser test\n");
  f.write("FEATURES.md", "# FEATURES.md\nA page.\n");
  const target = f.commit();
  f.git("reset", "-q", "--hard", f.oldRevision);
  const baseline = f.health();
  assert.deepEqual(baseline.uiView, { session: SESSION, revision: baseline.uiView.revision, api: UI_API_VERSION, epoch: 0 });
  assert.match(String(baseline.uiView.revision), /^[0-9a-f]{64}$/, "the layout-only release is served");
  const uiRelease = prepareDashboardUpdate(f.repo, f.oldRevision, target, baseline);
  assert.ok(uiRelease);
  assert.deepEqual(uiRelease.changes, { calls: false, admin: false, ui: true });
  assert.equal(uiRelease.previous.revisions.uiView, baseline.uiView.revision);
  const fetched: string[] = [];
  const result = await applyDashboardUpdate(f.root, { oldRevision: f.oldRevision, targetRevision: target, baselineHealth: baseline, uiRelease }, ops(f, {
    checkout: async () => { f.git("merge", "-q", "--ff-only", target); },
    fetchUi: async (revision, name) => { fetched.push(name); return f.ui.file(revision, name)!.bytes; },
  }));
  assert.equal(result.result, "updated");
  assert.equal(f.health().uiView.revision, uiRelease.candidate.revisions.uiView);
  // Publication verifies twice, each time every file of the release.
  const files = [layoutName, "activity/pages/x.js", "activity/theme.css", "activity/x.css", "release.json"];
  assert.deepEqual([...uiRelease.candidate.source.ui!.files.keys()].sort(), files);
  assert.deepEqual(fetched.sort(), [...files, ...files].sort());
});

// A change to the shared kit alone (its typed source, its built module and the regenerated
// manifest), as a kit-only commit is built: no page, stylesheet or server file moves.
test("a kit-only commit ships on the dashboard path, serves the new kit bytes under a new revision and keeps the old one", async t => {
  const f = fixture(t);
  const kitRelease = (format: string) => uiReleaseFiles({ files: { ...pageModules, "kit/format.js": format, [layoutName]: ".layout{}", ...themeFile } });
  const writeKit = (format: string, typed: string) => {
    for (const [name, bytes] of Object.entries(kitRelease(format))) f.write(`public/ui/${name}`, String(bytes));
    f.write("ui/kit/format.ts", typed);
  };
  const before = "export const format = (n) => String(n);\n";
  const after = "export const format = (n) => n.toLocaleString();\n";
  writeUiPage(f);
  writeKit(before, "export const format = (n: number) => String(n);\n");
  const page = f.commit();
  f.reboot(page);
  writeKit(after, "export const format = (n: number) => n.toLocaleString();\n");
  const target = f.commit();
  assert.deepEqual(f.git("diff", "--name-only", page, target).split("\n").sort(), ["public/ui/kit/format.js", "public/ui/release.json", "ui/kit/format.ts"]);
  const script = fileURLToPath(new URL("../scripts/check-ui-only.mjs", import.meta.url));
  assert.equal(execFileSync(process.execPath, [script, page], { cwd: f.repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(), "ui-only: yes (ui)");
  f.git("reset", "-q", "--hard", page);

  const baseline = f.health();
  const uiRelease = prepareDashboardUpdate(f.repo, page, target, baseline);
  assert.ok(uiRelease, "a kit-only change is a dashboard-only release");
  assert.deepEqual(uiRelease.changes, { calls: false, admin: false, ui: true });
  const result = await applyDashboardUpdate(f.root, { oldRevision: page, targetRevision: target, baselineHealth: baseline, uiRelease }, ops(f, {
    checkout: async () => { f.git("merge", "-q", "--ff-only", target); },
    restore: async () => { f.git("reset", "-q", "--keep", page); },
  }));
  assert.equal(result.result, "updated");
  const health = f.health();
  assert.equal(health.instanceId, baseline.instanceId, "no restart");
  assert.notEqual(health.uiView.revision, baseline.uiView.revision);
  assert.equal(health.uiView.revision, uiRelease.candidate.revisions.uiView);
  const served = f.ui.file(String(health.uiView.revision), "kit/format.js");
  assert.equal(served?.bytes.toString("utf8"), after);
  assert.equal(served?.type, "application/javascript; charset=utf-8");
  assert.equal(f.ui.file(String(baseline.uiView.revision), "kit/format.js")?.bytes.toString("utf8"), before, "the previous revision still answers");
});

test("an unpaired module, a server edit, an unrelated test, records alone or a dangling page take the full path", t => {
  const f = fixture(t);
  writeUiPage(f);
  const page = f.commit();
  f.reboot(page);
  assert.equal(f.health().uiView.epoch, 0);
  const refused = (change: () => void, reason: RegExp) => {
    change();
    const target = f.commit();
    const reasons: string[] = [];
    assert.equal(prepareDashboardUpdate(f.repo, page, target, f.health(), f.root, why => reasons.push(why)), null);
    assert.match(reasons.join("\n"), reason);
    f.git("reset", "-q", "--hard", page);
  };
  refused(() => f.write("public/ui/activity/pages/y.js", "export {};\n"), /changes more than the served dashboards/);
  refused(() => { f.write("ui/activity/pages/x.ts", "export {};\n"); f.write("src/server.js", "// server B"); }, /changes more than/);
  refused(() => { f.write("public/ui/activity/x.css", ".x{color:red}\n"); f.write("test/other.test.ts", "// unit test\n"); }, /changes more than/);
  // A browser test rides along with a page change, never alone.
  refused(() => f.write("test/x-ui-browser.test.ts", "// browser test\n"), /changes more than/);
  refused(() => f.write("FEATURES.md", "# records only\n"), /changes no served dashboard/);
  // Deleting a page's module pair passes the diff gate; the manifest still names it, so the
  // release fails validation.
  refused(() => { f.git("rm", "-q", "public/ui/activity/pages/x.js", "ui/activity/pages/x.ts"); }, /failed verification: .*lists a missing file activity\/pages\/x\.js/);
  // A delete of one half of a pair is not a dashboard change.
  refused(() => { f.git("rm", "-q", "public/ui/activity/pages/x.js"); }, /changes more than/);
});

test("a refused release or a lower security epoch takes the full path without an error", t => {
  const f = fixture(t);
  writeUiPage(f, { epoch: 2 });
  const secured = f.commit();
  f.reboot(secured);
  assert.equal(f.health().uiView.epoch, 2);
  writeUiPage(f, { epoch: 1, css: ".x{color:red}\n" });
  const lower = f.commit();
  const reasons: string[] = [];
  assert.equal(prepareDashboardUpdate(f.repo, secured, lower, f.health(), f.root, why => reasons.push(why)), null);
  assert.match(reasons.pop()!, /lower the dashboard release's security epoch/);
  writeUiPage(f, { epoch: 3, css: ".x{color:blue}\n" });
  assert.ok(prepareDashboardUpdate(f.repo, secured, f.commit(), f.health()), "a raised epoch ships");

  // The served commit's own release fails validation: health reports it and prepare declines.
  f.git("reset", "-q", "--hard", secured);
  f.write("public/ui/activity/x.css", ".tampered{}\n");
  const broken = f.commit();
  f.reboot(broken);
  const health = f.health();
  assert.equal(health.uiView.refused, true);
  assert.match(String(health.uiView.error), /wrong hash for activity\/x\.css/);
  writeUiPage(f, { epoch: 2, css: ".x{color:green}\n" });
  const fixed = f.commit();
  assert.doesNotThrow(() => assert.equal(prepareDashboardUpdate(f.repo, broken, fixed, health, f.root, why => reasons.push(why)), null));
  assert.match(reasons.pop()!, /refused its dashboard release: release\.json has the wrong hash/);
  // A daemon that does not report the release surface is not updated on this path.
  assert.equal(prepareDashboardUpdate(f.repo, broken, fixed, { ...health, uiView: undefined }), null);
});

test("served release bytes that differ from the release roll it back", async t => {
  const f = fixture(t);
  writeUiPage(f);
  const page = f.commit();
  f.reboot(page);
  writeUiPage(f, { css: ".x{color:red}\n" });
  const target = f.commit();
  f.git("reset", "-q", "--hard", page);
  const baseline = f.health();
  const uiRelease = prepareDashboardUpdate(f.repo, page, target, baseline)!;
  const result = await applyDashboardUpdate(f.root, { oldRevision: page, targetRevision: target, baselineHealth: baseline, uiRelease }, ops(f, {
    checkout: async () => { f.git("merge", "-q", "--ff-only", target); },
    restore: async () => { f.git("reset", "-q", "--keep", page); },
    // A stale cache or a forged daemon: one file of the new release comes back different.
    fetchUi: async (revision, name) => {
      const bytes = f.ui.file(revision, name)!.bytes;
      return revision === uiRelease.candidate.revisions.uiView && name.endsWith(".css") ? Buffer.concat([bytes, Buffer.from(" ")]) : bytes;
    },
  }));
  assert.equal(result.result, "rolled_back");
  assert.match(result.patch.candidateError ?? "", /served dashboard release does not match/);
  assert.equal(f.health().dashboard.anchor, page);
  assert.equal(f.health().uiView.revision, uiRelease.previous.revisions.uiView);
});

test("a failed epoch-raising release rolls back to the previous release, which is still served", async t => {
  const f = fixture(t);
  writeUiPage(f);
  const page = f.commit();
  f.reboot(page);
  writeUiPage(f, { epoch: 1, css: ".x{color:red}\n" });
  const target = f.commit();
  f.git("reset", "-q", "--hard", page);
  const baseline = f.health();
  const uiRelease = prepareDashboardUpdate(f.repo, page, target, baseline)!;
  assert.ok(uiRelease, "a raised epoch ships on the dashboard path");
  const previous = uiRelease.previous.revisions.uiView!;
  const result = await applyDashboardUpdate(f.root, { oldRevision: page, targetRevision: target, baselineHealth: baseline, uiRelease }, ops(f, {
    checkout: async () => { f.git("merge", "-q", "--ff-only", target); },
    restore: async () => { f.git("reset", "-q", "--keep", page); },
    fetchUi: async (revision, name) => {
      const bytes = f.ui.file(revision, name)?.bytes ?? Buffer.alloc(0);
      return revision === uiRelease.candidate.revisions.uiView && name === "release.json" ? Buffer.concat([bytes, Buffer.from(" ")]) : bytes;
    },
  }));
  assert.equal(result.result, "rolled_back");
  assert.equal(f.health().uiView.revision, previous);
  assert.equal(f.health().uiView.epoch, 0);
  // The served revision still answers its files after the higher epoch was seen.
  for (const name of ["release.json", "activity/pages/x.js", "activity/x.css"]) assert.ok(f.ui.file(previous, name), name);
});

test("check-ui-only reports a dashboard-only commit and names the first path of any other", t => {
  const f = fixture(t);
  const script = fileURLToPath(new URL("../scripts/check-ui-only.mjs", import.meta.url));
  const run = (base: string) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [script, base], { cwd: f.repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() };
    } catch (error) {
      const failed = error as { status: number; stdout: string };
      return { code: failed.status, out: String(failed.stdout).trim() };
    }
  };
  // A commit of `ui/` release sources only (typed source, page declaration, built module,
  // stylesheet and manifest) names the one surface it changes.
  writeUiPage(f);
  f.commit();
  assert.deepEqual(run("HEAD~1"), { code: 0, out: "ui-only: yes (ui)" });
  f.write("test/x-ui-browser.test.ts", "// browser test\n");
  f.write("public/styles.css", ".beta{}");
  f.commit();
  assert.deepEqual(run(f.oldRevision), { code: 0, out: "ui-only: yes (admin, ui)" });
  f.write("src/server.js", "// server B");
  f.commit();
  assert.deepEqual(run("HEAD~1"), { code: 1, out: "ui-only: no (src/server.js)" });
  f.write("FEATURES.md", "# records only\n");
  f.commit();
  assert.deepEqual(run("HEAD~1"), { code: 1, out: "ui-only: no (no served dashboard changes)" });
  assert.equal(run("no-such-ref").code, 2);
});
