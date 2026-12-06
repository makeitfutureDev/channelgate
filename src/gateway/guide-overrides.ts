// Which shipped version an admin-saved page of the chat operating manual was based on, and whether
// the shipped page has changed since.
//
// An admin may override any file of the `gateway-usage` guide (./guide.js: the override wins per
// file, for good). Without a record of what it was based on, an override silently hides every later
// shipped change to that page, renamed tools included. This module keeps that record and answers,
// per overridden file, one of:
//   new-page   no shipped page has that name: nothing to fall behind;
//   redundant  the saved bytes are the shipped page's bytes today;
//   current    the page it was based on (or last reviewed against) is today's shipped page;
//   stale      the shipped page changed since the page it was based on;
//   unknown    no record and none could be inferred.
// Apart from its state, a saved page that still names a gateway tool retired since (../mcp/tool-names.ts
// RETIRED_TOOLS) is BROKEN whatever its state: a call by an older name is refused, so an agent
// following the page fails and has to search (`retiredNames`).
// It only REPORTS: which files a conversation receives, and their content, never depend on it, and
// nothing is reset or rewritten automatically.
//
// The record is `<overrideDir>/.base.json` ({version: 1, files: {[file]: base}}) plus a copy of the
// shipped bytes each base names at `<overrideDir>/.base/<file>`, so `compare` can show what the
// shipped page changed since. Both are dot names the guide's file lister never reads, so they are
// never materialized into a conversation. The content is shipped manual text, never a secret.
//
// An override saved before this record existed is inferred ONCE, from git, when the install is a
// git checkout: the shipped version whose blob is byte-identical to it, else the version committed
// last at or before the override's modification time. Every git call is time-boxed and a failure is
// "no answer", never an error; then the state falls back to the files' modification times.
//
// Every function takes its directories and its git access (GuideOverrideDirs), so tests use
// temporary ones; ./guide.js passes the real ones.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { retiredToolMentions } from "../mcp/tool-names.ts";
import { platformLabel } from "../platforms/registry.js";
import { unifiedLineDiff } from "./line-diff.ts";

export type BaseSource = "recorded" | "inferred" | "kept";
export type OverrideState = "new-page" | "redundant" | "current" | "stale" | "unknown";

/** The shipped version an override was based on (or last reviewed against). */
export interface OverrideBase {
  sha256: string;
  /** The commit of that shipped version, when git knows it. */
  commit?: string;
  /** That commit's date (ISO), when known. */
  committedAt?: string;
  /** When this record was written (ISO). */
  at: string;
  /** Who saved or kept the page (a chat user id), when known. */
  by?: string;
  source: BaseSource;
  /** Inferred because the saved bytes are exactly this shipped version's. */
  identical?: boolean;
}

export interface GuideOverrideEntry {
  file: string;
  /** For a platforms/<id>/ file: the chat system's name, from the platform registry. */
  platformLabel?: string;
  state: OverrideState;
  base: OverrideBase | null;
  /** When the override was last written (its modification time, ISO). */
  savedAt: string;
  /** When the shipped page last changed (its last commit, else its modification time; ISO). */
  shippedChangedAt?: string;
  /** The shipped page's last commit, when git knows it. */
  shippedCommit?: string;
  /** The override is byte-identical to this older shipped version. */
  identicalTo?: { commit: string; date?: string };
  /** Retired gateway tool names the saved page still mentions (refused when called): the page is broken. Empty when none. */
  retiredNames: string[];
}

/** Read-only git access at a repository root; `run` rejects on any failure. */
export interface GuideGit {
  root: string;
  run(args: string[], input?: Buffer | string): Promise<Buffer>;
}

export interface GuideOverrideDirs {
  /** The shipped guide (src/gateway/gateway-usage). */
  defaultDir: string;
  /** The admin overrides (<runtime root>/config/gateway-usage). */
  overrideDir: string;
  /** Git access at the checkout holding defaultDir; null when the install is not a git checkout. */
  git: GuideGit | null;
}

const RECORD = ".base.json";
const COPIES = ".base";
const HISTORY_LIMIT = 300;
const GIT_TIMEOUT_MS = 3000;

/** Git at `root` when it is a checkout (a `.git` directory or file), else null. Never throws. */
export function gitAt(root: string, { timeoutMs = GIT_TIMEOUT_MS }: { timeoutMs?: number } = {}): GuideGit | null {
  try {
    if (!existsSync(path.join(root, ".git"))) return null;
  } catch {
    return null;
  }
  return {
    root,
    run: (args, input) => new Promise<Buffer>((resolve, reject) => {
      const child = execFile("git", args, {
        cwd: root, encoding: "buffer", timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      }, (error, stdout) => (error ? reject(error) : resolve(stdout as Buffer)));
      child.stdin?.on("error", () => {});
      child.stdin?.end(input ?? "");
    }),
  };
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function safeRel(rel: string): string {
  const f = String(rel || "");
  if (!f || path.isAbsolute(f) || f.split("/").some((part) => part === ".." || part === "." || part === "") || f.startsWith(".")) {
    throw new Error(`Invalid guide file "${rel}".`);
  }
  return f;
}

async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch {
    return null;
  }
}

async function mtimeOf(file: string): Promise<Date | null> {
  try {
    return (await stat(file)).mtime;
  } catch {
    return null;
  }
}

// ── The record ───────────────────────────────────────────────────────────────────────────────

interface BaseRecord { version: 1; files: Record<string, OverrideBase> }

async function readRecord(dirs: GuideOverrideDirs): Promise<BaseRecord> {
  try {
    const parsed = JSON.parse(await readFile(path.join(dirs.overrideDir, RECORD), "utf8"));
    if (parsed?.version === 1 && parsed.files && typeof parsed.files === "object") return { version: 1, files: { ...parsed.files } };
  } catch {
    /* none yet, or unreadable: no record */
  }
  return { version: 1, files: {} };
}

async function writeAtomic(file: string, bytes: Buffer | string) {
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await writeFile(temp, bytes, { mode: 0o600 });
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

// Record writes are serialized per override directory, so two saves never lose each other's entry.
const queues = new Map<string, Promise<unknown>>();
function serialized<T>(dirs: GuideOverrideDirs, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(dirs.overrideDir);
  const run = (queues.get(key) || Promise.resolve()).then(work, work);
  queues.set(key, run.catch(() => {}));
  return run;
}

async function mutateRecord(dirs: GuideOverrideDirs, change: (record: BaseRecord) => void) {
  const record = await readRecord(dirs);
  change(record);
  await mkdir(dirs.overrideDir, { recursive: true, mode: 0o700 });
  await writeAtomic(path.join(dirs.overrideDir, RECORD), `${JSON.stringify(record, null, 1)}\n`);
}

async function saveBase(dirs: GuideOverrideDirs, rel: string, base: OverrideBase, bytes: Buffer) {
  const copy = path.join(dirs.overrideDir, COPIES, rel);
  await mkdir(path.dirname(copy), { recursive: true, mode: 0o700 });
  await writeAtomic(copy, bytes);
  await mutateRecord(dirs, (record) => { record.files[rel] = base; });
}

// ── Git facts about one shipped page ─────────────────────────────────────────────────────────

/** The shipped page's path inside the repository, or "" when it is not inside it. */
function repoPath(dirs: GuideOverrideDirs, rel: string): string {
  if (!dirs.git) return "";
  const inside = path.relative(dirs.git.root, path.join(dirs.defaultDir, rel));
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return "";
  return inside.split(path.sep).join("/");
}

async function git(dirs: GuideOverrideDirs, args: string[], input?: Buffer | string): Promise<string | null> {
  if (!dirs.git) return null;
  try {
    return (await dirs.git.run(args, input)).toString("utf8");
  } catch {
    return null;
  }
}

type Version = { commit: string; date: string };
const parseVersions = (out: string | null): Version[] => (out || "").split("\n").map((line) => line.trim().split("\t"))
  .filter(([commit]) => /^[0-9a-f]{40,64}$/.test(commit || "")).map(([commit, date]) => ({ commit, date: date || "" }));

/** The shipped page's last commit, when git knows it. */
async function lastShippedVersion(dirs: GuideOverrideDirs, rel: string): Promise<Version | null> {
  const inRepo = repoPath(dirs, rel);
  if (!inRepo) return null;
  return parseVersions(await git(dirs, ["log", "-1", "--format=%H%x09%cI", "--", inRepo]))[0] || null;
}

/** Bytes of the shipped page at a commit. */
async function shippedBytesAt(dirs: GuideOverrideDirs, rel: string, commit: string): Promise<Buffer | null> {
  const inRepo = repoPath(dirs, rel);
  if (!inRepo || !dirs.git) return null;
  try {
    return await dirs.git.run(["cat-file", "blob", `${commit}:${inRepo}`]);
  } catch {
    return null;
  }
}

// The shipped version a pre-record override was based on: the one whose blob is the override's
// bytes, else the last one committed at or before the override's modification time. Null when git
// cannot say (not a checkout, a failed or slow call, no version that old).
async function inferBase(dirs: GuideOverrideDirs, rel: string, override: Buffer, savedAt: Date): Promise<{ base: OverrideBase; bytes: Buffer } | null> {
  const inRepo = repoPath(dirs, rel);
  if (!inRepo) return null;
  const history = parseVersions(await git(dirs, ["log", `-n${HISTORY_LIMIT}`, "--format=%H%x09%cI", "--", inRepo]));
  if (!history.length) return null;
  const blob = (await git(dirs, ["hash-object", "--stdin"], override))?.trim();
  const blobs = blob ? (await git(dirs, ["cat-file", "--batch-check=%(objectname)"], history.map(({ commit }) => `${commit}:${inRepo}\n`).join("")))?.split("\n") : null;
  const at = new Date().toISOString();
  const sameIndex = blob && blobs ? blobs.findIndex((line) => line.trim() === blob) : -1;
  if (sameIndex >= 0) {
    const { commit, date } = history[sameIndex];
    return { base: { sha256: sha256(override), commit, committedAt: date, at, source: "inferred", identical: true }, bytes: override };
  }
  const before = parseVersions(await git(dirs, ["log", "-1", `--until=${savedAt.toISOString()}`, "--format=%H%x09%cI", "--", inRepo]))[0];
  if (!before) return null;
  const bytes = await shippedBytesAt(dirs, rel, before.commit);
  if (!bytes) return null;
  return { base: { sha256: sha256(bytes), commit: before.commit, committedAt: before.date, at, source: "inferred" }, bytes };
}

// ── Status ───────────────────────────────────────────────────────────────────────────────────

const PLATFORM_FILE = /^platforms\/([a-z0-9]+)\//;

async function entryFor(dirs: GuideOverrideDirs, rel: string, record: BaseRecord): Promise<GuideOverrideEntry | null> {
  const overridePath = path.join(dirs.overrideDir, rel);
  const override = await readOrNull(overridePath);
  if (!override) return null;
  const savedAtDate = (await mtimeOf(overridePath)) || new Date(0);
  const entry: GuideOverrideEntry = { file: rel, state: "unknown", base: null, savedAt: savedAtDate.toISOString(), retiredNames: retiredToolMentions(override.toString("utf8")) };
  const platform = PLATFORM_FILE.exec(rel)?.[1];
  if (platform) entry.platformLabel = platformLabel(platform);

  const shippedPath = path.join(dirs.defaultDir, rel);
  const shipped = await readOrNull(shippedPath);
  if (!shipped) {
    entry.state = "new-page";
    entry.base = record.files[rel] || null;
    return entry;
  }
  const last = await lastShippedVersion(dirs, rel);
  const shippedMtime = await mtimeOf(shippedPath);
  if (last) {
    entry.shippedCommit = last.commit;
    entry.shippedChangedAt = last.date;
  } else if (shippedMtime) {
    entry.shippedChangedAt = shippedMtime.toISOString();
  }

  let base = record.files[rel] || null;
  if (!base) {
    const inferred = await inferBase(dirs, rel, override, savedAtDate);
    if (inferred) {
      await serialized(dirs, () => saveBase(dirs, rel, inferred.base, inferred.bytes));
      base = inferred.base;
    }
  }
  entry.base = base;
  // An inferred identical base holds the override's own hash; once an admin saves other bytes over
  // it the base stays, but the page is no longer identical to that version.
  if (base?.identical && base.commit && base.sha256 === sha256(override)) entry.identicalTo = { commit: base.commit, ...(base.committedAt ? { date: base.committedAt } : {}) };

  const shippedSha = sha256(shipped);
  if (sha256(override) === shippedSha) entry.state = "redundant";
  else if (base) entry.state = base.sha256 === shippedSha ? "current" : "stale";
  else entry.state = shippedMtime && shippedMtime.getTime() > savedAtDate.getTime() ? "stale" : "unknown";
  return entry;
}

/**
 * One entry per overridden file among `files` (the override directory's guide files, as the
 * guide's lister names them), in that order. Infers and records the base of an override saved
 * before records existed, once.
 */
export async function guideOverrideStatus(dirs: GuideOverrideDirs, files: readonly string[]): Promise<GuideOverrideEntry[]> {
  const record = await readRecord(dirs);
  const out: GuideOverrideEntry[] = [];
  for (const rel of files) {
    const entry = await entryFor(dirs, safeRel(rel), record);
    if (entry) out.push(entry);
  }
  return out;
}

/** The status of one file, or null when it is not overridden. */
export async function overrideStatusOf(dirs: GuideOverrideDirs, rel: string): Promise<GuideOverrideEntry | null> {
  return entryFor(dirs, safeRel(rel), await readRecord(dirs));
}

// ── Hooks for saving, keeping and resetting a page ───────────────────────────────────────────

/**
 * Before a page is written: when an override already exists without a record, infer its base now,
 * while its modification time is still the evidence. Returns whether an override existed and
 * whether it was stale before the write (without git nothing is recorded, and the write's new
 * modification time alone would turn a stale page into an unknown one).
 */
export async function beforeOverrideWrite(dirs: GuideOverrideDirs, rel: string): Promise<{ existed: boolean; wasStale: boolean }> {
  const f = safeRel(rel);
  const existed = Boolean(await readOrNull(path.join(dirs.overrideDir, f)));
  let wasStale = false;
  if (existed && !(await readRecord(dirs)).files[f]) {
    try {
      wasStale = (await overrideStatusOf(dirs, f))?.state === "stale";
    } catch {
      /* inference is best-effort; the save goes ahead */
    }
  }
  return { existed, wasStale };
}

/**
 * Record today's shipped page as the base of `rel` (`recorded` on a first save, `kept` when an
 * admin reviewed it). Null when no shipped page has that name.
 */
export async function recordShippedBase(dirs: GuideOverrideDirs, rel: string, source: "recorded" | "kept", by?: string): Promise<OverrideBase | null> {
  const f = safeRel(rel);
  const shipped = await readOrNull(path.join(dirs.defaultDir, f));
  if (!shipped) return null;
  const last = await lastShippedVersion(dirs, f);
  // Name the commit only when it holds exactly these bytes (a checkout with local edits does not).
  const lastBytes = last ? await shippedBytesAt(dirs, f, last.commit) : null;
  const named = last && lastBytes && sha256(lastBytes) === sha256(shipped) ? last : null;
  const base: OverrideBase = {
    sha256: sha256(shipped), at: new Date().toISOString(), source,
    ...(named ? { commit: named.commit, committedAt: named.date } : {}), ...(by ? { by } : {}),
  };
  await serialized(dirs, () => saveBase(dirs, f, base, shipped));
  return base;
}

/** Forget the base of `rel` (its override was reset). */
export async function forgetOverrideBase(dirs: GuideOverrideDirs, rel: string): Promise<void> {
  const f = safeRel(rel);
  await serialized(dirs, async () => {
    await rm(path.join(dirs.overrideDir, COPIES, f), { force: true });
    const record = await readRecord(dirs);
    if (!Object.hasOwn(record.files, f)) return;
    await mutateRecord(dirs, (next) => { delete next.files[f]; });
  });
}

// ── Compare ──────────────────────────────────────────────────────────────────────────────────

export type CompareAgainst = "shipped" | "base";
export type CompareResult =
  | { ok: true; file: string; against: CompareAgainst; diff: string; identical: boolean; omittedHunks: number; inputClipped: boolean; status: GuideOverrideEntry }
  | { ok: false; reason: string };

// A date as YYYY-MM-DD in UTC, whatever offset the ISO string carries (git's %cI keeps the committer's).
export const day = (iso?: string) => {
  const time = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : "";
};

/**
 * The difference for one overridden page: `shipped` turns the admin-saved page into today's
 * shipped page (what the saved page lacks or changed); `base` turns the shipped version the saved
 * page was based on into today's shipped page (what shipped changed since).
 */
export async function compareGuideOverride(dirs: GuideOverrideDirs, rel: string, against: CompareAgainst = "shipped", { maxChars = 12_000 } = {}): Promise<CompareResult> {
  const f = safeRel(rel);
  const status = await overrideStatusOf(dirs, f);
  if (!status) return { ok: false, reason: `\`${f}\` is not customized: every conversation already receives the shipped page.` };
  const shipped = await readOrNull(path.join(dirs.defaultDir, f));
  if (!shipped) return { ok: false, reason: `\`${f}\` is a page an admin added: no shipped page has that name, so there is nothing to compare it with.` };
  let from: Buffer | null;
  let fromLabel: string;
  if (against === "base") {
    if (!status.base) return { ok: false, reason: `It is not known which shipped version \`${f}\` was based on, so what shipped changed since cannot be shown. Compare it with the shipped page instead (\`against\`: "shipped").` };
    from = await readOrNull(path.join(dirs.overrideDir, COPIES, f));
    if (!from) return { ok: false, reason: `The copy of the shipped version \`${f}\` was based on is missing, so what shipped changed since cannot be shown. Compare it with the shipped page instead (\`against\`: "shipped").` };
    const version = status.base.commit ? `${status.base.commit.slice(0, 8)}${status.base.committedAt ? ` of ${day(status.base.committedAt)}` : ""}` : `recorded ${day(status.base.at)}`;
    fromLabel = `${f} (the shipped version the saved page is based on, ${version})`;
  } else {
    from = await readOrNull(path.join(dirs.overrideDir, f));
    if (!from) return { ok: false, reason: `\`${f}\` is not customized.` };
    fromLabel = `${f} (admin-saved, ${day(status.savedAt)})`;
  }
  const toLabel = `${f} (shipped${status.shippedChangedAt ? `, last changed ${day(status.shippedChangedAt)}` : ""})`;
  const diff = unifiedLineDiff(from.toString("utf8"), shipped.toString("utf8"), { fromLabel, toLabel, context: 3, maxChars });
  return { ok: true, file: f, against, diff: diff.text, identical: diff.identical, omittedHunks: diff.omittedHunks, inputClipped: diff.inputClipped, status };
}

// ── Words ────────────────────────────────────────────────────────────────────────────────────

/** The pages whose state calls for an admin's look (shown in the list and logged at startup). */
export const FLAGGED_STATES: ReadonlySet<OverrideState> = new Set(["stale", "redundant", "unknown"]);

const codeList = (names: readonly string[]) => names.map((name) => `\`${name}\``).join(", ");

/** The saved page names retired gateway tools: broken, whatever its state. */
export const isBroken = (entry: GuideOverrideEntry) => (entry.retiredNames?.length || 0) > 0;

/** A page that calls for an admin's look: a flagged state, or broken. */
export const needsLook = (entry: GuideOverrideEntry) => FLAGGED_STATES.has(entry.state) || isBroken(entry);

/** "BROKEN: names gateway tools refused since 0.7.3 (`a`, `b`)", or "" for a page that names none. */
export function brokenPhrase(entry: GuideOverrideEntry): string {
  return isBroken(entry) ? `BROKEN: names gateway tools that are refused now (${codeList(entry.retiredNames)}), so an agent following it gets an error` : "";
}

/** One phrase for a page's state, for the guide's file list (and, for a broken page, why). */
export function overrideFlag(entry: GuideOverrideEntry): string {
  const broken = brokenPhrase(entry);
  return broken ? `${stateFlag(entry)}; ${broken}` : stateFlag(entry);
}

function stateFlag(entry: GuideOverrideEntry): string {
  const saved = `saved ${day(entry.savedAt)}`;
  const changed = entry.shippedChangedAt ? ` (shipped page changed ${day(entry.shippedChangedAt)})` : "";
  switch (entry.state) {
    case "new-page": return `${saved}; a page an admin added, no shipped page has this name`;
    case "redundant": return `${saved}; the same as the shipped page`;
    case "current": return `${saved}; based on the current shipped page`;
    case "stale": return entry.identicalTo
      ? `${saved}; OLDER than the shipped page${changed}: identical to the shipped version of ${day(entry.identicalTo.date) || entry.identicalTo.commit.slice(0, 8)}`
      : `${saved}; OLDER than the shipped page${changed}`;
    default: return `${saved}; not known which shipped version it was based on`;
  }
}

/** The startup log line for a flagged or broken page, or "" for a page that needs no look. */
export function overrideLogLine(entry: GuideOverrideEntry): string {
  if (!needsLook(entry)) return "";
  const where = `[guide] ${entry.file}${entry.platformLabel ? ` (${entry.platformLabel})` : ""}: admin-saved page (${day(entry.savedAt)})`;
  const broken = isBroken(entry)
    ? `BROKEN: it names gateway tools that are refused now (${codeList(entry.retiredNames)}), so an agent following it gets an error; update it with the names in references/renamed-tools.md.`
    : "";
  if (!FLAGGED_STATES.has(entry.state)) return `${where} is ${broken} Update: gateway_guide update; restore: gateway_guide reset.`;
  const last = entry.shippedChangedAt ? ` (last ${day(entry.shippedChangedAt)})` : "";
  const what = entry.state === "redundant"
    ? " is the same as the shipped page, so it would hide the next shipped change."
    : entry.state === "unknown"
      ? " was saved without a record of the shipped version it was based on; compare it with the shipped page."
      : entry.identicalTo
        ? ` is identical to an older shipped version and hides later shipped changes${last}.`
        : ` is older than the shipped page and hides later shipped changes${last}.`;
  return `${where}${what}${broken ? ` It is ${broken}` : ""} Compare: gateway_guide compare; restore: gateway_guide reset; keep as reviewed: gateway_guide keep.`;
}

/**
 * Log one warning per flagged or broken page (nothing when every override is current and names no
 * retired tool). Never throws and never rejects: it runs beside the gateway's startup, which it
 * must not hold up or fail.
 */
export async function logGuideOverrideStatus(dirs: GuideOverrideDirs, files: () => Promise<readonly string[]>, log: (line: string) => void = console.warn): Promise<number> {
  try {
    let count = 0;
    for (const entry of await guideOverrideStatus(dirs, await files())) {
      const line = overrideLogLine(entry);
      if (!line) continue;
      log(line);
      count++;
    }
    return count;
  } catch (error) {
    try {
      log(`[guide] could not check the admin-saved manual pages: ${(error as Error)?.message || error}`);
    } catch {
      /* a broken logger must not fail the boot either */
    }
    return 0;
  }
}
