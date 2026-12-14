// The skill folders in a channel container's persistent HOME that an engine loads on its own, and
// how a turn moves what an agent wrote there out of the engine's reach (contract.js
// `moveAsideHomeSkills`).
//
// Which folders, verified against the pinned CLIs (containers/versions.json) in a scratch HOME:
//   • Codex 0.174.0 and 0.177.4 load every skill under `$CODEX_HOME/skills` of the home it runs with and under
//     `$HOME/.agents/skills`: recursively (a SKILL.md several folders down counts), through
//     symbolic links, a loose SKILL.md at the root included. Dot-named entries are not loaded;
//     `$CODEX_HOME/skills/.system` is Codex's own bundled set, which it rewrites itself.
//   • Claude Code 2.1.337 under the gateway's `--setting-sources ""` loads neither
//     `~/.claude/skills` nor `~/.agents/skills` (only what its `--plugin-dir` hands it), so no
//     folder of Claude's is listed here.
// The gateway manages none of these folders (the catalog delivers skills into the workspace), so
// a skill written there is active in every later Codex turn of that lane and invisible to the
// catalog. The admin lane and the project lane have HOME volumes of their own; each turn sweeps
// the one it runs in.
//
// The daemon cannot open a HOME volume (rootless Podman maps it behind a user namespace, see
// carry.js), so the move is the carry's shape: ONE `sh -c` inside moves every entry of those
// folders into a fresh staging directory under the bind-mounted artifact dir, and the daemon then
// hands each staged entry to its own archiver. The staging tree is container-writable, so the
// daemon reads its listing through a pinned descriptor (gateway/shared-files.ts) and the archiver
// re-opens every path without following a link (gateway/skills/workspace-backup.js); nothing the
// container printed is trusted. Nothing staged is ever deleted unarchived: the daemon creates the
// staging folders before the move (the script never creates one, so a script still running after
// its bound cannot re-create a folder the daemon removed), archives what is there even when the
// move failed or timed out, and removes only folders that are empty. An entry it could not archive,
// or one moved in after it looked, stays staged, out of every engine's reach, and a later sweep
// archives it (`STAGING_SETTLE_MS`).
import { readdirSync, rmdirSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { ENGINE_IDS, engineCodexHome } from "../../engines/registry.js";
import { shellQuote } from "./carry.js";
import { ensureSharedDir, openSharedDir } from "../../gateway/shared-files.ts";
import { respelledSync } from "../../gateway/descriptor-paths.ts";

// A move inside one volume, plus one copy across to the bind mount: bounded like a carry.
export const HOME_SKILLS_TIMEOUT_MS = 60_000;

// How old an earlier sweep's staging must be before a later sweep archives what it left there: by
// then its script has had its whole bound, so nothing is still moving into it.
export const STAGING_SETTLE_MS = HOME_SKILLS_TIMEOUT_MS;

// The HOME-level folder Codex reads besides its own home's `skills` (see above).
const HOME_AGENTS_SKILLS = ".agents/skills";
const STAGING_ROOT = "home-skills";

export interface HomeSkillFolder {
  /**
   * The staging subfolder this folder's entries are moved into: `f` and a digest of `rel`, never a
   * name from the volume, and the same in every sweep, so a later sweep knows where a staged
   * entry came from.
   */
  key: string;
  /** The folder's path relative to the container HOME, e.g. `.codex/skills`. */
  rel: string;
  /** How a person reads it: `~/.codex/skills`. */
  label: string;
}

export interface StagedHomeEntry {
  /** The entry's name in its folder. */
  name: string;
  /** The folder it was moved out of, as a person reads it (`~/.agents/skills`). */
  folder: string;
  /** Where it sits in the staging tree; hand it to an archiver that opens nothing through a link. */
  stagedPath: string;
}

export interface MoveAsideOptions<T> {
  /** Archive one staged entry; its result is passed through. A throw leaves that entry to the cleanup. */
  archive: (entry: StagedHomeEntry) => Promise<T>;
  /** The caller's lease on the container, so bringing it up never waits on the caller itself. */
  lease?: unknown;
  /** The turn's own progress line: a slow container start says so (lifecycle.js ensureUp). */
  announce?: ((text: string) => void) | null;
  /** The turn's Stop: cancels the wait for the container, which then throws. */
  signal?: AbortSignal | null;
  /**
   * The engines this conversation may run. When none of them loads a HOME skill folder
   * (homeSkillsLoadedBy) nothing is swept: no container start, no exec. Absent: sweep.
   */
  engines?: readonly string[] | null;
}

interface ContainerFacts {
  name?: string;
  home?: string;
  codexHome?: string;
  baseCodexHome?: string;
  [key: string]: unknown;
}

interface HomeTarget {
  artifactDir?: string | null;
  container?: ContainerFacts | null;
}

interface ExecResult { code: number; stdout?: string; stderr?: string }
interface Deps {
  exec: { runExec: (target: HomeTarget, args: string[], opts: Record<string, unknown>) => Promise<ExecResult> };
  lifecycle: { ensureUp: (target: HomeTarget, opts: Record<string, unknown>) => Promise<unknown> };
  log?: (message: string) => void;
}

const folderKey = (rel: string) => `f${createHash("sha256").update(rel).digest("hex").slice(0, 12)}`;

/**
 * The HOME skill folders an engine of this deployment loads in this container: `~/.agents/skills`
 * and the `skills` folder of every Codex home an engine declares (the shared one, the channel's
 * own account, Codex EU, each Codex license's directory). Read from the engines' own facts
 * (registry.js engineCodexHome), so a new license brings its folder along. Anything outside the
 * HOME is never listed.
 */
export function homeSkillFolders(container: ContainerFacts | null | undefined): HomeSkillFolder[] {
  const home = path.posix.normalize(String(container?.home || "/home/agent")).replace(/\/+$/, "");
  // prepareTarget points `codexHome` at the selected engine's directory; every engine's own home is
  // asked against the shared one, as it was before that choice.
  const shared = { ...(container || {}), codexHome: container?.baseCodexHome || container?.codexHome };
  const homes = [container?.baseCodexHome, container?.codexHome, ...ENGINE_IDS.map((id: string) => engineCodexHome(id, shared))];
  const rels = [HOME_AGENTS_SKILLS];
  for (const dir of homes) {
    const normalized = path.posix.normalize(String(dir || ""));
    if (!normalized.startsWith(`${home}/`)) continue;
    rels.push(`${normalized.slice(home.length + 1)}/skills`);
  }
  return [...new Set(rels)].map((rel) => ({ key: folderKey(rel), rel, label: `~/${rel}` }));
}

/**
 * Whether any of these engines loads a skill folder of this container's HOME (an engine with a
 * Codex home: registry.js engineCodexHome). A conversation none of whose engines does has nothing
 * to sweep.
 */
export function homeSkillsLoadedBy(engines: readonly string[], container: ContainerFacts | null | undefined): boolean {
  return engines.some((id) => Boolean(engineCodexHome(id, container || {})));
}

/**
 * The `sh -c` that moves every entry of these folders into `staging/<key>/`, INSIDE the container.
 * The daemon creates every `staging/<key>/` first; the script never creates one, and moves
 * nothing into one that is not there (a run outliving its bound after the daemon tidied up).
 * Every path is literal and quoted; a test runs it. Dot-named entries stay (no engine loads them,
 * and `.system` is Codex's own). A folder, or a folder above it, that is a symbolic link is moved
 * aside as the link itself: an engine would follow it, and its target is never touched. A folder
 * that is a mount point is left alone. One entry that cannot be moved does not stop the others.
 */
export function buildMoveAsideScript(home: string, staging: string, folders: readonly HomeSkillFolder[]): string {
  const lines = [
    "set -u",
    "umask 077",
    `H=${shellQuote(home)}`,
    `S=${shellQuote(staging)}`,
    'aside() { if [ -d "$S/$1" ] && [ ! -L "$S/$1" ]; then mv -f -- "$2" "$S/$1/" || echo "could not move $2 aside" >&2; else echo "the staging for $2 is gone; left in place" >&2; fi; }',
    "sweep() {",
    '  key=$1; cur=$H; rest=$2',
    '  while [ -n "$rest" ]; do',
    '    seg=${rest%%/*}',
    '    if [ "$seg" = "$rest" ]; then rest=; else rest=${rest#*/}; fi',
    '    cur=$cur/$seg',
    '    if [ -L "$cur" ]; then aside "$key" "$cur"; return 0; fi',
    '    [ -d "$cur" ] || return 0',
    "  done",
    '  if grep -qF " $cur " /proc/self/mountinfo 2>/dev/null; then echo "leaving the mounted $cur alone" >&2; return 0; fi',
    '  for e in "$cur"/*; do',
    '    if [ -e "$e" ] || [ -L "$e" ]; then aside "$key" "$e"; fi',
    "  done",
    "}",
  ];
  for (const folder of folders) lines.push(`sweep ${shellQuote(folder.key)} ${shellQuote(folder.rel)}`);
  lines.push("exit 0");
  return lines.join("\n");
}

function newSweepId(now = Date.now()): string {
  return `${now.toString(36)}-${randomBytes(3).toString("hex")}`;
}

// When a staging folder was made, from its name; NaN for a name the daemon did not give.
function sweepTime(id: string): number {
  const match = /^([0-9a-z]{6,11})-[0-9a-f]{6}$/.exec(id);
  return match ? parseInt(match[1], 36) : NaN;
}

// The names in one pinned folder beneath the artifact dir; none when it is not a real directory
// (absent, or something planted a link on its name).
function sharedNames(artifactDir: string, dir: string): string[] {
  let pinned;
  try { pinned = openSharedDir(artifactDir, dir); } catch { return []; }
  try { return respelledSync(path.resolve(artifactDir, dir), () => readdirSync(pinned.path), [[pinned, path.resolve(artifactDir, dir)]]); } finally { pinned.close(); }
}

// Remove `name` in the pinned `parent` only when it is an empty directory (rmdir(2): a link, a
// file or a folder with anything in it stays). → whether it is gone.
function removeIfEmpty(artifactDir: string, parent: string, name: string): boolean {
  let pinned;
  try { pinned = openSharedDir(artifactDir, parent); } catch { return false; }
  try { rmdirSync(path.join(pinned.path, name)); return true; } catch (error: any) { return error?.code === "ENOENT"; } finally { pinned.close(); }
}

export function createContainerHomeVolume({ exec, lifecycle, log = () => {} }: Deps) {
  /**
   * Move every entry of the HOME skill folders aside and archive each through `archive`.
   * → the archiver's results, in staging order. Throws when the container cannot be reached or the
   * move itself failed; the caller decides whether that may stop a turn (it may not).
   */
  // Archive every entry staged under `stagingDir`, labelled by the folder its key names (an
  // earlier sweep's key no folder names any more keeps a generic label), then remove what is
  // empty. An entry whose archive fails stays staged.
  async function archiveStaged<T>(artifactDir: string, stagingDir: string, folders: readonly HomeSkillFolder[], archive: (entry: StagedHomeEntry) => Promise<T>, name: string): Promise<{ out: T[]; kept: number }> {
    const out: T[] = [];
    let kept = 0;
    const labels = new Map(folders.map((folder) => [folder.key, folder.label]));
    for (const key of sharedNames(artifactDir, stagingDir).sort()) {
      if (!/^f[0-9a-f]{12}$/.test(key)) { kept += 1; continue; }
      const dir = path.join(stagingDir, key);
      for (const entry of sharedNames(artifactDir, dir).sort()) {
        try {
          out.push(await archive({ name: entry, folder: labels.get(key) || "~", stagedPath: path.join(dir, entry) }));
        } catch (error: any) {
          kept += 1;
          log(`[container] ${name}: could not archive ${labels.get(key) || "~"}/${entry}; it stays in ${dir} for a later sweep: ${error?.message || error}`);
        }
      }
      removeIfEmpty(artifactDir, stagingDir, key);
    }
    // rmdir(2) again: anything still staged (or moved in meanwhile) keeps the folder.
    removeIfEmpty(artifactDir, path.dirname(stagingDir), path.basename(stagingDir));
    return { out, kept };
  }

  /**
   * Move every entry of the HOME skill folders aside and archive each through `archive`, together
   * with what an earlier sweep of this artifact dir left staged. → the archiver's results.
   * Throws when the container cannot be reached, or when the move failed and nothing was archived;
   * the caller decides whether that may stop a turn (it may not). A failed or timed-out move still
   * archives what it moved first: nothing staged is deleted unarchived.
   */
  async function moveAsideHomeSkills<T>(target: HomeTarget, { archive, lease = null, announce = null, signal = null, engines = null }: MoveAsideOptions<T>): Promise<T[]> {
    const artifactDir = String(target?.artifactDir || "");
    const name = String(target?.container?.name || "");
    if (!artifactDir || !name) throw new Error("this target has no container HOME to sweep");
    if (engines && !homeSkillsLoadedBy(engines, target.container)) return [];
    const folders = homeSkillFolders(target.container);
    const started = Date.now();
    const id = newSweepId(started);
    const stagingDir = path.join(artifactDir, STAGING_ROOT, id);
    for (const folder of folders) ensureSharedDir(artifactDir, path.join(stagingDir, folder.key));
    let failure = "";
    try {
      // A busy container must not hold a turn up indefinitely: the same bound as the move itself.
      const timeout = AbortSignal.timeout(HOME_SKILLS_TIMEOUT_MS);
      await lifecycle.ensureUp(target, { lease, announce, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      signal?.throwIfAborted();
    } catch (error) {
      // Nothing was moved: the staging is still empty.
      for (const folder of folders) removeIfEmpty(artifactDir, stagingDir, folder.key);
      removeIfEmpty(artifactDir, path.dirname(stagingDir), id);
      throw error;
    }
    const script = buildMoveAsideScript(String(target.container?.home || "/home/agent"), stagingDir, folders);
    const result = await exec.runExec(target, [name, "/bin/sh", "-c", script], { timeoutMs: HOME_SKILLS_TIMEOUT_MS, retry: false });
    const stderr = String(result.stderr || "").trim();
    if (result.code !== 0) failure = `moving skill folders aside in ${name} failed: ${stderr || `exit ${result.code}`}`;
    else if (stderr) log(`[container] ${name}: ${stderr.split("\n").slice(0, 5).join("; ")}`);
    const out: T[] = [];
    let kept = 0;
    // This sweep's staging, then any earlier one old enough that its script is done with it.
    const earlier = sharedNames(artifactDir, STAGING_ROOT).filter((other) => other !== id && started - sweepTime(other) >= STAGING_SETTLE_MS).sort();
    for (const dir of [id, ...earlier]) {
      const done = await archiveStaged(artifactDir, path.join(artifactDir, STAGING_ROOT, dir), folders, archive, name);
      out.push(...done.out);
      if (dir === id) kept = done.kept;
    }
    if (failure) {
      if (!out.length) throw new Error(failure);
      log(`[container] ${failure}; archived the ${out.length} entr${out.length === 1 ? "y" : "ies"} it had moved${kept ? `, ${kept} left staged for a later sweep` : ""}`);
    }
    return out;
  }

  return { moveAsideHomeSkills };
}
