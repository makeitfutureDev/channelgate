#!/usr/bin/env node
// The gateway's own configuration from a terminal on the gateway machine, with no dashboard
// sign-in: read it, export it, and apply a setup document or single values.
//
//   npm run settings -- status                       what is still missing before people can use it
//   npm run settings -- schema                       every setting: key, type, when a change applies
//   npm run settings -- get [key …]                  current values (a secret: set or not set)
//   npm run settings -- export [-o file]             the current setup as a document, secrets as references
//   npm run settings -- plan  <file|->               what applying the document would change
//   npm run settings -- apply <file|->               apply it
//   npm run settings -- set key=value [key=value …]  apply single values
//   npm run settings -- unset <secret key> […]       remove stored secrets
//
// Add --json for machine-readable output and --secrets-stdin to pipe NAME=value lines that the
// document's { "fromEnv": "NAME" } references read.
//
// Run it as the gateway's service user, in the gateway's checkout. While the gateway runs, the
// command talks to it over a socket only that user reaches (src/gateway/settings-socket.ts): the
// change is validated, audited and followed by its effects, as one saved on the admin dashboard.
// While no gateway runs — a fresh install before its first start — the command writes the runtime
// root itself, with the same validation and audit, and the effects are the first boot's.
//
// A setup document (JSON):
//   { "settings":       { "slackBotToken": { "fromEnv": "SLACK_BOT_TOKEN" }, "runConcurrency": 4 },
//     "admins":         [ { "id": "U0123ABCD", "name": "Ada" } ],
//     "users":          [ "U0456EFGH" ],
//     "engineLicenses": [ { "kind": "claude-api", "label": "Main", "apiKey": { "fromEnv": "ANTHROPIC_KEY" }, "default": true } ] }
//
// A secret is never printed: not by get, export or plan, and not in an error.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gatewayRoot } from "../src/config/runtime-root.ts";
import { gatewaySettingField } from "../src/config/gateway-settings.ts";
import { readSecretLines, resolveSetupSecrets, secretReferenceOf } from "../src/gateway/gateway-setup-secrets.ts";
import { appliedLines, appliesWords, planLines, valueLines } from "../src/gateway/gateway-setup-words.ts";
import { askSettingsSocket, settingsSocketPath, type SettingsSocketReply, type SettingsSocketRequest } from "../src/gateway/settings-socket-protocol.ts";
import type { SettingFact, SettingValueRow, SetupApplied, SetupPlan } from "../src/gateway/gateway-setup.ts";
import { prepareRuntimeRoot, runtimeRootLine, type RuntimeRootChoice } from "./agy-login.ts";

export const EXIT_OK = 0, EXIT_REFUSED = 1, EXIT_USAGE = 2, EXIT_PARTIAL = 3;

type Ask = (request: Omit<SettingsSocketRequest, "v">) => Promise<SettingsSocketReply>;
/** How the command reaches the configuration: a running gateway's socket, or the runtime root itself. */
export interface GatewayLink { running: boolean; ask: Ask }

export interface SettingsCommandDeps {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  print: (line: string) => void;
  printError: (line: string) => void;
  readFile: (file: string) => string;
  writeFile: (file: string, text: string) => void;
  readStdin: () => Promise<string>;
  /** Resolved once per command, when it first needs the gateway. Throws the sentence to print when it cannot. */
  gateway: () => Promise<GatewayLink>;
  /** The first line of output; "" in tests. */
  rootLine: string;
}

export const USAGE = [
  "Usage: npm run settings -- <command> [options]",
  "",
  "  status                        what is still missing before people can use this gateway",
  "  schema                        every setting: key, type, when a change applies",
  "  get [key …]                   current values (a secret shows only whether it is set)",
  "  export [-o <file>]            the current setup as a document; secrets become references",
  "  plan <file|->                 what applying a setup document would change",
  "  apply <file|->                apply a setup document",
  "  set key=value [key=value …]   apply single values (a secret: key=env:NAME or key=file:PATH)",
  "  unset <secret key> […]        remove stored secrets",
  "",
  "Options: --json   --secrets-stdin (NAME=value lines for { \"fromEnv\": \"NAME\" } references)",
  "",
  "A setup document is JSON with any of: settings, admins, users, engineLicenses.",
].join("\n");

interface Parsed { command: string; args: string[]; json: boolean; secretsStdin: boolean; out: string }

function parseArgv(argv: readonly string[]): Parsed | string {
  const parsed: Parsed = { command: "", args: [], json: false, secretsStdin: false, out: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") parsed.json = true;
    else if (arg === "--secrets-stdin") parsed.secretsStdin = true;
    else if (arg === "-o" || arg === "--output") {
      const file = argv[index + 1];
      if (!file) return `${arg} needs a file name.`;
      parsed.out = file;
      index += 1;
    } else if (arg === "-h" || arg === "--help") parsed.command ||= "help";
    else if (arg.startsWith("--")) return `Unknown option ${arg}.`;
    else if (!parsed.command) parsed.command = arg;
    else parsed.args.push(arg);
  }
  return parsed;
}

/** `key=value` words as a setup document's settings. A value is JSON when it parses as JSON, text otherwise. */
export function readAssignments(words: readonly string[]): { ok: true; settings: Record<string, unknown> } | { ok: false; error: string } {
  const settings: Record<string, unknown> = {};
  for (const word of words) {
    const at = word.indexOf("=");
    const key = at > 0 ? word.slice(0, at).trim() : "";
    if (!key) return { ok: false, error: `"${word.slice(0, 40)}" is not key=value.` };
    const raw = word.slice(at + 1);
    if (raw.startsWith("env:")) { settings[key] = { fromEnv: raw.slice(4) }; continue; }
    if (raw.startsWith("file:")) { settings[key] = { fromFile: raw.slice(5) }; continue; }
    // A command line is visible to every process on the machine and lands in the shell history.
    if (gatewaySettingField(key)?.secret) {
      return { ok: false, error: `${key} is a secret: a value on the command line is visible to other processes. Use ${key}=env:NAME or ${key}=file:PATH.` };
    }
    let value: unknown = raw;
    try { value = JSON.parse(raw); } catch { /* plain text */ }
    settings[key] = value;
  }
  return { ok: true, settings };
}

const fail = (deps: SettingsCommandDeps, json: boolean, error: string, extra: Record<string, unknown> = {}): void => {
  if (json) deps.print(JSON.stringify({ ok: false, error, ...extra }));
  else deps.printError(error);
};

async function loadDocument(parsed: Parsed, deps: SettingsCommandDeps): Promise<{ ok: true; document: unknown; literals: string[]; baseDir: string } | { ok: false; error: string }> {
  const source = parsed.args[0];
  if (!source) return { ok: false, error: `${parsed.command} needs a setup document: a file name, or - for standard input.` };
  if (source === "-" && parsed.secretsStdin) return { ok: false, error: "Standard input carries either the document (-) or the secrets (--secrets-stdin), not both." };
  let text = "";
  try { text = source === "-" ? await deps.readStdin() : deps.readFile(path.resolve(deps.cwd, source)); } catch (error) {
    return { ok: false, error: `${source} could not be read (${(error as NodeJS.ErrnoException)?.code || "error"}).` };
  }
  let document: unknown;
  // A parse error's message can quote the text around it, which may be a credential: say where, not what.
  try { document = JSON.parse(text); } catch { return { ok: false, error: `${source === "-" ? "The piped document" : source} is not valid JSON.` }; }
  return resolveDocument(document, parsed, deps, source === "-" ? deps.cwd : path.dirname(path.resolve(deps.cwd, source)));
}

async function resolveDocument(document: unknown, parsed: Parsed, deps: SettingsCommandDeps, baseDir: string): Promise<{ ok: true; document: unknown; literals: string[]; baseDir: string } | { ok: false; error: string }> {
  let env: Record<string, string | undefined> = { ...deps.env };
  if (parsed.secretsStdin) {
    const lines = readSecretLines(await deps.readStdin());
    if (!lines.ok) return lines;
    env = { ...env, ...lines.env };
  }
  const resolved = resolveSetupSecrets(document, { env, readFile: deps.readFile, baseDir });
  if (!resolved.ok) return resolved;
  return { ok: true, document: resolved.document, literals: resolved.literals, baseDir };
}

const schemaLines = (rows: readonly SettingFact[]): string[] => {
  const out: string[] = [];
  let section = "";
  for (const row of [...rows].sort((a, b) => a.section.localeCompare(b.section) || a.key.localeCompare(b.key))) {
    if (row.section !== section) { section = row.section; out.push(`[${section}]`); }
    out.push(`  ${row.key}${row.secret ? " (secret)" : ""}: ${row.expects}; applies ${appliesWords(row.applies)}`);
  }
  return out;
};

async function sendDocument(op: "plan" | "apply", document: unknown, literals: readonly string[], parsed: Parsed, deps: SettingsCommandDeps): Promise<number> {
  let link: GatewayLink;
  try { link = await deps.gateway(); } catch (error) { fail(deps, parsed.json, (error as Error).message); return EXIT_REFUSED; }
  const reply = await link.ask({ op, keys: [], setup: document });
  const warning = literals.length
    ? `Note: the document itself holds ${literals.length === 1 ? "a secret" : "secrets"} (${literals.join(", ")}). Keep the file private, or use { "fromEnv": "NAME" } references.`
    : "";
  if (parsed.json) {
    deps.print(JSON.stringify({ ...reply, ...(literals.length ? { literalSecrets: literals } : {}) }));
  } else if (reply.ok) {
    const running = reply.running !== false;
    const lines = op === "plan"
      ? planLines(reply as unknown as SetupPlan)
      : appliedLines(reply as unknown as SetupApplied, { running, missing: Array.isArray(reply.missing) ? reply.missing as string[] : [] });
    if (op === "plan" && !running) lines.push("The gateway is not running: applying stores this for its next start.");
    for (const line of lines) deps.print(line);
    if (warning) deps.printError(warning);
  } else {
    deps.printError(reply.error);
    const applied = reply.applied as Partial<SetupApplied> | undefined;
    if (applied) {
      deps.printError("Applied before that:");
      const done: SetupApplied = { ok: true, settings: applied.settings || [], changed: applied.changed || [], restartNeeded: [], admins: applied.admins || [], users: applied.users || [], engineLicenses: applied.engineLicenses || [], notes: [] };
      for (const line of appliedLines(done)) deps.printError(`  ${line}`);
    }
  }
  if (reply.ok) return EXIT_OK;
  return reply.applied ? EXIT_PARTIAL : EXIT_REFUSED;
}

/** Run one command. Returns the process exit code. */
export async function runSettingsCommand(argv: readonly string[], deps: SettingsCommandDeps): Promise<number> {
  const parsed = parseArgv(argv);
  if (typeof parsed === "string") { deps.printError(parsed); deps.printError(USAGE); return EXIT_USAGE; }
  if (!parsed.command || parsed.command === "help") { deps.print(USAGE); return parsed.command ? EXIT_OK : EXIT_USAGE; }
  if (deps.rootLine && !parsed.json) deps.printError(deps.rootLine);
  const read = async (op: "status" | "schema" | "get" | "export", keys: string[] = []): Promise<SettingsSocketReply | null> => {
    let link: GatewayLink;
    try { link = await deps.gateway(); } catch (error) { fail(deps, parsed.json, (error as Error).message); return null; }
    const reply = await link.ask({ op, keys, setup: undefined });
    if (!reply.ok) { fail(deps, parsed.json, reply.error); return null; }
    return reply;
  };
  switch (parsed.command) {
    case "status": {
      const reply = await read("status");
      if (!reply) return EXIT_REFUSED;
      if (parsed.json) { deps.print(JSON.stringify(reply)); return EXIT_OK; }
      const missing = Array.isArray(reply.missing) ? reply.missing as string[] : [];
      deps.print(reply.running === false ? "The gateway is not running." : "The gateway is running.");
      if (!missing.length) deps.print("Nothing is missing: a chat system, an organization admin and a dashboard sign-in are configured.");
      else { deps.print("Still missing before people can use this gateway:"); for (const line of missing) deps.print(`  ${line}`); }
      return EXIT_OK;
    }
    case "schema": {
      const reply = await read("schema");
      if (!reply) return EXIT_REFUSED;
      if (parsed.json) deps.print(JSON.stringify(reply));
      else for (const line of schemaLines(reply.settings as SettingFact[])) deps.print(line);
      return EXIT_OK;
    }
    case "get": {
      const reply = await read("get", parsed.args);
      if (!reply) return EXIT_REFUSED;
      if (parsed.json) deps.print(JSON.stringify(reply));
      else for (const line of valueLines(reply.settings as SettingValueRow[])) deps.print(line);
      return EXIT_OK;
    }
    case "export": {
      const reply = await read("export");
      if (!reply) return EXIT_REFUSED;
      const text = `${JSON.stringify(reply.setup, null, 2)}\n`;
      if (parsed.out) {
        const file = path.resolve(deps.cwd, parsed.out);
        deps.writeFile(file, text);
        deps.printError(`Wrote ${file}. Stored secrets are { "fromEnv": "NAME" } references: supply the values when you apply it.`);
      } else deps.print(text.trimEnd());
      return EXIT_OK;
    }
    case "plan":
    case "apply": {
      const loaded = await loadDocument(parsed, deps);
      if (!loaded.ok) { fail(deps, parsed.json, loaded.error); return EXIT_REFUSED; }
      return sendDocument(parsed.command, loaded.document, loaded.literals, parsed, deps);
    }
    case "set": {
      if (!parsed.args.length) { deps.printError("set needs at least one key=value."); return EXIT_USAGE; }
      const assignments = readAssignments(parsed.args);
      if (!assignments.ok) { fail(deps, parsed.json, assignments.error); return EXIT_REFUSED; }
      const resolved = await resolveDocument({ settings: assignments.settings }, parsed, deps, deps.cwd);
      if (!resolved.ok) { fail(deps, parsed.json, resolved.error); return EXIT_REFUSED; }
      return sendDocument("apply", resolved.document, [], parsed, deps);
    }
    case "unset": {
      if (!parsed.args.length) { deps.printError("unset needs at least one secret's key."); return EXIT_USAGE; }
      const plain = parsed.args.find((key) => gatewaySettingField(key) && !gatewaySettingField(key)?.secret);
      if (plain) { fail(deps, parsed.json, `${plain} is not a secret: give it a value with set ${plain}=….`); return EXIT_REFUSED; }
      return sendDocument("apply", { settings: Object.fromEntries(parsed.args.map((key) => [key, null])) }, [], parsed, deps);
    }
    default:
      deps.printError(`Unknown command ${parsed.command}.`);
      deps.printError(USAGE);
      return EXIT_USAGE;
  }
}

// ── Reaching the gateway ────────────────────────────────────────────────────────────────────────
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException)?.code === "EPERM"; }
}

/** The pid in the runtime root's singleton lock when that process is alive, else 0. */
export function runningGatewayPid(root: string, read: (file: string) => string = (file) => readFileSync(file, "utf8")): number {
  try {
    const pid = Number(JSON.parse(read(path.join(root, "gateway.lock"))).pid);
    return pidAlive(pid) ? pid : 0;
  } catch { return 0; }
}

/**
 * The runtime root itself, for a gateway that is not running. The modules that open the database
 * are loaded only here. An apply holds the gateway's own singleton lock while it writes, so a
 * gateway that starts in that moment waits for its next start attempt instead of racing it.
 */
export async function offlineLink(): Promise<GatewayLink> {
  const [{ ensureRoot }, { applySettingsToEnv }, { acquireSingletonLock }, { serveSettingsRequest }] = await Promise.all([
    import("../src/config/store.js"), import("../src/config/settings.js"), import("../src/util/singleton.js"), import("../src/gateway/settings-socket.ts"),
  ]);
  let prepared = false;
  const prepare = async (): Promise<string> => {
    const root = await (ensureRoot as () => Promise<string>)();
    if (!prepared) {
      // The runtime root holds credentials: the daemon user's alone, as the gateway keeps it.
      chmodSync(root, 0o700);
      (applySettingsToEnv as () => void)();
      prepared = true;
    }
    return root;
  };
  return {
    running: false,
    ask: async (request) => {
      const root = await prepare();
      if (request.op !== "apply") return serveSettingsRequest({ v: 1, ...request }, { running: false });
      let lock: { release: () => void };
      try { lock = (acquireSingletonLock as (root: string) => { release: () => void })(root); } catch {
        return { ok: false, error: "The gateway started while this command was running. Run it again: it will then reach the running gateway." };
      }
      try { return await serveSettingsRequest({ v: 1, ...request }, { running: false }); } finally { lock.release(); }
    },
  };
}

/** A running gateway through its socket; the runtime root itself when none runs; a refusal in between. */
export async function reachGateway({ socketPath = settingsSocketPath(), root = gatewayRoot(), offline = offlineLink, ask = askSettingsSocket } = {}): Promise<GatewayLink> {
  try {
    const status = await ask({ op: "status", keys: [], setup: undefined }, { socketPath, timeoutMs: 15_000 });
    if (status.ok) return { running: true, ask: (request) => ask(request, { socketPath }) };
    throw new Error(status.error);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ECONNREFUSED") throw new Error(`The running gateway could not be reached: ${(error as Error).message}`);
  }
  const pid = runningGatewayPid(root);
  if (pid) {
    throw new Error(`A gateway is running on ${root} (pid ${pid}) but does not offer this command: it runs an older build, or its settings socket could not start (see its log for "[settings]"). Update or restart it, then run this again. Nothing was changed.`);
  }
  return offline();
}

export const defaultDeps = (runtimeRoot: RuntimeRootChoice): SettingsCommandDeps => {
  let link: Promise<GatewayLink> | null = null;
  return {
    env: process.env,
    cwd: process.env.INIT_CWD || process.cwd(),
    print: (line) => { process.stdout.write(`${line}\n`); },
    printError: (line) => { process.stderr.write(`${line}\n`); },
    readFile: (file) => readFileSync(file, "utf8"),
    // An export names every setting and person of the gateway: the operator's own file.
    writeFile: (file, text) => { writeFileSync(file, text, { mode: 0o600 }); chmodSync(file, 0o600); },
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("utf8");
    },
    gateway: () => (link ||= reachGateway()),
    rootLine: runtimeRootLine(runtimeRoot),
  };
};

// `secretReferenceOf` is re-exported for the tests that build documents the way a person writes them.
export { secretReferenceOf };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Match the daemon's bootstrap (server.js) before any runtime-path or settings read: the ambient
  // environment wins, the checkout's .env fills in, then a gateway unit's runtime root.
  const runtimeRoot = prepareRuntimeRoot();
  // Standard output is the command's answer alone (--json is parsed by agents): what the gateway's
  // modules log while they load goes to standard error.
  console.log = (...words: unknown[]) => console.error(...words);
  try {
    process.exitCode = await runSettingsCommand(process.argv.slice(2), defaultDeps(runtimeRoot));
  } catch (error) {
    console.error(`The command failed: ${(error as Error)?.message || error}`);
    process.exitCode = EXIT_REFUSED;
  }
}
