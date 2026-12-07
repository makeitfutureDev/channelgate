#!/usr/bin/env node
// The versioned dashboard's boundary (run by `npm run check:static`). The release under public/ui
// is built from ui/ (scripts/build-ui.ts) and served at /ui/<rev>/ behind a CSP whose script and
// style sources are that one path, so the browser itself refuses anything from elsewhere. These
// rules keep the sources inside that contract, and keep the server from depending on them:
//
//   (a) Nothing under src/ or scripts/ imports ui/ or public/ui/. The exceptions: `import type`
//       from ui/contracts/ (so tsc checks a response contract on both sides), scripts/build-ui.ts,
//       and the tests (test/ is not scanned).
//   (b) A release source (ui/kit, ui/views, ui/activity, ui/admin-pages, ui/contracts) imports only
//       relative string-literal specifiers that resolve to another release source: no scheme, no
//       `//` or `/`, no bare name, and no import() whose argument is not a string literal (a
//       template literal is not one). The one exception is the kit's own loader, ui/kit/modules.ts,
//       as the release validator excepts its built kit/modules.js. Every module under public/ui carries
//       the build's marker and has its source. The admin dashboard's own modules (public/*.js,
//       ui/admin/*.ts) reach a release module only through the import map's `cg-ui/` prefix, and
//       only one that exists.
//   (c) No HTML string sink (innerHTML, outerHTML, insertAdjacentHTML, document.write), no eval or
//       new Function, no setAttribute of `style` or an `on*` handler, no Worker, SharedWorker,
//       importScripts or service worker, no `new URL(…, import.meta.url)`, and no browser storage
//       (localStorage, sessionStorage, indexedDB, caches, cookieStore, document.cookie) in a
//       release source. There are no exceptions.
//   (d) No chat system's name (slack, msteams, googlechat, Microsoft Teams, Google Chat, their app
//       hosts) in a string of a release source or a page declaration: a difference between chat
//       systems reaches the dashboard as a declared capability fact from the server.
//   (e) No `@import` in a public/ui stylesheet, and no `</style` in any public/ui file.
//   (f) A legacy dashboard file recorded in scripts/ui-legacy-baseline.json is frozen once its
//       release replacement (`page`: the ui/ page or view) has shipped: changing its bytes fails,
//       naming that replacement, until the recorded sha256 is updated with a reason.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import ts from "typescript";

export const LEGACY_BASELINE_FILE = "scripts/ui-legacy-baseline.json";
export const RELEASE_AREAS = Object.freeze(["kit", "views", "activity", "admin-pages", "contracts"]);
const MODULE_LOADER = "ui/kit/modules.ts";
const BUILD_SCRIPT = "scripts/build-ui.ts";
const MARKER = "// Generated from ui/";
const ADMIN_PREFIX = "cg-ui/";
const SERVED_MODULE = /^(?:kit|views|activity|admin-pages|contracts)(?:\/[a-z0-9][a-z0-9-]*)+\.js$/;

const posix = (file) => file.split(path.sep).join("/");
export const isReleaseSource = (file) => RELEASE_AREAS.some((area) => file.startsWith(`ui/${area}/`)) && file.endsWith(".ts");

function parse(file, text) {
  const kind = file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}
const lineOf = (source, node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
const stringValue = (node) => (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null);

function walk(node, fn) {
  fn(node);
  ts.forEachChild(node, (child) => walk(child, fn));
}

/**
 * Every module a source names: static imports, re-exports, import() and `import("…")` types.
 * `specifier` is null for an import() whose argument is not a string literal.
 */
export function moduleReferences(file, text) {
  const source = parse(file, text);
  const out = [];
  walk(source, (node) => {
    if (ts.isImportDeclaration(node)) {
      out.push({ specifier: stringValue(node.moduleSpecifier), typeOnly: Boolean(node.importClause?.isTypeOnly), dynamic: false, line: lineOf(source, node) });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      out.push({ specifier: stringValue(node.moduleSpecifier), typeOnly: node.isTypeOnly, dynamic: false, line: lineOf(source, node) });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      // Only a string literal names a module: a template literal, even one with no substitutions,
      // counts as computed, exactly as the release validator (src/web/ui-assets.ts) reads it.
      const argument = node.arguments[0];
      out.push({ specifier: argument && ts.isStringLiteral(argument) ? argument.text : null, typeOnly: false, dynamic: true, line: lineOf(source, node) });
    } else if (ts.isImportTypeNode(node)) {
      const argument = ts.isLiteralTypeNode(node.argument) ? stringValue(node.argument.literal) : null;
      out.push({ specifier: argument, typeOnly: true, dynamic: false, line: lineOf(source, node) });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      out.push({ specifier: stringValue(node.moduleReference.expression), typeOnly: node.isTypeOnly, dynamic: false, line: lineOf(source, node) });
    }
  });
  return out;
}

const resolveFrom = (file, specifier) => path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
const isRelative = (specifier) => specifier.startsWith("./") || specifier.startsWith("../");
const underUi = (target) => target === "ui" || target.startsWith("ui/") || target === "public/ui" || target.startsWith("public/ui/");

/** (a) A server or tooling file's imports of the dashboard's sources or release. */
export function findServerImports(file, text) {
  if (!(file.startsWith("src/") || file.startsWith("scripts/")) || file === BUILD_SCRIPT || !text.includes("ui/")) return [];
  const out = [];
  for (const { specifier, typeOnly, line } of moduleReferences(file, text)) {
    if (!specifier || !isRelative(specifier)) continue;
    const target = resolveFrom(file, specifier);
    if (!underUi(target)) continue;
    if (typeOnly && target.startsWith("ui/contracts/")) continue;
    out.push(`${file}:${line}: imports ${target}; the server never depends on the dashboard's sources or release (only \`import type\` from ui/contracts/ is allowed)`);
  }
  return out;
}

/**
 * (b) A release source's imports. `has(path)` says whether a repository file exists; a `.js`
 * specifier names the `.ts` source it is built from.
 */
export function findReleaseImports(file, text, has) {
  const out = [];
  for (const { specifier, dynamic, line } of moduleReferences(file, text)) {
    const at = `${file}:${line}`;
    if (specifier === null) {
      if (dynamic && file === MODULE_LOADER) continue;
      out.push(`${at}: import() must name its module with a string literal (only ${MODULE_LOADER} loads a computed module)`);
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(specifier) || specifier.startsWith("/")) {
      out.push(`${at}: imports ${JSON.stringify(specifier)}; a release module loads only its neighbours by relative path`);
      continue;
    }
    if (!isRelative(specifier)) {
      out.push(`${at}: imports ${JSON.stringify(specifier)}, which is not a relative path${specifier.startsWith(ADMIN_PREFIX) ? ` (${ADMIN_PREFIX} is the admin shell's prefix for modules outside the release)` : ""}`);
      continue;
    }
    const target = resolveFrom(file, specifier);
    const source = target.endsWith(".js") ? target.slice(0, -3) + ".ts" : target;
    if (!isReleaseSource(source) || !has(source)) out.push(`${at}: imports ${JSON.stringify(specifier)}, which is not a release source under ui/`);
  }
  return out;
}

/** (b) The admin dashboard's own modules may name a release module only as `cg-ui/<path>.js`, one that exists. */
export function findAdminPrefixImports(file, text, has) {
  if (!text.includes(ADMIN_PREFIX)) return [];
  const out = [];
  for (const { specifier, line } of moduleReferences(file, text)) {
    if (!specifier?.startsWith(ADMIN_PREFIX)) continue;
    const name = specifier.slice(ADMIN_PREFIX.length);
    if (!SERVED_MODULE.test(name) || !has(`public/ui/${name}`)) out.push(`${file}:${line}: imports ${JSON.stringify(specifier)}, which is not a module of the release (public/ui/${name})`);
  }
  return out;
}

const HTML_SINKS = new Set(["innerHTML", "outerHTML", "insertAdjacentHTML"]);
const STORAGE = new Set(["localStorage", "sessionStorage", "indexedDB", "caches", "cookieStore"]);
const WORKERS = new Set(["Worker", "SharedWorker", "importScripts", "serviceWorker"]);
const nameOf = (node) => (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) ? node.text : stringValue(node));
const containsImportMeta = (node) => {
  let found = false;
  walk(node, (child) => { if (ts.isMetaProperty(child) && child.keywordToken === ts.SyntaxKind.ImportKeyword) found = true; });
  return found;
};

/** (c) The banned browser APIs in a release source (types erased first, so a type name never counts). */
export function findBannedApis(file, text) {
  const stripped = file.endsWith(".ts") ? stripTypeScriptTypes(text, { mode: "strip" }) : text;
  const source = parse(file.replace(/\.ts$/, ".js"), stripped);
  const out = [];
  const report = (node, what) => out.push(`${file}:${lineOf(source, node)}: ${what} is not allowed in the dashboard`);
  walk(source, (node) => {
    let name = null;
    if (ts.isIdentifier(node)) name = node.text;
    else if (ts.isElementAccessExpression(node)) name = stringValue(node.argumentExpression);
    else if ((ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) && !ts.isIdentifier(node.name)) name = nameOf(node.name);
    if (name !== null) {
      if (HTML_SINKS.has(name)) report(node, `${name} (an HTML string sink)`);
      else if (STORAGE.has(name)) report(node, `${name} (browser storage)`);
      else if (WORKERS.has(name)) report(node, name);
      else if (name === "eval") report(node, "eval");
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const member = ts.isPropertyAccessExpression(node) ? node.name.text : stringValue(node.argumentExpression);
      const object = node.expression;
      const onDocument = (ts.isIdentifier(object) && object.text === "document") || (ts.isPropertyAccessExpression(object) && object.name.text === "document");
      if (member === "cookie") report(node, "document.cookie (browser storage)");
      else if (onDocument && (member === "write" || member === "writeln")) report(node, `document.${member}`);
    }
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.expression) {
      const callee = node.expression;
      const called = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      if (called === "Function") report(node, "new Function");
      if (ts.isNewExpression(node) && called === "URL" && node.arguments?.some(containsImportMeta)) report(node, "new URL(…, import.meta.url)");
      if (called === "setAttribute" || called === "setAttributeNS") {
        const attribute = stringValue(node.arguments?.[called === "setAttribute" ? 0 : 1]);
        if (attribute !== null && (/^style$/i.test(attribute) || /^on/i.test(attribute))) report(node, `setAttribute(${JSON.stringify(attribute)})`);
      }
    }
  });
  return out;
}

const CHAT_NAMES = [
  /(?<![a-z0-9])slack(?![a-z0-9])/i, /(?<![a-z0-9])msteams(?![a-z0-9])/i, /(?<![a-z0-9])googlechat(?![a-z0-9])/i,
  /microsoft[\s-]*teams/i, /google[\s-]*chat/i, /teams\.microsoft\.com/i, /chat\.google\.com/i,
];
const chatName = (value) => CHAT_NAMES.find((pattern) => pattern.test(value))?.exec(value)?.[0] ?? null;

/** (d) A chat system's name in a string of a release source (type literals included). */
export function findChatSystemLiterals(file, text) {
  const source = parse(file, text);
  const out = [];
  walk(source, (node) => {
    const value = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)
      ? node.text : ts.isRegularExpressionLiteral(node) ? node.text : null;
    const found = value === null ? null : chatName(value);
    if (found) out.push(`${file}:${lineOf(source, node)}: names the chat system ${JSON.stringify(found)}; platform differences come from the server's capability facts`);
  });
  return out;
}

/** (d) The same rule for a page declaration's strings. */
export function findChatSystemInJson(file, text) {
  let data;
  try { data = JSON.parse(text); } catch { return [`${file}: not valid JSON`]; }
  const out = [];
  const visit = (value) => {
    if (typeof value === "string") {
      const found = chatName(value);
      if (found) out.push(`${file}: names the chat system ${JSON.stringify(found)}; platform differences come from the server's capability facts`);
    } else if (value && typeof value === "object") for (const item of Object.values(value)) visit(item);
  };
  visit(data);
  return out;
}

/** (e) A public/ui file's text, and (b) a module's build marker and source. */
export function findReleaseFileProblems(file, text, has) {
  const out = [];
  if (file.endsWith(".css")) {
    text.split("\n").forEach((line, index) => {
      if (/@import\b/i.test(line)) out.push(`${file}:${index + 1}: @import is not allowed; the build lists every stylesheet a page needs`);
    });
  }
  if (/<\/style/i.test(text)) out.push(`${file}: contains </style`);
  if (file.endsWith(".js")) {
    const source = `ui/${file.slice("public/ui/".length, -3)}.ts`;
    if (!text.startsWith(`${MARKER}${source.slice(3)} by npm run build:ui.\n`) || !has(source)) out.push(`${file}: not generated from ${source}; release modules are built by npm run build:ui`);
  }
  return out;
}

/** The frozen legacy files, `{ file: { sha256, page, reason } }` (`page`: the release page or view that replaced it). */
export function readLegacyBaseline(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || !data.frozen || typeof data.frozen !== "object" || Array.isArray(data.frozen)) throw new Error("expected { \"frozen\": { <file>: { sha256, page, reason } } }");
  for (const [file, entry] of Object.entries(data.frozen)) {
    if (!/^[0-9a-f]{64}$/.test(entry?.sha256 ?? "") || typeof entry.page !== "string" || !entry.page || typeof entry.reason !== "string" || !entry.reason.trim()) {
      throw new Error(`${file}: an entry needs sha256 (64 hex), page (the kit page that replaced it) and a stated reason`);
    }
  }
  return data.frozen;
}

/** (f) Frozen legacy modules whose bytes changed or that are gone. */
export function findFrozenChanges(root, frozen) {
  const out = [];
  for (const [file, { sha256, page }] of Object.entries(frozen)) {
    const abs = path.join(root, file);
    if (!existsSync(abs)) { out.push(`${file} is frozen in ${LEGACY_BASELINE_FILE} but gone: remove its entry`); continue; }
    if (createHash("sha256").update(readFileSync(abs)).digest("hex") !== sha256) {
      out.push(`${file} is frozen: its release replacement ${page} has shipped, so build the behaviour there, under ui/. To change this legacy copy anyway, record its new sha256 in ${LEGACY_BASELINE_FILE} and state the reason in the pull request`);
    }
  }
  return out;
}

function filesBelow(root, dir, test) {
  const out = [];
  const visit = (rel) => {
    for (const item of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = posix(path.join(rel, item.name));
      if (item.isDirectory()) visit(child);
      else if (test(child)) out.push(child);
    }
  };
  if (existsSync(path.join(root, dir))) visit(dir);
  return out.sort();
}

/** Every boundary problem in the tree at `root`. */
export function scanUiBoundary(root) {
  const errors = [];
  const has = (file) => existsSync(path.join(root, file));
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const guarded = (file, fn) => {
    try { errors.push(...fn()); } catch (e) { errors.push(`${file}: ui-boundary parse failed: ${e.message}`); }
  };
  const code = (file) => /\.(?:js|mjs|ts)$/.test(file);
  for (const file of [...filesBelow(root, "src", code), ...filesBelow(root, "scripts", code)]) guarded(file, () => findServerImports(file, read(file)));
  for (const file of filesBelow(root, "ui", (f) => RELEASE_AREAS.some((area) => f.startsWith(`ui/${area}/`)))) {
    if (file.endsWith(".page.json")) guarded(file, () => findChatSystemInJson(file, read(file)));
    else if (isReleaseSource(file)) {
      const text = read(file);
      guarded(file, () => [...findReleaseImports(file, text, has), ...findBannedApis(file, text), ...findChatSystemLiterals(file, text)]);
    }
  }
  const adminSide = [...filesBelow(root, "public", (f) => /^public\/[^/]+\.js$/.test(f)), ...filesBelow(root, "ui/admin", (f) => f.endsWith(".ts"))];
  for (const file of adminSide) guarded(file, () => findAdminPrefixImports(file, read(file), has));
  for (const file of filesBelow(root, "public/ui", () => true)) guarded(file, () => findReleaseFileProblems(file, read(file), has));
  try {
    errors.push(...findFrozenChanges(root, readLegacyBaseline(read(LEGACY_BASELINE_FILE))));
  } catch (e) {
    errors.push(`${LEGACY_BASELINE_FILE}: ${e.message}`);
  }
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const errors = scanUiBoundary(root);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log("UI boundary check passed.");
}
