// On-demand channel recall. Markdown in the channel folder is canonical and is the only thing
// searched: `MEMORY.md` and `memory/<topic>.md` are read on every search, cut into passages (one
// saved line, one block of a topic file) and ranked in process, so a hand edit or an admin-page
// write is found at once and a search writes nothing anywhere. The documents the conversation
// keeps in its work folder are scanned beside memory, because the fact a request leans on is as
// often in a journal as in a saved line. What matches and in what order is recall-text.ts.
//
// There was a derived SQLite FTS5 index here. It was rebuilt from the same files on every search,
// so it never saved a read; ranking a conversation's whole memory in process takes a few
// milliseconds, and one rule now serves memory, documents and every SQLite build alike.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { respelled } from "./descriptor-paths.ts";
import { openDirWithin, readNoFollow, readNoFollowWithin } from "./safe-fs.js";
import { MEM_DIR, MEM_FILE } from "./channel-memory.js";
import { channelDocumentChunks } from "./channel-file-search.ts";
import { blockChunks, indexChunks, queryTerms, rankHits, recallText, scoreChunks } from "./recall-text.ts";
import type { Chunk, RecallHit, RecallResult } from "./recall-text.ts";

export { recallText };
export type { RecallHit, RecallResult };

const MAX_RESULTS = 20;
const FILE_RESULTS = 5;
const PER_TOPIC = 3;
const PER_DOCUMENT = 2;
const VALID_TOPIC = /^[a-z0-9][a-z0-9-]*\.md$/i;

export interface MemoryDocument {
  source: string;
  title: string;
  body: string;
}

// The work folder is agent-writable: `memory` itself may be swapped for a link to another
// conversation's folder at any moment. The topic folder is opened once, contained on its
// descriptor (safe-fs.js openDirWithin), and listed and read only through that descriptor, so a
// link out of the work folder reads as "no topic files" — in the search and the sources it
// returns alike.
export async function memoryDocuments(cwd: string): Promise<MemoryDocument[]> {
  const docs: MemoryDocument[] = [];
  const index = await readNoFollowWithin(cwd, MEM_FILE);
  if (index?.trim()) docs.push({ source: MEM_FILE, title: "Channel memory index", body: index });
  let topics = null;
  try {
    topics = await openDirWithin(cwd, MEM_DIR);
  } catch {
    // An unreadable topic folder has no topic documents, as before.
  }
  if (!topics) return docs;
  try {
    let names: string[] = [];
    try {
      names = (await readdir(topics.path, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && VALID_TOPIC.test(entry.name))
        .map((entry) => entry.name)
        .sort();
    } catch {
      // A channel without topic files simply has no topic documents.
    }
    for (const name of names) {
      // A real read failure names the topic file, never the descriptor (descriptor-paths.ts).
      const body = await respelled(path.join(cwd, MEM_DIR, name), () => readNoFollow(`${topics.path}/${name}`), [[topics, path.join(cwd, MEM_DIR)]]);
      if (body?.trim()) docs.push({ source: `${MEM_DIR}/${name}`, title: name.slice(0, -3).replaceAll("-", " "), body });
    }
  } finally {
    await topics.close();
  }
  return docs;
}

function passages(docs: MemoryDocument[]): Chunk[] {
  return docs.flatMap((doc) => (doc.source === MEM_FILE ? indexChunks(doc.source, doc.body) : blockChunks("memory", doc.source, doc.title, doc.body)));
}

export interface RecallOptions {
  limit?: number;
  /** Also read the work folder's documents. Off for callers that want memory alone. */
  files?: boolean;
}

export async function searchChannelRecall(cwd: string, query: unknown, { limit = 8, files = true }: RecallOptions = {}): Promise<RecallResult> {
  const terms = queryTerms(query);
  const result: RecallResult = { terms: terms.map((term) => term.text), memory: [], files: [], filesScanned: 0, filesTruncated: false };
  if (!terms.length) return result;
  const cap = Math.max(1, Math.min(MAX_RESULTS, Number(limit) || 8));
  result.memory = rankHits(scoreChunks(passages(await memoryDocuments(cwd)), terms), terms, cap, PER_TOPIC);
  if (files) {
    const scan = await channelDocumentChunks(cwd, terms);
    result.files = rankHits(scoreChunks(scan.chunks, terms), terms, Math.min(FILE_RESULTS, cap), PER_DOCUMENT);
    result.filesScanned = scan.files;
    result.filesTruncated = scan.truncated;
  }
  return result;
}

/** Memory alone: the saved lines and topic passages that match, best first. */
export async function searchChannelMemory(cwd: string, query: unknown, limit = 8): Promise<RecallHit[]> {
  return (await searchChannelRecall(cwd, query, { limit, files: false })).memory;
}

export async function readChannelMemorySource(cwd: string, source: unknown): Promise<string | null> {
  // A hit is printed as "memory/<topic>.md (line 12)": the source is accepted as copied from it.
  const normalized = String(source || "").trim().replace(/\s*\(line \d+\)$/i, "").replace(/:\d+$/, "");
  if (normalized === MEM_FILE) return (await readNoFollowWithin(cwd, MEM_FILE)) ?? null;
  const match = normalized.match(/^memory\/([a-z0-9][a-z0-9-]*\.md)$/i);
  if (!match) throw new Error("source must be MEMORY.md or memory/<topic>.md");
  // Contained on the opened topic folder: a `memory` link out of the work folder is "not found".
  return (await readNoFollowWithin(cwd, `${MEM_DIR}/${match[1]}`)) ?? null;
}
