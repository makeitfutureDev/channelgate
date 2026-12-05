// Reads one folder of a commit from Git's object store and proves every byte it returns. Served
// dashboard files come from here, never from the working tree: in a channel whose work folder is
// this checkout, that tree (and its .git folder) is writable by the channel's containers.
//
// Each object id is recomputed from the bytes Git hands back (`<type> <length>\0<bytes>` under the
// repository's own hash), from the commit down through every tree to each file, so a rewritten
// loose object, a pack whose index points at another entry, an alternate store or a replace ref
// fails instead of being served. Only regular, non-executable files (`100644`) are accepted.
//
// Node built-ins and the git CLI only.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export const ANCHOR_MAX_BYTES = 4 * 1024 * 1024;
// Git runs synchronously on the daemon's event loop, in a .git folder a channel may write: an
// object replaced by a FIFO would block it in open() forever, so every call has a deadline.
export const GIT_TIMEOUT_MS = 10_000;

export interface AnchoredTreeOptions {
  // Descend into sub-folders; `nameRe` is then tested against the path below `prefix`.
  recursive?: boolean;
  // Which entries make up the surface. A matching entry that is not a 100644 blob fails it.
  nameRe: RegExp;
  // Total file bytes allowed for the surface.
  maxBytes?: number;
  // How long one git call may take.
  timeoutMs?: number;
}

type ObjectFormat = "sha1" | "sha256";
interface GitObject { type: string; bytes: Buffer }

const formats = new Map<string, ObjectFormat>();

// Git reads its location and object store from these; the daemon's own environment must not
// choose another repository or object directory for it.
function gitEnv() {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
  env.GIT_NO_REPLACE_OBJECTS = "1";
  return env;
}

function git(repo: string, args: string[], input?: string, maxBuffer = 1024 * 1024, timeout = GIT_TIMEOUT_MS): Buffer {
  try {
    return execFileSync("git", ["--no-replace-objects", ...args], {
      cwd: repo, input, env: gitEnv(), maxBuffer, timeout, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new Error(`git ${args[0]} timed out after ${timeout} ms`);
    throw error;
  }
}

function objectFormat(repo: string): ObjectFormat {
  let format = formats.get(repo);
  if (!format) {
    const value = git(repo, ["rev-parse", "--show-object-format"]).toString("utf8").trim();
    if (value !== "sha1" && value !== "sha256") throw new Error(`unsupported object format ${value}`);
    format = value;
    formats.set(repo, format);
  }
  return format;
}

const idLength = (format: ObjectFormat) => (format === "sha1" ? 40 : 64);

function objectId(format: ObjectFormat, type: string, bytes: Buffer) {
  return createHash(format).update(`${type} ${bytes.length}\0`).update(bytes).digest("hex");
}

// One `cat-file --batch` round for a set of ids. Each answer is checked against its own id and the
// type the caller expects before anything reads it.
function readObjects(repo: string, format: ObjectFormat, wanted: { id: string; type: string }[], maxBuffer: number, timeout: number) {
  const out = git(repo, ["cat-file", "--batch"], wanted.map(entry => entry.id).join("\n") + "\n", maxBuffer, timeout);
  const objects = new Map<string, GitObject>();
  let at = 0;
  for (const { id, type } of wanted) {
    const end = out.indexOf(0x0a, at);
    if (end < 0) throw new Error("truncated object stream");
    const header = out.subarray(at, end).toString("utf8").split(" ");
    if (header.length !== 3 || header[0] !== id) throw new Error(`object ${id} is missing`);
    const size = Number(header[2]);
    if (!Number.isSafeInteger(size) || size < 0 || end + 1 + size + 1 > out.length) throw new Error(`object ${id} is truncated`);
    const bytes = out.subarray(end + 1, end + 1 + size);
    if (header[1] !== type || objectId(format, type, bytes) !== id) throw new Error(`object ${id} does not match its id`);
    objects.set(id, { type, bytes });
    at = end + 1 + size + 1;
  }
  return objects;
}

interface TreeEntry { mode: string; name: string; id: string }

function parseTree(bytes: Buffer, format: ObjectFormat): TreeEntry[] {
  const raw = idLength(format) / 2;
  const entries: TreeEntry[] = [];
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    const nul = bytes.indexOf(0, space + 1);
    if (space < 0 || nul < 0 || nul + 1 + raw > bytes.length) throw new Error("malformed tree");
    entries.push({ mode: bytes.subarray(at, space).toString("latin1"), name: bytes.subarray(space + 1, nul).toString("utf8"),
      id: bytes.subarray(nul + 1, nul + 1 + raw).toString("hex") });
    at = nul + 1 + raw;
  }
  return entries;
}

const TREE_MODE = "40000";

// The files of `prefix` at `commit` whose names match, keyed by their path below `prefix`.
// Throws, naming the reason, when any object fails verification, a matching entry is not a
// regular 100644 file, the folder is missing, or the surface exceeds its byte cap.
export function readAnchoredTree(repo: string, commit: string, prefix: string, options: AnchoredTreeOptions): Map<string, Buffer> {
  const format = objectFormat(repo);
  const maxBytes = options.maxBytes ?? ANCHOR_MAX_BYTES;
  const timeout = options.timeoutMs ?? GIT_TIMEOUT_MS;
  if (!new RegExp(`^[0-9a-f]{${idLength(format)}}$`).test(commit)) throw new Error("the anchor is not a full commit id");
  const small = 1024 * 1024;
  const head = readObjects(repo, format, [{ id: commit, type: "commit" }], small, timeout).get(commit)!;
  const tree = /^tree ([0-9a-f]+)\n/.exec(head.bytes.toString("utf8"));
  if (!tree || tree[1].length !== idLength(format)) throw new Error("malformed commit");
  let current = tree[1];
  for (const segment of prefix.split("/").filter(Boolean)) {
    const entries = parseTree(readObjects(repo, format, [{ id: current, type: "tree" }], small, timeout).get(current)!.bytes, format);
    const next = entries.find(entry => entry.name === segment);
    if (!next || next.mode !== TREE_MODE) throw new Error(`${prefix} is not a folder at this commit`);
    current = next.id;
  }

  const files = new Map<string, Buffer>();
  let total = 0;
  const walk = (treeId: string, below: string) => {
    const entries = parseTree(readObjects(repo, format, [{ id: treeId, type: "tree" }], small, timeout).get(treeId)!.bytes, format);
    const blobs: { id: string; path: string }[] = [];
    for (const entry of entries) {
      const relative = below + entry.name;
      if (options.recursive && entry.mode === TREE_MODE) { walk(entry.id, relative + "/"); continue; }
      if (!options.nameRe.test(relative)) continue;
      if (entry.mode !== "100644") throw new Error(`${prefix}/${relative} is not a regular file (mode ${entry.mode})`);
      blobs.push({ id: entry.id, path: relative });
    }
    if (!blobs.length) return;
    // The cap bounds what Git may hand back for this round; the sum below bounds the surface.
    const objects = readObjects(repo, format, blobs.map(blob => ({ id: blob.id, type: "blob" })), maxBytes - total + blobs.length * 160 + 1, timeout);
    for (const blob of blobs) {
      const bytes = objects.get(blob.id)!.bytes;
      total += bytes.length;
      if (total > maxBytes) throw new Error(`${prefix} exceeds ${maxBytes} bytes`);
      files.set(blob.path, Buffer.from(bytes));
    }
  };
  try {
    walk(current, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOBUFS") throw new Error(`${prefix} exceeds ${maxBytes} bytes`);
    throw error;
  }
  return files;
}
