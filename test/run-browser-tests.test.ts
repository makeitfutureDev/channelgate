// `npm run test:browser` (scripts/run-browser-tests.ts): which files it runs, where it looks for
// Playwright and Chromium, and that a missing one is an error in one line, never a silent skip.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers.js";

const { browserTestFiles, resolvePlaywrightModule, resolveChromium, playwrightPinMismatch } = await import("../scripts/run-browser-tests.ts");
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// The command a person types, word for word (package.json): on the oldest supported Node a
// TypeScript entry file makes Node itself print two ExperimentalWarning lines on stderr, which the
// command switches off so that its one line is the only one.
const [, ...command] = String(JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).scripts["test:browser"]).split(" ");

function file(dir: string, ...parts: string[]): string {
  const target = path.join(dir, ...parts);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, "");
  chmodSync(target, 0o755);
  return target;
}

test("the browser group is every test file gated on CG_BROWSER_MODULE, whatever its name", () => {
  const files = browserTestFiles();
  // Spelled in two halves so this file does not carry the gate it looks for.
  const gate = ["skip: !process.env", "CG_BROWSER_MODULE"].join(".");
  const gated = readdirSync(path.join(repoRoot, "test"))
    .filter((name) => /\.test\.(?:js|ts)$/.test(name))
    .filter((name) => readFileSync(path.join(repoRoot, "test", name), "utf8").includes(gate))
    .map((name) => path.join("test", name));
  assert.deepEqual(files, gated.sort());
  assert.ok(files.length >= 50, "the group shrank to a handful: the gate's spelling changed");
  // Files with no `-browser` in their name are the ones a name pattern would miss.
  for (const name of ["test/activity-passkeys.test.js", "test/update-ui.test.js", "test/voice-calls.test.js"]) assert.ok(files.includes(name), name);
  assert.ok(!files.includes("test/run-browser-tests.test.ts"));
});

test("Playwright: the named module wins and must exist; otherwise the checkout's, then the global root", () => {
  const dir = tempDir("cg-browser-runner-");
  const named = file(dir, "named", "index.mjs");
  assert.equal(resolvePlaywrightModule({ CG_BROWSER_MODULE: named }, { root: dir, globalRoots: () => [] }), named);
  assert.throws(() => resolvePlaywrightModule({ CG_BROWSER_MODULE: path.join(dir, "gone.mjs") }, { root: dir, globalRoots: () => [] }), /CG_BROWSER_MODULE names no file/);

  assert.throws(() => resolvePlaywrightModule({}, { root: dir, globalRoots: () => [] }), /No Playwright found: install the pinned one/);
  const global = file(dir, "global", "playwright", "index.mjs");
  assert.equal(resolvePlaywrightModule({}, { root: dir, globalRoots: () => [path.join(dir, "global")] }), global);

  const local = file(dir, "node_modules", "playwright", "index.mjs");
  writeFileSync(path.join(dir, "node_modules", "playwright", "package.json"), JSON.stringify({ name: "playwright", version: "1.0.0" }));
  writeFileSync(path.join(dir, "package.json"), "{}");
  assert.equal(resolvePlaywrightModule({}, { root: dir, globalRoots: () => [path.join(dir, "global")] }), local);
});

test("Chromium: the named binary wins and must exist; then Playwright's own, a downloaded build, PATH", () => {
  const dir = tempDir("cg-browser-runner-");
  const home = path.join(dir, "home");
  const named = file(dir, "named-chrome");
  assert.equal(resolveChromium({ CG_BROWSER_EXECUTABLE: named }, { home }), named);
  assert.throws(() => resolveChromium({ CG_BROWSER_EXECUTABLE: path.join(dir, "gone") }, { home }), /CG_BROWSER_EXECUTABLE names no file/);
  assert.throws(() => resolveChromium({ PATH: "" }, { home }), /No Chromium found: run `npx playwright install chromium`/);

  const system = file(dir, "bin", "chromium");
  assert.equal(resolveChromium({ PATH: path.join(dir, "bin") }, { home }), system);
  file(home, ".cache", "ms-playwright", "chromium-1200", "chrome-linux", "chrome");
  const newest = file(home, ".cache", "ms-playwright", "chromium-1243", "chrome-linux64", "chrome");
  assert.equal(resolveChromium({ PATH: path.join(dir, "bin") }, { home }), newest, "the newest downloaded revision, ahead of PATH");
  const own = file(dir, "own", "chrome");
  assert.equal(resolveChromium({ PATH: path.join(dir, "bin") }, { home, own }), own);
  assert.equal(resolveChromium({ PATH: path.join(dir, "bin") }, { home, own: path.join(dir, "not-downloaded") }), newest, "an own build that was never downloaded is skipped");
});

test("a Playwright other than the image's pin is named, and the pinned one is not", () => {
  const dir = tempDir("cg-browser-runner-");
  const module = file(dir, "playwright", "index.mjs");
  const pinned = JSON.parse(readFileSync(path.join(repoRoot, "containers", "versions.json"), "utf8")).npm.playwright;
  writeFileSync(path.join(dir, "playwright", "package.json"), JSON.stringify({ version: "0.0.1" }));
  assert.equal(playwrightPinMismatch(module), `Playwright 0.0.1 is not the pinned ${pinned} (containers/versions.json).`);
  writeFileSync(path.join(dir, "playwright", "package.json"), JSON.stringify({ version: pinned }));
  assert.equal(playwrightPinMismatch(module), "");
});

test("the command fails in one line when the module is missing, and refuses a file that is no browser test", () => {
  const env = { ...process.env, CG_BROWSER_MODULE: path.join(tempDir("cg-browser-runner-"), "missing.mjs") };
  assert.deepEqual(command, ["--disable-warning=ExperimentalWarning", "scripts/run-browser-tests.ts"]);
  const missing = spawnSync(process.execPath, command, { cwd: repoRoot, env, encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /^Browser tests cannot run\. CG_BROWSER_MODULE names no file: .*missing\.mjs\n$/);

  const stray = spawnSync(process.execPath, [...command, "test/run-browser-tests.test.ts"], { cwd: repoRoot, env, encoding: "utf8" });
  assert.equal(stray.status, 1);
  assert.match(stray.stderr, /^Not a browser test \(no CG_BROWSER_MODULE gate\): test\/run-browser-tests\.test\.ts\n$/);

  const listed = spawnSync(process.execPath, [...command, "--list"], { cwd: repoRoot, env, encoding: "utf8" });
  assert.equal(listed.status, 0);
  assert.deepEqual(listed.stdout.trim().split("\n"), browserTestFiles());
});
