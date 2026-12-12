// Skills written straight into a workspace's skill folder, and what happens to them.
//
// Every turn reconciles the conversation's `.claude/skills` tree authoritatively: an entry the
// catalog did not put there is moved to the daemon's skill-backups/<hash> folder (materialize.js
// pruneManagedSkills, workspace-backup.js archiveWorkspaceEntry). That used to happen silently, so a
// skill an agent wrote to disk simply vanished on the next message. This module decides which of
// those archived entries were skill-SHAPED, keeps a small pending list of them beside the archives
// so the next turn can say so (whichever caller of ensureChannelFolder moved them: intake, a
// settings save, the sync pass), and reads one back for `skill` create `from_displaced`.
//
// The same holds for the skill folders an engine loads from the conversation's container HOME
// (Codex's `$CODEX_HOME/skills` and `~/.agents/skills`, runtimes/container/home-volume.ts): the
// turn's own provisioning moves their entries into a per-lane archive and announces the skills.
//
// Everything here reads the daemon's own archive, never a workspace. The archive is not trusted
// to hold still: a folder moved by rename keeps its inode, so a process whose working directory
// was inside it can still change its entries after the move. Every directory is therefore opened
// relative to its parent's descriptor with O_NOFOLLOW, and every file is opened O_NOFOLLOW and read
// from the opened handle: an entry swapped for a symbolic link between the listing and the read is
// refused at open, never followed.
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, open, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { isValidSlug } from "./catalog.js";
import { isSkillManifestPath, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES } from "./files.js";
import { PLUGIN_MANIFESTS } from "./plugin-package.js";
import { archiveWorkspaceEntry, directoryPath, openWorkspaceDirectory } from "./workspace-backup.js";
import { parseFrontmatter, skillMetadata } from "./frontmatter.js";
import { readNoFollow, writeNoFollow } from "../safe-fs.js";
import { respelled } from "../descriptor-paths.ts";

export interface ArchivedEntry {
  /** The entry's name in the skill folder. */
  name: string;
  /** Where workspace-backup.js moved it. */
  archivePath: string;
  /**
   * The container HOME skill folder it came from, as a person reads it (`~/.codex/skills`);
   * absent for the workspace's own `.claude/skills`.
   */
  folder?: string;
}

export interface DisplacedSkill extends ArchivedEntry {
  /** When it was moved (ISO 8601). */
  at: string;
}

export interface DisplacedImport {
  archivePath: string;
  files: { path: string; content: Buffer; executable: boolean }[];
  /** Paths inside the moved copy that are symbolic links: never read, named in the answer. */
  skipped: string[];
  /** Folders inside the moved copy that are skills of their own: left out, named in the answer. */
  nested: string[];
}

/** Test seam: runs before each entry of the moved copy is opened. */
export interface ReadArchiveHooks { beforeOpen?: (relPath: string) => Promise<void> | void }

/** The pending list beside the archives: moved skills no turn has announced yet. */
export const DISPLACED_LEDGER = ".displaced-pending.json";
const LEDGER_LIMIT = 20;
/** At most this many names in a refusal listing what can be imported. */
export const DISPLACED_LIST_LIMIT = 10;
// The two protocols the gateway writes itself; a custom copy of either is archived on its own path
// (folders.js prepareWorkspaceSkills) and is never offered back as a skill.
const RESERVED = new Set(["gateway-usage", "channel-memory"]);
// workspace-backup.js names an archive `<entry name (160 chars at most)>-<Date.now()>-<uuid>`.
const ARCHIVE_NAME = /^(.+)-(\d{13})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
// The names an import leaves out (as readSkillDirectory does), so they are not named as skipped either.
const NOT_IMPORTED = new Set([".git", ".DS_Store", "node_modules", "__pycache__"]);

/** A name a moved skill can be announced and imported under: a catalog slug, not a reserved one. */
export function displaceableName(name: string): boolean {
  return isValidSlug(name) && !name.startsWith(".") && !RESERVED.has(name.toLowerCase());
}

async function nodeInfo(file: string) {
  try { return await lstat(file); } catch (error: any) {
    if (["ENOENT", "ENOTDIR"].includes(error?.code)) return null;
    throw error;
  }
}

/**
 * Was this archived entry a skill: a real directory whose SKILL.md is a regular file with `name`
 * and `description` frontmatter? Checked on the archived copy, never through a symlink.
 */
export async function isSkillShapedArchive(dir: string): Promise<boolean> {
  const info = await nodeInfo(dir);
  if (!info?.isDirectory()) return false;
  let handle;
  try {
    handle = await open(path.join(dir, "SKILL.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return false;
    const { name, description } = skillMetadata(parseFrontmatter(await handle.readFile("utf8")).data);
    return Boolean(name && description);
  } catch {
    return false;
  } finally { await handle?.close(); }
}

/** The skill-shaped ones among the entries a reconciliation archived, stamped with the time. */
export async function displacedSkillsOf(archived: readonly ArchivedEntry[], at = new Date()): Promise<DisplacedSkill[]> {
  const out: DisplacedSkill[] = [];
  for (const entry of archived) {
    if (displaceableName(entry.name) && await isSkillShapedArchive(entry.archivePath)) out.push({ name: entry.name, archivePath: entry.archivePath, ...(entry.folder ? { folder: entry.folder } : {}), at: at.toISOString() });
  }
  return out;
}

// A folder label the ledger may carry back: a plain relative or `~/` path, nothing else.
const ledgerFolder = (folder: unknown): folder is string => typeof folder === "string" && /^(?:~\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(folder) && !folder.split("/").includes("..");

async function readLedger(backupDir: string): Promise<DisplacedSkill[]> {
  let raw: string | null;
  try { raw = await readNoFollow(path.join(backupDir, DISPLACED_LEDGER)); } catch { return []; }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((e) => e && typeof e.name === "string" && typeof e.archivePath === "string" && displaceableName(e.name))
        .map((e) => ({ name: e.name, archivePath: e.archivePath, ...(ledgerFolder(e.folder) ? { folder: e.folder } : {}), at: String(e.at || "") }))
      : [];
  } catch { return []; }
}

/**
 * After a workspace reconciliation: with `take` (the turn's own provisioning), hand back every
 * moved skill not yet announced plus the ones moved just now, and clear the pending list; without
 * it (intake, a settings save, the sync pass), add the ones moved just now to the pending list for
 * the next turn. Called under the workspace's skill lock (folders.js configureWorkspace).
 */
export async function settleDisplacedSkills(backupDir: string, moved: readonly DisplacedSkill[], { take = false } = {}): Promise<DisplacedSkill[]> {
  if (!backupDir) return [...moved];
  const ledger = path.join(backupDir, DISPLACED_LEDGER);
  if (take) {
    const pending = await readLedger(backupDir);
    if (pending.length) await rm(ledger, { force: true });
    const seen = new Set<string>();
    return [...pending, ...moved].filter((e) => !seen.has(e.archivePath) && Boolean(seen.add(e.archivePath)));
  }
  if (!moved.length) return [];
  const kept = [...await readLedger(backupDir), ...moved].slice(-LEDGER_LIMIT);
  await writeNoFollow(ledger, `${JSON.stringify(kept)}\n`, { mode: 0o600 });
  return [...moved];
}

const names = (list: readonly DisplacedSkill[]) => [...new Set(list.map((e) => e.name))].slice(0, DISPLACED_LIST_LIMIT);
// A container HOME folder is labelled `~/…`; a workspace's own `.codex/skills` by its relative path,
// and its `.claude/skills` not at all.
const isHomeFolder = (folder: string | undefined) => Boolean(folder && folder.startsWith("~"));
const inWorkspace = (list: readonly DisplacedSkill[]) => list.filter((e) => !isHomeFolder(e.folder));
const inHome = (list: readonly DisplacedSkill[]) => list.filter((e) => isHomeFolder(e.folder));
// The moved skills, one per folder and name, at most DISPLACED_LIST_LIMIT.
const places = (list: readonly DisplacedSkill[]) => {
  const seen = new Set<string>();
  return list.filter((e) => !seen.has(`${e.folder}\0${e.name}`) && Boolean(seen.add(`${e.folder}\0${e.name}`))).slice(0, DISPLACED_LIST_LIMIT);
};
const homePlaces = (list: readonly DisplacedSkill[]) => places(inHome(list));

/** The line the person sees on the turn that found them; "" when nothing was moved. */
export function displacedSkillWarning(list: readonly DisplacedSkill[]): string {
  const found = names(inWorkspace(list));
  const quoted = found.map((n) => `\`${n}\``).join(", ");
  const workspace = !found.length ? "" : found.length === 1
    ? `${quoted} was saved straight into this conversation's skill folder, so it was never a real skill and has been moved aside. Ask me to save it as a skill and I will add it to the catalog.\n\n`
    : `${quoted} were saved straight into this conversation's skill folder, so they were never real skills and have been moved aside. Ask me to save them as skills and I will add them to the catalog.\n\n`;
  const home = homePlaces(list);
  const homeNames = [...new Set(home.map((e) => e.name))];
  const folders = [...new Set(home.map((e) => `\`${e.folder}\``))].join(", ");
  const homeQuoted = homeNames.map((n) => `\`${n}\``).join(", ");
  const homeLine = !homeNames.length ? "" : homeNames.length === 1
    ? `${homeQuoted} was saved straight into a skill folder of this conversation's container (${folders}), so it was never a real skill and has been moved aside. Ask me to save it as a skill and I will add it to the catalog.\n\n`
    : `${homeQuoted} were saved straight into skill folders of this conversation's container (${folders}), so they were never real skills and have been moved aside. Ask me to save them as skills and I will add them to the catalog.\n\n`;
  return workspace + homeLine;
}

/** The note every attempt of that turn leads with; "" when nothing was moved. */
export function displacedSkillPreamble(list: readonly DisplacedSkill[]): string {
  const workspace = places(inWorkspace(list)).map(({ name: n, folder }) => `[Gateway note: before this turn the skill folder \`${folder || ".claude/skills"}/${n}\` was moved out of the workspace: skills are saved in the catalog, not written to disk, and it is not active. If the person wants it, save it with the \`skill\` tool, action \`create\`, \`from_displaced: "${n}"\` (the gateway reads the moved copy; you cannot), confirming scope as for any new skill.]\n\n`);
  const home = homePlaces(list).map((e) => `[Gateway note: before this turn the skill folder \`${e.folder}/${e.name}\` was moved out of this conversation's container home: skills are saved in the catalog, not written to disk or into an engine's own skill folder, and it is not active. If the person wants it, save it with the \`skill\` tool, action \`create\`, \`from_displaced: "${e.name}"\` (the gateway reads the moved copy; you cannot), confirming scope as for any new skill.]\n\n`);
  return [...workspace, ...home].join("");
}

/**
 * The turn's sweep of its container's HOME skill folders (runtimes/container/home-volume.ts): every
 * entry an engine would load from there is moved aside into `backupDir`, the daemon's own archive
 * of this lane's HOME, and the skill-shaped ones come back to be announced on this turn. A runtime
 * that has no persistent HOME to sweep (the host, a fake) answers nothing. Never fails the turn:
 * an unreachable container is logged and the turn goes on to its own start, which names the
 * remedy; only the turn's Stop ends it here.
 */
export interface HomeSweepTarget {
  slug?: string;
  runtime?: { moveAsideHomeSkills?: (target: HomeSweepTarget, options: Record<string, unknown>) => Promise<unknown> } | null;
}

export async function displaceHomeSkills(target: HomeSweepTarget | null | undefined, backupDir: string, { announce = null, signal = null, engines = null }: { announce?: ((text: string) => void) | null; signal?: AbortSignal | null; engines?: readonly string[] | null } = {}): Promise<DisplacedSkill[]> {
  const sweep = target?.runtime?.moveAsideHomeSkills;
  if (!target || typeof sweep !== "function" || !backupDir) return [];
  let archived: unknown;
  try {
    archived = await sweep.call(target.runtime, target, {
      announce,
      signal,
      engines,
      archive: async (entry: { name: string; folder: string; stagedPath: string }): Promise<ArchivedEntry> => ({
        name: entry.name, folder: entry.folder, archivePath: await archiveWorkspaceEntry(entry.stagedPath, backupDir),
      }),
    });
  } catch (error: any) {
    if (signal?.aborted) throw signal.reason;
    console.warn(`[skills] could not move skills out of the container home of ${target?.slug || "(unknown)"}: ${error?.message || error}`);
    return [];
  }
  const moved = (Array.isArray(archived) ? archived : []) as ArchivedEntry[];
  if (moved.length) console.log(`[skills] ${target?.slug || "(unknown)"}: moved ${moved.length} entr${moved.length === 1 ? "y" : "ies"} out of the container home's skill folders`);
  return displacedSkillsOf(moved);
}

interface ArchiveRow { name: string; archivePath: string; stamp: number }

async function archivesIn(backupDirs: readonly string[]): Promise<ArchiveRow[]> {
  const rows: ArchiveRow[] = [];
  for (const dir of [...new Set(backupDirs)]) {
    // Listed through a descriptor opened without following a link at any component: a backup
    // folder that is (or sits under) a link lists nothing. Each entry is then checked with lstat
    // (isSkillShapedArchive) and read with O_NOFOLLOW (readArchivedSkill), so a link archived by an
    // older gateway is never listed as a skill nor followed.
    let entries: string[];
    try {
      const handle = await openWorkspaceDirectory(dir);
      try { entries = await readdir(directoryPath(handle)); } finally { await handle.close(); }
    } catch { continue; }
    for (const entry of entries) {
      const match = ARCHIVE_NAME.exec(entry);
      if (match && displaceableName(match[1])) rows.push({ name: match[1], archivePath: path.join(dir, entry), stamp: Number(match[2]) });
    }
  }
  return rows.sort((a, b) => b.stamp - a.stamp);
}

/** The moved skills of these backup folders, newest first, one per name. */
export async function listDisplacedSkills(backupDirs: readonly string[], limit = DISPLACED_LIST_LIMIT): Promise<string[]> {
  const out: string[] = [];
  for (const row of await archivesIn(backupDirs)) {
    if (out.length >= limit) break;
    if (!out.includes(row.name) && await isSkillShapedArchive(row.archivePath)) out.push(row.name);
  }
  return out;
}

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// What open(2) answers for an entry that became a symbolic link since the listing (O_NOFOLLOW; with
// O_DIRECTORY Linux answers ENOTDIR instead), or that vanished or changed kind: a link is named as
// skipped, anything else is left out.
const LINK_CODES = new Set(["ELOOP"]);
const GONE_CODES = new Set(["ENOENT", "ENOTDIR"]);

// One file's bytes from its open handle, at most one byte past the per-file cap (the catalog then
// refuses the oversize file in its own words) and within what is left of the per-skill budget.
async function readHandle(handle: FileHandle, relPath: string, budget: { left: number }): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(256 * 1024, MAX_FILE_BYTES + 1 - size));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, size);
    if (!bytesRead) break;
    chunks.push(chunk.subarray(0, bytesRead));
    size += bytesRead;
    if ((budget.left -= bytesRead) < 0) throw new Error(`the moved copy is larger than ${MAX_TOTAL_BYTES} bytes`);
    if (size > MAX_FILE_BYTES) throw new Error(`\`${relPath}\` is larger than ${MAX_FILE_BYTES} bytes`);
  }
  return Buffer.concat(chunks, size);
}

async function hasOwnManifest(dir: FileHandle, names: readonly string[]): Promise<boolean> {
  if (names.some((n) => isSkillManifestPath(n))) return true;
  for (const manifest of Object.values(PLUGIN_MANIFESTS) as string[]) {
    if (await lstat(path.join(directoryPath(dir), manifest)).then(() => true, () => false)) return true;
  }
  return false;
}

/**
 * Read a moved copy as a skill bundle ({ path, content, executable }) without trusting any path in
 * it: descriptor-relative, no symbolic link followed, special files left out. The same entries are
 * left out as readSkillDirectory leaves out (gateway markers, VCS and system noise, a nested folder
 * that is a skill of its own); links and nested skills are reported so the answer can name them.
 */
export function readArchivedSkill(root: string, hooks: ReadArchiveHooks = {}): Promise<Omit<DisplacedImport, "archivePath">> {
  // What a read through the pinned archive throws names the archive by its own path
  // (descriptor-paths.ts): `skill` create `from_displaced` returns the message to the agent.
  return respelled(root, () => readArchivedSkillInner(root, hooks));
}

async function readArchivedSkillInner(root: string, hooks: ReadArchiveHooks): Promise<Omit<DisplacedImport, "archivePath">> {
  const files: DisplacedImport["files"] = [];
  const skipped: string[] = [];
  const nested: string[] = [];
  const budget = { left: MAX_TOTAL_BYTES };
  const walk = async (dir: FileHandle, rel: string) => {
    const entries = (await readdir(directoryPath(dir), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (NOT_IMPORTED.has(entry.name) || entry.name.startsWith(".gateway-")) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) { skipped.push(relPath); continue; }
      if (!entry.isDirectory() && !entry.isFile()) continue;
      await hooks.beforeOpen?.(relPath);
      const node = path.join(directoryPath(dir), entry.name);
      let handle: FileHandle;
      try {
        handle = await open(node, entry.isDirectory() ? DIRECTORY_FLAGS : FILE_FLAGS);
      } catch (error: any) {
        if (!LINK_CODES.has(error?.code) && !GONE_CODES.has(error?.code)) throw error;
        // With O_DIRECTORY a link answers ENOTDIR, so ask the node itself what it became.
        if (LINK_CODES.has(error?.code) || (await lstat(node).catch(() => null))?.isSymbolicLink()) skipped.push(relPath);
        continue;
      }
      try {
        const info = await handle.stat();
        if (info.isDirectory()) {
          if (await hasOwnManifest(handle, await readdir(directoryPath(handle)))) { nested.push(relPath); continue; }
          await walk(handle, relPath);
          continue;
        }
        if (!info.isFile()) continue;
        if (files.length >= MAX_FILES) throw new Error(`the moved copy has more than ${MAX_FILES} files`);
        files.push({ path: relPath, content: await readHandle(handle, relPath, budget), executable: (info.mode & 0o111) !== 0 });
      } finally { await handle.close(); }
    }
  };
  const top = await openWorkspaceDirectory(root);
  try { await walk(top, ""); } finally { await top.close(); }
  return { files, skipped, nested };
}

/**
 * Read the newest moved copy of skill `name` from these backup folders, for `skill` create. The
 * archive is left where it is, so a refused create can be retried. Gateway marker files are not
 * part of the skill; a symbolic link inside it is skipped and named, as is a nested skill folder.
 */
export async function readDisplacedSkill(backupDirs: readonly string[], name: string, hooks: ReadArchiveHooks = {}): Promise<DisplacedImport | null> {
  if (!displaceableName(name)) return null;
  for (const row of await archivesIn(backupDirs)) {
    if (row.name !== name || !await isSkillShapedArchive(row.archivePath)) continue;
    return { archivePath: row.archivePath, ...await readArchivedSkill(row.archivePath, hooks) };
  }
  return null;
}
