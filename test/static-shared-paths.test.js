// The static rule behind `npm run check:static` (scripts/static-shared-paths.mjs): no plain
// filesystem call on a path under a container-writable artifact dir. Fixtures are source TEXT —
// nothing here is executed or written.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";

const { findSharedPathCalls, ALLOW_MARKER } = await import("../scripts/static-shared-paths.mjs");
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("a read, a write, a mkdir and a removal under an artifact-derived path are caught", () => {
  const fixture = [
    'import { mkdirSync, writeFileSync, rmSync } from "node:fs";',
    'import { readFile, rename } from "node:fs/promises";',
    "export async function unsafe(target, scratchDir) {",
    '  const dir = path.join(target.artifactDir, "ssh");',
    "  mkdirSync(dir, { recursive: true });",
    '  const keys = path.join(dir, "authorized_keys");',
    '  writeFileSync(keys, "ssh-ed25519 AAAA");',
    "  const outFile = `${dir}/answer.txt`;",
    '  const text = await readFile(outFile, "utf8");',
    "  rmSync(sshUserDir(target, id), { recursive: true });",
    '  await rename("/tmp/staged", path.join(carryStagingDir(target, id), "x"));',
    "}",
  ].join("\n");
  const found = findSharedPathCalls("src/fixture.js", fixture);
  assert.equal(found.length, 5, found.join("\n"));
  assert.match(found[0], /^src\/fixture\.js:5: mkdirSync\(\) on a path under a container-writable artifact dir \(dir\)/);
  assert.match(found[1], /:7: writeFileSync\(\)/);
  assert.match(found[2], /:9: readFile\(\)/);
  assert.match(found[3], /:10: rmSync\(\)/);
  assert.match(found[4], /:11: rename\(\)/, "either path of a two-path call counts");
});

test("not flagged: other paths, another function's same-named variable, probes, the helper, a reviewed exception", () => {
  const fixture = [
    "export function shared(target) {",
    '  const dir = path.join(target.artifactDir, "ssh");',
    '  writeSharedFile(target.artifactDir, path.join(dir, "sshd_config"), "PidFile none");',
    "  return lstatSync(dir).isDirectory() && readdirSync(dir).length;",
    "}",
    "export function hostSide() {",
    "  const dir = sshAccessDir();",
    '  writeFileSync(path.join(dir, "authorized_keys"), "restrict …");',
    "}",
    "export function resolved(target) {",
    "  const artifacts = createRunGrantArtifacts({ target, artifactDir: target.artifactDir });",
    "  return readFileSync(artifacts.manifest);",
    "}",
    "export function base(target) {",
    `  // ${ALLOW_MARKER} — the base itself`,
    "  mkdirSync(target.artifactDir, { recursive: true });",
    "}",
  ].join("\n");
  assert.deepEqual(findSharedPathCalls("src/ok.js", fixture), []);
});

test("a name bound in an outer function taints the functions inside it", () => {
  const fixture = [
    "export function create(target) {",
    '  const stagingDir = path.join(target.artifactDir, "carry");',
    '  const inner = () => writeFileSync(path.join(stagingDir, "file"), "x");',
    "  return inner;",
    "}",
  ].join("\n");
  assert.equal(findSharedPathCalls("src/nested.js", fixture).length, 1);
});

test("the repository itself passes the rule", () => {
  const files = [];
  const walk = (rel) => {
    for (const item of readdirSync(path.join(repoRoot, rel), { withFileTypes: true })) {
      const child = path.join(rel, item.name);
      if (item.isDirectory()) walk(child);
      else if (/\.(?:js|mjs|ts)$/.test(item.name)) files.push(child);
    }
  };
  walk("src");
  const sourceOf = (file) => {
    const raw = readFileSync(path.join(repoRoot, file), "utf8");
    return file.endsWith(".ts") ? stripTypeScriptTypes(raw, { mode: "strip" }) : raw;
  };
  assert.deepEqual(files.flatMap((file) => findSharedPathCalls(file, sourceOf(file))), []);
});
