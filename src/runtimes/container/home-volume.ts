// The skill folders in a channel container's persistent HOME that an engine loads on its own, and
// how a turn moves what an agent wrote there out of the engine's reach (contract.js
// `moveAsideHomeSkills`).
//
// Which folders, verified against the pinned CLIs (containers/versions.json) in a scratch HOME:
//   • Codex 0.174.0 loads every skill under `$CODEX_HOME/skills` of the home it runs with and under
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
// container printed is trusted. Staging is removed afterwards, archived or not.
import { readdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { ENGINE_IDS, engineCodexHome } from "../../engines/registry.js";
import { shellQuote } from "./carry.js";
import { ensureSharedDir, openSharedDir, removeSharedPath } from "../../gateway/shared-files.ts";

// A move inside one volume, plus one copy across to the bind mount: bounded like a carry.
export const HOME_SKILLS_TIMEOUT_MS = 60_000;

// The HOME-level folder Codex reads besides its own home's `skills` (see above).
const HOME_AGENTS_SKILLS = ".agents/skills";

export interface HomeSkillFolder {
  /** The staging subfolder this folder's entries are moved into (`f0`, `f1`, …: never a name from the volume). */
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
  return [...new Set(rels)].map((rel, index) => ({ key: `f${index}`, rel, label: `~/${rel}` }));
}

/**
 * The `sh -c` that moves every entry of these folders into `staging/<key>/`, INSIDE the container.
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
    'aside() { mkdir -p "$S/$1" && mv -f -- "$2" "$S/$1/" || echo "could not move $2 aside" >&2; }',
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

function newSweepId(): string {
  return `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

// The names of one staged folder, read through a pinned descriptor; none when it is not a real
// directory (nothing was moved into it, or something planted a link on its name).
function stagedNames(artifactDir: string, dir: string): string[] {
  let pinned;
  try { pinned = openSharedDir(artifactDir, dir); } catch { return []; }
  try { return readdirSync(pinned.path); } finally { pinned.close(); }
}

export function createContainerHomeVolume({ exec, lifecycle, log = () => {} }: Deps) {
  /**
   * Move every entry of the HOME skill folders aside and archive each through `archive`.
   * → the archiver's results, in staging order. Throws when the container cannot be reached or the
   * move itself failed; the caller decides whether that may stop a turn (it may not).
   */
  async function moveAsideHomeSkills<T>(target: HomeTarget, { archive, lease = null, announce = null, signal = null }: MoveAsideOptions<T>): Promise<T[]> {
    const artifactDir = String(target?.artifactDir || "");
    const name = String(target?.container?.name || "");
    if (!artifactDir || !name) throw new Error("this target has no container HOME to sweep");
    const folders = homeSkillFolders(target.container);
    const stagingDir = path.join(artifactDir, "home-skills", newSweepId());
    const out: T[] = [];
    try {
      ensureSharedDir(artifactDir, stagingDir);
      // A busy container must not hold a turn up indefinitely: the same bound as the move itself.
      const timeout = AbortSignal.timeout(HOME_SKILLS_TIMEOUT_MS);
      await lifecycle.ensureUp(target, { lease, announce, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      signal?.throwIfAborted();
      const script = buildMoveAsideScript(String(target.container?.home || "/home/agent"), stagingDir, folders);
      const result = await exec.runExec(target, [name, "/bin/sh", "-c", script], { timeoutMs: HOME_SKILLS_TIMEOUT_MS, retry: false });
      if (result.code !== 0) throw new Error(`moving skill folders aside in ${name} failed: ${String(result.stderr || "").trim() || `exit ${result.code}`}`);
      if (String(result.stderr || "").trim()) log(`[container] ${name}: ${String(result.stderr).trim().split("\n").slice(0, 5).join("; ")}`);
      for (const folder of folders) {
        const dir = path.join(stagingDir, folder.key);
        for (const entry of stagedNames(artifactDir, dir).sort()) {
          try {
            out.push(await archive({ name: entry, folder: folder.label, stagedPath: path.join(dir, entry) }));
          } catch (error: any) {
            log(`[container] ${name}: could not archive ${folder.label}/${entry}: ${error?.message || error}`);
          }
        }
      }
      return out;
    } finally {
      try { removeSharedPath(artifactDir, stagingDir); } catch (error: any) {
        log(`[container] could not remove the skill staging dir ${stagingDir}: ${error?.message || error}`);
      }
    }
  }

  return { moveAsideHomeSkills };
}
