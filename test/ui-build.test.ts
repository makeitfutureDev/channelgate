// The versioned dashboard's build (scripts/build-ui.ts, `npm run build:ui`; `--check` runs inside
// `npm run check:types`): ui/ sources become public/ui modules and a generated release.json that
// the store's own validator accepts. Every case builds a scratch tree, never this checkout.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.js";
import { buildUi, markerFor } from "../scripts/build-ui.ts";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function tree(files: Record<string, string>) {
  const root = tempDir("cg-ui-build-");
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write("ui/security.json", '{ "securityEpoch": 0 }\n');
  for (const [file, text] of Object.entries(files)) write(file, text);
  return { root, write, read: (file: string) => readFileSync(path.join(root, file), "utf8"), has: (file: string) => existsSync(path.join(root, file)) };
}

const page = (view: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ view, label: view.toUpperCase(), order: 1, paths: [view], requires: [], ...extra });

// A nested Activity page: settings/general imports a view that imports two kit modules; one of
// them is also imported by the page directly, and one module has no stylesheet.
const nested = {
  "ui/kit/dom.ts": 'export const h = (tag: "div") => document.createElement(tag);\n',
  "ui/kit/store.ts": 'import { h } from "./dom.ts";\nexport const box = () => h("div");\n',
  "ui/views/panel.ts": 'import { h } from "../kit/dom.ts";\nimport { box } from "../kit/store.ts";\nexport const panel = () => [h("div"), box()];\n',
  "ui/activity/pages/settings/general.ts": 'import { box } from "../../../kit/store.ts";\nimport { panel } from "../../../views/panel.ts";\nexport const mount = (root: HTMLElement) => root.append(box(), ...panel());\n',
  "ui/activity/pages/settings/general.page.json": page("general", { paths: ["settings", "settings/general"] }),
  "ui/contracts/settings.ts": "export interface Settings { theme: string }\n",
  "public/ui/kit/kit.css": ":root { --gap: 4px; }\n",
  "public/ui/kit/dom.css": ".dom { margin: 0; }\n",
  "public/ui/views/panel.css": ".panel { padding: 0; }\n",
  "public/ui/activity/pages/settings/general.css": ".general { color: inherit; }\n",
};

test("build writes each module with its marker and a release.json the validator accepts; --check then passes", () => {
  const t = tree(nested);
  const built = buildUi(t.root);
  assert.ok(built.written.includes("public/ui/kit/dom.js") && built.written.includes("public/ui/release.json"));
  const dom = t.read("public/ui/kit/dom.js");
  assert.ok(dom.startsWith(markerFor("ui/kit/dom.ts")), "the marker names the source");
  assert.doesNotMatch(dom, /: "div"/, "types are erased");
  assert.match(t.read("public/ui/kit/store.js"), /from "\.\/dom\.js"/, "a relative .ts import becomes .js");
  assert.ok(t.has("public/ui/contracts/settings.js"), "a type-only contract still compiles to an (empty) module");

  const manifest = JSON.parse(t.read("public/ui/release.json"));
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.securityEpoch, 0);
  assert.deepEqual(manifest.admin.pages, []);
  assert.equal(manifest.activity.pages.length, 1);
  assert.equal(manifest.activity.pages[0].entry, "activity/pages/settings/general.js");
  assert.deepEqual(Object.keys(manifest.files), [
    "activity/pages/settings/general.css", "activity/pages/settings/general.js", "contracts/settings.js", "kit/dom.css",
    "kit/dom.js", "kit/kit.css", "kit/store.js", "views/panel.css", "views/panel.js",
  ], "every release file but the manifest, in path order");
  assert.equal(built.release.manifest.activity.pages[0].view, "general");

  const again = buildUi(t.root, { check: true });
  assert.equal(again.release.revision, built.release.revision);
  assert.deepEqual(again.written, []);
  assert.deepEqual(buildUi(t.root).written, [], "a second build writes nothing");
});

test("a page's styles are kit.css first, then the sibling stylesheets of its static import closure, dependencies first", () => {
  const t = tree(nested);
  const manifest = buildUi(t.root).release.manifest;
  assert.deepEqual(manifest.activity.pages[0].styles, [
    "kit/kit.css", "kit/dom.css", "views/panel.css", "activity/pages/settings/general.css",
  ], "kit/store.ts has no stylesheet; kit/dom.css is listed once although two modules import it");
  assert.deepEqual(manifest.activity.pages[0].paths, ["settings", "settings/general"]);
});

test("a dynamic import is not part of a page's style closure", () => {
  const t = tree({
    ...nested,
    "ui/activity/pages/settings/general.ts": 'export const mount = async () => (await import("../../../views/panel.ts")).panel();\n',
  });
  assert.deepEqual(buildUi(t.root).release.manifest.activity.pages[0].styles, ["kit/kit.css", "activity/pages/settings/general.css"]);
});

// kit/modules.ts is the one module the release validator lets hold a computed import().
test("literal relative .ts specifiers become .js; a computed import() is left as written, with no helper", () => {
  const t = tree({
    "ui/kit/dom.ts": 'export const h = 1;\n',
    "ui/kit/modules.ts": [
      'import { h } from "./dom.ts";',
      'export { h as again } from "./dom.ts";',
      'export const lazy = () => import("./dom.ts");',
      'export const load = (entry: string) => import("../" + entry);',
      "",
    ].join("\n"),
  });
  buildUi(t.root);
  const js = t.read("public/ui/kit/modules.js");
  assert.match(js, /import \{ h \} from "\.\/dom\.js";/, "a static import");
  assert.match(js, /export \{ h as again \} from "\.\/dom\.js";/, "a re-export");
  assert.match(js, /import\("\.\/dom\.js"\)/, "a literal dynamic import");
  assert.match(js, /import\("\.\.\/" \+ entry\)/, "the computed import is unchanged");
  assert.doesNotMatch(js, /__rewriteRelativeImportExtension|\bthis\b|\.ts"/, "no rewrite helper and no .ts specifier is left");
});

test("--check fails on drift: an edited source, a missing module and a stale manifest", () => {
  const t = tree(nested);
  buildUi(t.root);
  t.write("ui/kit/dom.ts", 'export const h = (tag: "div") => document.createElement(tag.toLowerCase());\n');
  assert.throws(() => buildUi(t.root, { check: true }), /Regenerate public\/ui\/kit\/dom\.js with npm run build:ui/);
  buildUi(t.root);
  rmSync(path.join(t.root, "public/ui/views/panel.js"));
  assert.throws(() => buildUi(t.root, { check: true }), /Regenerate public\/ui\/views\/panel\.js/);
  buildUi(t.root);
  t.write("public/ui/views/panel.css", ".panel { padding: 1px; }\n");
  assert.throws(() => buildUi(t.root, { check: true }), /Regenerate public\/ui\/release\.json/, "a stylesheet's hash is in the manifest");
});

test("an orphaned generated module fails --check, and the build removes it", () => {
  const t = tree(nested);
  buildUi(t.root);
  t.write("public/ui/views/old.js", markerFor("ui/views/old.ts") + "export {};\n");
  assert.throws(() => buildUi(t.root, { check: true }), /Remove obsolete generated public\/ui\/views\/old\.js/);
  const built = buildUi(t.root);
  assert.deepEqual(built.removed, ["public/ui/views/old.js"]);
  assert.equal(t.has("public/ui/views/old.js"), false);
  buildUi(t.root, { check: true });
});

test("a hand-written file is never overwritten, and a hand-written module with no source is refused", () => {
  const t = tree(nested);
  t.write("public/ui/kit/dom.js", "export const h = () => null;\n");
  assert.throws(() => buildUi(t.root), /A hand-written public\/ui\/kit\/dom\.js already exists/);
  assert.equal(t.read("public/ui/kit/dom.js"), "export const h = () => null;\n");
  assert.equal(t.has("public/ui/release.json"), false, "nothing is written when the build refuses");

  const u = tree({});
  u.write("public/ui/kit/extra.js", "export {};\n");
  assert.throws(() => buildUi(u.root), /public\/ui\/kit\/extra\.js is hand-written/);
});

test("page declarations: view is the file name, requires is a list, the page needs its module, and the store's rules apply", () => {
  const base = { "ui/activity/pages/x.ts": "export {};\n" };
  assert.throws(() => buildUi(tree({ ...base, "ui/activity/pages/x.page.json": page("y") }).root), /must declare the view "x"/);
  assert.throws(() => buildUi(tree({ ...base, "ui/activity/pages/x.page.json": page("x", { requires: null }) }).root), /requires is a list/);
  assert.throws(() => buildUi(tree({ ...base, "ui/activity/pages/x.page.json": page("x", { entry: "kit/dom.js" }) }).root), /unknown key "entry"/);
  assert.throws(() => buildUi(tree({ "ui/activity/pages/x.page.json": page("x") }).root), /has no page module ui\/activity\/pages\/x\.ts/);
  assert.throws(() => buildUi(tree({ ...base, "ui/activity/pages/x.page.json": page("x", { requires: ["nope"] }) }).root), /requires an unknown feature "nope"/);
  assert.throws(() => buildUi(tree({ ...base, "ui/activity/pages/x.page.json": page("x", { paths: ["api"] }) }).root), /is reserved/);
  assert.throws(() => buildUi(tree({ "ui/kit/x.ts": "export {};\n", "ui/kit/x.page.json": page("x") }).root), /live under ui\/activity\/ or ui\/admin-pages\//);
  const admin = buildUi(tree({ "ui/admin-pages/users.ts": "export {};\n", "ui/admin-pages/users.page.json": page("users", { requires: ["admin"] }) }).root);
  assert.deepEqual(admin.release.manifest.admin.pages.map(p => [p.view, p.entry, p.requires]), [["users", "admin-pages/users.js", ["admin"]]]);
});

test("the security epoch comes from ui/security.json, which must hold exactly that", () => {
  const t = tree({});
  t.write("ui/security.json", '{ "securityEpoch": 3 }\n');
  assert.equal(buildUi(t.root).release.epoch, 3);
  t.write("ui/security.json", '{ "securityEpoch": -1 }\n');
  assert.throws(() => buildUi(t.root), /ui\/security\.json must be exactly/);
});

test("this checkout's release is current", () => {
  const built = buildUi(repoRoot, { check: true });
  assert.equal(built.release.manifest.schema, 1);
});
