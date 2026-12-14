// A channel's files, as every file-facing door reaches them: the chat explorers (Slack's modal,
// the Teams and Google Chat cards), the browser download/edit/upload grants, public links, the
// workspace read tools and the export paths. Every filesystem operation happens here so the
// confinement boundary is small and unit-testable; a chat system only renders what this returns.
// Paths carried by a chat surface are always relative to the channel root; before
// list/preview/share we realpath BOTH the root and candidate, reject traversal, and verify the
// resolved target still lives under the root. Names are not filtered.
//
// Moved verbatim out of src/slack/file-explorer.js (which keeps the Block Kit views and re-exports
// this module); kept free of daemon state, so src/gateway/channel-file-root.js can build the root
// without closing an import cycle.
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Stats } from "node:fs";
import { constants, lstat, mkdir, open, readdir, realpath, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { hideDescriptor, openDirWithin } from "./safe-fs.js";

// The largest file a chat explorer shares or a browser upload accepts (Slack's upload module
// re-exports it for its own limit).
export const MAX_FILE_UPLOAD_BYTES = 25 * 1024 * 1024;

export const FILES_PAGE_SIZE = 18;
export const MAX_SHARED_FILE_BYTES = MAX_FILE_UPLOAD_BYTES;
export const MAX_BROWSER_UPLOAD_BYTES = MAX_FILE_UPLOAD_BYTES;
export const MAX_EDIT_CHARS = 3000;
export const MAX_EDIT_BYTES = MAX_EDIT_CHARS * 4;
export const MAX_NEW_FILE_CHARS = 100;
export const MAX_NEW_FILE_BYTES = 240;
export const MAX_NEW_FOLDER_CHARS = 100;
export const MAX_NEW_FOLDER_BYTES = 240;
export const PREVIEW_BYTES = 2600;

const BOUND_FILE_WRITER = String.raw`
import path from "node:path";
import { link, lstat, open, realpath, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";

const [expectedRoot, name, overwrite, expectedDirectory, collisionRename] = process.argv.slice(1);
let handle;
let failure;
let temporary;
let overwritten = false;
try {
  const rootReal = await realpath(expectedRoot);
  const cwdReal = await realpath(".");
  const contained = cwdReal === rootReal || cwdReal.startsWith(rootReal + path.sep);
  if (!contained || (expectedDirectory && cwdReal !== expectedDirectory)) {
    const error = new Error("The selected directory moved outside this channel's working folder.");
    error.code = "OUTSIDE_ROOT";
    throw error;
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let mode = 0o644;
  let preserveMode = false;
  if (overwrite === "true") {
    try {
      const existing = await lstat(name);
      if (!existing.isFile() && !existing.isSymbolicLink()) throw new Error("Only files can be overwritten.");
      overwritten = true;
      if (existing.isFile()) { mode = existing.mode & 0o777; preserveMode = true; }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (overwrite === "true" || collisionRename === "true") temporary = ".gateway-upload-" + randomUUID();
  handle = await open(temporary || name, "wx", mode);
  await handle.writeFile(Buffer.concat(chunks));
  if (preserveMode) await handle.chmod(mode);
  await handle.close();
  handle = null;
  let savedName = name;
  if (overwrite === "true") await rename(temporary, name);
  else if (collisionRename === "true") {
    let saved = false;
    for (let number = 0; number < 1000; number++) {
      savedName = numberedFilename(name, number);
      try {
        await link(temporary, savedName);
        saved = true;
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    if (!saved) throw new Error("Too many files with that name already exist in this folder.");
  }
  process.stdout.write(JSON.stringify({ overwritten, name: savedName }));
} catch (error) {
  failure = error;
} finally {
  await handle?.close().catch(() => {});
  if (temporary) await rm(temporary, { force: true }).catch(() => {});
}
if (failure) {
  if (!temporary && handle) await rm(name, { force: true }).catch(() => {});
  process.stderr.write(JSON.stringify({ code: failure.code || "", message: failure.message || "File creation failed." }));
  process.exit(1);
}
`;

/** One of a channel's additional folders, as a named branch of its file root. */
export interface ExplorerMount { name: string; path: string; mode: "ro" | "rw" }
/** A channel's file root: the working folder alone, or the working folder plus its mounts. */
export type ExplorerRoot = string | { root: string; mounts: ExplorerMount[] };
/** What resolveVisiblePath proved: a real path contained in its branch's real root. */
export interface ResolvedPath {
  rootReal: string;
  /** The logical spelling, mount prefix included. */
  relative: string;
  /** The path inside the branch (the working folder or one mount). */
  inner: string;
  path: string;
  stat: Stats;
  mount: ExplorerMount | null;
}
export interface EditLimits { maxChars?: number; maxBytes?: number; label?: string }
type CodedError = Error & { code?: string };
/** One row of a directory listing; `accessible: false` rows are shown without any open control. */
export interface DirectoryEntry {
  name: string;
  relative: string;
  type: "directory" | "file" | "link" | "other";
  size: number;
  modifiedMs: number;
  symlink: boolean;
  shareable: boolean;
  accessible?: false;
  mount?: { path: string; mode: "ro" | "rw" };
}
export interface DirectoryListing {
  root: string;
  absolutePath: string;
  relative: string;
  entries: DirectoryEntry[];
  total: number;
  page: number;
  totalPages: number;
  inaccessibleCount: number;
  readOnly: boolean;
  readOnlyMount: boolean;
}
/** A resolved text file with its bytes and the hash an edit must present to replace it. */
export interface EditableFile extends ResolvedPath { bytes: Buffer; text: string; hash: string }
export interface BoundWriteResult { overwritten: boolean; name: string }
export interface SavedUpload {
  relative: string;
  path: string;
  name: string;
  bytes: number;
  renamed: boolean;
  overwritten: boolean;
  sourceRelative: string;
}

const PROTECTED_EXACT = new Set([
  ".claude",
  ".git",
  "CLAUDE.md",
  "AGENTS.md",
  "MEMORY.md",
  "credentials.json",
  "secrets.json",
  "token.json",
  "tokens.json",
  "id_rsa",
  "id_ed25519",
  ".npmrc",
  ".netrc",
  ".ssh",
  ".aws",
  ".gnupg",
  ".DS_Store",
]);
const PROTECTED_EXTENSIONS = new Set([".key", ".pem", ".p12", ".pfx"]);

// Visibility and writability are separate policies: every contained name can be browsed/read, but
// existing protected/internal paths remain read-only so showing them does not create a write path.
export function isManagedClaudePath(relative: unknown = ""): boolean {
  const value = String(relative || "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  return value === "CLAUDE.md" || value === ".claude" || value.startsWith(".claude/");
}

export function isProtectedName(name: unknown): boolean {
  const value = String(name || "");
  if (!value || value === "." || value === "..") return true;
  if (PROTECTED_EXACT.has(value)) return true;
  if (/^\.gateway-(?:edit|upload)-/i.test(value)) return true;
  if (PROTECTED_EXTENSIONS.has(path.extname(value).toLowerCase())) return true;
  if (/^\.env(?:\.|$)/i.test(value)) return false;
  if (/(?:^|[._-])(?:secret|secrets|token|tokens|credential|credentials)(?:[._-]|$)/i.test(value)) return true;
  return false;
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

export function normalizeRelativePath(relative: unknown = ""): string {
  const raw = String(relative || "").replaceAll("\\", "/");
  if (!raw || raw === ".") return "";
  if (raw.startsWith("/") || raw.includes("\0")) throw new Error("Invalid file path.");
  const parts = raw.split("/").filter(Boolean);
  if (!parts.length) return "";
  if (parts.some((part) => part === "." || part === "..")) throw new Error("Invalid file path.");
  const normalized = parts.join("/");
  if (normalized.length > 1200) throw new Error("That path is too deep for Slack's file explorer.");
  return normalized;
}

// ── Multi-root: the working folder plus the channel's additional folders ─────────────────────
// A root is either a plain working-folder path (every caller that never heard of mounts) or a
// spec `{ root, mounts: [{ name, path, mode }] }` built by explorerRoot() from the channel's
// admin-declared additional folders (src/gateway/extra-folders.js). Inside a spec, a relative
// path whose first segment is `@mounts` addresses one mount by name: `@mounts/client/docs/a.md`
// is `<client mount path>/docs/a.md`. Every door resolves through resolveVisiblePath, so the
// mount's real path is the confinement root for that branch exactly as the working folder is for
// the rest — a traversal, an escaping symlink or an unknown mount name is refused the same way.
// A read-only mount is read-only HERE too: the daemon writes on the host, not through the
// container's mount, so isProtectedResolvedPath refuses writes into it.
export const MOUNT_SEGMENT = "@mounts";

export function explorerRoot(workDir: unknown, extraFolders: unknown = []): ExplorerRoot {
  const mounts: ExplorerMount[] = [];
  const used = new Set<string>();
  for (const raw of (Array.isArray(extraFolders) ? extraFolders : []) as Array<{ path?: unknown; mode?: unknown } | null | undefined>) {
    const folder = String(raw?.path || "").trim();
    if (!folder || !path.isAbsolute(folder)) continue;
    const base = path.basename(folder) || "folder";
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}-${n}`;
    used.add(name);
    mounts.push({ name, path: path.resolve(folder), mode: raw?.mode === "ro" ? "ro" : "rw" });
  }
  return mounts.length ? { root: String(workDir), mounts } : String(workDir);
}

function rootSpec(root: ExplorerRoot): { root: string; mounts: ExplorerMount[] } {
  if (typeof root === "string") return { root, mounts: [] };
  return { root: String(root?.root || ""), mounts: Array.isArray(root?.mounts) ? root.mounts : [] };
}

export function explorerMounts(root: ExplorerRoot): ExplorerMount[] {
  return rootSpec(root).mounts;
}

// Split a logical relative path into the branch it lives in (the working folder or one mount),
// the path inside that branch, and the prefix that re-joins them for display and round-trips.
function splitMount(root: ExplorerRoot, relative: unknown): { base: string; inner: string; prefix: string; mount: ExplorerMount | null } {
  const spec = rootSpec(root);
  const clean = normalizeRelativePath(relative);
  const [head, name, ...rest] = clean.split("/");
  if (head !== MOUNT_SEGMENT) return { base: spec.root, inner: clean, prefix: "", mount: null };
  const mount = spec.mounts.find((entry) => entry.name === name);
  if (!mount) throw new Error(name ? `No additional folder named "${name}" is mounted in this channel.` : "Choose one of this channel's additional folders.");
  return { base: mount.path, inner: rest.join("/"), prefix: `${MOUNT_SEGMENT}/${name}`, mount };
}

export function joinMountPrefix(prefix: string, inner: string): string {
  return prefix ? (inner ? `${prefix}/${inner}` : prefix) : inner;
}

// The parent of a logical relative path, for the explorer's Up button: a mount's top level goes
// back to the working folder's root rather than to the bare `@mounts` segment, which is no place.
export function parentRelative(relative: unknown): string {
  const clean = normalizeRelativePath(relative);
  if (!clean) return "";
  const parent = path.posix.dirname(clean);
  return parent === "." || parent === MOUNT_SEGMENT ? "" : parent;
}

export function isProtectedWritePath(relative: unknown = ""): boolean {
  const clean = normalizeRelativePath(relative);
  if (isManagedClaudePath(clean)) return true;
  return clean.split("/").filter(Boolean).some((part) => isProtectedName(part));
}

// EXPORT policy: what may leave the channel through a public link, a Slack file post or a Composio
// staging. Stricter than the write policy on purpose — a hidden file or directory anywhere in the
// path (`.env`, `.claude/settings.json`, `.git/config`, `.aws/credentials`, `.github/…`) is
// refused along with every protected/credential-shaped name, because the folder is where the
// channel's own credentials live and an export cannot be taken back. Browsing and in-channel
// reading are untouched: this is about bytes going OUT.
//
// Two strengths. `strict` (the default) is for an UNAUTHENTICATED destination — a public link —
// and also refuses the managed `CLAUDE.md`/`AGENTS.md`/`MEMORY.md` and any name that merely
// mentions a secret/token/credential. The lenient form is for doors an authorized person drives
// into a place they already reach — the Slack thread, their own browser download, their own
// Composio or mail account — where a report called `token-usage.csv` or the channel's `MEMORY.md`
// is a legitimate thing to send; it still refuses every hidden path and every credential-shaped
// file, which is what a prompt-injected turn would try to push out.
const CREDENTIAL_EXACT = new Set(["credentials.json", "secrets.json", "token.json", "tokens.json", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);
export function isProtectedExportPath(relative: unknown = "", { strict = true }: { strict?: boolean } = {}): boolean {
  let clean: string;
  try {
    clean = normalizeRelativePath(relative);
  } catch {
    return true;
  }
  if (!clean) return true;
  if (strict && isManagedClaudePath(clean)) return true;
  return clean.split("/").filter(Boolean).some((part) =>
    part.startsWith(".") ||
    (strict ? isProtectedName(part) : CREDENTIAL_EXACT.has(part) || PROTECTED_EXTENSIONS.has(path.extname(part).toLowerCase())));
}

function readOnlyError(resolved: ResolvedPath | null | undefined): Error {
  return new Error(resolved?.mount?.mode === "ro"
    ? `The additional folder ${resolved.mount.path} is mounted read-only in this channel.`
    : "Protected/internal files are read-only in this explorer.");
}

function isProtectedResolvedPath(resolved: ResolvedPath): boolean {
  if (resolved.mount?.mode === "ro") return true;
  const physicalRelative = path.relative(resolved.rootReal, resolved.path).split(path.sep).join("/");
  return isProtectedWritePath(resolved.inner ?? resolved.relative) || isProtectedWritePath(physicalRelative);
}

export function canEditChannelFiles(meta: { adminMode?: unknown; allowBash?: unknown; autoMode?: unknown } = {}, { isAdminUser = false }: { isAdminUser?: boolean } = {}): boolean {
  if (meta.adminMode) return Boolean(isAdminUser);
  return Boolean(meta.allowBash || meta.autoMode);
}

function contentHash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function conflictError(): CodedError {
  const error: CodedError = new Error("This file changed after you opened the editor. Reopen it and apply your changes to the latest version.");
  error.code = "FILE_EDIT_CONFLICT";
  return error;
}

// Returns a real, contained path. Internal symlinks work; symlinks leaving the channel root do not.
export async function resolveVisiblePath(root: ExplorerRoot, relative: unknown = "", { kind = "any" }: { kind?: "any" | "directory" | "file" } = {}): Promise<ResolvedPath> {
  const { base, inner, prefix, mount } = splitMount(root, relative);
  const where = mount ? `the mounted folder ${mount.path}` : "this channel's working folder";
  const rootReal = await realpath(base);
  const lexical = path.resolve(rootReal, inner);
  if (!isWithin(rootReal, lexical)) throw new Error(`That path leaves ${where}.`);
  const targetReal = await realpath(lexical);
  if (!isWithin(rootReal, targetReal)) throw new Error(`That item points outside ${where}.`);
  const info = await stat(targetReal);
  if (kind === "directory" && !info.isDirectory()) throw new Error("That item is not a folder.");
  if (kind === "file" && !info.isFile()) throw new Error("That item is not a regular file.");
  // `relative` keeps the logical spelling (mount prefix included) so views and grants round-trip;
  // `inner` is the path inside the branch, which is what `rootReal` + physical checks use.
  return { rootReal, relative: joinMountPrefix(prefix, inner), inner, path: targetReal, stat: info, mount };
}

export function formatFileSize(bytes: unknown): string {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export async function listVisibleDirectory(root: ExplorerRoot, relative: unknown = "", { page = 0, pageSize = FILES_PAGE_SIZE }: { page?: number; pageSize?: number } = {}): Promise<DirectoryListing> {
  const dir = await resolveVisiblePath(root, relative, { kind: "directory" });
  const raw = await readdir(dir.path, { withFileTypes: true });
  const entries: DirectoryEntry[] = [];
  let inaccessibleCount = 0;
  for (const item of raw) {
    const childRelative = dir.relative ? `${dir.relative}/${item.name}` : item.name;
    try {
      // Follow symlinks only after proving their real target stays inside the root.
      const child = await resolveVisiblePath(root, childRelative);
      if (!child.stat.isDirectory() && !child.stat.isFile()) continue;
      entries.push({
        name: item.name,
        relative: childRelative,
        type: child.stat.isDirectory() ? "directory" : "file",
        size: child.stat.size,
        modifiedMs: child.stat.mtimeMs,
        symlink: item.isSymbolicLink(),
        shareable: child.stat.isFile() && child.stat.size <= MAX_SHARED_FILE_BYTES,
      });
    } catch {
      // Still render the directory entry, but never offer a control that could follow an escaping
      // or broken link (or race a newly unavailable item). Visibility must not weaken confinement.
      inaccessibleCount++;
      entries.push({
        name: item.name,
        relative: childRelative,
        type: item.isDirectory() ? "directory" : item.isFile() ? "file" : item.isSymbolicLink() ? "link" : "other",
        size: 0,
        modifiedMs: 0,
        symlink: item.isSymbolicLink(),
        shareable: false,
        accessible: false,
      });
    }
  }
  entries.sort((a, b) => {
    const rank = (entry: DirectoryEntry) => entry.type === "directory" ? 0 : entry.type === "file" ? 1 : 2;
    return rank(a) === rank(b) ? a.name.localeCompare(b.name) : rank(a) - rank(b);
  });
  // The channel's additional folders sit first at the working folder's top level, each one a
  // branch of its own (`@mounts/<name>`), labelled with its host path and mode in the view.
  if (!dir.relative) {
    const mounted: DirectoryEntry[] = [];
    for (const mount of explorerMounts(root)) {
      try {
        const info = await stat(mount.path);
        if (!info.isDirectory()) continue;
        mounted.push({ name: mount.name, relative: `${MOUNT_SEGMENT}/${mount.name}`, type: "directory", size: 0, modifiedMs: info.mtimeMs, symlink: false, shareable: false, mount: { path: mount.path, mode: mount.mode } });
      } catch {
        inaccessibleCount++;
        mounted.push({ name: mount.name, relative: `${MOUNT_SEGMENT}/${mount.name}`, type: "directory", size: 0, modifiedMs: 0, symlink: false, shareable: false, accessible: false, mount: { path: mount.path, mode: mount.mode } });
      }
    }
    entries.unshift(...mounted);
  }
  const totalPages = Math.max(1, Math.ceil(entries.length / pageSize));
  const safePage = Math.min(Math.max(0, Number(page) || 0), totalPages - 1);
  return {
    root: dir.rootReal,
    // Display the configured logical root spelling (a symlinked root rather than its realpath
    // alias). Filesystem access and confinement stay on `dir.path`.
    absolutePath: dir.mount ? path.join(dir.mount.path, dir.inner) : path.resolve(rootSpec(root).root, dir.inner),
    relative: dir.relative,
    entries: entries.slice(safePage * pageSize, (safePage + 1) * pageSize),
    total: entries.length,
    page: safePage,
    totalPages,
    inaccessibleCount,
    readOnly: isProtectedResolvedPath(dir),
    readOnlyMount: dir.mount?.mode === "ro",
  };
}

export function normalizeNewFileName(value: unknown): string {
  const name = String(value ?? "").trim();
  if (!name) throw new Error("Enter a file name.");
  if (name.includes("/") || name.includes("\\") || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("File names can't contain path separators or control characters.");
  }
  if (name.length > MAX_NEW_FILE_CHARS || Buffer.byteLength(name, "utf8") > MAX_NEW_FILE_BYTES) {
    throw new Error(`File names are limited to ${MAX_NEW_FILE_CHARS} characters.`);
  }
  if (isProtectedName(name)) {
    throw new Error("That file name is protected and can't be created here.");
  }
  return name;
}

export function normalizeNewFolderName(value: unknown): string {
  const name = String(value ?? "").trim();
  if (!name) throw new Error("Enter a folder name.");
  if (name.includes("/") || name.includes("\\") || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("Folder names can't contain path separators or control characters.");
  }
  if (name.length > MAX_NEW_FOLDER_CHARS || Buffer.byteLength(name, "utf8") > MAX_NEW_FOLDER_BYTES) {
    throw new Error(`Folder names are limited to ${MAX_NEW_FOLDER_CHARS} characters.`);
  }
  if (isProtectedName(name)) {
    throw new Error("That folder name is protected and can't be created here.");
  }
  return name;
}

// Create exactly one visible directory under the currently browsed confined folder. `mkdir`
// without `recursive` is collision-safe: a file, directory, or symlink with the same name wins and
// is never replaced.
export async function createVisibleDirectory(root: ExplorerRoot, relative: unknown, requestedName: unknown): Promise<ResolvedPath & { name: string }> {
  const parent = await resolveVisiblePath(root, relative, { kind: "directory" });
  if (isProtectedResolvedPath(parent)) throw readOnlyError(parent);
  const name = normalizeNewFolderName(requestedName);
  const createdRelative = parent.relative ? `${parent.relative}/${name}` : name;
  try {
    await mkdirInResolved(parent, name);
  } catch (error) {
    if ((error as CodedError | null)?.code === "EEXIST") throw new Error(`An item named ${name} already exists in this folder.`);
    throw error;
  }
  const created = await resolveVisiblePath(root, createdRelative, { kind: "directory" });
  return { ...created, name };
}

// The resolved directory, opened again contained in its root (safe-fs.js openDirWithin): what a
// write does next happens in this opened folder, so a parent swapped for a link after
// resolveVisiblePath checked it redirects nothing. A folder that now leaves the root is refused.
async function openResolvedDirectory(directory: ResolvedPath): Promise<{ path: string; close(): Promise<void> }> {
  const opened = await openDirWithin(directory.rootReal, path.relative(directory.rootReal, directory.path));
  if (!opened) throw new Error("That folder changed while it was being written; reload and try again.");
  return opened;
}

async function mkdirInResolved(parent: ResolvedPath, name: string): Promise<void> {
  const dir = await openResolvedDirectory(parent);
  try {
    await mkdir(`${dir.path}/${name}`, { mode: 0o755 });
  } catch (error) {
    throw hideDescriptor(error, parent.rootReal, path.join(path.relative(parent.rootReal, parent.path), name));
  } finally {
    await dir.close();
  }
}

// Bind the final relative open to a child process cwd. `spawn` resolves cwd to a directory object
// before the script starts; replacing the pathname with an escaping symlink afterward cannot move
// that cwd. The child re-realpaths `.` before opening the basename, so a swap that wins before spawn
// is refused without creating or writing the file. This provides portable openat-like containment
// with documented Node APIs. Explicit upload replacement uses an exclusive temporary file and
// rename in this same bound directory, replacing a symlink node rather than following its target.
export function writeNewFileInBoundDirectory(directoryPath: string, rootReal: string, name: string, bytes: Uint8Array, { overwrite = false, collisionRename = false }: { overwrite?: boolean; collisionRename?: boolean } = {}): Promise<BoundWriteResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(process.execPath, ["--input-type=module", "--eval",
        BOUND_FILE_WRITER + "\n" + numberedFilename.toString(),
        rootReal, name, String(overwrite), directoryPath, String(collisionRename)], {
        cwd: directoryPath,
        env: {},
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let stderr = "";
    let stdout = "";
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(JSON.parse(stdout || "{}"));
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4_096) stderr += chunk.slice(0, 4_096 - stderr.length);
    });
    child.stdin.on("error", () => {});
    child.on("error", finish);
    child.on("close", (code) => {
      if (code === 0) {
        finish();
        return;
      }
      let detail: { code?: string; message?: string } = {};
      try {
        detail = JSON.parse(stderr);
      } catch {
        detail = {};
      }
      const error: CodedError = new Error(detail.message || "File creation failed.");
      if (detail.code) error.code = detail.code;
      finish(error);
    });
    child.stdin.end(Buffer.from(bytes));
  });
}

export async function createVisibleFile(root: ExplorerRoot, relative: unknown, requestedName: unknown, content: string = ""): Promise<EditableFile & { name: string }> {
  const parent = await resolveVisiblePath(root, relative, { kind: "directory" });
  if (isProtectedResolvedPath(parent)) throw readOnlyError(parent);
  const name = normalizeNewFileName(requestedName);
  if (typeof content !== "string" || content.length > MAX_EDIT_CHARS) {
    throw new Error(`Initial text is limited to ${MAX_EDIT_CHARS.toLocaleString()} characters and ${MAX_EDIT_BYTES.toLocaleString()} bytes.`);
  }
  if (content.includes("\0")) throw new Error("Text files cannot contain NUL characters.");
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_EDIT_BYTES) {
    throw new Error(`Initial text is limited to ${MAX_EDIT_CHARS.toLocaleString()} characters and ${MAX_EDIT_BYTES.toLocaleString()} bytes.`);
  }
  const createdRelative = parent.relative ? `${parent.relative}/${name}` : name;
  try {
    await writeNewFileInBoundDirectory(parent.path, parent.rootReal, name, bytes);
  } catch (error) {
    if ((error as CodedError | null)?.code === "EEXIST") throw new Error(`An item named ${name} already exists in this folder.`);
    throw error;
  }
  const created = await resolveVisiblePath(root, createdRelative, { kind: "file" });
  return { ...created, name, bytes, text: content, hash: contentHash(bytes) };
}

export function normalizeUploadFilename(value: unknown, { allowClaudeInstructions = false }: { allowClaudeInstructions?: boolean } = {}): string {
  let name = path.posix.basename(String(value || "").replaceAll("\\", "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "_")
    .trim();
  if (!name || (isProtectedName(name) && !(allowClaudeInstructions && name.toLowerCase() === "claude.md"))) {
    throw new Error("That filename is protected and can't be added to the channel folder.");
  }
  while (Buffer.byteLength(name, "utf8") > 200) name = name.slice(0, -1);
  if (!name || (isProtectedName(name) && !(allowClaudeInstructions && name.toLowerCase() === "claude.md"))) {
    throw new Error("That filename is protected and can't be added to the channel folder.");
  }
  return name;
}

// Project-local Claude configuration is uploadable. The channel-root .claude directory is
// gateway policy, so the effective logical AND physical destinations decide whether it is allowed.
function normalizeBrowserUploadFolder(value: unknown): string {
  return value === ".claude" ? value : normalizeNewFolderName(value);
}

function isProtectedBrowserUploadDirectoryPath(relative: unknown): boolean {
  return normalizeRelativePath(relative).split("/").filter(Boolean).some((part, index) =>
    part === ".claude" ? index === 0 : isProtectedName(part));
}

function assertBrowserUploadDirectory(directory: ResolvedPath): void {
  const physicalRelative = path.relative(directory.rootReal, directory.path).split(path.sep).join("/");
  if (isProtectedBrowserUploadDirectoryPath(directory.relative) || isProtectedBrowserUploadDirectoryPath(physicalRelative)) {
    throw new Error("Protected/internal channel folders are read-only. Upload project .claude files inside a project folder.");
  }
}

export function normalizeBrowserUploadPath(value: unknown): string {
  const raw = String(value || "");
  if (!raw || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
    throw new Error("Invalid upload path.");
  }
  const parts = raw.split("/");
  if (!parts.length || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error("Upload paths cannot contain empty or traversal segments.");
  }
  const folders = parts.slice(0, -1).map(normalizeBrowserUploadFolder);
  return [...folders, normalizeUploadFilename(parts.at(-1), { allowClaudeInstructions: true })].join("/");
}

function numberedFilename(name: string, number: number): string {
  if (!number) return name;
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  const suffix = ` (${number})`;
  let shortened = stem;
  while (Buffer.byteLength(`${shortened}${suffix}${extension}`, "utf8") > 240) shortened = shortened.slice(0, -1);
  return `${shortened}${suffix}${extension}`;
}

async function writeUploadedBytes(directory: ResolvedPath, name: string, bytes: Buffer) {
  const result = await writeNewFileInBoundDirectory(directory.path, directory.rootReal, name, bytes, { collisionRename: true });
  const candidate = result.name;
  return { relative: directory.relative ? `${directory.relative}/${candidate}` : candidate,
    path: path.join(directory.path, candidate), name: candidate, bytes: bytes.length, renamed: candidate !== name };
}

async function resolveOrCreateUploadDirectory(root: ExplorerRoot, baseRelative: unknown, folderParts: string[]): Promise<ResolvedPath> {
  let directory = await resolveVisiblePath(root, baseRelative, { kind: "directory" });
  if (directory.mount?.mode === "ro") throw readOnlyError(directory);
  assertBrowserUploadDirectory(directory);
  for (const requested of folderParts) {
    const name = normalizeBrowserUploadFolder(requested);
    const childRelative = directory.relative ? `${directory.relative}/${name}` : name;
    if (isProtectedBrowserUploadDirectoryPath(childRelative)) {
      throw new Error("Protected/internal channel folders are read-only. Upload project .claude files inside a project folder.");
    }
    try {
      await mkdirInResolved(directory, name);
    } catch (error) {
      if ((error as CodedError | null)?.code !== "EEXIST") throw error;
    }
    directory = await resolveVisiblePath(root, childRelative, { kind: "directory" });
    assertBrowserUploadDirectory(directory);
  }
  return directory;
}

// Browser folder selection supplies each file's webkitRelativePath. Recreate its visible directory
// chain under the folder that was open in Slack, then use the same collision-safe atomic write as
// browser uploads. Existing files are replaced only with the browser user's explicit choice.
export async function saveBrowserUploadedFile(root: ExplorerRoot, baseRelative: unknown, uploadRelative: unknown, content: Buffer | Uint8Array | ArrayLike<number> | null | undefined, { overwrite = false }: { overwrite?: boolean } = {}): Promise<SavedUpload> {
  const clean = normalizeBrowserUploadPath(uploadRelative);
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content || []);
  if (bytes.length > MAX_BROWSER_UPLOAD_BYTES) {
    throw new Error(`File is larger than the ${formatFileSize(MAX_BROWSER_UPLOAD_BYTES)} upload limit.`);
  }
  const parts = clean.split("/");
  const name = parts.pop() as string;
  const directory = await resolveOrCreateUploadDirectory(root, baseRelative, parts);
  if (overwrite === true) {
    const { overwritten } = await writeNewFileInBoundDirectory(directory.path, directory.rootReal, name, bytes, { overwrite: true });
    return { relative: directory.relative ? `${directory.relative}/${name}` : name,
      path: path.join(directory.path, name), name, bytes: bytes.length, renamed: false, overwritten, sourceRelative: clean };
  }
  return { ...(await writeUploadedBytes(directory, name, bytes)), overwritten: false, sourceRelative: clean };
}

// Open a file `resolveVisiblePath` just proved, without trusting that proof past the open: the
// folder is writable by the channel's own container between the lookup and the open, so the
// final component is opened O_NOFOLLOW and the kernel-held descriptor is re-resolved through
// /proc/self/fd and required to still sit under the root. The caller owns the returned handle.
// (src/gateway/confined-file.js does the same for the export paths; it imports this module, so
// the helper lives here rather than the other way round.)
async function openVisibleFile(file: ResolvedPath): Promise<FileHandle> {
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const [openedReal, info] = await Promise.all([realpath(`/proc/self/fd/${handle.fd}`), handle.stat()]);
    if (!info.isFile() || !isWithin(file.rootReal, openedReal)) throw new Error("That file moved outside this channel's working folder.");
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function readFilePreview(root: ExplorerRoot, relative: unknown) {
  const file = await resolveVisiblePath(root, relative, { kind: "file" });
  const length = Math.min(PREVIEW_BYTES, file.stat.size);
  const bytes = Buffer.alloc(length);
  if (length) {
    const handle = await openVisibleFile(file);
    try {
      await handle.read(bytes, 0, length, 0);
    } finally {
      await handle.close();
    }
  }
  const binary = bytes.includes(0);
  return {
    ...file,
    binary,
    truncated: file.stat.size > length,
    text: binary ? "" : bytes.toString("utf8"),
    shareable: file.stat.size <= MAX_SHARED_FILE_BYTES,
  };
}

function editLimits(options: EditLimits = {}): { maxChars: number; maxBytes: number; label: string } {
  const maxChars = Math.max(1, Number(options.maxChars) || MAX_EDIT_CHARS);
  const maxBytes = Math.max(1, Number(options.maxBytes) || MAX_EDIT_BYTES);
  const label = String(options.label || "Slack editing");
  return { maxChars, maxBytes, label };
}

export async function readEditableFile(root: ExplorerRoot, relative: unknown, options: EditLimits = {}): Promise<EditableFile> {
  const { maxChars, maxBytes, label } = editLimits(options);
  const file = await resolveVisiblePath(root, relative, { kind: "file" });
  if (isProtectedResolvedPath(file)) throw readOnlyError(file);
  if (file.stat.size > maxBytes) throw new Error(`${label} is limited to ${maxChars.toLocaleString()} characters and ${maxBytes.toLocaleString()} bytes.`);
  const handle = await openVisibleFile(file);
  let bytes: Buffer;
  // The facts of the file that was OPENED (and checked to be inside the folder), never those of
  // the path lookup above: between the lookup and the open, a parent folder can be swapped for a
  // link and back, and the lookup's size and mode would then be another file's. A save copies this
  // mode onto the replacement (commitEditableFile), so it must be this file's own.
  let stat: Stats;
  try {
    stat = await handle.stat();
    if (stat.size > maxBytes) throw new Error(`${label} is limited to ${maxChars.toLocaleString()} characters and ${maxBytes.toLocaleString()} bytes.`);
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (bytes.length > maxBytes) throw new Error(`${label} is limited to ${maxChars.toLocaleString()} characters and ${maxBytes.toLocaleString()} bytes.`);
  if (bytes.includes(0)) throw new Error("This file contains NUL bytes, so it can't be edited as text.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("This file is not valid UTF-8 text, so it can't be edited.");
  }
  if (text.length > maxChars) throw new Error(`${label} is limited to ${maxChars.toLocaleString()} characters and ${maxBytes.toLocaleString()} bytes.`);
  return { ...file, stat, bytes, text, hash: contentHash(bytes) };
}

// Per-file write serialization. The optimistic-concurrency dance below (hash verify → temp write →
// re-verify → rename) spans several awaits, so two saves of the SAME file from this process — the
// Slack modal and the browser editor, or one impatient double-click — could interleave: both verify
// against the same hash, then both rename, and the loser's bytes win with an "ok" reported to each.
// Chaining every write for one resolved path behind the previous one closes that window; writes to
// DIFFERENT files still run in parallel. The re-verify stays, since it also guards external writers.
const fileWriteChains = new Map<string, Promise<void>>(); // resolved path -> promise settling when the last queued write finishes

function serializeFileWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = fileWriteChains.get(key) || Promise.resolve();
  // Run on both settlements: one caller's conflict must not cancel the writes queued behind it.
  const run = previous.then(task, task);
  const settled = run.then(() => {}, () => {});
  fileWriteChains.set(key, settled);
  settled.then(() => {
    if (fileWriteChains.get(key) === settled) fileWriteChains.delete(key); // keep the map bounded
  });
  return run;
}

export async function writeEditableFile(root: ExplorerRoot, relative: unknown, expectedHash: unknown, content: unknown, options: EditLimits = {}): Promise<EditableFile> {
  const { maxChars, maxBytes, label } = editLimits(options);
  if (typeof content !== "string" || content.length > maxChars) {
    throw new Error(`${label} is limited to ${maxChars.toLocaleString()} characters and ${maxBytes.toLocaleString()} bytes.`);
  }
  if (content.includes("\0")) throw new Error("Text files cannot contain NUL characters.");
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > maxBytes) throw new Error(`Edited text exceeds the ${maxBytes.toLocaleString()}-byte safety limit.`);
  // Resolve first so the queue key is the real file, not a spelling of its relative path. The same
  // containment/protection rules readEditableFile applies, applied before anything is queued.
  const target = await resolveVisiblePath(root, relative, { kind: "file" });
  if (isProtectedResolvedPath(target)) throw readOnlyError(target);
  return serializeFileWrite(target.path, () => commitEditableFile(root, relative, expectedHash, bytes, content, options));
}

async function commitEditableFile(root: ExplorerRoot, relative: unknown, expectedHash: unknown, bytes: Buffer, content: string, options: EditLimits): Promise<EditableFile> {
  const current = await readEditableFile(root, relative, options);
  if (!expectedHash || current.hash !== expectedHash) throw conflictError();

  // The temporary file, the rename and the mode change all happen in the file's folder as the daemon
  // opened it (openResolvedDirectory): a parent swapped for a link after the read above cannot put
  // the person's text, or the mode, on a file outside the folder. The mode is set on the temporary
  // file's descriptor before the rename, never by path afterwards (a path would follow a link
  // planted at the name).
  const dir = await openResolvedDirectory({ ...current, path: path.dirname(current.path) });
  const name = path.basename(current.path);
  const temp = `${dir.path}/.gateway-edit-${randomUUID()}`;
  let info: Stats;
  try {
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.chmod(current.stat.mode & 0o777);
    } finally {
      await handle.close();
    }
    // Narrow the external-writer race: verify once more after preparing the replacement, directly
    // before the atomic rename. This is optimistic concurrency, not a filesystem-wide lock.
    const latest = await readEditableFile(root, relative, options);
    if (latest.path !== current.path || latest.hash !== expectedHash) throw conflictError();
    await rename(temp, `${dir.path}/${name}`);
    info = await lstat(`${dir.path}/${name}`);
  } catch (error) {
    throw hideDescriptor(error, current.rootReal, path.relative(current.rootReal, current.path));
  } finally {
    await rm(temp, { force: true }).catch(() => {});
    await dir.close();
  }
  return { ...current, bytes, text: content, hash: contentHash(bytes), stat: info };
}
