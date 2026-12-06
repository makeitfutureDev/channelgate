#!/usr/bin/env node
// Incremental static gate. It deliberately checks objective invariants first; adopting a style
// linter/type checker repo-wide remains a ratchet, not a flag day. The one parser-backed check
// is no-undef (acorn + acorn-globals, two tiny pinned devDeps): this repo is no-build ES modules
// with manually wired imports, so a removed import with a surviving call site is a RUNTIME
// ReferenceError invisible to `node --check` — exactly how two production buttons broke in the
// 2026-08 phase-E refactor.
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import detectGlobals from "acorn-globals";
import { stripTypeScriptTypes } from "node:module";
import { findSecretArtifactWrites } from "./static-secret-writes.mjs";
import { findSharedPathCalls } from "./static-shared-paths.mjs";
import { BASELINE_FILE, compareWithBaseline, findLayerCrossings, readBaseline } from "./static-layer-imports.mjs";
import * as guardRails from "./static-guard-rails.mjs";
import { scanUiBoundary } from "./static-ui-boundary.mjs";
import { checkUiRelease } from "./check-ui-release.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const roots = ["src", "scripts", "test", "public", "ui"];
const files = [];

function walk(rel) {
  const abs = path.join(root, rel);
  for (const item of readdirSync(abs, { withFileTypes: true })) {
    const child = path.join(rel, item.name);
    if (item.isDirectory()) walk(child);
    else if (/\.(?:js|mjs|ts)$/.test(item.name)) files.push(child);
  }
}

// Names that are legitimately global. Runtime globals come from the running Node process (which
// shares fetch/URL/AbortSignal/etc. with browsers); browser-only names are listed explicitly so
// a typo'd identifier in public/ can't hide behind a catch-all.
const RUNTIME_GLOBALS = new Set(Object.getOwnPropertyNames(globalThis));
const BROWSER_GLOBALS = new Set([
  "window", "document", "location", "history", "navigator", "alert", "confirm", "prompt",
  "localStorage", "sessionStorage", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "EventSource", "FileReader", "DOMParser", "MutationObserver", "ResizeObserver", "IntersectionObserver",
  "HTMLElement", "Node", "NodeList", "CustomEvent", "KeyboardEvent", "ClipboardItem", "matchMedia",
  "requestIdleCallback", "IntersectionObserverEntry", "getSelection", "scrollTo", "innerWidth", "innerHeight",
]);

function undeclaredIdentifiers(file, source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, locations: true });
  const out = [];
  for (const found of detectGlobals(ast)) {
    if (RUNTIME_GLOBALS.has(found.name)) continue;
    if ((file.startsWith("public/") || file.startsWith("ui/")) && BROWSER_GLOBALS.has(found.name)) continue;
    for (const node of found.nodes) {
      // typeof probes are a legitimate feature-detection idiom, never a crash.
      if (node.parents?.some?.((p) => p.type === "UnaryExpression" && p.operator === "typeof")) continue;
      out.push(`${file}:${node.loc?.start?.line ?? "?"}: '${found.name}' is not defined`);
      break; // one report per name per file keeps the output readable
    }
  }
  return out;
}

for (const dir of roots) walk(dir);
const errors = [];
const crossings = [];
const guardRailScan = guardRails.emptyScan();
for (const file of files.sort()) {
  const syntax = spawnSync(process.execPath, ["--check", file], { cwd: root, encoding: "utf8" });
  if (syntax.status !== 0) errors.push(`${file}: ${String(syntax.stderr || syntax.stdout).trim()}`);
  const rawSource = readFileSync(path.join(root, file), "utf8");
  const source = file.endsWith(".ts") ? stripTypeScriptTypes(rawSource, { mode: "strip" }) : rawSource;
  if (syntax.status === 0) {
    try {
      errors.push(...undeclaredIdentifiers(file, source));
    } catch (e) {
      errors.push(`${file}: no-undef parse failed: ${e.message}`);
    }
    // Container-secrets P4: no secret-resolver value written under the container-visible artifact
    // dir (scripts/static-secret-writes.mjs explains the rule). src/ only — that is what runs.
    if (file.startsWith("src/")) {
      try {
        errors.push(...findSecretArtifactWrites(file, source));
      } catch (e) {
        errors.push(`${file}: secret-write parse failed: ${e.message}`);
      }
      // No plain filesystem call on a path under the artifact dir a container can write
      // (scripts/static-shared-paths.mjs explains the rule).
      try {
        errors.push(...findSharedPathCalls(file, source));
      } catch (e) {
        errors.push(`${file}: shared-path parse failed: ${e.message}`);
      }
    }
    // Layering: no new import of a chat system from outside it (scripts/static-layer-imports.mjs
    // explains the rule). Collected here, compared with the recorded baseline after the loop.
    try {
      crossings.push(...findLayerCrossings(file, source));
    } catch (e) {
      errors.push(`${file}: layer-import parse failed: ${e.message}`);
    }
    // Guard rails: no new comparison with a chat system's or a harness's name outside its layer,
    // no new SQL statement in a chat folder or front door, no new JavaScript file under src/
    // (scripts/static-guard-rails.mjs explains the rules). Compared with the baseline after the loop.
    try {
      guardRails.addFile(guardRailScan, file.split(path.sep).join("/"), source);
    } catch (e) {
      errors.push(`${file}: guard-rail parse failed: ${e.message}`);
    }
  }
  const lines = rawSource.split("\n");
  // Browser tests never remove a route while their page runs: in the full Chromium a request the
  // interception has paused when the last route goes can stay unsent for good. Every file under
  // test/ is checked, since a browser test is known by its gate, not by its name.
  const isTest = file.split(path.sep)[0] === "test";
  lines.forEach((line, index) => {
    if (/[ \t]+$/.test(line)) errors.push(`${file}:${index + 1}: trailing whitespace`);
    if (line.includes("\t")) errors.push(`${file}:${index + 1}: tab character`);
    if (isTest && /\.unroute(?:All)?\s*\(/.test(line)) {
      errors.push(`${file}:${index + 1}: page.unroute in a browser test; keep the route and switch its answer (steadyRoutes in test/ui-browser-fixture.ts)`);
    }
  });
}

try {
  errors.push(...compareWithBaseline(crossings, readBaseline(readFileSync(path.join(root, BASELINE_FILE), "utf8"))));
} catch (e) {
  errors.push(`${BASELINE_FILE}: ${e.message}`);
}

try {
  errors.push(...guardRails.compareWithBaseline(guardRailScan, guardRails.readBaseline(readFileSync(path.join(root, guardRails.BASELINE_FILE), "utf8"))));
} catch (e) {
  errors.push(`${guardRails.BASELINE_FILE}: ${e.message}`);
}

// The versioned dashboard: its boundary rules (scripts/static-ui-boundary.mjs explains them) and
// the committed release, validated as the store and the updater validate it.
errors.push(...scanUiBoundary(root));
const uiRelease = checkUiRelease(root);
errors.push(...uiRelease.err);

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`Static check passed: ${files.length} JavaScript/TypeScript files parse, no undeclared identifiers, no secret written under an artifact dir, no plain file call on a path under one, no new import of a chat system from outside it, no route removed in a browser test; whitespace is clean.`);
console.log(guardRails.summaryLines(guardRailScan).join("\n"));
console.log(["UI boundary check passed.", ...uiRelease.out].join("\n"));
