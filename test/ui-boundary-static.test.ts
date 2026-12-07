// The versioned dashboard's boundary (scripts/static-ui-boundary.mjs, run by `npm run check:static`):
// the server never imports the dashboard, a release source loads only its neighbours, uses no HTML
// string sink, worker or browser storage, names no chat system, its stylesheets import nothing, and
// a frozen legacy dashboard file stays frozen. Fixtures are source TEXT; nothing here is executed.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.js";

const rule = await import("../scripts/static-ui-boundary.mjs");
const { LEGACY_BASELINE_FILE, findServerImports, findReleaseImports, findAdminPrefixImports, findBannedApis, findChatSystemLiterals,
  findChatSystemInJson, findReleaseFileProblems, findFrozenChanges, readLegacyBaseline, scanUiBoundary } = rule;
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const sources = new Set(["ui/kit/dom.ts", "ui/kit/modules.ts", "ui/contracts/boot.ts", "ui/views/panel.ts", "public/ui/kit/dom.js"]);
const has = (file: string) => sources.has(file);

function tree(files: Record<string, string>) {
  const root = tempDir("cg-ui-boundary-");
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write(LEGACY_BASELINE_FILE, '{ "frozen": {} }\n');
  for (const [file, text] of Object.entries(files)) write(file, text);
  return { root, write };
}

test("(a) server code importing ui/ or public/ui/ fails, statically, dynamically or as a type outside ui/contracts/", () => {
  assert.equal(findServerImports("src/web/x.ts", 'import { h } from "../../ui/kit/dom.ts";\n').length, 1);
  assert.match(findServerImports("src/gateway/y.js", 'export const f = () => import("../../public/ui/kit/dom.js");\n')[0], /^src\/gateway\/y\.js:1: imports public\/ui\/kit\/dom\.js/);
  assert.equal(findServerImports("scripts/z.mjs", 'export * from "../ui/views/panel.ts";\n').length, 1);
  assert.equal(findServerImports("src/web/x.ts", 'import type { H } from "../../ui/kit/dom.ts";\n').length, 1, "a type import is allowed from ui/contracts/ only");
  assert.equal(findServerImports("src/web/x.ts", 'import { type Boot } from "../../ui/contracts/boot.ts";\n').length, 1, "this form still loads the module at run time");
});

test("(a) passes: `import type` from ui/contracts/ in src/, the build script, and anything else", () => {
  assert.deepEqual(findServerImports("src/web/activity-boot.ts", 'import type { ActivityBoot } from "../../ui/contracts/boot.ts";\nexport type { Feed } from "../../ui/contracts/feed.ts";\n'), []);
  assert.deepEqual(findServerImports("scripts/build-ui.ts", 'import { x } from "../ui/kit/dom.ts";\n'), []);
  assert.deepEqual(findServerImports("src/web/x.ts", 'import { uiAssets } from "./ui-assets.ts";\nconst p = "ui/kit/dom.ts";\n'), []);
});

test("(b) a release source loads only relative literal specifiers that resolve to a release source", () => {
  const one = (text: string, file = "ui/views/panel.ts") => findReleaseImports(file, text, has);
  assert.match(one("export const load = (x: string) => import(x);\n")[0], /^ui\/views\/panel\.ts:1: import\(\) must name its module with a string literal/);
  assert.match(one('export const load = () => import("https://example.invalid/x.js");\n')[0], /imports "https:\/\/example\.invalid\/x\.js"/);
  assert.equal(one('import "//example.invalid/x.js";\n').length, 1);
  assert.equal(one('import { h } from "/ui/kit/dom.js";\n').length, 1);
  assert.equal(one('import { h } from "cg-ui/kit/dom.js";\n').length, 1, "cg-ui/ is the admin shell's prefix, not a release module's");
  assert.equal(one('import { z } from "zod";\n').length, 1);
  assert.equal(one('import { x } from "../../src/web/ui-contract.ts";\n').length, 1, "a release source never reaches server code");
  assert.equal(one('import { x } from "../admin/admin-ui-x.ts";\n').length, 1, "nor the legacy admin modules");
  assert.equal(one('import { x } from "./missing.ts";\n').length, 1);
  assert.deepEqual(one('import { h } from "../kit/dom.ts";\nimport { m } from "../kit/dom.js";\nimport type { Boot } from "../contracts/boot.ts";\n'), []);
  assert.deepEqual(one("export const loadModule = (spec: string) => import(spec);\n", "ui/kit/modules.ts"), [], "the kit's own loader");
  // A template literal is never a string literal, with or without substitutions, as the release
  // validator reads it (test/ui-assets.test.ts): computed everywhere but in the kit's loader.
  assert.match(one("export const load = () => import(`../kit/dom.js`);\n")[0], /import\(\) must name its module with a string literal/);
  assert.match(one("export const load = (x: string) => import(`../kit/${x}.js`);\n")[0], /import\(\) must name its module with a string literal/);
  assert.deepEqual(one("export const loadModule = () => import(`../kit/dom.js`);\n", "ui/kit/modules.ts"), []);
});

test("(b) passes: the admin dashboard names a release module through the cg-ui/ prefix; a missing one fails", () => {
  assert.deepEqual(findAdminPrefixImports("public/app.js", 'import { h } from "cg-ui/kit/dom.js";\nconst m = await import("cg-ui/kit/dom.js");\n', has), []);
  assert.equal(findAdminPrefixImports("ui/admin/admin-ui-x.ts", 'import { p } from "cg-ui/views/nope.js";\n', has).length, 1);
  assert.equal(findAdminPrefixImports("public/app.js", 'import { p } from "cg-ui/../app.js";\n', has).length, 1);
});

test("(c) HTML string sinks, eval, new Function and handler or style attributes fail", () => {
  const banned = (text: string) => findBannedApis("ui/kit/x.ts", text);
  assert.match(banned("export const set = (el: HTMLElement, s: string) => { el.innerHTML = s; };\n")[0], /^ui\/kit\/x\.ts:1: innerHTML \(an HTML string sink\)/);
  assert.equal(banned('export const set = (el: HTMLElement, s: string) => { el["outerHTML"] = s; };\n').length, 1);
  assert.equal(banned("export const set = (el: HTMLElement, s: string) => Object.assign(el, { innerHTML: s });\n").length, 1);
  assert.equal(banned('export const set = (el: HTMLElement, s: string) => el.insertAdjacentHTML("beforeend", s);\n').length, 1);
  assert.equal(banned("document.write('x');\n").length, 1);
  assert.equal(banned("eval('1');\n").length, 1);
  assert.equal(banned("export const f = new Function('return 1');\n").length, 1);
  assert.equal(banned('export const f = (el: Element) => el.setAttribute("onclick", "x");\n').length, 1);
  assert.equal(banned('export const f = (el: Element) => el.setAttribute("style", "color: red");\n').length, 1);
  assert.deepEqual(banned('export const f = (el: Element, name: string) => { el.setAttribute("class", "x"); el.setAttribute(name, "y"); el.style.setProperty("--x", "1"); };\n'), []);
});

test("(c) localStorage, sessionStorage, indexedDB and the other storage APIs fail", () => {
  const banned = (text: string) => findBannedApis("ui/activity/x.ts", text);
  assert.match(banned('localStorage.setItem("k", "v");\n')[0], /localStorage \(browser storage\)/);
  assert.equal(banned('window.sessionStorage.getItem("k");\n').length, 1);
  assert.equal(banned('indexedDB.open("db");\n').length, 1);
  assert.equal(banned('caches.open("c");\n').length, 1);
  assert.equal(banned('document.cookie = "a=b";\n').length, 1);
  assert.equal(banned('navigator.serviceWorker.register("/sw.js");\n').length, 1);
});

test("(c) workers and new URL(…, import.meta.url) fail; a type name alone does not", () => {
  const banned = (text: string) => findBannedApis("ui/views/x.ts", text);
  assert.match(banned('export const w = new Worker("./w.js");\n')[0], /Worker is not allowed/);
  assert.equal(banned('export const w = new SharedWorker("./w.js");\n').length, 1);
  assert.match(banned('export const u = new URL("./w.js", import.meta.url);\n')[0], /new URL\(…, import\.meta\.url\)/);
  assert.deepEqual(banned("export let w: Worker | undefined;\nexport type S = Storage;\n"), [], "types are erased first");
  assert.deepEqual(banned('export const u = new URL("/x", location.origin);\n'), []);
});

test("(d) a chat system's name in a string fails, in code, in a type and in a page declaration", () => {
  const named = (text: string) => findChatSystemLiterals("ui/activity/x.ts", text);
  assert.match(named('export const p = "slack";\n')[0], /names the chat system "slack"/);
  assert.match(named("export const label = `Open in Google Chat`;\n")[0], /"Google Chat"/);
  assert.equal(named('export type P = "msteams" | "other";\n').length, 1);
  assert.equal(named('export const u = "https://app.slack.com/client";\n').length, 1);
  assert.equal(named('export const u = `${base}/Microsoft Teams`;\n').length, 1);
  assert.deepEqual(named('export const slackness = "slackline-free text"; // slack in a comment\n'), [], "a longer word, a comment and an identifier are not names");
  assert.equal(findChatSystemInJson("ui/activity/pages/x.page.json", '{"view":"x","label":"Slack settings"}').length, 1);
});

test("(e) @import in a public/ui stylesheet and </style in any release file fail; (b) a module needs its marker and source", () => {
  assert.match(findReleaseFileProblems("public/ui/kit/kit.css", '.a {}\n@import url("x.css");\n', has)[0], /^public\/ui\/kit\/kit\.css:2: @import is not allowed/);
  assert.equal(findReleaseFileProblems("public/ui/kit/kit.css", ".a { content: '</style>'; }\n", has).length, 1);
  assert.deepEqual(findReleaseFileProblems("public/ui/kit/kit.css", ".a { color: red; }\n", has), []);
  assert.deepEqual(findReleaseFileProblems("public/ui/kit/dom.js", "// Generated from ui/kit/dom.ts by npm run build:ui.\nexport {};\n", has), []);
  assert.equal(findReleaseFileProblems("public/ui/kit/dom.js", "export {};\n", has).length, 1, "hand-written");
  assert.equal(findReleaseFileProblems("public/ui/kit/gone.js", "// Generated from ui/kit/gone.ts by npm run build:ui.\nexport {};\n", has).length, 1, "its source is gone");
});

test("(f) a changed frozen legacy module fails; an unchanged one passes; a gone one asks for its entry to go", () => {
  const legacy = "export const page = () => 'legacy';\n";
  const t = tree({ "src/web/legacy-page.js": legacy });
  const sha256 = createHash("sha256").update(legacy).digest("hex");
  const frozen = readLegacyBaseline(JSON.stringify({ frozen: { "src/web/legacy-page.js": { sha256, page: "subscriptions", reason: "replaced by the kit page" } } }));
  assert.deepEqual(findFrozenChanges(t.root, frozen), []);
  t.write("src/web/legacy-page.js", legacy + "// a fix in the wrong copy\n");
  const [message] = findFrozenChanges(t.root, frozen);
  assert.match(message, /src\/web\/legacy-page\.js is frozen: its release replacement subscriptions has shipped, so build the behaviour there, under ui\//);
  assert.match(message, /record its new sha256 in scripts\/ui-legacy-baseline\.json and state the reason in the pull request/);
  assert.match(findFrozenChanges(t.root, { "src/web/gone.js": { sha256, page: "x", reason: "r" } })[0], /but gone: remove its entry/);
  assert.throws(() => readLegacyBaseline(JSON.stringify({ frozen: { "src/web/legacy-page.js": { sha256, page: "subscriptions", reason: " " } } })), /a stated reason/);
});

test("the tree scan applies every rule, and wires the baseline", () => {
  const legacy = "export const old = 1;\n";
  const t = tree({
    "src/web/x.ts": 'import { h } from "../../ui/kit/dom.ts";\n',
    "ui/kit/dom.ts": 'export const h = (el: HTMLElement, s: string) => { el.innerHTML = s; return "slack"; };\n',
    "ui/activity/pages/x.page.json": '{"view":"x","label":"Google Chat"}',
    "public/ui/kit/kit.css": '@import "y.css";\n',
    "public/app.js": 'import { h } from "cg-ui/kit/dom.js";\n',
    "src/web/legacy.js": legacy,
  });
  t.write(LEGACY_BASELINE_FILE, JSON.stringify({ frozen: { "src/web/legacy.js": { sha256: "0".repeat(64), page: "x", reason: "replaced" } } }));
  const errors = scanUiBoundary(t.root).join("\n");
  for (const expected of [/src\/web\/x\.ts:1: imports ui\/kit\/dom\.ts/, /ui\/kit\/dom\.ts:1: innerHTML/, /ui\/kit\/dom\.ts:1: names the chat system "slack"/,
    /x\.page\.json: names the chat system "Google Chat"/, /kit\.css:1: @import/, /public\/app\.js:1: imports "cg-ui\/kit\/dom\.js"/, /src\/web\/legacy\.js is frozen/]) {
    assert.match(errors, expected);
  }
});

// The older Activity page and automation board are frozen: each entry names a release page or view
// that exists, and only frozen files and the two routes that serve the no-release fallback import
// one, so no live feature still depends on a frozen file.
test("the legacy dashboard files are frozen behind existing release replacements", () => {
  const frozen: Record<string, { page: string }> = readLegacyBaseline(readFileSync(path.join(repoRoot, LEGACY_BASELINE_FILE), "utf8"));
  for (const file of ["src/web/activity-page.js", "src/web/automation-board.js", "src/web/skills-page.js", "public/activity/call-history.ts"]) {
    assert.ok(frozen[file], `${file} is frozen`);
  }
  for (const [file, { page }] of Object.entries(frozen)) {
    assert.match(page, /^ui\/(?:activity|views)\/.+\.ts$/, `${file} names its release replacement`);
    assert.ok(existsSync(path.join(repoRoot, page)), `${file}: ${page} exists`);
  }
  const fallbackRoutes = new Set(["src/web/activity.js", "src/web/app.js"]);
  const code = (dir: string): string[] => readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((item) => {
    const rel = `${dir}/${item.name}`;
    return item.isDirectory() ? code(rel) : /\.(?:js|ts)$/.test(item.name) ? [rel] : [];
  });
  for (const file of code("src")) {
    if (frozen[file] || fallbackRoutes.has(file)) continue;
    for (const { specifier } of rule.moduleReferences(file, readFileSync(path.join(repoRoot, file), "utf8"))) {
      if (!specifier?.startsWith(".")) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      assert.ok(!frozen[target], `${file} imports the frozen ${target}; build on its release replacement instead`);
    }
  }
});

test("this checkout passes the boundary", () => {
  assert.deepEqual(scanUiBoundary(repoRoot), []);
});

test("the admin shell loads the kit through literal cg-ui/ specifiers, so (b) proves each one exists", () => {
  const references = rule.moduleReferences("public/app.js", readFileSync(path.join(repoRoot, "public/app.js"), "utf8"));
  const kit = references.filter((reference: { specifier: string | null }) => reference.specifier?.startsWith("cg-ui/"))
    .map((reference: { specifier: string }) => reference.specifier);
  assert.deepEqual([...new Set(kit)].sort(), ["cg-ui/kit/modules.js", "cg-ui/kit/page.js", "cg-ui/kit/styles.js", "cg-ui/views/automation-attention.js", "cg-ui/views/automation-board.js"]);
  assert.equal(references.filter((reference: { specifier: string | null; dynamic: boolean }) => reference.dynamic && reference.specifier === null).length, 0,
    "no computed import() the rule cannot check");
});
