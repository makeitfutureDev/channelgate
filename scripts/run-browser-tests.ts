#!/usr/bin/env node
// `npm run test:browser`: the page tests that drive a real Chromium.
//
// Every browser test is gated on CG_BROWSER_MODULE (the Playwright ESM entry it imports) and
// launches with CG_BROWSER_EXECUTABLE. Until this script existed nothing set either, so the whole
// group was skipped on every run, in CI included, while the plan cited the files as passing. This
// finds a Playwright module and a Chromium, names the files by what they contain (several carry
// no `-browser` in their name) and hands them to scripts/run-tests.mjs, so the real-home leak
// guard and the stripped deployment environment apply here as they do to the regression suite.
//
// Playwright is deliberately not a dependency of the daemon: the pin lives in
// containers/versions.json (the channel image ships it), and CI installs that version before
// calling this. Without a module or a browser the script says so in one line and exits non-zero:
// a silent skip is what it replaces.
//
// Usage: node scripts/run-browser-tests.ts [--list] [node flags...] [test files...]
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export interface BrowserEnvironment { module: string; executable: string }
type Env = Record<string, string | undefined>;

/** The test files that need a browser: the gate is the one thing all of them share. */
export function browserTestFiles(testDir = path.join(repoRoot, "test")): string[] {
  return readdirSync(testDir)
    .filter((name) => /\.test\.(?:js|ts)$/.test(name))
    .filter((name) => /skip:\s*!process\.env\.CG_BROWSER_MODULE/.test(readFileSync(path.join(testDir, name), "utf8")))
    .sort()
    .map((name) => path.join("test", name));
}

function isFile(candidate: string | undefined): candidate is string {
  if (!candidate) return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * The Playwright ESM entry: the caller's CG_BROWSER_MODULE (which must exist: a wrong path is an
 * error, never a reason to look elsewhere), then `playwright` or `playwright-core` as Node
 * resolves them from this checkout, then the global npm root (where the channel image keeps it).
 */
export function resolvePlaywrightModule(env: Env = process.env, { root = repoRoot, globalRoots = npmGlobalRoots } = {}): string {
  const named = env.CG_BROWSER_MODULE;
  if (named) {
    if (!isFile(named)) throw new Error(`CG_BROWSER_MODULE names no file: ${named}`);
    return path.resolve(named);
  }
  const require = createRequire(path.join(root, "package.json"));
  for (const name of ["playwright", "playwright-core"]) {
    try {
      const entry = path.join(path.dirname(require.resolve(`${name}/package.json`)), "index.mjs");
      if (isFile(entry)) return entry;
    } catch { /* not installed here */ }
    for (const dir of globalRoots()) {
      const entry = path.join(dir, name, "index.mjs");
      if (isFile(entry)) return entry;
    }
  }
  throw new Error(
    "No Playwright found: install the pinned one (npm install --no-save playwright@<containers/versions.json npm.playwright>) or set CG_BROWSER_MODULE to its index.mjs.",
  );
}

function npmGlobalRoots(): string[] {
  const result = spawnSync("npm", ["root", "-g"], { encoding: "utf8" });
  const dir = result.status === 0 ? result.stdout.trim() : "";
  return dir ? [dir] : [];
}

/** Chromium builds a Playwright install has downloaded, newest revision first. */
function downloadedChromium(env: Env, home: string): string[] {
  const roots = [env.PLAYWRIGHT_BROWSERS_PATH, path.join(home, ".cache", "ms-playwright")].filter((dir): dir is string => Boolean(dir));
  const found: { revision: number; file: string }[] = [];
  for (const dir of roots) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const match = /^chromium-(\d+)$/.exec(name);
      if (!match) continue;
      for (const layout of ["chrome-linux64", "chrome-linux"]) {
        const file = path.join(dir, name, layout, "chrome");
        if (isFile(file)) found.push({ revision: Number(match[1]), file });
      }
    }
  }
  return found.sort((a, b) => b.revision - a.revision).map((entry) => entry.file);
}

function onPath(env: Env): string[] {
  const dirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  const out: string[] = [];
  for (const name of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    for (const dir of dirs) {
      const file = path.join(dir, name);
      if (isFile(file)) out.push(file);
    }
  }
  return out;
}

/**
 * The Chromium to launch: the caller's CG_BROWSER_EXECUTABLE (again: must exist), then the build
 * the resolved Playwright says is its own, then any build a Playwright install downloaded for
 * this account, then a system Chromium on PATH.
 */
export function resolveChromium(env: Env = process.env, { own = "", home = os.homedir() } = {}): string {
  const named = env.CG_BROWSER_EXECUTABLE;
  if (named) {
    if (!isFile(named)) throw new Error(`CG_BROWSER_EXECUTABLE names no file: ${named}`);
    return path.resolve(named);
  }
  const found = [own, ...downloadedChromium(env, home), ...onPath(env)].find((file) => isFile(file));
  if (found) return found;
  throw new Error(
    "No Chromium found: run `npx playwright install chromium` for the installed Playwright or set CG_BROWSER_EXECUTABLE to a Chromium binary.",
  );
}

async function playwrightOwnChromium(module: string): Promise<string> {
  try {
    const { chromium } = await import(pathToFileURL(module).href);
    return String(chromium.executablePath() || "");
  } catch {
    return "";
  }
}

/**
 * The version CI installs and the channel image ships. A different one still runs (a developer's
 * machine rarely has the exact pin), but the run says so: a missing-executable error under a
 * mismatched module is a fixture problem, not a failed page.
 */
export function playwrightPinMismatch(module: string, root = repoRoot): string {
  try {
    const pinned = JSON.parse(readFileSync(path.join(root, "containers", "versions.json"), "utf8")).npm.playwright;
    const actual = JSON.parse(readFileSync(path.join(path.dirname(module), "package.json"), "utf8")).version;
    return pinned && actual && pinned !== actual ? `Playwright ${actual} is not the pinned ${pinned} (containers/versions.json).` : "";
  } catch {
    return "";
  }
}

export async function resolveBrowserEnvironment(env: Env = process.env): Promise<BrowserEnvironment> {
  const module = resolvePlaywrightModule(env);
  return { module, executable: resolveChromium(env, { own: await playwrightOwnChromium(module) }) };
}

async function main(argv: string[]): Promise<number> {
  const isTestPath = (arg: string) => !arg.startsWith("-") && /\.test\.(?:js|ts|mjs)$/.test(arg);
  const list = argv.includes("--list");
  const rest = argv.filter((arg) => arg !== "--list");
  const known = browserTestFiles();
  const named = rest.filter(isTestPath).map((arg) => path.relative(repoRoot, path.resolve(arg)));
  const stray = named.filter((file) => !known.includes(file));
  if (stray.length) {
    console.error(`Not a browser test (no CG_BROWSER_MODULE gate): ${stray.join(", ")}`);
    return 1;
  }
  const files = named.length ? named : known;
  if (list) {
    console.log(files.join("\n"));
    return 0;
  }
  if (!files.length) {
    console.error("No browser tests found in test/.");
    return 1;
  }
  let browser: BrowserEnvironment;
  try {
    browser = await resolveBrowserEnvironment();
  } catch (error) {
    console.error(`Browser tests cannot run. ${(error as Error).message}`);
    return 1;
  }
  console.error(`Browser tests: ${files.length} files, Playwright ${browser.module}, Chromium ${browser.executable}`);
  const mismatch = playwrightPinMismatch(browser.module);
  if (mismatch) console.error(`Note: ${mismatch}`);
  // Each file starts its own daemon routes and its own Chromium, so run fewer at once than the
  // regression suite does; CG_BROWSER_CONCURRENCY raises or lowers it.
  const flags = rest.filter((arg) => !isTestPath(arg));
  if (!flags.some((flag) => flag.startsWith("--test-concurrency"))) {
    const wanted = Number(process.env.CG_BROWSER_CONCURRENCY);
    const concurrency = Number.isInteger(wanted) && wanted > 0 ? wanted : Math.max(1, Math.min(4, os.availableParallelism() - 1));
    flags.push(`--test-concurrency=${concurrency}`);
  }
  const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "run-tests.mjs"), ...flags, ...files], {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, CG_BROWSER_MODULE: browser.module, CG_BROWSER_EXECUTABLE: browser.executable },
  });
  if (result.error) {
    console.error(result.error.message);
    return 1;
  }
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
