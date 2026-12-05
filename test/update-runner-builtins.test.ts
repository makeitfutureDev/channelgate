// The self-updater must start with no node_modules at all: it outlives the candidate's `npm ci`,
// and when that install (or a rollback's) fails partway, `npm run update` is the documented
// repair. A static import of anything that reaches an npm package breaks that, as the
// platform registry's reach to `zod` did through the runtime-root helpers.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { builtinModules, createRequire, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";
import { tempDir } from "./helpers.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RUNNER = "scripts/update-runner.mjs";

type Node = { type?: string; [key: string]: unknown };

function visit(node: unknown, fn: (node: Node) => void) {
  if (!node || typeof (node as Node).type !== "string") return;
  fn(node as Node);
  for (const [key, child] of Object.entries(node as Node)) {
    if (key === "loc" || key === "start" || key === "end") continue;
    if (Array.isArray(child)) for (const item of child) visit(item, fn);
    else visit(child, fn);
  }
}

// The STATIC import closure (import declarations and re-exports; a dynamic import() is loaded on
// demand and is not followed), with every non-relative specifier it names.
function staticClosure(entry: string) {
  const files = new Set<string>();
  const packages = new Map<string, string>();
  const walk = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    let source = readFileSync(path.join(repoRoot, file), "utf8");
    if (file.endsWith(".ts")) source = stripTypeScriptTypes(source);
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
    visit(ast, (node) => {
      const statement = node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration";
      const specifier = statement ? (node.source as { value?: unknown } | null)?.value : undefined;
      if (typeof specifier !== "string") return;
      if (specifier.startsWith(".")) walk(path.relative(repoRoot, path.resolve(repoRoot, path.dirname(file), specifier)));
      else packages.set(specifier, file);
    });
  };
  walk(entry);
  return { files: [...files], packages };
}

const isBuiltin = (specifier: string) => specifier.startsWith("node:") || builtinModules.includes(specifier);

test("the update runner's static import closure names no npm package", () => {
  const { files, packages } = staticClosure(RUNNER);
  const named = [...packages].filter(([specifier]) => !isBuiltin(specifier)).map(([specifier, file]) => `${specifier} (imported by ${file})`);
  assert.deepEqual(named, [], "the runner must load without node_modules");
  // The runtime-root helpers are what the runner and its state file share with the daemon.
  assert.ok(files.includes("src/config/runtime-root.ts"));
  assert.ok(!files.includes("src/config/paths.js"), "paths.js reaches the platform registry");
  assert.ok(!files.includes("src/gateway/dashboard-update.ts"), "the dashboard-only path is loaded on demand");
});

test("the update runner loads in a tree with no node_modules, and falls back to a full update", (t) => {
  const tree = tempDir("cg-update-runner-nodeps-");
  try {
    if (!(() => { try { createRequire(path.join(tree, "x.js")).resolve("zod"); return false; } catch { return true; } })()) {
      t.skip("an ancestor of the temporary directory provides node_modules");
      return;
    }
    // The runner's closure, plus the dashboard-only path's, whose loading must fail cleanly.
    const files = new Set([...staticClosure(RUNNER).files, ...staticClosure("src/gateway/dashboard-update.ts").files, "package.json"]);
    for (const file of files) {
      mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
      copyFileSync(path.join(repoRoot, file), path.join(tree, file));
    }
    const runner = path.join(tree, RUNNER);
    const script = `const runner = await import(${JSON.stringify(runner)});
const lines = [];
const dashboard = await runner.loadDashboardUpdate({ log: (line) => lines.push(line) });
console.log(JSON.stringify({ loaded: typeof runner.executeUpdateTransaction, dashboard, lines }));`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: tree, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout.trim().split("\n").pop() || "{}");
    assert.equal(report.loaded, "function");
    assert.equal(report.dashboard, null);
    assert.match(report.lines.join("\n"), /Dashboard-only update is unavailable .*zod.*running a full update/i);
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
