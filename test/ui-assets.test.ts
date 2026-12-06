import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { activityLayoutFile } from "../src/gateway/dashboard-diff.ts";
import { callsFiles, pinDashboardAnchor, recordServedAnchors, servedAnchors, useDashboardSource } from "../src/web/dashboard-release.ts";
import { anchoredUiSource, buildUiRelease, createUiAssets, moduleSpecifiers, UI_RELEASE_MAX_BYTES, uiRevision, uiViewHealth,
  type UiAnchorSource } from "../src/web/ui-assets.ts";
import { UI_API_VERSION } from "../src/web/ui-contract.ts";
import { asMap, fixtureModules, uiReleaseFiles } from "./ui-release-fixture.ts";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function memorySource(initial: Record<string, string | Uint8Array>) {
  let files = asMap(initial);
  const source: UiAnchorSource & { set(next: Record<string, string | Uint8Array>): void } = {
    current: () => ({ anchor: "memory", files }),
    previous: () => [],
    set(next) { files = asMap(next); },
  };
  return source;
}

test("the revision is deterministic: the same files in any order, and any changed byte changes it", () => {
  const files = uiReleaseFiles();
  const a = buildUiRelease(asMap(files));
  const b = buildUiRelease(new Map([...asMap(files)].reverse()));
  assert.equal(a.revision, b.revision);
  assert.match(a.revision, /^[0-9a-f]{64}$/);
  assert.equal(a.revision, uiRevision(asMap(files)));
  const changed = buildUiRelease(asMap(uiReleaseFiles({ files: { ...fixtureModules, "activity/x.css": ".x { color: red; }\n" } })));
  assert.notEqual(changed.revision, a.revision);
  assert.equal(a.epoch, 0);
  assert.deepEqual(a.manifest.activity.pages.map(page => page.view), ["x"]);
  assert.equal(a.files.get("activity/pages/x.js")?.type, "application/javascript; charset=utf-8");
});

test("a release is refused for each unsafe or inconsistent file", () => {
  const page = (body: string) => uiReleaseFiles({ files: { ...fixtureModules, "activity/pages/x.js": body } });
  const cases: [string, Record<string, string | Uint8Array>, RegExp][] = [
    ["non-literal import()", page('const name = "./y.js";\nexport const load = () => import(name);\n'), /string literal/],
    ["template import()", page("export const load = () => import(`./y.js`);\n"), /string literal/],
    ["absolute specifier", page('import "/ui/kit/dom.js";\n'), /not a relative path/],
    ["schemed specifier", page('export const load = () => import("https://example.invalid/x.js");\n'), /not a relative path/],
    ["data specifier", page('import "data:text/javascript,alert(1)";\n'), /not a relative path/],
    ["bare specifier", page('export * from "cg-ui/kit/dom.js";\n'), /not a relative path/],
    ["import outside the release", page('import "../../../app.js";\n'), /not a module of this release/],
    // A regular expression where only a parser can tell it from a division hides nothing.
    ["import() behind a regex after a block", page('export const mount = () => {};\n{}\n/\'/; import("https://evil.invalid/" + globalThis.x); //\'\n'), /ambiguous/],
    ["import() behind a regex after an if head", page("export const mount = () => {};\nif (globalThis.a) /'/.test(globalThis.b); import(globalThis.x); //'\n"), /string literal/],
    ["import() behind a regex after a for await head", page("for await (const a of globalThis.b) /'/.test(a); import(globalThis.x); //'\n"), /string literal/],
    ["import() behind a division after ++", page("let a = 1;\na++ / 2; import(globalThis.x); //\n"), /ambiguous/],
    ["import() behind a division after of", page("let of = 4;\nof / 2; import(globalThis.x); //\n"), /ambiguous/],
    ["import() behind a regex after export default", page("export default /'/; import(globalThis.x); //'\n"), /string literal/],
    ["import() behind a regex in a spread typeof", page("export const a = [...typeof /'/]; import(globalThis.x); //'\n"), /string literal/],
    ["import of a missing module", page('import { a } from "./missing.js";\n'), /not a module of this release/],
    ["import of a stylesheet", page('import "../x.css";\n'), /not a module of this release/],
    ["missing style", uiReleaseFiles({ activity: [{ view: "x", styles: ["activity/none.css"] }] }), /missing style/],
    ["missing entry", uiReleaseFiles({ activity: [{ view: "x", entry: "activity/pages/none.js" }] }), /missing entry/],
    ["reserved view", uiReleaseFiles({ activity: [{ view: "api" }] }), /reserved/],
    ["reserved icon view", uiReleaseFiles({ activity: [{ view: "icon-large" }] }), /reserved/],
    ["reserved path", uiReleaseFiles({ activity: [{ view: "x", paths: ["calls/abc/thread"] }] }), /reserved/],
    ["unknown requires", uiReleaseFiles({ activity: [{ view: "x", requires: ["sudo"] }] }), /unknown feature/],
    ["duplicate path", uiReleaseFiles({ activity: [{ view: "x" }, { view: "y", paths: ["x"] }] }), /twice/],
    ["closing script tag", page('export const s = "</script>";\n'), /closing script or style/],
    ["closing style tag", uiReleaseFiles({ files: { ...fixtureModules, "activity/x.css": "/* </STYLE */" } }), /closing script or style/],
    ["non-UTF-8 bytes", uiReleaseFiles({ files: { ...fixtureModules, "activity/x.css": Uint8Array.from([0x2e, 0x78, 0xff, 0x7b, 0x7d]) } }), /not UTF-8/],
    ["size cap", uiReleaseFiles({ files: { ...fixtureModules, "activity/big.css": "a".repeat(UI_RELEASE_MAX_BYTES) } }), /exceeds/],
    ["unlisted file", { ...uiReleaseFiles(), "kit/extra.js": "export {};\n" }, /does not list kit\/extra\.js/],
    ["wrong hash", { ...uiReleaseFiles(), "kit/dom.js": "export const el = 1;\n" }, /wrong hash/],
    ["no manifest", { ...fixtureModules }, /no release\.json/],
    ["future schema", uiReleaseFiles({ manifest: { schema: 2 } }), /schema 1/],
    ["negative epoch", uiReleaseFiles({ epoch: -1 }), /securityEpoch/],
    ["not a release path", { ...uiReleaseFiles(), "secret/../x.js": "" }, /not a release path/],
  ];
  for (const [name, files, reason] of cases) assert.throws(() => buildUiRelease(asMap(files)), reason, name);
});

test("only the kit's loader, kit/modules.js, may import a computed module", () => {
  const loader = 'export const loadModule = (spec) => import(spec);\nexport const loadTemplate = () => import(`./dom.js`);\n';
  const kit = (name: string) => uiReleaseFiles({ files: { ...fixtureModules, [name]: loader } });
  const release = buildUiRelease(asMap(kit("kit/modules.js")));
  assert.ok(release.files.has("kit/modules.js"));
  // The same module anywhere else in the release is refused, a kit sibling and a page included.
  for (const name of ["kit/loader.js", "kit/modules/x.js", "views/modules.js", "activity/pages/x.js"]) {
    assert.throws(() => buildUiRelease(asMap(kit(name))), /string literal/, name);
  }
  // The loader's literal imports still stay inside the release.
  const escape = 'export const loadModule = (spec) => import(spec);\nexport const away = () => import("https://example.invalid/x.js");\n';
  assert.throws(() => buildUiRelease(asMap(uiReleaseFiles({ files: { ...fixtureModules, "kit/modules.js": escape } }))), /not a relative path/);
  assert.deepEqual(moduleSpecifiers(loader, { computed: true }), []);
  assert.throws(() => moduleSpecifiers(loader), /string literal/);
});

test("an admin page may claim only paths the server answers with the admin shell", () => {
  const admin = (paths: string[]) => asMap(uiReleaseFiles({ admin: [{ view: "ops", paths }] }));
  const release = buildUiRelease(admin(["ops", "ops/runs", "activity", "overview"]));
  assert.deepEqual(release.manifest.admin.pages[0].paths, ["ops", "ops/runs", "activity", "overview"]);
  // A digit first, another router's address and the sign-in paths would reach a 404, another router
  // or the sign-in page on a refresh or a deep link, never the page.
  for (const item of ["2fa", "approve", "f/x", "activity/x", "resume", "file-editor", "login", "api", "api/x", "ui", "mcp/skills",
    "conversation-settings", "activity-sign-in", "internal/x"]) {
    assert.throws(() => buildUiRelease(admin([item])), /not served by the admin shell/, item);
  }
});

test("module specifiers match a real parser's on every module in this repository", () => {
  const { parse } = createRequire(import.meta.url)("acorn");
  const files = execFileSync("git", ["ls-files", "public/*.js", "public/**/*.js", "src/**/*.js", "scripts/*.mjs"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n").filter(Boolean);
  assert.ok(files.length > 100);
  for (const file of files) {
    const source = readFileSync(path.join(repoRoot, file), "utf8");
    let ast;
    try { ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true }); } catch { continue; }
    const expected: string[] = [];
    let nonLiteral = false;
    const visit = (node: { type?: unknown; source?: { type: string; value?: unknown } } | null) => {
      if (!node || typeof node.type !== "string") return;
      if ((node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") && node.source) {
        expected.push(String(node.source.value));
      }
      if (node.type === "ImportExpression") {
        if (node.source?.type === "Literal" && typeof node.source.value === "string") expected.push(node.source.value);
        else nonLiteral = true;
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach(visit);
        else if (child && typeof child === "object") visit(child as never);
      }
    };
    visit(ast as never);
    if (nonLiteral) assert.throws(() => moduleSpecifiers(source), /string literal/, file);
    else assert.deepEqual(moduleSpecifiers(source).sort(), expected.sort(), file);
  }
  // A division after a call or a property named like a statement keyword is still a division.
  assert.deepEqual(moduleSpecifiers('const a = f(1) / 2; const b = c.if(1) / d.return / 3; import("./x.js");\n'), ["./x.js"]);
  // Text that only looks like an import is not one.
  assert.deepEqual(moduleSpecifiers('const a = { import: 1 }; a.import("x"); // import "y"\nconst s = "import(z)"; const r = /import("w")/;\nconst t = `${"import(q)"}`;\n'), []);
  assert.deepEqual(moduleSpecifiers('import from from "./f.js";\nimport { from } from "./g.js";\nexport { a as b } from "./h.js";\nexport * as n from "./i.js";\n'),
    ["./f.js", "./g.js", "./h.js", "./i.js"]);
});

test("a raised security epoch drops older revisions, which then answer nothing", () => {
  const source = memorySource(uiReleaseFiles({ epoch: 0 }));
  const store = createUiAssets({ anchorSource: source });
  const first = store.current()!;
  const changes: (string | null)[] = [];
  store.onChange(release => changes.push(release?.revision ?? null));
  // A release in the same epoch keeps the previous revision for open tabs.
  source.set(uiReleaseFiles({ epoch: 0, files: { ...fixtureModules, "activity/x.css": ".x{}" } }));
  const second = store.current()!;
  assert.ok(store.file(first.revision, "kit/dom.js"));
  assert.equal(store.epochOf(first.revision), 0);
  assert.equal(store.pageFor("x")?.view, "x");
  assert.equal(store.pageFor("nowhere"), undefined);
  source.set(uiReleaseFiles({ epoch: 1, files: { ...fixtureModules, "activity/x.css": ".x{color:red}" } }));
  const third = store.current()!;
  assert.equal(third.epoch, 1);
  for (const revoked of [first, second]) {
    assert.equal(store.file(revoked.revision, "kit/dom.js"), undefined);
    assert.equal(store.epochOf(revoked.revision), undefined);
  }
  assert.ok(store.file(third.revision, "kit/dom.js"));
  assert.deepEqual(changes, [second.revision, third.revision]);
  // A refused anchor is reported, never served, and leaves retained revisions in place.
  source.set({ ...uiReleaseFiles(), "kit/dom.js": "tampered" });
  assert.throws(() => store.current(), /wrong hash/);
  assert.deepEqual(uiViewHealth(store, "s"), { session: "s", refused: true, error: "release.json has the wrong hash for kit/dom.js" });
  assert.ok(store.file(third.revision, "kit/dom.js"));
  // No release at all is not a refusal.
  source.set({});
  assert.deepEqual(uiViewHealth(store, "s"), { session: "s", revision: null, api: UI_API_VERSION, epoch: 0 });
});

test("a rollback below a raised security epoch keeps serving the release it returns to", () => {
  const before = uiReleaseFiles({ epoch: 0 });
  const source = memorySource(before);
  const store = createUiAssets({ anchorSource: source });
  const a = store.current()!;
  source.set(uiReleaseFiles({ epoch: 1, files: { ...fixtureModules, "activity/x.css": ".x{color:red}" } }));
  const b = store.current()!;
  assert.equal(store.file(a.revision, "release.json"), undefined, "the raised epoch revokes the older revision");
  // The updater rolls the candidate back: the previous anchor is served again, whole.
  source.set(before);
  assert.equal(store.current()?.revision, a.revision);
  assert.ok(store.file(a.revision, "release.json"));
  assert.equal(store.epochOf(a.revision), 0);
  assert.ok(store.file(b.revision, "release.json"), "a revision at or above the served epoch stays retained");
});

// The common Activity stylesheet lives in the release; a pinned commit must carry it to verify.
const withLayout = (files: Record<string, string | Uint8Array>) => ({ ...files, [activityLayoutFile.slice("public/ui/".length)]: ".layout{}", "activity/theme.css": ":root{}" });

// A checkout whose dashboards the store serves from verified Git objects.
function gitFixture(t: TestContext) {
  const repo = mkdtempSync(path.join(tmpdir(), "cg-ui-git-"));
  const root = mkdtempSync(path.join(tmpdir(), "cg-ui-root-"));
  t.after(() => { for (const dir of [repo, root]) rmSync(dir, { recursive: true, force: true }); });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "deployment"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  const write = (file: string, value: string | Uint8Array) => { mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); writeFileSync(path.join(repo, file), value); };
  const release = (files: Record<string, string | Uint8Array>) => {
    rmSync(path.join(repo, "public/ui"), { recursive: true, force: true });
    for (const [name, bytes] of Object.entries(files)) write(`public/ui/${name}`, bytes);
  };
  const commit = () => { git("add", "-A"); git("commit", "-qm", "fixture"); return git("rev-parse", "HEAD"); };
  for (const file of Object.values(callsFiles)) write(file, "/* calls */");
  write("public/index.html", '<!--ASSET_IMPORTMAP--><link href="/styles.css?v={{ASSET_V}}">');
  write("public/login.html", "<form></form>"); write("public/login.js", "// sign in"); write("public/passkeys.js", "// passkeys");
  return { repo, root, git, write, release, commit };
}

test("retained releases survive a restart: a new store answers the revisions persisted in dashboard-anchors.json", t => {
  const f = gitFixture(t);
  recordServedAnchors(); // As the serving web app does.
  f.release(uiReleaseFiles({ files: withLayout(fixtureModules) }));
  const boot = f.commit();
  const restore = useDashboardSource({ repo: f.repo, boot });
  t.after(restore);
  const store = createUiAssets({ anchorSource: anchoredUiSource(f.root, "boot") });
  const a = store.current()!;
  f.release(uiReleaseFiles({ files: withLayout({ ...fixtureModules, "activity/x.css": ".x{color:blue}" }) }));
  const pinned = f.commit();
  pinDashboardAnchor(f.root, "boot", pinned);
  const b = store.current()!;
  assert.notEqual(a.revision, b.revision);
  // A release that changes only public/ui keeps its own entry beside the boot commit's.
  assert.deepEqual(servedAnchors(f.root).map(entry => [entry.anchor, entry.ui]), [[pinned, b.revision], [boot, a.revision]]);

  // A new process booted from the pinned commit, with an empty store.
  useDashboardSource({ repo: f.repo, boot: pinned });
  const restarted = createUiAssets({ anchorSource: anchoredUiSource(f.root, "next-boot") });
  assert.equal(restarted.current()?.revision, b.revision);
  assert.equal(restarted.file(a.revision, "activity/x.css")?.bytes.toString(), ".x { color: inherit; }\n");
  assert.equal(restarted.file(b.revision, "activity/x.css")?.bytes.toString(), ".x{color:blue}");

  // A release that revokes the older ones: after the next restart they are gone.
  f.release(uiReleaseFiles({ epoch: 2, files: withLayout({ ...fixtureModules, "activity/x.css": ".x{color:green}" }) }));
  const revoking = f.commit();
  pinDashboardAnchor(f.root, "next-boot", revoking);
  const c = restarted.current()!;
  useDashboardSource({ repo: f.repo, boot: revoking });
  const again = createUiAssets({ anchorSource: anchoredUiSource(f.root, "third-boot") });
  assert.equal(again.current()?.revision, c.revision);
  assert.equal(again.file(a.revision, "kit/dom.js"), undefined);
  assert.equal(again.file(b.revision, "kit/dom.js"), undefined);
});

test("a symlink or a commit without a release folder is never served", t => {
  const f = gitFixture(t);
  const none = f.commit();
  const restore = useDashboardSource({ repo: f.repo, boot: none });
  t.after(restore);
  const store = createUiAssets({ anchorSource: anchoredUiSource(f.root, "boot") });
  assert.equal(store.current(), null);
  f.release(uiReleaseFiles());
  execFileSync("ln", ["-s", "../../src/server.js", path.join(f.repo, "public/ui/kit/link.js")]);
  useDashboardSource({ repo: f.repo, boot: f.commit() });
  const linked = createUiAssets({ anchorSource: anchoredUiSource(f.root, "boot") });
  assert.throws(() => linked.current(), /not a regular file/);
});
