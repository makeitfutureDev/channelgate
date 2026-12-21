// The documents of a conversation's work folder, read for recall. Channel memory holds only what
// somebody saved; the fact a person means by "as usual" is as often in a journal, a notes file or
// a table the conversation keeps in its folder. search_channel_memory reads those alongside
// memory, so the first lookup finds them and no agent has to decide to go looking.
//
// The work folder is agent-writable and this runs in the daemon: every directory is opened
// contained (safe-fs.js openDirWithin) and listed and read through that descriptor, links are
// never followed, and a run's own container already mounts everything read here, so a hit shows
// the caller nothing it could not open itself. The scan is bounded on every axis; reaching a
// bound is reported, never hidden.
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { isProtectedName } from "./channel-files.ts";
import { openDirWithin } from "./safe-fs.js";
import { MEM_DIR, MEM_FILE } from "./channel-memory.js";
import { blockChunks, fold } from "./recall-text.ts";
import type { Chunk, QueryTerm } from "./recall-text.ts";

export interface FileScanBounds {
  maxDepth: number;
  maxDirectories: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export const FILE_SCAN_BOUNDS: FileScanBounds = Object.freeze({
  maxDepth: 6,
  maxDirectories: 400,
  maxFiles: 400,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
});

// Prose and tables a person keeps: notes, journals, specs, exports. Source code and data formats
// are the engine's own search tools' business, not recall's.
const DOCUMENT = /\.(?:md|markdown|mdx|txt|text|rst|org|adoc|csv|tsv)$/i;

// Trees that hold dependencies or build output, never a conversation's own notes.
const SKIPPED_DIRECTORIES = new Set([
  "node_modules", "vendor", "bower_components", "dist", "build", "out", "target", "coverage",
  "__pycache__", "venv", "site-packages",
]);

// At the work folder's root: memory is searched on its own, and the instruction files are
// already in every run's context.
const ROOT_SKIPPED = new Set([MEM_DIR, MEM_FILE, "CLAUDE.md", "AGENTS.md", "AGENTS.override.md", "AGENTS.local.md"]);

function skipped(name: string, atRoot: boolean): boolean {
  if (name.startsWith(".")) return true; // .git, .claude, .worktrees, .env and every other hidden tree
  if (atRoot && ROOT_SKIPPED.has(name)) return true;
  return isProtectedName(name);
}

const TOO_LARGE = Symbol("too large");

// Read one document through a single descriptor: no link followed at its name, a regular file
// only, and never more than `maxBytes` — the size is read from the OPENED file and exactly that
// many bytes are read from it, so a file swapped for a larger one, or still growing, cannot make
// the daemon read more than the bound.
async function readBounded(file: string, maxBytes: number): Promise<string | typeof TOO_LARGE | null> {
  let handle = null;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (info.size > maxBytes) return TOO_LARGE;
    const buffer = Buffer.alloc(info.size);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export interface FileScan {
  chunks: Chunk[];
  /** Documents read. */
  files: number;
  /** A bound was reached: the folder holds more than was read. */
  truncated: boolean;
}

/**
 * The passages of the work folder's documents that hold at least one query word. Breadth first,
 * names in order, so the documents nearest the folder's root are read before a bound is reached.
 */
export async function channelDocumentChunks(cwd: string, terms: QueryTerm[], bounds: FileScanBounds = FILE_SCAN_BOUNDS): Promise<FileScan> {
  const scan: FileScan = { chunks: [], files: 0, truncated: false };
  if (!terms.length) return scan;
  const queue: string[] = [""];
  let directories = 0;
  let bytes = 0;
  while (queue.length) {
    const relative = queue.shift() as string;
    const depth = relative ? relative.split("/").length : 0;
    const dir = await openDirWithin(cwd, relative).catch(() => null);
    if (!dir) continue;
    try {
      const entries = (await readdir(dir.path, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (skipped(entry.name, !relative)) continue;
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
          if (depth >= bounds.maxDepth || directories >= bounds.maxDirectories) scan.truncated = true;
          else {
            directories += 1;
            queue.push(child);
          }
          continue;
        }
        // A link is neither a file nor a directory to a Dirent: it is passed over, never followed.
        if (!entry.isFile() || !DOCUMENT.test(entry.name)) continue;
        if (scan.files >= bounds.maxFiles || bytes >= bounds.maxTotalBytes) {
          scan.truncated = true;
          continue;
        }
        const text = await readBounded(`${dir.path}/${entry.name}`, bounds.maxFileBytes);
        if (text === null) continue; // absent, a link, unreadable: one such document never fails the search
        if (text === TOO_LARGE) {
          scan.truncated = true;
          continue;
        }
        scan.files += 1;
        bytes += Buffer.byteLength(text);
        if (text.slice(0, 2048).includes("\u0000")) continue; // binary under a text name
        const folded = fold(text);
        if (!terms.some((term) => folded.includes(term.stem))) continue;
        const label = entry.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ");
        scan.chunks.push(...blockChunks("file", child, label, text));
      }
    } finally {
      await dir.close();
    }
  }
  return scan;
}
