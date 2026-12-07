#!/usr/bin/env node
// Sign an Antigravity personal Google sign-in license in, from the gateway server's terminal.
//
//   npm run agy-login -- <license id>            sign in (interactive)
//   npm run agy-login -- <license id> --status   signed in or not
//   npm run agy-login -- <license id> --logout   delete the sign-in
//
// Run it as the gateway's service user, in the gateway's checkout. It runs the channel image's
// pinned CLI interactively in a throwaway container (`run --rm -it`, the daemon user's own uid
// mapping, every capability dropped, no channel mount, the ordinary network: this is the
// operator's own action) whose HOME is the license's own directory under the engine-state
// licenses root. The CLI prints a Google sign-in link: open it on your own computer, sign in, and
// paste the code back. Once it says you are signed in, leave it (/exit or Ctrl+C).
//
// The sign-in file it leaves is the license's credential (src/gateway/agy-login.ts reads it at
// each spawn), so the daemon needs no restart. This command never prints a token: when no sign-in
// is found it lists the NAMES and sizes of the files the CLI wrote, never their contents.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { clearLicenseSignIn, getLicenseRecord, markLicenseSignedIn } from "../src/config/engine-licenses.js";
import { gatewayRoot, readRootEnv } from "../src/config/paths.js";
import { getContainerRuntime } from "../src/config/settings.js";
import { LICENSE_KINDS } from "../src/engines/license-state.js";
import { confinedCommandArgv } from "../src/runtimes/container/index.js";
import {
  AGY_LOGIN_KIND, AGY_TERMS_REMINDER, AGY_TOKEN_PATH, agyHomeFiles, agyLoginFingerprint, agyLoginState, agySignInCommand, agyTokenFile,
  clearAgyLogin, ensureAgyLoginHome, settleTerminalSignIn,
} from "../src/gateway/agy-login.ts";

/** The image's pinned CLI (containers/versions.json binaries.agy). */
export const AGY_IMAGE_BINARY = "/opt/channelgate/bin/agy";
/** Where the license's HOME is mounted inside the sign-in container: the image user's own home. */
export const AGY_CONTAINER_HOME = "/home/agent";

type Record_ = { id: string; kind: string; label: string; signedInAt?: string };

// ── Which runtime root ──────────────────────────────────────────────────────────────────────────
// The license folder lives under the gateway's runtime root, which the service learns from its
// environment: the checkout's .env (loaded the way src/server.js loads it) and, for an install
// built by scripts/install-systemd.sh, the unit's own `Environment=CHANNELGATE_DIR=…`, which a
// terminal never inherits. So the command reads both before it touches a license, and says on its
// first line which root it uses and where that came from.

/** The gateway service units that may set the runtime root, in the order they are read. */
export const serviceUnitPaths = (home: string = os.homedir()): string[] => [
  path.join(home, ".config", "systemd", "user", "channelgate.service"),
  path.join(home, ".config", "systemd", "user", "claude-gateway.service"),
  "/etc/systemd/system/channelgate.service",
];

/** The CHANNELGATE_DIR a unit file's `Environment=` lines set, or "" (the last assignment wins, as in systemd). */
export function unitRuntimeRoot(text: string): string {
  let found = "";
  for (const line of String(text).split("\n")) {
    const match = /^\s*Environment\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    // Space-separated assignments, each optionally double- or single-quoted as a whole.
    for (const [, quoted, single, bare] of match[1].matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
      const assignment = quoted ?? single ?? bare ?? "";
      if (assignment.startsWith("CHANNELGATE_DIR=")) found = assignment.slice("CHANNELGATE_DIR=".length);
    }
  }
  return found;
}

/** The `User=` a unit runs as ("" when it sets none: a system unit then runs as root). */
export function unitUser(text: string): string {
  let found = "";
  for (const line of String(text).split("\n")) {
    const match = /^\s*User\s*=\s*(\S*)\s*$/.exec(line);
    if (match) found = match[1];
  }
  return found;
}

/** A system-wide unit (under /etc/systemd): it belongs to the account its `User=` names. */
const isSystemUnit = (file: string) => file.startsWith("/etc/systemd/");

export interface RuntimeRootChoice {
  root: string;
  /** "environment": the caller's environment or the checkout's .env; "unit": a service unit; "default": ~/.channelgate. */
  source: "environment" | "unit" | "default";
  /** The unit file that set it (source "unit"), the caller's unit that sets none (source "default"), or the unit whose different value was not used. */
  unit: string;
  /** A unit's CHANNELGATE_DIR that differs from the root in use ("" when none does). */
  unitRoot: string;
}

/**
 * Load the checkout's .env into `env` (a variable already set wins, as process.loadEnvFile does),
 * then, when neither names a runtime root, take the CHANNELGATE_DIR of the caller's own gateway
 * unit: the first unit file that exists and belongs to the caller (a user unit, or a system unit
 * whose `User=` is the caller, or any system unit when the caller is root). That unit decides even
 * when it sets no CHANNELGATE_DIR: it then runs on the default root.
 */
export function prepareRuntimeRoot({ env = process.env, checkout = path.dirname(path.dirname(fileURLToPath(import.meta.url))), units = serviceUnitPaths(), read = (file: string) => readFileSync(file, "utf8"), user = os.userInfo().username }: {
  env?: NodeJS.ProcessEnv; checkout?: string; units?: string[]; read?: (file: string) => string; user?: string;
} = {}): RuntimeRootChoice {
  try {
    for (const [name, value] of Object.entries(parseEnv(read(path.join(checkout, ".env"))))) if (env[name] === undefined) env[name] = value;
  } catch { /* no .env: the ambient environment */ }
  let unit = "", unitRoot = "";
  for (const file of units) {
    let text = "";
    try { text = read(file); } catch { continue; }
    if (isSystemUnit(file) && user !== "root" && unitUser(text) !== user) continue;
    unit = file;
    unitRoot = unitRuntimeRoot(text);
    break;
  }
  const own = readRootEnv("CHANNELGATE_DIR", env);
  if (!own && unitRoot) {
    env.CHANNELGATE_DIR = unitRoot;
    return { root: path.resolve(unitRoot), source: "unit", unit, unitRoot: "" };
  }
  const root = own ? path.resolve(own) : path.join(os.homedir(), ".channelgate");
  return { root, source: own ? "environment" : "default", unit: unitRoot || !own ? unit : "", unitRoot: unitRoot && path.resolve(unitRoot) !== root ? path.resolve(unitRoot) : "" };
}

/** The first line of output: which runtime root, and where it came from. */
export function runtimeRootLine(choice: RuntimeRootChoice): string {
  const from = choice.source === "unit" ? `CHANNELGATE_DIR from the service unit ${choice.unit}`
    : choice.source === "environment" ? "CHANNELGATE_DIR from this environment or the checkout's .env"
    : choice.unit ? `the default: no CHANNELGATE_DIR is set, and the service unit ${choice.unit} sets none`
    : "the default: no CHANNELGATE_DIR is set and no gateway service unit sets one";
  const differs = choice.unitRoot ? ` Note: the service unit ${choice.unit} sets CHANNELGATE_DIR=${choice.unitRoot}; unset CHANNELGATE_DIR here to sign that gateway's license in.` : "";
  return `Runtime root: ${choice.root} (${from}).${differs}`;
}

export interface AgyLoginDeps {
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  print: (line: string) => void;
  printError: (line: string) => void;
  /** The container argv with no entrypoint and no arguments: it ends with the image. */
  baseArgv: (options: { binds: Array<{ source: string; target: string }>; name: string }) => Promise<string[]>;
  /** Run argv with the terminal attached; resolves with its exit code. */
  run: (argv: string[]) => Promise<number>;
  now: () => Date;
  /** The runtime root this run uses (prepareRuntimeRoot): printed first. */
  runtimeRoot?: RuntimeRootChoice;
}

const USAGE = "Usage: npm run agy-login -- <license id> [--status|--logout]";
// The runtime helper is plain JavaScript whose defaults type its options as empty; this is the
// shape it accepts (src/runtimes/container/index.js: binds, name, settings; no entrypoint, no
// arguments, so the argv ends with the image).
type ConfinedArgv = (options: { binds: Array<{ source: string; target: string }>; name: string; settings: unknown }) => Promise<string[]>;
const confinedArgv = confinedCommandArgv as unknown as ConfinedArgv;

/** The full argv of the interactive sign-in container. */
export function signInArgv(base: string[]): string[] {
  const image = base[base.length - 1];
  return [
    ...base.slice(0, -1),
    "-it",
    "-e", `HOME=${AGY_CONTAINER_HOME}`,
    "-e", "BROWSER=/bin/false",
    "-e", "AGY_CLI_DISABLE_AUTO_UPDATE=true",
    "--entrypoint", AGY_IMAGE_BINARY,
    image,
  ];
}

export async function runAgyLoginCommand(args: string[], deps: AgyLoginDeps): Promise<number> {
  const { print, printError } = deps;
  const flags = args.filter((arg) => arg.startsWith("-"));
  const ids = args.filter((arg) => !arg.startsWith("-"));
  const unknown = flags.filter((flag) => flag !== "--status" && flag !== "--logout");
  if (ids.length !== 1 || unknown.length || flags.length > 1) {
    printError(USAGE);
    return 2;
  }
  const id = ids[0];
  if (deps.runtimeRoot) print(runtimeRootLine(deps.runtimeRoot));
  const record = getLicenseRecord(id) as Record_ | null;
  if (!record) {
    printError(`No license ${id} on this gateway. Add a "${LICENSE_KINDS[AGY_LOGIN_KIND].label}" license under Settings → Licenses first, then run this with its id.`);
    // A unit's CHANNELGATE_DIR was already read (prepareRuntimeRoot); another place still needs saying.
    printError(`(Looked in the runtime root ${gatewayRoot()}. If the gateway service runs with another CHANNELGATE_DIR, run this with that CHANNELGATE_DIR set.)`);
    return 2;
  }
  if (record.kind !== AGY_LOGIN_KIND) {
    printError(`${record.label} (${id}) is a ${(LICENSE_KINDS as Record<string, { label?: string } | undefined>)[record.kind]?.label || record.kind} license; only an Antigravity "${LICENSE_KINDS[AGY_LOGIN_KIND].label}" license is signed in here.`);
    return 2;
  }
  const file = agyTokenFile(id);

  if (flags[0] === "--status") {
    if (agyLoginState(record) === "signed-in") {
      print(`${record.label} (${id}): signed in${record.signedInAt ? ` since ${record.signedInAt}` : ""}.`);
      return 0;
    }
    print(`${record.label} (${id}): not signed in. Sign it in with: ${agySignInCommand(id)}`);
    return 1;
  }

  if (flags[0] === "--logout") {
    const removed = clearAgyLogin(id);
    if (record.signedInAt) clearLicenseSignIn(id);
    print(removed
      ? `${record.label} (${id}) is signed out: its sign-in file was deleted. Turns on it are refused until an admin signs it in again.`
      : `${record.label} (${id}) was not signed in.`);
    return 0;
  }

  if (!deps.stdinIsTTY || !deps.stdoutIsTTY) {
    printError("The Antigravity sign-in needs an interactive terminal: the CLI prints a Google sign-in link and asks you to paste a code back. Run this command directly in a terminal (not piped, not from a script).");
    return 2;
  }

  const home = ensureAgyLoginHome(id);
  print(AGY_TERMS_REMINDER);
  print("");
  print(`Signing in ${record.label} (${id}). Every conversation that selects this license will run on this Google account.`);
  print("The Antigravity CLI starts now. Choose the Google sign-in, open the link it prints on your own computer, sign in, and paste the code back.");
  print("When it says you are signed in, leave it with /exit or Ctrl+C.");
  print("");
  // What was there before: leaving the CLI without signing in again must not read as a new sign-in.
  const before = agyLoginFingerprint(id);
  let argv: string[];
  try {
    const name = `cg-agy-login-${id}-${process.pid}`;
    argv = signInArgv(await deps.baseArgv({ binds: [{ source: home, target: AGY_CONTAINER_HOME }], name }));
  } catch (error) {
    printError(`The sign-in container could not be prepared: ${(error as Error)?.message || error}`);
    return 1;
  }
  const code = await deps.run(argv);

  if (settleTerminalSignIn(id) === "signed-in") {
    if (before && agyLoginFingerprint(id) === before) {
      print("");
      print(`Still signed in with the earlier sign-in; nothing changed. ${record.label} (${id}) keeps running on the same Google account${record.signedInAt ? ` (signed in ${record.signedInAt})` : ""}.`);
      return 0;
    }
    markLicenseSignedIn(id, { at: deps.now().toISOString(), via: "terminal" });
    print("");
    print(`Signed in. ${record.label} (${id}) now runs on this Google account, for every conversation that selects it. No restart is needed.`);
    return 0;
  }
  printError("");
  printError(`No sign-in was found at ${file}${code ? ` (the CLI exited with ${code})` : ""}.`);
  const files = agyHomeFiles(home);
  if (files.length) {
    printError(`The CLI left these files under ${home} (names and sizes only):`);
    for (const entry of files) printError(`  ${entry.size}\t${entry.name}`);
  } else {
    printError(`The CLI left no files under ${home}.`);
  }
  printError(`The gateway expects the sign-in at ~/${AGY_TOKEN_PATH} of that home. Run the command again and finish the Google sign-in before leaving the CLI.`);
  return 1;
}

// A terminal attached run of the container CLI. Ctrl+C is how the CLI is left, and the terminal
// sends it to this process too: it is ignored here while the CLI runs, so the sign-in is still
// checked afterwards.
function runAttached(argv: string[]): Promise<number> {
  const ignore = () => {};
  process.on("SIGINT", ignore);
  return new Promise<number>((resolve) => {
    const env = { ...process.env };
    delete env.DBUS_SESSION_BUS_ADDRESS;
    const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env });
    child.on("error", (error) => {
      console.error(`Could not start ${argv[0]}: ${error.message}`);
      resolve(127);
    });
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  }).finally(() => process.off("SIGINT", ignore));
}

export const defaultDeps = (): AgyLoginDeps => ({
  stdinIsTTY: Boolean(process.stdin.isTTY),
  stdoutIsTTY: Boolean(process.stdout.isTTY),
  print: (line) => console.log(line),
  printError: (line) => console.error(line),
  baseArgv: ({ binds, name }) => confinedArgv({ binds, name, settings: getContainerRuntime() }),
  run: runAttached,
  now: () => new Date(),
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Match the daemon's bootstrap (server.js) before any lazy runtime-path or settings read; the
  // ambient environment wins, as there, and a gateway unit's runtime root fills in for none.
  const runtimeRoot = prepareRuntimeRoot();
  process.exitCode = await runAgyLoginCommand(process.argv.slice(2), { ...defaultDeps(), runtimeRoot });
}
