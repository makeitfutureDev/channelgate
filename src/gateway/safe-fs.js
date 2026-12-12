// Symlink-safe filesystem primitives for gateway-managed files that live BENEATH agent-writable
// workspace folders. The daemon runs unsandboxed while agents can rewrite the workspace between
// (and during) turns, so a planted symlink at a managed path would otherwise make the daemon read
// secrets into agent-visible files or write over host files (a shell rc file is delayed code
// execution). Same posture as channel-files.ts (lstat/realpath-verified paths) and
// run-grant-artifacts.js (exclusive temp + atomic rename): never read or write THROUGH a link the
// gateway didn't create — operate on the link NODE, never its target.
import { open, lstat, mkdir, readdir, readlink, realpath, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { oversizeMessage } from "../util/bounded-bytes.js";

// The failures that mean "there is no managed FILE here", all of which callers already treat like
// a missing file: ENOENT (absent), the two spellings of "O_NOFOLLOW refused a symlink" (ELOOP on
// Linux; EMLINK is the BSD spelling, kept so a planted link can never read as a real error), and
// the two shapes of "something that isn't a file is squatting on the
// path" — EISDIR (a directory planted on a file name; folders.js then rm -r's the junk) and
// ENOTDIR (a parent component is a file). Anything else is a real I/O failure — see readNoFollow.
const ABSENT_CODES = new Set(["ENOENT", "ELOOP", "EMLINK", "EISDIR", "ENOTDIR"]);

// Read a managed file without following a symlink at its path. Returns null when the file is
// absent OR is a symlink (ELOOP, or the BSD spelling EMLINK — both mean "refused to follow"),
// so callers treat a planted link exactly like a missing file (see ABSENT_CODES for the full set).
// Every OTHER error — EACCES, EIO, EMFILE… — is a REAL failure and propagates: swallowing it made
// a read-modify-write caller (channel-memory's `add`) treat an unreadable MEMORY.md as empty and
// blank the file on the next write, which is data loss disguised as a symlink guard.
export async function readNoFollow(file) {
  let fh;
  try {
    // Agent-writable paths may be special nodes. NONBLOCK prevents opening a FIFO from occupying
    // a libuv worker indefinitely; inspect the opened descriptor before performing any data read.
    // Normal regular-file size policy remains with each caller (attachments and memory differ).
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await fh.stat();
    if (info.isDirectory()) return null; // preserve the existing absent-managed-file behavior
    if (!info.isFile()) {
      const error = new Error("Refusing to read a managed path that is not a regular file.");
      error.code = "ENOTREG";
      throw error;
    }
    return await fh.readFile("utf8");
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return null;
    throw error;
  } finally {
    await fh?.close();
  }
}

// Replace a managed file atomically without ever writing through a symlink: exclusive temp file
// (O_NOFOLLOW | O_CREAT | O_EXCL) in the same directory, then rename() over the destination.
// rename replaces a symlink NODE sitting at the target path — the link's target is untouched —
// and concurrent readers only ever observe the old or the complete new content, never a
// truncate/write window.
export async function writeNoFollow(file, content, { mode = 0o644 } = {}) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const fh = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    await fh.writeFile(content);
  } finally {
    await fh.close();
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

// Stream a body into a managed file with the same discipline as writeNoFollow — exclusive
// no-follow temp in the destination directory, rename over the target — but WITHOUT ever holding
// the whole body in memory: chunks go to the temp file as they arrive and the running total is
// checked against `maxBytes` per chunk. `source` is a fetch Response (its web-stream body), a bare
// ReadableStream, or a Buffer (small bodies and test doubles take the same path). A declared
// Content-Length above the cap is rejected before a byte is read; a body that then overruns the
// cap is cut off, the temp removed, and the error says so — the destination is never touched.
// `inspect(head)` sees the first chunk (up to 64 bytes) BEFORE anything is committed; throwing
// from it aborts the write, so a caller can refuse a body that turns out to be an HTML sign-in
// page instead of the file. Resolves { bytes } written.
export async function writeStreamNoFollow(file, source, { maxBytes = Infinity, mode = 0o644, inspect = null } = {}) {
  const fail = (actual) => {
    const err = new Error(`downloaded file ${oversizeMessage(actual, maxBytes)}`);
    err.code = "ETOOLARGE";
    return err;
  };
  const declared = Number(source?.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw fail(declared);

  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  const fh = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  let reader = null;
  let total = 0;
  let inspected = false;
  const check = async (chunk) => {
    if (!inspected && inspect) {
      inspected = true;
      await inspect(chunk.subarray(0, 64));
    }
    total += chunk.byteLength;
    if (total > maxBytes) throw fail(null);
  };
  try {
    if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
      const chunk = Buffer.from(source);
      await check(chunk);
      await fh.writeFile(chunk);
    } else {
      const stream = typeof source?.getReader === "function" ? source : source?.body;
      if (!stream?.getReader) {
        // A Response whose body is already buffered by the runtime (or a test double without a
        // web stream): the only remaining option is arrayBuffer(), still capped before the write.
        const chunk = Buffer.from(await source.arrayBuffer());
        await check(chunk);
        await fh.writeFile(chunk);
      } else {
        reader = stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          await check(chunk);
          await fh.write(chunk);
        }
      }
    }
  } catch (error) {
    await reader?.cancel().catch(() => {});
    await fh.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  await fh.close();
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return { bytes: total };
}

// Create a NEW managed file exclusively. O_EXCL fails on ANY existing node at the path —
// including a symlink, even a dangling one — so a planted link can never draw a seed write to
// its target. Throws EEXIST when something already sits there; seed-once callers swallow that.
export async function createExclusive(file, content, { mode = 0o644 } = {}) {
  const fh = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    await fh.writeFile(content);
  } finally {
    await fh.close();
  }
}

// Remove one gateway-managed regular file only when its resolved path remains beneath a trusted
// root. Attachment folders are agent-writable between turns, so a path that has been replaced by
// a symlink or moved outside the upload root is refused instead of followed. Missing files are
// already clean and therefore return false without failing the completed media operation. The
// unlink happens in the file's folder as opened and checked by openDirWithin, so a folder swapped
// for a link after the checks cannot point it at a same-named file somewhere else.
export async function removeRegularFileWithin(root, file) {
  try {
    const resolvedRoot = await realpath(root);
    const candidate = path.resolve(String(file || ""));
    const resolvedParent = await realpath(path.dirname(candidate));
    const parentRelative = path.relative(resolvedRoot, resolvedParent);
    if (parentRelative === ".." || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) return false;

    const dir = await openDirWithin(resolvedRoot, parentRelative);
    if (!dir) return false;
    try {
      const at = `${dir.path}/${path.basename(candidate)}`;
      const info = await lstat(at);
      if (!info.isFile() || info.isSymbolicLink()) return false;
      await unlink(at);
      return true;
    } catch (error) {
      throw hideDescriptor(error, resolvedRoot, path.join(parentRelative, path.basename(candidate)));
    } finally {
      await dir.close();
    }
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

// A symlink is tolerable at a managed path ONLY when it points at a real directory that still
// lives inside the trusted root. Returns that resolved directory, or null for a dangling link, a
// link to a non-directory, or one that escapes the root — all of which the caller removes.
async function realDirWithin(root, link) {
  try {
    const target = await realpath(link);
    const rel = path.relative(root, target);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return (await stat(target)).isDirectory() ? target : null;
  } catch {
    return null; // dangling, unreadable, or a broken chain
  }
}

// Ensure base/…segments exists as REAL directories, replacing any plain file (or hostile link)
// squatting at a component (remove the planted NODE, never what it points at) — no blind
// `mkdir -p` through whatever happens to exist. `base` itself must be a trusted, daemon-derived
// path; only the segments below it are verified. Returns the final directory path.
//
// One deliberate exception: a symlink that resolves to a real directory STILL INSIDE `base` is
// kept and walked through. Channels can point at a CUSTOM working folder — a dotfiles repo, a
// monorepo package — where such links are the operator's own intentional layout, and deleting
// them (the previous behaviour for every non-directory node) silently mangled their project.
// Everything else stays fail-closed: a link that dangles or escapes `base` is removed, loudly.
//
// It returns a PATH, and every later write by that path resolves the components again: an agent
// that swaps one for a link in between redirects the write. Below an agent-writable folder, write
// with mkdirWithin / writeNoFollowWithin / writeStreamNoFollowWithin instead (further down); this
// stays for a single segment directly under a daemon-owned `base`, where there is no component of
// the agent's on the way.
export async function ensureRealDir(base, ...segments) {
  await mkdir(base, { recursive: true });
  let root;
  try {
    root = await realpath(base);
  } catch {
    root = path.resolve(base); // unresolvable base — containment still compares against it
  }
  let dir = base;
  for (const segment of segments) {
    dir = path.join(dir, segment);
    let info = null;
    try {
      info = await lstat(dir);
    } catch {
      /* absent — created below */
    }
    if (info?.isSymbolicLink()) {
      const resolved = await realDirWithin(root, dir);
      if (resolved) {
        dir = resolved; // operator-owned link into their own tree — keep it, build below the target
        continue;
      }
      console.warn(`[safe-fs] replacing symlink at managed path ${dir} — it dangles or points outside ${root}`);
    }
    if (info && !info.isDirectory()) {
      // lstat never follows: a plain file, or a rejected symlink from the branch above, lands here.
      // A concurrent replacement can change the type after lstat. Unlink only the leaf;
      // the kernel refuses a directory even when it appears between the check and this call.
      try { await unlink(dir); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      info = null;
    }
    if (!info) {
      try {
        await mkdir(dir);
      } catch (error) {
        // Losing a creation race is fine — but only when what won is a real directory.
        if (error?.code !== "EEXIST" || !(await lstat(dir)).isDirectory()) throw error;
      }
    }
  }
  return dir;
}

// Is `candidate` the same path as `root` or beneath it? Both must already be resolved (realpath)
// when the question is about where a link really points.
export function pathWithin(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

// Resolve a link found INSIDE a trusted source tree. Returns the link's real target when it stays
// inside `realRoot` (the tree's own resolved root), or null when it dangles or leaves the tree.
export async function containedLinkTarget(realRoot, link) {
  let target;
  try {
    target = await realpath(link);
  } catch {
    return null;
  }
  return pathWithin(realRoot, target) ? target : null;
}

// ── Reads beneath an agent-writable folder, contained on the OPENED directory ────────────────
// O_NOFOLLOW refuses a link at the LAST path component only: every directory on the way is still
// resolved by path, so `memory -> <another conversation's folder>` made readNoFollow(cwd/memory/x.md)
// read the other folder's x.md. The helpers below open the directory that holds the name, then ask
// the kernel where that DESCRIPTOR really is (/proc/self/fd — Linux is the only supported host) and
// refuse it unless it is `root` itself or beneath it. Every later read and listing goes through the
// descriptor, so swapping a component for a link after the check redirects nothing. A link whose
// target stays inside `root` is followed, as ensureRealDir keeps it (an operator's own layout in a
// custom work folder). `root` must be daemon-derived (a work folder, an artifact dir); `relative`
// may never climb out of it. A directory that leaves `root` reads exactly like a missing one: null,
// never an error that names where the link pointed.
function relativeSegments(relative) {
  const names = String(relative ?? "").split(/[\\/]+/).filter((name) => name && name !== ".");
  if (path.isAbsolute(String(relative ?? "")) || names.some((name) => name === ".." || name.includes("\0"))) {
    throw Object.assign(new Error(`refusing the relative path ${JSON.stringify(String(relative))}`), { code: "EOUTSIDE" });
  }
  return names;
}

// Where an opened directory really is, from the kernel's own record of the descriptor
// (/proc/self/fd/<n> read with readlink, never resolved again component by component: realpath()
// walked the returned path once more and failed with ENOENT, naming the descriptor path, when the
// agent moved the folder in that instant). null when the directory has been deleted. A root that is
// itself a descriptor path (a pinned folder handed back in) is read the same way.
const FD_ROOT = /^\/proc\/self\/fd\/\d+$/;
async function whereIs(dir) {
  if (!FD_ROOT.test(String(dir))) return realpath(dir);
  const target = await readlink(dir);
  return !path.isAbsolute(target) || target.endsWith(" (deleted)") ? null : target;
}
const openedAt = (handle) => whereIs(`/proc/self/fd/${handle.fd}`);

// An error raised on a descriptor path must never reach a caller with that path in it: the
// /proc/self/fd/<n> spelling is internal, and a caller logging or replying with the message would
// show it. The message and `path`/`dest` are rewritten to name what the caller asked for (`logical`,
// the root and relative path it passed; only the relative part when the root is itself pinned).
const FD_IN_TEXT = /\/proc\/self\/fd\/\d+(?:\/[^\s'",]*)?/g;
export function hideDescriptor(error, root, relative) {
  if (!error || typeof error !== "object") return error;
  const logical = FD_ROOT.test(String(root)) ? String(relative || ".") : path.join(String(root), String(relative || ""));
  for (const key of ["message", "path", "dest"]) {
    if (typeof error[key] === "string" && FD_IN_TEXT.test(error[key])) error[key] = error[key].replace(FD_IN_TEXT, logical);
    FD_IN_TEXT.lastIndex = 0;
  }
  if (typeof error.stack === "string") error.stack = error.stack.replace(FD_IN_TEXT, logical);
  return error;
}

// Open root/…relativeDir as a directory that really is inside root. Resolves { path, close() } —
// `path` (/proc/self/fd/<n>) names that exact directory whatever later happens to the name — or
// null when it is absent, not a directory, or outside root. The caller must close() it.
export async function openDirWithin(root, relativeDir = "") {
  const names = relativeSegments(relativeDir);
  let rootReal;
  try {
    rootReal = await whereIs(root);
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return null;
    throw hideDescriptor(error, root, relativeDir);
  }
  if (!rootReal) return null;
  const wanted = path.join(root, ...names);
  let handle;
  try {
    // O_DIRECTORY: a FIFO or device squatting on a component fails (ENOTDIR) without being opened.
    handle = await open(wanted, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK);
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return null;
    // A real failure (EACCES…) is reported only for a directory that is ours; one reached through
    // a link out of root is "absent", so the error cannot confirm anything about the link's target.
    const resolved = await realpath(wanted).catch(() => null);
    if (!resolved || !pathWithin(rootReal, resolved)) return null;
    throw hideDescriptor(error, root, relativeDir);
  }
  try {
    const opened = await openedAt(handle);
    if (!opened || !pathWithin(rootReal, opened)) {
      if (opened) console.warn(`[safe-fs] refusing ${FD_ROOT.test(root) ? relativeDir : wanted}: it is reached through a link that leaves ${rootReal}`);
      await handle.close();
      return null; // outside root, or deleted in the meantime: absent
    }
  } catch (error) {
    await handle.close().catch(() => {});
    if (ABSENT_CODES.has(error?.code)) return null;
    throw hideDescriptor(error, root, relativeDir);
  }
  let closed = false;
  return {
    path: `/proc/self/fd/${handle.fd}`,
    async close() {
      if (closed) return;
      closed = true;
      await handle.close();
    },
  };
}

// readNoFollow for root/…relativeFile with every parent component contained (openDirWithin): the
// same null for absent, a link at the file, or any directory on the way that leaves root.
export async function readNoFollowWithin(root, relativeFile) {
  const names = relativeSegments(relativeFile);
  if (!names.length) return null;
  const dir = await openDirWithin(root, names.slice(0, -1).join("/"));
  if (!dir) return null;
  try {
    return await readNoFollow(`${dir.path}/${names[names.length - 1]}`);
  } catch (error) {
    throw hideDescriptor(error, root, relativeFile);
  } finally {
    await dir.close();
  }
}

// readdir(root/…relativeDir, { withFileTypes: true }) through the verified directory; null when
// the directory is absent or leaves root. Entry names are real; read them back with the same
// openDirWithin handle (or readNoFollowWithin) — never by joining them onto the original path.
export async function readdirWithin(root, relativeDir = "") {
  const dir = await openDirWithin(root, relativeDir);
  if (!dir) return null;
  try {
    return await readdir(dir.path, { withFileTypes: true });
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return null; // removed while it was being listed
    throw hideDescriptor(error, root, relativeDir);
  } finally {
    await dir.close();
  }
}

// ── Writes beneath an agent-writable folder, contained on the OPENED directory ───────────────
// The write-side twins of the readers above. ensureRealDir checks each component and returns a
// PATH; a write made afterwards by that path resolves every component again, so an agent that
// swaps `uploads/<thread>` (or `.claude`, `.claude/skills/<name>`, `.git/info`) for a link between
// the check and the write sends the daemon's bytes — or its mkdir, unlink and rename — wherever
// the link points on the host. These helpers walk `root/…relative` one component at a time, each
// opened relative to the descriptor of the one before (`/proc/self/fd/<n>/<name>` is
// openat/mkdirat/renameat on Linux), and do the final create, rename or unlink in the last opened
// directory. A component that is a link is followed only when it lands on a directory inside
// `root` (the operator's own layout, as ensureRealDir keeps it); any other link, and a plain file
// squatting on a directory name, is removed as a NODE in its pinned parent and a real directory
// made in its place — what ensureRealDir did, without the window. Nothing is ever created,
// renamed or unlinked outside `root`.

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK;

function outsideError(what) {
  return Object.assign(new Error(`refusing to write ${what}: it is reached through a link that leaves the folder`), { code: "EOUTSIDE" });
}

function dirHandle(handle) {
  let closed = false;
  return {
    path: `/proc/self/fd/${handle.fd}`,
    async close() {
      if (closed) return;
      closed = true;
      await handle.close();
    },
  };
}

// Open (creating when absent) the directory `name` inside the pinned `parent` (a FileHandle).
async function openChildDirWithin(parent, name, rootReal, mode) {
  const at = `/proc/self/fd/${parent.fd}/${name}`;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await open(at, DIRECTORY_FLAGS | constants.O_NOFOLLOW);
    } catch (error) {
      if (error?.code === "ENOENT") {
        try { await mkdir(at, { mode }); } catch (made) { if (made?.code !== "EEXIST") throw made; }
        continue;
      }
      if (!["ELOOP", "EMLINK", "ENOTDIR"].includes(error?.code)) throw error;
    }
    // Something other than a directory sits at the name: a link, a file, a FIFO… lstat in the
    // pinned parent says which, without following anything.
    let info;
    try { info = await lstat(at); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    if (info.isDirectory()) continue; // swapped back between the open and the lstat
    if (info.isSymbolicLink()) {
      const followed = await open(at, DIRECTORY_FLAGS).catch(() => null);
      if (followed) {
        const real = await openedAt(followed).catch(() => null);
        if (real && pathWithin(rootReal, real)) return followed; // a link that stays inside root
        await followed.close();
      }
      console.warn(`[safe-fs] replacing the link at ${name} in a managed folder beneath ${rootReal}: it dangles or leaves the folder`);
    }
    // unlink removes the NODE in the pinned parent (never what a link points at), and the kernel
    // refuses a directory that appears in between.
    try { await unlink(at); } catch (error) { if (!["ENOENT", "EISDIR", "EPERM"].includes(error?.code)) throw error; }
  }
  throw Object.assign(new Error(`could not create the folder ${name} beneath ${rootReal}: it kept changing`), { code: "EAGAIN" });
}

// mkdir -p for root/…relativeDir, contained. Resolves { path, close() } like openDirWithin — `path`
// (/proc/self/fd/<n>) names the final directory whatever later happens to the names on the way.
// `root` must be daemon-derived; it is created when missing (as ensureRealDir does). The caller
// must close() the handle.
export async function mkdirWithin(root, relativeDir = "", { mode = 0o755 } = {}) {
  const names = relativeSegments(relativeDir);
  let handle;
  try {
    if (!FD_ROOT.test(String(root))) await mkdir(root, { recursive: true });
    const rootReal = await whereIs(root);
    if (!rootReal) throw outsideError(relativeDir || "the folder");
    handle = await open(root, DIRECTORY_FLAGS);
    // The root itself is the daemon's; a root swapped between realpath and open is refused.
    const opened = await openedAt(handle);
    if (!opened || !pathWithin(rootReal, opened)) throw outsideError(FD_ROOT.test(root) ? relativeDir : root);
    for (const name of names) {
      const next = await openChildDirWithin(handle, name, rootReal, mode);
      await handle.close();
      handle = next;
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    throw hideDescriptor(error, root, relativeDir);
  }
  return dirHandle(handle);
}

// The directory that will hold root/…relativeFile (created when `create`), and the file's name.
async function parentWithin(root, relativeFile, create, mode) {
  const names = relativeSegments(relativeFile);
  if (!names.length) throw Object.assign(new Error("a file name is required"), { code: "EOUTSIDE" });
  const parent = names.slice(0, -1).join("/");
  const dir = create ? await mkdirWithin(root, parent, { mode }) : await openDirWithin(root, parent);
  if (!dir) throw hideDescriptor(outsideError(path.join(root, relativeFile)), root, relativeFile);
  return { dir, name: names[names.length - 1], logical: path.join(root, ...names) };
}

// writeNoFollow for root/…relativeFile with every directory on the way contained (created as real
// directories unless `create: false`, which refuses a missing or escaping folder with EOUTSIDE).
// Exclusive temp + rename inside the pinned directory: a link at the final name is replaced as a
// node. Resolves the file's path spelled under `root` (what an engine is told).
export async function writeNoFollowWithin(root, relativeFile, content, { mode = 0o644, dirMode = 0o755, create = true } = {}) {
  const { dir, name, logical } = await parentWithin(root, relativeFile, create, dirMode);
  try {
    await writeNoFollow(`${dir.path}/${name}`, content, { mode });
  } catch (error) {
    throw hideDescriptor(error, root, relativeFile);
  } finally {
    await dir.close();
  }
  return logical;
}

// writeStreamNoFollow for root/…relativeFile, contained the same way. Resolves { bytes, path }.
export async function writeStreamNoFollowWithin(root, relativeFile, source, { dirMode = 0o755, create = true, ...options } = {}) {
  const { dir, name, logical } = await parentWithin(root, relativeFile, create, dirMode);
  try {
    const { bytes } = await writeStreamNoFollow(`${dir.path}/${name}`, source, options);
    return { bytes, path: logical };
  } catch (error) {
    throw hideDescriptor(error, root, relativeFile);
  } finally {
    await dir.close();
  }
}

// createExclusive for root/…relativeFile, contained the same way: EEXIST when any node — a link
// included — already sits at the name.
export async function createExclusiveWithin(root, relativeFile, content, { mode = 0o644, dirMode = 0o755, create = true } = {}) {
  const { dir, name, logical } = await parentWithin(root, relativeFile, create, dirMode);
  try {
    await createExclusive(`${dir.path}/${name}`, content, { mode });
  } catch (error) {
    throw hideDescriptor(error, root, relativeFile);
  } finally {
    await dir.close();
  }
  return logical;
}

// Open root/…relativeFile for reading: the parent contained (openDirWithin), no link followed at
// the name, and only a regular file. Resolves the FileHandle (the caller closes it) or null when
// it is absent, a link, not a regular file, or reached through a folder that leaves root. Hand the
// descriptor to a child process (stdio) to have a tool read exactly this file.
export async function openFileWithin(root, relativeFile) {
  const names = relativeSegments(relativeFile);
  if (!names.length) return null;
  const dir = await openDirWithin(root, names.slice(0, -1).join("/"));
  if (!dir) return null;
  let handle = null;
  try {
    handle = await open(`${dir.path}/${names[names.length - 1]}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) {
      await handle.close();
      return null;
    }
    return handle;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (ABSENT_CODES.has(error?.code)) return null;
    throw hideDescriptor(error, root, relativeFile);
  } finally {
    await dir.close();
  }
}

// Remove an entry under a pinned directory without following any link: a file or link is
// unlinked as a node, a directory is emptied through descriptors opened with O_NOFOLLOW and then
// removed. A directory swapped for a link half way is unlinked as the link.
async function removeEntryAt(dirPath, name, depth) {
  const at = `${dirPath}/${name}`;
  let info;
  try { info = await lstat(at); } catch (error) { if (error?.code === "ENOENT") return; throw error; }
  if (!info.isDirectory()) {
    try { await unlink(at); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    return;
  }
  if (depth > 64) throw Object.assign(new Error(`refusing to remove ${name}: it is nested too deeply`), { code: "ELOOP" });
  let child;
  try {
    child = await open(at, DIRECTORY_FLAGS | constants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    if (["ELOOP", "EMLINK", "ENOTDIR"].includes(error?.code)) return removeEntryAt(dirPath, name, depth + 1);
    throw error;
  }
  try {
    const childPath = `/proc/self/fd/${child.fd}`;
    for (const entry of await readdir(childPath)) await removeEntryAt(childPath, entry, depth + 1);
  } finally {
    await child.close();
  }
  // rmdir never follows a link at the name: one swapped in after the walk fails ENOTDIR and stays.
  try { await rmdir(at); } catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error?.code)) throw error; }
}

// rm -rf of root/…relativeEntry, contained: only what is really beneath root is removed, and a
// folder on the way that leaves root removes nothing. Resolves false when nothing was there.
export async function removeWithin(root, relativeEntry) {
  const names = relativeSegments(relativeEntry);
  if (!names.length) throw Object.assign(new Error("refusing to remove the root itself"), { code: "EOUTSIDE" });
  const dir = await openDirWithin(root, names.slice(0, -1).join("/"));
  if (!dir) return false;
  try {
    const at = `${dir.path}/${names[names.length - 1]}`;
    try { await lstat(at); } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
    await removeEntryAt(dir.path, names[names.length - 1], 0);
    return true;
  } catch (error) {
    throw hideDescriptor(error, root, relativeEntry);
  } finally {
    await dir.close();
  }
}

// Read a regular file without following a symlink at its final component (the caller has already
// resolved and vetted any link). Throws on a non-regular file.
export async function readFileNoFollow(file) {
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fh.stat();
    if (!info.isFile()) {
      const error = new Error("Refusing to read a path that is not a regular file.");
      error.code = "ENOTREG";
      throw error;
    }
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

// Copy a host source tree (a skill folder in the operator's skill store, say) into a managed
// workspace path base/…segments. The source root itself may be a symlink — it is resolved first —
// but a symlink INSIDE it is followed only while its real target stays inside that resolved root:
// a link that leaves it (to ~/.ssh, the gateway's config, another skill) or dangles is SKIPPED and
// reported through onSkip(relPath), so a planted link can never copy an arbitrary host file into a
// folder a container can read. A link back to a directory already on the current path (a loop) is
// not walked again, and `maxFiles` bounds what a link fan-out could multiply. Destination
// directories are made and pinned with mkdirWithin, contained in `root` (default `base`; pass the
// trusted folder `base` sits in when a component of `base` is itself agent-writable), and files
// are written with writeNoFollow inside the pinned directory, so a link planted or swapped in on
// the destination side is never written through either. Mode bits are kept.
export async function copyTreeContained(src, base, segments, { onSkip = () => {}, maxFiles = 10_000, root = base } = {}) {
  const realRoot = await realpath(src);
  const baseRelative = path.relative(path.resolve(root), path.resolve(base));
  if (baseRelative === ".." || baseRelative.startsWith(`..${path.sep}`) || path.isAbsolute(baseRelative)) {
    throw Object.assign(new Error(`${base} is not beneath ${root}`), { code: "EOUTSIDE" });
  }
  let files = 0;
  const walk = async (realDir, relSegments, ancestors) => {
    const destDir = await mkdirWithin(root, path.join(baseRelative, ...segments, ...relSegments));
    try {
      await copyEntries(realDir, relSegments, ancestors, destDir.path);
    } finally {
      await destDir.close();
    }
  };
  const copyEntries = async (realDir, relSegments, ancestors, destDir) => {
    const entries = await readdir(realDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = [...relSegments, entry.name].join("/");
      let abs = path.join(realDir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await containedLinkTarget(realRoot, abs);
        if (!target) {
          onSkip(relPath);
          continue;
        }
        abs = target;
      }
      let info;
      try {
        info = await stat(abs);
      } catch {
        continue; // vanished between readdir and stat
      }
      if (info.isDirectory()) {
        if (ancestors.has(abs)) continue;
        await walk(abs, [...relSegments, entry.name], new Set([...ancestors, abs]));
      } else if (info.isFile()) {
        if (++files > maxFiles) throw new Error(`${src} has more than ${maxFiles} files`);
        await writeNoFollow(`${destDir}/${entry.name}`, await readFileNoFollow(abs), { mode: info.mode & 0o777 });
      }
      // Sockets, FIFOs and devices are never copied.
    }
  };
  await walk(realRoot, [], new Set([realRoot]));
  return { files };
}
