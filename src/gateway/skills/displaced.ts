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
// Everything here reads the daemon's own archive, outside every mount, never a workspace: the
// checks still refuse to follow a symlink, and the import reads with dereference off.
import { constants } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { isValidSlug } from "./catalog.js";
import { readSkillDirectory } from "./import-folder.js";
import { MAX_FILE_BYTES } from "./files.js";
import { parseFrontmatter, skillMetadata } from "./frontmatter.js";
import { readNoFollow, writeNoFollow } from "../safe-fs.js";

export interface ArchivedEntry {
  /** The entry's name in the skill folder. */
  name: string;
  /** Where workspace-backup.js moved it. */
  archivePath: string;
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
}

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
// The names readSkillDirectory leaves out of an import, so they are not named as skipped either.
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
    if (displaceableName(entry.name) && await isSkillShapedArchive(entry.archivePath)) out.push({ name: entry.name, archivePath: entry.archivePath, at: at.toISOString() });
  }
  return out;
}

async function readLedger(backupDir: string): Promise<DisplacedSkill[]> {
  let raw: string | null;
  try { raw = await readNoFollow(path.join(backupDir, DISPLACED_LEDGER)); } catch { return []; }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((e) => e && typeof e.name === "string" && typeof e.archivePath === "string" && displaceableName(e.name))
        .map((e) => ({ name: e.name, archivePath: e.archivePath, at: String(e.at || "") }))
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

/** The line the person sees on the turn that found them; "" when nothing was moved. */
export function displacedSkillWarning(list: readonly DisplacedSkill[]): string {
  const found = names(list);
  if (!found.length) return "";
  const quoted = found.map((n) => `\`${n}\``).join(", ");
  return found.length === 1
    ? `${quoted} was saved straight into this conversation's skill folder, so it was never a real skill and has been moved aside. Ask me to save it as a skill and I will add it to the catalog.\n\n`
    : `${quoted} were saved straight into this conversation's skill folder, so they were never real skills and have been moved aside. Ask me to save them as skills and I will add them to the catalog.\n\n`;
}

/** The note every attempt of that turn leads with; "" when nothing was moved. */
export function displacedSkillPreamble(list: readonly DisplacedSkill[]): string {
  return names(list).map((n) => `[Gateway note: before this turn the skill folder \`.claude/skills/${n}\` was moved out of the workspace: skills are saved in the catalog, not written to disk, and it is not active. If the person wants it, save it with the \`skill\` tool, action \`create\`, \`from_displaced: "${n}"\` (the gateway reads the moved copy; you cannot), confirming scope as for any new skill.]\n\n`).join("");
}

interface ArchiveRow { name: string; archivePath: string; stamp: number }

async function archivesIn(backupDirs: readonly string[]): Promise<ArchiveRow[]> {
  const rows: ArchiveRow[] = [];
  for (const dir of [...new Set(backupDirs)]) {
    let entries: string[];
    try { entries = await readdir(dir); } catch { continue; }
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

async function symlinksIn(root: string, rel = "", budget = { left: 5000 }): Promise<string[]> {
  const found: string[] = [];
  let entries;
  try { entries = await readdir(path.join(root, rel), { withFileTypes: true }); } catch { return found; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (--budget.left < 0) break;
    if (NOT_IMPORTED.has(entry.name) || entry.name.startsWith(".gateway-")) continue;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) found.push(child);
    else if (entry.isDirectory()) found.push(...await symlinksIn(root, child, budget));
  }
  return found;
}

/**
 * Read the newest moved copy of skill `name` from these backup folders, for `skill` create. The
 * archive is left where it is, so a refused create can be retried. Gateway marker files are not
 * part of the skill; a symbolic link inside it is skipped and named.
 */
export async function readDisplacedSkill(backupDirs: readonly string[], name: string): Promise<DisplacedImport | null> {
  if (!displaceableName(name)) return null;
  for (const row of await archivesIn(backupDirs)) {
    if (row.name !== name || !await isSkillShapedArchive(row.archivePath)) continue;
    const skipped = await symlinksIn(row.archivePath);
    const files = (await readSkillDirectory(row.archivePath, { dereference: false })) as DisplacedImport["files"];
    return { archivePath: row.archivePath, files, skipped };
  }
  return null;
}
