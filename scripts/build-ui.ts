// Build the versioned dashboard release (public/ui, served at /ui/<rev>/ by src/web/ui-assets.ts)
// from its sources. `npm run build:ui` writes; `node scripts/build-ui.ts --check` (part of
// `npm run check:types`) only compares and fails on any difference.
//
//   ui/(kit|views|activity|admin-pages|contracts)/**/<m>.ts  -> public/ui/<same>/<m>.js, transpiled
//       (ESNext modules, ES2023) with a marker line; relative `.ts` imports become `.js`.
//   ui/activity/**/<view>.page.json, ui/admin-pages/**/<view>.page.json + ui/security.json
//       -> public/ui/release.json: every page with its entry (the sibling module) and its styles
//       (kit/kit.css first, then the sibling .css of every module in the entry's static import
//       closure, dependencies before dependents), the security epoch and every file's sha256.
//
// Stylesheets are hand-written public/ui/**/<m>.css. The generated release is validated with the
// store's own validator (buildUiRelease) before anything is written. The build never overwrites a
// hand-written file; a generated module whose source is gone is removed (and fails --check).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { buildUiRelease, type UiRelease } from "../src/web/ui-assets.ts";
import { UI_DATA_FILE, UI_MANIFEST, UI_RELEASE_DIR, UI_SERVED_PATH, uiModulePair } from "../src/web/ui-release-paths.ts";

export const UI_AREAS = ["kit", "views", "activity", "admin-pages", "contracts"] as const;
export const UI_SECURITY_FILE = "ui/security.json";
// The first line of every generated module: `// Generated from ui/<m>.ts by npm run build:ui.`
export const UI_MARKER = "// Generated from ui/";
export const markerFor = (source: string) => `// Generated from ${source} by npm run build:ui.\n`;
// The stylesheet every page loads first, when the release has one.
export const KIT_STYLES = "kit/kit.css";

// Which dashboard a page fragment belongs to, by its area.
const SECTIONS: Record<string, "activity" | "admin"> = { activity: "activity", "admin-pages": "admin" };
const FRAGMENT_KEYS = ["view", "label", "order", "paths", "requires"];

export interface UiBuildResult {
  release: UiRelease;
  // Paths (repository-relative) written or removed; empty under --check.
  written: string[];
  removed: string[];
}

const posix = (file: string) => file.split(path.sep).join("/");
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// Every file below `dir` (repository-relative), sorted; none when it does not exist.
function filesBelow(root: string, dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const item of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = posix(path.join(rel, item.name));
      if (item.isDirectory()) walk(child);
      else out.push(child);
    }
  };
  if (existsSync(path.join(root, dir))) walk(dir);
  return out.sort();
}

// A relative `.ts` specifier written as a string literal becomes `.js`: `./x.ts` -> `./x.js`.
const rewriteSpecifier = (factory: ts.NodeFactory, node: ts.Expression): ts.Expression =>
  ts.isStringLiteral(node) && /^\.\.?\//.test(node.text) && node.text.endsWith(".ts")
    ? factory.createStringLiteral(node.text.slice(0, -3) + ".js")
    : node;

// Rewrites the relative `.ts` specifiers of import/export declarations and of literal import()
// calls. TypeScript's own rewriteRelativeImportExtensions would also wrap a COMPUTED import() in a
// `__rewriteRelativeImportExtension` helper that reads `this` at module scope (which the static
// check refuses and which a release module has no need for: a computed import names a .js path
// from release.json). A computed import() is therefore left exactly as written.
const rewriteRelativeImports: ts.TransformerFactory<ts.SourceFile> = context => {
  const f = context.factory;
  const visit = (node: ts.Node): ts.Node => {
    if (ts.isImportDeclaration(node)) {
      return f.updateImportDeclaration(node, node.modifiers, node.importClause, rewriteSpecifier(f, node.moduleSpecifier), node.attributes);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      return f.updateExportDeclaration(node, node.modifiers, node.isTypeOnly, node.exportClause, rewriteSpecifier(f, node.moduleSpecifier), node.attributes);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
      const updated = ts.visitEachChild(node, visit, context);
      const [first, ...rest] = updated.arguments;
      return f.updateCallExpression(updated, updated.expression, updated.typeArguments, [rewriteSpecifier(f, first), ...rest]);
    }
    return ts.visitEachChild(node, visit, context);
  };
  return file => ts.visitNode(file, visit) as ts.SourceFile;
};

function transpile(source: string, text: string): string {
  const result = ts.transpileModule(text, {
    fileName: source,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, newLine: ts.NewLineKind.LineFeed,
      allowImportingTsExtensions: true, verbatimModuleSyntax: true,
    },
    transformers: { before: [rewriteRelativeImports] },
  });
  const problem = result.diagnostics?.find(item => item.category === ts.DiagnosticCategory.Error);
  if (problem) throw new Error(`${source}: ${ts.flattenDiagnosticMessageText(problem.messageText, "\n")}`);
  return markerFor(source) + result.outputText;
}

function securityEpoch(root: string): number {
  const file = path.join(root, UI_SECURITY_FILE);
  if (!existsSync(file)) throw new Error(`${UI_SECURITY_FILE} is missing`);
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`${UI_SECURITY_FILE} is not valid JSON`); }
  if (!isRecord(data) || Object.keys(data).join() !== "securityEpoch" || !Number.isSafeInteger(data.securityEpoch) || (data.securityEpoch as number) < 0) {
    throw new Error(`${UI_SECURITY_FILE} must be exactly {"securityEpoch": <a whole number of at least 0>}`);
  }
  return data.securityEpoch as number;
}

// The static imports and re-exports of a generated module (dynamic import() is not part of a
// page's closure), resolved to release paths.
function staticImports(name: string, js: string): string[] {
  const file = ts.createSourceFile(name, js, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const out: string[] = [];
  for (const statement of file.statements) {
    const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) ? statement.moduleSpecifier : undefined;
    if (!specifier || !ts.isStringLiteral(specifier)) continue;
    if (!specifier.text.startsWith("./") && !specifier.text.startsWith("../")) throw new Error(`${UI_RELEASE_DIR}/${name} imports ${JSON.stringify(specifier.text)}, which is not a relative path`);
    out.push(path.posix.normalize(path.posix.join(path.posix.dirname(name), specifier.text)));
  }
  return out;
}

// A page's stylesheets: kit/kit.css first, then the sibling .css of each module in the entry's
// static import closure, every dependency before the module that imports it.
export function pageStyles(entry: string, modules: ReadonlyMap<string, string>, styles: ReadonlySet<string>): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const js = modules.get(name);
    if (js === undefined) throw new Error(`${UI_RELEASE_DIR}/${name} is imported but is not a module of this release`);
    for (const dependency of staticImports(name, js)) visit(dependency);
    order.push(name);
  };
  visit(entry);
  const out = styles.has(KIT_STYLES) ? [KIT_STYLES] : [];
  for (const name of order) {
    const css = name.replace(/\.js$/, ".css");
    if (styles.has(css) && !out.includes(css)) out.push(css);
  }
  return out;
}

interface Fragment { section: "activity" | "admin"; view: string; label: unknown; order: unknown; paths: unknown; requires: unknown; entry: string }

function readFragment(root: string, file: string): Fragment {
  const area = file.split("/")[1];
  const section = SECTIONS[area];
  if (!section) throw new Error(`${file}: page declarations live under ui/activity/ or ui/admin-pages/`);
  let data: unknown;
  try { data = JSON.parse(readFileSync(path.join(root, file), "utf8")); } catch { throw new Error(`${file} is not valid JSON`); }
  if (!isRecord(data)) throw new Error(`${file} is not an object`);
  const keys = Object.keys(data);
  const unknown = keys.find(key => !FRAGMENT_KEYS.includes(key));
  if (unknown) throw new Error(`${file} has an unknown key ${JSON.stringify(unknown)}; entry, styles and files are computed by the build`);
  const missing = FRAGMENT_KEYS.find(key => !keys.includes(key));
  if (missing) throw new Error(`${file} is missing ${JSON.stringify(missing)}`);
  const stem = file.slice(0, -".page.json".length);
  if (data.view !== path.posix.basename(stem)) throw new Error(`${file} must declare the view ${JSON.stringify(path.posix.basename(stem))}, its file name`);
  if (!Array.isArray(data.requires)) throw new Error(`${file}: requires is a list of feature gates ([] for none)`);
  if (!existsSync(path.join(root, stem + ".ts"))) throw new Error(`${file} has no page module ${stem}.ts`);
  return { section, view: data.view, label: data.label, order: data.order, paths: data.paths, requires: data.requires, entry: stem.slice("ui/".length) + ".js" };
}

// Build (or, with `check`, verify) the release of the checkout at `root`. Throws, naming every
// problem, when the sources are invalid or (under check) public/ui is not what they produce.
export function buildUi(root: string, { check = false }: { check?: boolean } = {}): UiBuildResult {
  const problems: string[] = [];
  const outputs = new Map<string, string>(); // repository path -> generated text
  const fragments: string[] = [];
  for (const area of UI_AREAS) {
    for (const file of filesBelow(root, `ui/${area}`)) {
      if (file.endsWith(".page.json")) {
        if (UI_DATA_FILE.test(file)) fragments.push(file);
        else problems.push(`${file}: unsupported page declaration name`);
        continue;
      }
      const target = file.endsWith(".ts") ? uiModulePair(file) : null;
      if (!target) { problems.push(`${file}: not a release source (lower-case <name>.ts modules and <view>.page.json declarations only)`); continue; }
      try { outputs.set(target, transpile(file, readFileSync(path.join(root, file), "utf8"))); } catch (error) { problems.push((error as Error).message); }
    }
  }

  // What public/ui holds now: generated modules, hand-written stylesheets, the manifest.
  const below = (file: string) => file.slice(UI_RELEASE_DIR.length + 1);
  const releaseFiles = new Map<string, Uint8Array>();
  const toWrite: string[] = [];
  const toRemove: string[] = [];
  for (const file of filesBelow(root, UI_RELEASE_DIR)) {
    const name = below(file);
    if (name === UI_MANIFEST) continue;
    if (!UI_SERVED_PATH.test(name)) { problems.push(`${file} is not a release path (lower-case <area>/<name>.js or .css)`); continue; }
    if (name.endsWith(".css")) { releaseFiles.set(name, readFileSync(path.join(root, file))); continue; }
    const disk = readFileSync(path.join(root, file), "utf8");
    if (!disk.startsWith(UI_MARKER)) {
      problems.push(outputs.has(file)
        ? `A hand-written ${file} already exists; move it to ${uiModulePair(file)} and rebuild`
        : `${file} is hand-written; release modules are generated from ui/ by npm run build:ui`);
      continue;
    }
    if (!outputs.has(file)) {
      if (check) problems.push(`Remove obsolete generated ${file} (its source ${uiModulePair(file)} is gone): run npm run build:ui`);
      else toRemove.push(file);
    }
  }
  for (const [file, text] of outputs) {
    releaseFiles.set(below(file), Buffer.from(text));
    const disk = existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), "utf8") : undefined;
    if (disk === text) continue;
    if (disk !== undefined && !disk.startsWith(UI_MARKER)) continue; // reported above
    if (check) problems.push(`Regenerate ${file} with npm run build:ui`);
    else toWrite.push(file);
  }

  let epoch = 0;
  try { epoch = securityEpoch(root); } catch (error) { problems.push((error as Error).message); }
  const pages: Record<"activity" | "admin", Record<string, unknown>[]> = { activity: [], admin: [] };
  const modules = new Map([...releaseFiles].filter(([name]) => name.endsWith(".js")).map(([name, bytes]) => [name, Buffer.from(bytes).toString("utf8")]));
  const styles = new Set([...releaseFiles.keys()].filter(name => name.endsWith(".css")));
  for (const file of fragments) {
    try {
      const fragment = readFragment(root, file);
      pages[fragment.section].push({
        view: fragment.view, label: fragment.label, order: fragment.order, paths: fragment.paths, requires: fragment.requires,
        entry: fragment.entry, styles: pageStyles(fragment.entry, modules, styles),
      });
    } catch (error) { problems.push((error as Error).message); }
  }
  if (problems.length) throw new Error(problems.join("\n"));

  const byOrder = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    (Number(a.order) - Number(b.order)) || (String(a.view) < String(b.view) ? -1 : String(a.view) > String(b.view) ? 1 : 0);
  const hashes = Object.fromEntries([...releaseFiles.keys()].sort().map(name => [name, sha256(releaseFiles.get(name)!)]));
  const manifest = { schema: 1, securityEpoch: epoch, activity: { pages: pages.activity.sort(byOrder) }, admin: { pages: pages.admin.sort(byOrder) }, files: hashes };
  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  const manifestFile = `${UI_RELEASE_DIR}/${UI_MANIFEST}`;
  releaseFiles.set(UI_MANIFEST, Buffer.from(manifestText));

  let release: UiRelease;
  try { release = buildUiRelease(releaseFiles); } catch (error) { throw new Error(`The built release is refused: ${(error as Error).message}`); }

  const diskManifest = existsSync(path.join(root, manifestFile)) ? readFileSync(path.join(root, manifestFile), "utf8") : undefined;
  if (diskManifest !== manifestText) {
    if (check) throw new Error(`Regenerate ${manifestFile} with npm run build:ui`);
    toWrite.push(manifestFile);
  }
  for (const file of toRemove) rmSync(path.join(root, file));
  for (const file of toWrite) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), file === manifestFile ? manifestText : outputs.get(file)!);
  }
  return { release, written: toWrite, removed: toRemove };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const check = process.argv.includes("--check");
  try {
    const { release, written, removed } = buildUi(root, { check });
    const pages = release.manifest.activity.pages.length + release.manifest.admin.pages.length;
    const changed = check ? "" : ` (${written.length} written, ${removed.length} removed)`;
    console.log(`UI release ${release.revision.slice(0, 12)}: ${pages} page(s), ${release.files.size} file(s), security epoch ${release.epoch}${changed}.`);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
