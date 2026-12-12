// Daemon-side file access under a directory that a channel container can write.
//
// A channel's artifact dir is bind-mounted read-write into its container at the identical path,
// and under rootless Podman's keep-id the agent in the box IS the daemon's uid. So every name
// below that directory can be swapped, at any moment, for a symlink to anywhere on the host —
// and the daemon, which runs unconfined, would read or write THROUGH it: an authorized_keys
// written into the operator's ~/.ssh, a private key read back as a turn's answer.
//
// The rule this module implements: below a trusted base, never resolve a name the container
// controls by path. Each directory component is opened with O_DIRECTORY | O_NOFOLLOW relative to
// its already-open parent (through /proc/self/fd — Linux is the only supported host), so a
// directory that is a link is refused instead of followed, and a swap AFTER the open cannot
// redirect anything: the descriptor names the directory, not the path. The final component is
// opened O_NOFOLLOW and must be a regular file; writes go to an exclusive temporary file in the
// pinned directory and are renamed over the destination, which replaces a planted link's NODE
// and never its target.
//
// `base` must be daemon-derived (a target's artifactDir, the gateway root): it is opened by path.
// Everything below it is taken as hostile. `safe-fs.js` is the sibling for a channel's WORK
// folder, where an operator's own links inside the tree are legitimate; nothing here keeps a link.
import { closeSync, constants, copyFileSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readlinkSync, readSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { respelledSync } from "./descriptor-paths.ts";

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const EXISTING_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

// "There is no usable node here": absent, or something other than what was asked for sits on the
// name. O_NOFOLLOW on a link is ELOOP (ENOTDIR together with O_DIRECTORY); EMLINK is the BSD
// spelling, kept so a planted link can never read as a real I/O failure.
const NOT_THERE = new Set(["ENOENT", "ELOOP", "EMLINK", "ENOTDIR", "EISDIR", "ENXIO"]);
const NOT_A_DIRECTORY = new Set(["ELOOP", "EMLINK", "ENOTDIR"]);

export const SHARED_READ_LIMIT = 8 * 1024 * 1024;

export interface SharedDir {
  /** The open directory descriptor. */
  readonly fd: number;
  /** A path that names this exact directory whatever happens to the name it was opened by. */
  readonly path: string;
  close(): void;
}

export interface SharedDirOptions {
  /** Create missing components, and replace a link or file squatting on one. Default false. */
  create?: boolean;
  /** Mode of a component this call creates. Default 0700. */
  mode?: number;
  /** Also set that mode on the final directory when it already existed. */
  enforceMode?: boolean;
}

function refuse(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** `file` as a path relative to `base`; throws when it is not beneath it. */
export function sharedRelative(base: string, file: string): string {
  const text = String(file ?? "");
  if (!path.isAbsolute(text)) return text;
  const relative = path.relative(path.resolve(base), path.resolve(text));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw refuse(`${text} is not beneath ${base}`, "EOUTSIDE");
  }
  return relative;
}

function components(relative: string): string[] {
  const names = String(relative ?? "").split("/").filter((name) => name && name !== ".");
  for (const name of names) {
    if (name === ".." || name.includes("\0")) throw refuse(`refusing the path component ${JSON.stringify(name)}`, "EOUTSIDE");
  }
  return names;
}

function leaf(name: string): string {
  const text = String(name ?? "");
  if (!text || text === "." || text === ".." || text.includes("/") || text.includes("\0")) {
    throw refuse(`refusing the file name ${JSON.stringify(text)}`, "EOUTSIDE");
  }
  return text;
}

function openChild(parent: number, name: string, { create = false, mode = 0o700 }: SharedDirOptions): number {
  const child = `/proc/self/fd/${parent}/${name}`;
  // Bounded: each pass either opens the directory or removes/creates one node. A container
  // re-planting a link on every pass loses the race to the limit and the caller fails closed.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return openSync(child, DIRECTORY);
    } catch (error: any) {
      if (!create) throw error;
      if (error?.code === "ENOENT") {
        try { mkdirSync(child, { mode }); } catch (made: any) { if (made?.code !== "EEXIST") throw made; }
      } else if (NOT_A_DIRECTORY.has(error?.code)) {
        console.warn(`[shared-files] replacing a link or file planted on the managed directory ${name}`);
        try { unlinkSync(child); } catch (gone: any) { if (gone?.code !== "ENOENT") throw gone; }
      } else {
        throw error;
      }
    }
  }
  throw refuse(`${name} keeps changing under the gateway; refusing to use it`, "ELOOP");
}

/**
 * Open `relative` (a path beneath `base`, or an absolute path inside it) as a real directory,
 * component by component. The caller must close the result.
 */
function openSharedDirInner(base: string, relative = "", options: SharedDirOptions = {}): SharedDir {
  const names = components(sharedRelative(base, relative));
  if (options.create) mkdirSync(base, { recursive: true, mode: options.mode ?? 0o700 });
  let fd = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const name of names) {
      const next = openChild(fd, name, options);
      closeSync(fd);
      fd = next;
    }
    if (options.enforceMode && names.length) fchmodSync(fd, options.mode ?? 0o700);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  const pinned = fd;
  let open = true;
  return {
    fd: pinned,
    path: `/proc/self/fd/${pinned}`,
    close() {
      if (!open) return;
      open = false;
      closeSync(pinned);
    },
  };
}

/** Make sure `relative` exists beneath `base` as a real directory (0700 unless `mode` says otherwise). */
function ensureSharedDirInner(base: string, relative: string, { mode = 0o700, enforceMode = true }: SharedDirOptions = {}): void {
  openSharedDir(base, relative, { create: true, mode, enforceMode }).close();
}

/** Write one file into an already pinned directory: exclusive temporary file, then rename. */
function writeInSharedDirInner(dir: SharedDir, name: string, body: string | Uint8Array, { mode = 0o600 }: { mode?: number } = {}): void {
  const target = `${dir.path}/${leaf(name)}`;
  const temporary = `${dir.path}/.${name}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, NEW_FILE, mode);
  try {
    writeFileSync(fd, body);
    fchmodSync(fd, mode); // the daemon's umask (0077 under systemd) must not decide the mode
  } catch (error) {
    closeSync(fd);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    try {
      renameSync(temporary, target);
    } catch (error: any) {
      // A directory planted on the file's name: remove that node (rm never follows a link) and retry.
      if (!["EISDIR", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error;
      rmSync(target, { recursive: true, force: true });
      renameSync(temporary, target);
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Write `file` (beneath `base`), creating its directories as real directories on the way. */
function writeSharedFileInner(base: string, file: string, body: string | Uint8Array, { mode = 0o600, dirMode = 0o700 }: { mode?: number; dirMode?: number } = {}): void {
  const relative = sharedRelative(base, file);
  const dir = openSharedDir(base, path.posix.dirname(relative), { create: true, mode: dirMode });
  try {
    writeInSharedDir(dir, path.posix.basename(relative), body, { mode });
  } finally {
    dir.close();
  }
}

function readDescriptor(fd: number, { maxBytes, from }: { maxBytes: number; from: "start" | "end" }): Buffer | null {
  const info = fstatSync(fd);
  if (!info.isFile()) return null;
  // st_size is where to START a tail, never a read limit: a regular file can grow under the
  // descriptor, so the loop below stops at maxBytes whatever the size said.
  let position = from === "end" ? Math.max(0, info.size - maxBytes) : 0;
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < maxBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total));
    const read = readSync(fd, chunk, 0, chunk.length, position);
    if (!read) break;
    chunks.push(chunk.subarray(0, read));
    total += read;
    position += read;
  }
  return Buffer.concat(chunks, total);
}

export interface SharedReadOptions {
  /** At most this many bytes are returned. Default 8 MiB. */
  maxBytes?: number;
  /** Which end of an oversized file to keep: its start (default) or its end (a log's tail). */
  from?: "start" | "end";
}

/** Read one regular file out of an already pinned directory. null when it is absent, a link or not a file. */
function readInSharedDirInner(dir: SharedDir, name: string, { maxBytes = SHARED_READ_LIMIT, from = "start" }: SharedReadOptions = {}): Buffer | null {
  let fd: number;
  try {
    fd = openSync(`${dir.path}/${leaf(name)}`, EXISTING_FILE);
  } catch (error: any) {
    if (NOT_THERE.has(error?.code)) return null;
    throw error;
  }
  try {
    return readDescriptor(fd, { maxBytes, from });
  } finally {
    closeSync(fd);
  }
}

/**
 * Read `file` (beneath `base`) without following a link at ANY component below the base.
 * null when the file or one of its directories is absent, is a link, or is not a regular file —
 * a planted link reads exactly like a missing file.
 */
function readSharedFileInner(base: string, file: string, options: SharedReadOptions = {}): Buffer | null {
  const relative = sharedRelative(base, file);
  let dir: SharedDir;
  try {
    dir = openSharedDir(base, path.posix.dirname(relative));
  } catch (error: any) {
    if (NOT_THERE.has(error?.code)) return null;
    throw error;
  }
  try {
    return readInSharedDir(dir, path.posix.basename(relative), options);
  } finally {
    dir.close();
  }
}

export interface SharedFile {
  /** A path that names this exact open file — safe to hand to `copyFileSync` (not `cpSync`, which misreads it). */
  readonly path: string;
  readonly size: number;
  readonly atime: Date;
  readonly mtime: Date;
  close(): void;
}

/**
 * Open `file` (beneath `base`) for a caller that copies it rather than reading it into memory.
 * null under the same conditions as readSharedFile. The returned path names the opened file
 * itself, so nothing planted on the original name afterwards can change what is copied.
 */
function openSharedFileInner(base: string, file: string): SharedFile | null {
  const relative = sharedRelative(base, file);
  let dir: SharedDir;
  try {
    dir = openSharedDir(base, path.posix.dirname(relative));
  } catch (error: any) {
    if (NOT_THERE.has(error?.code)) return null;
    throw error;
  }
  let fd: number;
  try {
    fd = openSync(`${dir.path}/${leaf(path.posix.basename(relative))}`, EXISTING_FILE);
  } catch (error: any) {
    if (NOT_THERE.has(error?.code)) return null;
    throw error;
  } finally {
    dir.close();
  }
  const info = fstatSync(fd);
  if (!info.isFile()) {
    closeSync(fd);
    return null;
  }
  let open = true;
  return { path: `/proc/self/fd/${fd}`, size: info.size, atime: info.atime, mtime: info.mtime, close() { if (open) { open = false; closeSync(fd); } } };
}

/**
 * Copy `source` to `file` (beneath `base`) without loading it into memory; times and mode travel
 * with the content. By default the source is the daemon's own and is followed when it is a link.
 * `keepLink` is for a source tree the container may write too (a work folder): a link is recreated
 * as a link, and a file is copied through a descriptor opened without following one, so a name
 * swapped for a link between the look and the copy is never read through.
 */
function copyIntoSharedInner(base: string, file: string, source: string, { keepLink = false, dirMode = 0o700 }: { keepLink?: boolean; dirMode?: number } = {}): void {
  const relative = sharedRelative(base, file);
  const name = leaf(path.posix.basename(relative));
  const dir = openSharedDir(base, path.posix.dirname(relative), { create: true, mode: dirMode });
  const target = `${dir.path}/${name}`;
  const temporary = `${dir.path}/.${name}.${randomUUID()}.tmp`;
  try {
    if (keepLink && lstatSync(source).isSymbolicLink()) {
      symlinkSync(readlinkSync(source), temporary);
    } else if (keepLink) {
      const fd = openSync(source, EXISTING_FILE);
      try {
        const info = fstatSync(fd);
        if (!info.isFile()) throw refuse(`${source} is not a regular file`, "EINVAL");
        copyFileSync(`/proc/self/fd/${fd}`, temporary, constants.COPYFILE_EXCL);
        utimesSync(temporary, info.atime, info.mtime);
      } finally {
        closeSync(fd);
      }
    } else {
      copyFileSync(source, temporary, constants.COPYFILE_EXCL);
      const info = statSync(source);
      utimesSync(temporary, info.atime, info.mtime);
    }
    try {
      renameSync(temporary, target);
    } catch (error: any) {
      if (!["EISDIR", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error;
      rmSync(target, { recursive: true, force: true });
      renameSync(temporary, target);
    }
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  } finally {
    dir.close();
  }
}

/**
 * Mirror the directory `source` at `dest` (beneath `base`). Both sides are walked through pinned
 * directories — the source's own name must be a real directory, and nothing below it is reached
 * through a link — so the source may be a tree the container can write as well. A regular file
 * arrives as content; a link inside the source is recreated as a link, never followed. Returns
 * the number of files and links written.
 */
function copyTreeIntoSharedInner(base: string, dest: string, source: string, { dirMode = 0o700 }: { dirMode?: number } = {}): number {
  let written = 0;
  const walk = (from: string, to: string): void => {
    const pinned = openSync(from, DIRECTORY);
    try {
      const here = `/proc/self/fd/${pinned}`;
      ensureSharedDir(base, to, { mode: dirMode, enforceMode: false });
      for (const item of readdirSync(here, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (item.isDirectory()) walk(`${here}/${item.name}`, path.posix.join(to, item.name));
        else if (item.isFile() || item.isSymbolicLink()) {
          copyIntoShared(base, path.posix.join(to, item.name), `${here}/${item.name}`, { keepLink: true, dirMode });
          written += 1;
        }
      }
    } finally {
      closeSync(pinned);
    }
  };
  walk(source, sharedRelative(base, dest));
  return written;
}

/**
 * Rename one node to another name, both beneath `base`, with both parent directories opened as
 * real directories first. The error of a refused rename (EEXIST, ENOTEMPTY…) is the caller's.
 */
function renameSharedInner(base: string, from: string, to: string): void {
  const source = sharedRelative(base, from);
  const target = sharedRelative(base, to);
  const sourceDir = openSharedDir(base, path.posix.dirname(source));
  try {
    const targetDir = openSharedDir(base, path.posix.dirname(target), { create: true });
    try {
      renameSync(`${sourceDir.path}/${leaf(path.posix.basename(source))}`, `${targetDir.path}/${leaf(path.posix.basename(target))}`);
    } finally {
      targetDir.close();
    }
  } finally {
    sourceDir.close();
  }
}

/** Remove `file` (beneath `base`): the node itself, a directory with what is in it. Absent is fine. */
function removeSharedPathInner(base: string, file: string): void {
  const relative = sharedRelative(base, file);
  if (!components(relative).length) throw refuse("refusing to remove a shared directory's base", "EOUTSIDE");
  let dir: SharedDir;
  try {
    dir = openSharedDir(base, path.posix.dirname(relative));
  } catch (error: any) {
    if (NOT_THERE.has(error?.code)) return;
    throw error;
  }
  try {
    // rm unlinks a link at the name and never descends through one inside the tree.
    rmSync(`${dir.path}/${leaf(path.posix.basename(relative))}`, { recursive: true, force: true });
  } finally {
    dir.close();
  }
}

/**
 * Create a uniquely named directory beneath `parent` (itself beneath `base`) and pin it.
 * Returns the pinned directory and the name it was created under; the caller closes it.
 */
function makeSharedTempDirInner(base: string, parent: string, prefix: string, { mode = 0o700 }: { mode?: number } = {}): { dir: SharedDir; name: string } {
  const holder = openSharedDir(base, parent, { create: true, mode });
  try {
    const name = path.basename(mkdtempSync(`${holder.path}/${leaf(prefix)}`));
    // Opened O_NOFOLLOW from the pinned parent: a link swapped in between the two calls is refused.
    const fd = openSync(`${holder.path}/${name}`, DIRECTORY);
    let open = true;
    return {
      name,
      dir: { fd, path: `/proc/self/fd/${fd}`, close() { if (open) { open = false; closeSync(fd); } } },
    };
  } finally {
    holder.close();
  }
}

/**
 * Every regular file below `relative`, as `/`-separated paths relative to it. A link is never
 * listed and never descended into; sockets, FIFOs and devices are skipped.
 */
function listSharedFilesInner(base: string, relative = "", { maxFiles = 50_000 }: { maxFiles?: number } = {}): string[] {
  let root: SharedDir;
  try {
    root = openSharedDir(base, relative);
  } catch (error: any) {
    if (NOT_THERE.has(error?.code)) return [];
    throw error;
  }
  const out: string[] = [];
  const walk = (fd: number, prefix: string): void => {
    const entries = readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isFile()) {
        if (out.length >= maxFiles) throw refuse(`more than ${maxFiles} files beneath a shared directory`, "ETOOMANY");
        out.push(rel);
      } else if (entry.isDirectory()) {
        let child: number;
        try {
          child = openSync(`/proc/self/fd/${fd}/${entry.name}`, DIRECTORY);
        } catch (error: any) {
          if (NOT_THERE.has(error?.code)) continue; // swapped for a link since the listing
          throw error;
        }
        try { walk(child, rel); } finally { closeSync(child); }
      }
    }
  };
  try {
    walk(root.fd, "");
  } finally {
    root.close();
  }
  return out;
}

// The exported functions re-spell what they throw (descriptor-paths.ts): the internal
// /proc/self/fd/<n> spelling of a pinned folder becomes the path the caller asked about (for the
// two that take an open SharedDir, the file name), so a run failure, a log line or an API answer
// built from the message never shows a descriptor.
export function openSharedDir(...a: Parameters<typeof openSharedDirInner>): ReturnType<typeof openSharedDirInner> {
  return respelledSync(path.resolve(a[0], String(a[1] ?? '')), () => openSharedDirInner(...a));
}

export function ensureSharedDir(...a: Parameters<typeof ensureSharedDirInner>): ReturnType<typeof ensureSharedDirInner> {
  return respelledSync(path.resolve(a[0], String(a[1] ?? '')), () => ensureSharedDirInner(...a));
}

export function writeInSharedDir(...a: Parameters<typeof writeInSharedDirInner>): ReturnType<typeof writeInSharedDirInner> {
  return respelledSync(String(a[1]), () => writeInSharedDirInner(...a));
}

export function writeSharedFile(...a: Parameters<typeof writeSharedFileInner>): ReturnType<typeof writeSharedFileInner> {
  return respelledSync(path.resolve(a[0], String(a[1])), () => writeSharedFileInner(...a));
}

export function readInSharedDir(...a: Parameters<typeof readInSharedDirInner>): ReturnType<typeof readInSharedDirInner> {
  return respelledSync(String(a[1]), () => readInSharedDirInner(...a));
}

export function readSharedFile(...a: Parameters<typeof readSharedFileInner>): ReturnType<typeof readSharedFileInner> {
  return respelledSync(path.resolve(a[0], String(a[1])), () => readSharedFileInner(...a));
}

export function openSharedFile(...a: Parameters<typeof openSharedFileInner>): ReturnType<typeof openSharedFileInner> {
  return respelledSync(path.resolve(a[0], String(a[1])), () => openSharedFileInner(...a));
}

export function copyIntoShared(...a: Parameters<typeof copyIntoSharedInner>): ReturnType<typeof copyIntoSharedInner> {
  return respelledSync(path.resolve(a[0], String(a[1])), () => copyIntoSharedInner(...a));
}

export function copyTreeIntoShared(...a: Parameters<typeof copyTreeIntoSharedInner>): ReturnType<typeof copyTreeIntoSharedInner> {
  return respelledSync(path.resolve(a[0], String(a[1])), () => copyTreeIntoSharedInner(...a));
}

export function renameShared(...a: Parameters<typeof renameSharedInner>): ReturnType<typeof renameSharedInner> {
  return respelledSync(path.resolve(a[0], String(a[1])), () => renameSharedInner(...a));
}

export function removeSharedPath(...a: Parameters<typeof removeSharedPathInner>): ReturnType<typeof removeSharedPathInner> {
  return respelledSync(path.resolve(a[0], String(a[1])), () => removeSharedPathInner(...a));
}

export function makeSharedTempDir(...a: Parameters<typeof makeSharedTempDirInner>): ReturnType<typeof makeSharedTempDirInner> {
  return respelledSync(path.resolve(a[0], String(a[1])), () => makeSharedTempDirInner(...a));
}

export function listSharedFiles(...a: Parameters<typeof listSharedFilesInner>): ReturnType<typeof listSharedFilesInner> {
  return respelledSync(path.resolve(a[0], String(a[1] ?? '')), () => listSharedFilesInner(...a));
}
