// The PRIVATE per-run HOME of an Antigravity (`agy`) attempt.
//
// agy reads its MCP servers, hooks, skills and rules only from the work folder's .agents/ and
// from $HOME/.gemini, and has no flag, environment variable or file option for any of them: HOME
// is the only lever. So every attempt of a `home-file` harness (engines/contract.js
// MCP_TRANSPORTS) gets its own home under the channel's artifact dir, which the container backend
// mounts at the IDENTICAL absolute path:
//
//   <artifact dir>/agy/home-XXXXXX/                       0700, swept when the turn settles
//     .gemini/config/mcp_config.json                      the run's MCP plan, mapped below
//     .gemini/config/hooks.json                           the PreToolUse entry the caller passes ({} for none)
//     .gemini/config/.migrated                            agy's legacy hooks migration never runs
//     .gemini/config/skills/<name>/…                      the author's PERSONAL skill grants
//     .gemini/config/rules/channelgate.md                 a project folder's private and channel rules
//     .gemini/antigravity-cli/                            filled by containers/bin/cg-agy at launch
//     .channelgate-run/{mcp-secrets.json,rules-overflow.md}
//
// The launcher links the channel HOME's own entries in beside these (never its .gemini) and the
// conversation store back to the channel HOME, so a conversation resumes from any later run.
// Probed on agy 1.5.25: the global config/hooks.json fires under -p and runs before (and over) a
// workspace hook, global skills and always_on rules reach the model, and nothing is reloaded
// mid-turn — a file a turn writes into this home changes nothing for the running process, and
// the home is gone before the next one starts.
//
// A home left behind by a daemon that died mid-turn holds the run's signed capability bundle and
// the author's personal skill copies in a directory every later turn of that lane can read. The
// container backend's stale-file sweep (runtimes/container/stale-run-files.js) does not know run
// homes, so the next Antigravity attempt in the channel removes every home under agy/ that no live
// attempt of this daemon holds and that is older than that sweep's own age limit. At boot, before
// any turn or SSH session can start, the container backend's reconcile removes EVERY home under
// both artifact roots whatever its age (removeLeftoverAgyRunHomes): no attempt or session that
// held one survives a daemon restart, and a home can hold a real sign-in copy.
//
// The artifact dir is writable from inside the container as the daemon's own uid, so every
// directory below it is opened as a real directory and every file is written through
// shared-files.ts (exclusive temporary file, then rename): a link planted anywhere on the way is
// refused, never followed.
import path from "node:path";
import { respelledSync } from "./descriptor-paths.ts";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { MCP_STARTUP_TIMEOUT_SECONDS } from "../engines/mcp-timeouts.js";
import { STALE_RUN_FILE_MS } from "../runtimes/container/stale-run-files.js";
import { PERPLEXITY_MCP_NAME } from "./perplexity-research-contract.js";
import { copyTreeIntoShared, ensureSharedDir, makeSharedTempDir, openSharedDir, openSharedFile, removeSharedPath, sharedRelative, writeSharedFile } from "./shared-files.ts";

/** Where under the artifact dir the run homes live. */
export const AGY_RUN_HOMES_DIR = "agy";
/** agy loads about this many bytes of one rules or AGENTS.md file (decimal; cut at the last full line). */
export const AGY_RULES_LIMIT_BYTES = 24_000;
export const AGY_SSE_DROP_REASON = "Antigravity speaks stdio and streamable HTTP only";
const GATEWAY_RUN_DIR = ".channelgate-run";
const RULES_FILE = ".gemini/config/rules/channelgate.md";
/** The rules that did not fit the rules file; the one file of the gateway's run folder a run reads. */
export const AGY_RULES_OVERFLOW_FILE = `${GATEWAY_RUN_DIR}/rules-overflow.md`;
const SECRETS_FILE = `${GATEWAY_RUN_DIR}/mcp-secrets.json`;
// The generated protocols reach agy through the work folder's .agents/skills like every shared
// grant; a personal copy of them would list the same skill twice.
const SHARED_ONLY_SKILLS = new Set(["gateway-usage", "channel-memory"]);
// Servers whose tool calls run long (the same limits the Codex argv gives them). agy's
// `timeoutSeconds` is per server; a short one would cut a long Composio or research call.
const LONG_TOOL_SECONDS: Record<string, number> = { "composio-user": 1200, "composio-agent": 1200, [PERPLEXITY_MCP_NAME]: 960 };

export interface McpHelper { command: string; args?: readonly string[] }

/** One PreToolUse entry of agy's hooks.json (`{ matcher, hooks: [{ command }] }`). */
export interface AgyHookEntry { matcher?: string; hooks: Array<{ command: string; [field: string]: unknown }>; [field: string]: unknown }

export type AgyMcpServer =
  | { command: string; args: string[]; env?: Record<string, string>; cwd?: string; timeoutSeconds: number }
  | { serverUrl: string; headers?: Record<string, string>; timeoutSeconds: number };

export interface AgyMcpMapping {
  config: { mcpServers: Record<string, AgyMcpServer> };
  /** The 0600 bundle the secret bridge reads: logical key → value. Empty when nothing is bridged. */
  secrets: Record<string, string>;
  /** Servers agy cannot open, with the reason (reported like any other dropped connection). */
  rejected: Array<{ name: string; reason: string }>;
}

/** What a project folder's assembled CLAUDE.md carries beyond its AGENTS.md (folders.js projectChannelRules). */
export interface ProjectRules { agentsPath: string; agentsBytes: number; local: string; own: string }

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
const stringMap = (value: unknown): Record<string, string> =>
  isRecord(value) ? Object.fromEntries(Object.entries(value).filter((pair): pair is [string, string] => typeof pair[1] === "string")) : {};
// secret-env-bridge execs only a Node script with the runtime that runs it (src/mcp/secret-env-bridge.js).
const isNodeScript = (command: string, args: string[]) => /(^|\/)node$/.test(command) && /\.(js|mjs|cjs)$/.test(args[0] || "");

/**
 * The run's MCP plan (the JSON `buildEngineMcpRuntime` returns, Claude Code's shape) as agy's
 * mcp_config.json. Stdio servers keep their command; one carrying the run's signed capability goes
 * through the image's secret-env-bridge when the caller passes it, so the capability sits in a 0600
 * bundle rather than in the config agy reads (the gateway server stays the socket bridge behind
 * it). Streamable-HTTP remotes become `serverUrl`; SSE-only ones are dropped with the reason.
 * Lean (`clean`) is an empty file: no gateway, no optional server.
 */
export function agyMcpConfig(configJson: string, { clean = false, secretBridge = null, bundlePath = "" }: { clean?: boolean; secretBridge?: McpHelper | null; bundlePath?: string } = {}): AgyMcpMapping {
  const mapping: AgyMcpMapping = { config: { mcpServers: {} }, secrets: {}, rejected: [] };
  if (clean) return mapping;
  const parsed: unknown = JSON.parse(configJson || "{}");
  const servers = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
  const keyFor = new Map<string, string>();
  for (const [name, raw] of Object.entries(servers)) {
    if (!isRecord(raw)) {
      mapping.rejected.push({ name, reason: "not a server definition" });
      continue;
    }
    const timeoutSeconds = Math.max(MCP_STARTUP_TIMEOUT_SECONDS, LONG_TOOL_SECONDS[name] || 0);
    if (typeof raw.command === "string" && raw.command) {
      let command = raw.command;
      let args = strings(raw.args);
      const env = stringMap(raw.env);
      const capability = env.CG_GATEWAY_CAPABILITY;
      if (capability && secretBridge && bundlePath && isNodeScript(command, args)) {
        // One logical key per distinct value (a run signs one capability, so normally one key).
        let key = keyFor.get(capability);
        if (!key) {
          key = keyFor.size ? `gatewayCapability${keyFor.size + 1}` : "gatewayCapability";
          keyFor.set(capability, key);
          mapping.secrets[key] = capability;
        }
        delete env.CG_GATEWAY_CAPABILITY;
        args = [...(secretBridge.args || []), bundlePath, key, "CG_GATEWAY_CAPABILITY", ...args];
        command = secretBridge.command;
      }
      mapping.config.mcpServers[name] = {
        command, args,
        ...(Object.keys(env).length ? { env } : {}),
        ...(typeof raw.cwd === "string" && raw.cwd ? { cwd: raw.cwd } : {}),
        timeoutSeconds,
      };
      continue;
    }
    const url = typeof raw.url === "string" ? raw.url : typeof raw.serverUrl === "string" ? raw.serverUrl : "";
    if (!url) {
      mapping.rejected.push({ name, reason: "neither a command nor an address" });
      continue;
    }
    const type = typeof raw.type === "string" ? raw.type : "http";
    if (type === "sse") {
      mapping.rejected.push({ name, reason: AGY_SSE_DROP_REASON });
      continue;
    }
    if (type !== "http" && type !== "streamable-http") {
      mapping.rejected.push({ name, reason: `unknown transport ${type}` });
      continue;
    }
    const headers = stringMap(raw.headers);
    mapping.config.mcpServers[name] = { serverUrl: url, ...(Object.keys(headers).length ? { headers } : {}), timeoutSeconds };
  }
  return mapping;
}

/** Where the hook's capability sits in a run home (0600, beside the MCP secret bundle). */
export const AGY_HOOK_CAPABILITY_FILE = `${GATEWAY_RUN_DIR}/hook-capability`;
/** agy waits this long for the hook (seconds): longer than an approval card's four minutes. */
export const AGY_HOOK_TIMEOUT_SECONDS = 300;

const shellQuote = (value: string): string => `'${String(value).replace(/'/g, `'\\''`)}'`;

/**
 * The PreToolUse entry that sends every tool call to the gateway: `matcher: "*"`, the image's hook
 * helper (an absolute runtime and script) with the capability file as its one argument. agy runs
 * the command through `sh -c`, so every word is quoted.
 */
export function agyApprovalHookEntry(helper: McpHelper, capabilityFile: string): AgyHookEntry {
  if (!helper?.command || !path.isAbsolute(helper.command)) throw new Error("the Antigravity approval hook needs an absolute runtime path");
  if (!path.isAbsolute(capabilityFile)) throw new Error("the Antigravity approval hook needs an absolute capability path");
  const words = [helper.command, ...(helper.args || []), capabilityFile];
  return { matcher: "*", hooks: [{ type: "command", command: words.map(shellQuote).join(" "), timeout: AGY_HOOK_TIMEOUT_SECONDS }] };
}

/**
 * Arm a run home's approval hook: the hook capability written 0600 into the home's gateway folder
 * and hooks.json rewritten with the entry, both never through a link (shared-files.ts). agy reads
 * the file once at start (probe P9), so this runs before the spawn. Returns the capability path.
 */
export function installAgyApprovalHook({ artifactDir, home, helper, capability }: { artifactDir: string; home: string; helper: McpHelper; capability: string }): string {
  if (!artifactDir || !home) throw new Error("the Antigravity approval hook needs the run home");
  if (!capability) throw new Error("the Antigravity approval hook needs its capability");
  sharedRelative(artifactDir, home); // beneath the artifact dir, or refused
  const capabilityFile = path.join(home, AGY_HOOK_CAPABILITY_FILE);
  const entry = agyApprovalHookEntry(helper, capabilityFile);
  const options = { mode: 0o600, dirMode: 0o700 };
  writeSharedFile(artifactDir, capabilityFile, capability, options);
  writeSharedFile(artifactDir, path.join(home, ".gemini/config/hooks.json"), agyHooksFile(entry), options);
  return capabilityFile;
}

/** agy's hooks.json: the caller's one PreToolUse entry, or no hook at all. */
export function agyHooksFile(hook: AgyHookEntry | null | undefined): string {
  return `${JSON.stringify(hook ? { channelgate: { PreToolUse: [hook] } } : {}, null, 2)}\n`;
}

const bytes = (text: string) => Buffer.byteLength(text);
// The longest prefix of `text` within `limit` bytes that ends at a line break ("" when none does).
function cutAtLine(text: string, limit: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= limit) return text;
  const cut = buffer.subarray(0, limit).lastIndexOf(0x0a);
  return cut <= 0 ? "" : buffer.subarray(0, cut + 1).toString("utf8");
}

/**
 * The rules file of a project folder: the private and channel rules agy would otherwise never see
 * (it reads AGENTS.md and GEMINI.md, never CLAUDE.md or AGENTS.override.md), as an always_on rule
 * (a rules file without that frontmatter is not loaded at all). agy loads about 24,000 bytes of a
 * file: a work-folder AGENTS.md over that gets a pointer to read it in full, and rules over that
 * keep what fits and point at the rest, which `overflow` returns for the overflow file.
 */
export function agyRulesFile(rules: ProjectRules | null | undefined, { overflowPath = "", limit = AGY_RULES_LIMIT_BYTES }: { overflowPath?: string; limit?: number } = {}): { text: string; overflow: string; warnings: string[] } | null {
  if (!rules) return null;
  const warnings: string[] = [];
  const head: string[] = [];
  if (rules.agentsBytes > limit) {
    warnings.push(`${rules.agentsPath} is ${rules.agentsBytes} bytes; Antigravity loads only about ${limit}`);
    head.push(`Antigravity loads only the first ${limit} bytes of ${rules.agentsPath}, and it is ${rules.agentsBytes} bytes long: read it in full with read_file before you start.`);
  }
  const body = [rules.local, rules.own].map((part) => part.trim()).filter(Boolean).join("\n\n");
  if (!body && !head.length) return null;
  const tail = `The rest of these rules is in ${overflowPath}: read it in full with read_file before you start.`;
  const budget = limit - bytes(head.join("\n\n")) - bytes(tail) - 16;
  let kept = `${body}\n`;
  let overflow = "";
  if (bytes(kept) > budget) {
    kept = cutAtLine(kept, Math.max(0, budget));
    overflow = `${body}\n`.slice(kept.length);
    warnings.push(`the channel's rules are ${bytes(body)} bytes; ${bytes(overflow)} of them moved to ${overflowPath}`);
  }
  const parts = [...head, kept.trimEnd(), ...(overflow ? [tail] : [])].filter(Boolean);
  return { text: `---\ntrigger: always_on\n---\n${parts.join("\n\n")}\n`, overflow, warnings };
}

export interface AgyRunHomeInput {
  /** The channel's artifact dir: daemon-derived, mounted at the identical path. */
  artifactDir: string;
  /** The run's MCP plan as JSON (buildEngineMcpRuntime's `mcpConfigJson`). */
  mcpConfigJson: string;
  clean?: boolean;
  /** The PreToolUse entry (agy-approval-hook); none writes an empty hooks file. */
  hook?: AgyHookEntry | null;
  /** The run's personal skill grants, materialized under the artifact dir (run-grant-artifacts.js). */
  personalSkillsDir?: string;
  /** A project folder's rules (folders.js projectChannelRules), null for any other folder. */
  rules?: ProjectRules | null;
  /** The image's secret-env-bridge (runtime.helperCommand); none keeps every server's env as given. */
  secretBridge?: McpHelper | null;
  /** Files a license adapter needs in the home (relative path → content), written 0600. */
  credentialFiles?: Record<string, string>;
}

export interface AgyRunHome {
  /** The home's absolute path: the same string on both sides of the container. */
  home: string;
  configFile: string;
  /** Servers the mapping dropped, for the turn's dropped-connection note. */
  rejected: Array<{ name: string; reason: string }>;
  /** Rules that did not fit the rules file (also written to the overflow file the rules point at). */
  rulesOverflow: string;
  warnings: string[];
  /** Write one more file into the home (a license's credential file), 0600, never through a link. */
  writeCredentialFile(relativePath: string, content: string | Uint8Array): string;
  /**
   * Read one file of the home back (a credential file the CLI may have rewritten): null when it is
   * absent, a link, not a regular file, or one of its directories is a link or larger than `maxBytes`.
   */
  readHomeFile(relativePath: string, options?: { maxBytes?: number }): { body: Buffer; mtimeMs: number } | null;
  /** Remove the whole home. */
  sweep(): void;
}

function homeRelative(relativePath: string): string {
  const text = String(relativePath || "");
  if (!text || path.isAbsolute(text) || text.split("/").some((part) => part === ".." || part === "")) {
    throw Object.assign(new Error(`refusing the run-home path ${JSON.stringify(text)}`), { code: "EOUTSIDE" });
  }
  return text;
}

// Copy the personal grants' skill folders (real directories only; the generated protocols are
// shared) into the home. The source is opened as a pinned directory beneath the artifact dir and
// each folder is read through that descriptor, so a link planted on the way is never followed.
function copyPersonalSkills(base: string, source: string, dest: string): string[] {
  let pinned;
  try {
    pinned = openSharedDir(base, source);
  } catch {
    return [];
  }
  try {
    const names = respelledSync(path.resolve(base, source), () => readdirSync(pinned.path, { withFileTypes: true }), [[pinned, path.resolve(base, source)]])
      .filter((entry) => entry.isDirectory() && !SHARED_ONLY_SKILLS.has(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const name of names) {
      respelledSync(path.resolve(base, source, name), () => copyTreeIntoShared(base, path.join(dest, name), `${pinned.path}/${name}`, { dirMode: 0o700 }), [[pinned, path.resolve(base, source)]]);
    }
    return names;
  } finally {
    pinned.close();
  }
}

// The homes this daemon's live attempts hold (absolute paths), never swept as stale.
const liveHomes = new Set<string>();

/**
 * Remove the run homes under `artifactDir`/agy that no live attempt of this daemon holds and that
 * are older than `maxAgeMs` (a daemon that died mid-turn left them). Never follows a link, never
 * throws; returns how many it removed.
 */
export function sweepStaleAgyRunHomes(artifactDir: string, { now = Date.now(), maxAgeMs = STALE_RUN_FILE_MS }: { now?: number; maxAgeMs?: number } = {}): number {
  let removed = 0;
  let holder;
  try {
    holder = openSharedDir(artifactDir, AGY_RUN_HOMES_DIR);
  } catch {
    return 0;
  }
  try {
    for (const entry of readdirSync(holder.path, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("home-")) continue;
      const home = path.join(artifactDir, AGY_RUN_HOMES_DIR, entry.name);
      if (liveHomes.has(home)) continue;
      try {
        if (lstatSync(`${holder.path}/${entry.name}`).mtimeMs >= now - maxAgeMs) continue;
        removeSharedPath(artifactDir, home);
        removed += 1;
      } catch { /* raced with its own sweep */ }
    }
  } catch { /* a sweep must not fail the attempt */ } finally {
    holder.close();
  }
  return removed;
}

/** What one boot pass removed and what it stepped over (paths only, never a file's content). */
export interface LeftoverAgyHomes { removed: number; skipped: string[] }

const NOT_THERE_CODES = new Set(["ENOENT"]);

// The run homes under one artifact dir (`<base>/<relative>/agy/home-*`), every one removed whatever
// its age. `base` is the trust anchor: every component below it is opened without following a link.
function removeAgyHomesBeneath(base: string, artifactRelative: string, out: LeftoverAgyHomes, log: (line: string) => void): void {
  const holderRelative = path.posix.join(artifactRelative, AGY_RUN_HOMES_DIR);
  let holder;
  try {
    holder = openSharedDir(base, holderRelative);
  } catch (error: any) {
    if (NOT_THERE_CODES.has(error?.code)) return;
    out.skipped.push(path.join(base, holderRelative));
    log(`[agy] boot: skipped ${path.join(base, holderRelative)} — not a real directory under the artifact root (${error?.code || "refused"})`);
    return;
  }
  try {
    for (const entry of readdirSync(holder.path, { withFileTypes: true })) {
      if (!entry.name.startsWith("home-")) continue;
      const home = path.join(base, holderRelative, entry.name);
      if (!entry.isDirectory()) {
        out.skipped.push(home);
        log(`[agy] boot: skipped ${home} — not a real directory`);
        continue;
      }
      if (liveHomes.has(home)) continue;
      try {
        removeSharedPath(base, home);
        out.removed += 1;
      } catch (error: any) {
        out.skipped.push(home);
        log(`[agy] boot: could not remove ${home} (${error?.code || "refused"})`);
      }
    }
  } catch (error: any) {
    log(`[agy] boot: could not list ${path.join(base, holderRelative)} (${error?.code || "refused"})`);
  } finally {
    holder.close();
  }
}

/**
 * Boot only: remove EVERY Antigravity run home under the given artifact roots
 * (`<root>/<platform folder>/<slug>/agy/home-*`), whatever its age. No Antigravity attempt and no
 * brokered SSH session outlives the daemon that started it (a turn's engine process is a `run-`
 * group the boot sweep kills and recovery replays; a background agent is an in-process turn; an SSH
 * session's byte pipe runs through the daemon; a detached shell job never gets a run home), so
 * every home found here holds a dead attempt's sign-in copy and capability. The copy is NOT written
 * back to its license — a dead attempt's copy is not trusted. Channels whose container is not
 * running are covered too: the walk is over the roots, not over containers. A platform folder,
 * channel folder, `agy` folder or home that is a link or not a directory is never followed; a home
 * like that is skipped and logged. Never throws.
 */
export function removeLeftoverAgyRunHomes(roots: readonly string[], { log = (line: string) => console.warn(line) }: { log?: (line: string) => void } = {}): LeftoverAgyHomes {
  const out: LeftoverAgyHomes = { removed: 0, skipped: [] };
  const realDirs = (dir: { path: string }) => readdirSync(dir.path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  for (const root of roots) {
    if (!root) continue;
    let rootDir;
    try {
      rootDir = openSharedDir(root, "");
    } catch {
      continue; // no such root yet: nothing was ever run there
    }
    try {
      for (const platform of realDirs(rootDir)) {
        let platformDir;
        try {
          platformDir = openSharedDir(root, platform);
        } catch {
          continue;
        }
        try {
          for (const slug of realDirs(platformDir)) removeAgyHomesBeneath(root, path.posix.join(platform, slug), out, log);
        } catch (error: any) {
          log(`[agy] boot: could not list ${path.join(root, platform)} (${error?.code || "refused"})`);
        } finally {
          platformDir.close();
        }
      }
    } catch (error: any) {
      log(`[agy] boot: could not list ${root} (${error?.code || "refused"})`);
    } finally {
      rootDir.close();
    }
  }
  return out;
}

/** A home the caller removed itself (removeSharedPath) is no longer live: a no-op for any other path. */
export function releaseAgyRunHome(home: string): void {
  liveHomes.delete(home);
}

/** Write one attempt's private home. The caller sweeps it when the turn settles (`sweep`). */
export function createAgyRunHome(input: AgyRunHomeInput): AgyRunHome {
  const base = input.artifactDir;
  if (!base) throw new Error("an Antigravity run needs the channel's artifact dir for its private home");
  sweepStaleAgyRunHomes(base);
  const made = makeSharedTempDir(base, AGY_RUN_HOMES_DIR, "home-");
  made.dir.close();
  const home = path.join(base, AGY_RUN_HOMES_DIR, made.name);
  liveHomes.add(home);
  const at = (relative: string) => path.join(home, relative);
  const write = (relative: string, body: string | Uint8Array) => writeSharedFile(base, at(relative), body, { mode: 0o600, dirMode: 0o700 });
  try {
    for (const dir of [".gemini", ".gemini/config", ".gemini/antigravity-cli", GATEWAY_RUN_DIR]) ensureSharedDir(base, at(dir));
    write(".gemini/config/.migrated", "");
    const bundlePath = at(SECRETS_FILE);
    const mapping = agyMcpConfig(input.mcpConfigJson, { clean: input.clean, secretBridge: input.secretBridge, bundlePath });
    if (Object.keys(mapping.secrets).length) write(SECRETS_FILE, JSON.stringify(mapping.secrets));
    write(".gemini/config/mcp_config.json", `${JSON.stringify(mapping.config, null, 2)}\n`);
    write(".gemini/config/hooks.json", agyHooksFile(input.hook));
    if (!input.clean && input.personalSkillsDir) {
      sharedRelative(base, input.personalSkillsDir); // beneath the artifact dir, or refused
      copyPersonalSkills(base, input.personalSkillsDir, at(".gemini/config/skills"));
    }
    const rules = agyRulesFile(input.rules, { overflowPath: at(AGY_RULES_OVERFLOW_FILE) });
    if (rules) {
      write(RULES_FILE, rules.text);
      if (rules.overflow) write(AGY_RULES_OVERFLOW_FILE, rules.overflow);
      for (const warning of rules.warnings) console.warn(`[agy] ${warning}`);
    }
    const writeCredentialFile = (relativePath: string, content: string | Uint8Array) => {
      const relative = homeRelative(relativePath);
      write(relative, content);
      return at(relative);
    };
    for (const [relative, content] of Object.entries(input.credentialFiles || {})) writeCredentialFile(relative, content);
    // The container writes this home as the daemon's own uid: the file is opened without following
    // a link at any component, and read through that descriptor.
    const readHomeFile = (relativePath: string, { maxBytes = 64 * 1024 }: { maxBytes?: number } = {}) => {
      const file = openSharedFile(base, at(homeRelative(relativePath)));
      if (!file) return null;
      try {
        if (file.size > maxBytes) return null;
        return { body: respelledSync(path.resolve(base, at(homeRelative(relativePath))), () => readFileSync(file.path)), mtimeMs: file.mtime.getTime() };
      } finally {
        file.close();
      }
    };
    return {
      home,
      configFile: at(".gemini/config/mcp_config.json"),
      rejected: mapping.rejected,
      rulesOverflow: rules?.overflow || "",
      warnings: rules?.warnings || [],
      writeCredentialFile,
      readHomeFile,
      sweep: () => {
        try { removeSharedPath(base, home); } finally { liveHomes.delete(home); }
      },
    };
  } catch (error) {
    liveHomes.delete(home);
    try { removeSharedPath(base, home); } catch { /* the original failure is the one to report */ }
    throw error;
  }
}
