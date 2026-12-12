// What a RESUMED session is told when the conversation's instruction file changed since it started.
//
// Claude Code hands a session its instruction file once, as the appended system prompt of the turn
// that starts it, and replays that same prompt on every resume (`claude -r`, a fork, a warm
// process alike): the file it is handed later is ignored. So a switch, a hard rule, the admin's
// global instructions or a channel rule changed mid-thread never reached that thread — it kept
// answering under the text it started with (live QA, 2026-12-12). An engine that behaves this way
// declares `resumeKeepsInstructions` (engines/contract.js); for those this module keeps, per
// session, a digest of the file the session last saw, and an attempt that resumes one whose file
// has changed since leads with the current text (or, above INSTRUCTIONS_INLINE_MAX_BYTES, with an
// order to read the file now). The digest moves only when an attempt carrying it completed, so a
// failed or stopped attempt carries it again.
//
// Stored in the `_meta` key/value table (no migration), one row per session id that ever ran.
import path from "node:path";
import { constants } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { metaGet, metaSet } from "../db/index.js";
import { resumeKeepsInstructions } from "../engines/registry.js";

/** Above this many bytes the file is not repeated in the prompt; the agent is told to read it. */
export const INSTRUCTIONS_INLINE_MAX_BYTES = 32 * 1024;
// A file larger than this is digested by size and modification time instead of its bytes.
const DIGEST_MAX_BYTES = 8 * 1024 * 1024;
const META_PREFIX = "session-instructions:";

export interface InstructionsSnapshot {
  /** The file the harness is handed: the turn's work folder plus the adapter's instruction file. */
  file: string;
  /** "" when the file could not be read (absent, not a regular file, unreadable). */
  digest: string;
  bytes: number;
  /** The text, when it is at most INSTRUCTIONS_INLINE_MAX_BYTES and readable; otherwise null. */
  text: string | null;
}

// The path the CLI would read. The folder is agent-writable, so a link is followed only in the
// shape the gateway itself creates (a bare sibling name, the AGENTS.md ↔ CLAUDE.md mirror), and
// the file is opened without following any further link and refused unless it is a regular file.
async function regularTarget(file: string): Promise<string> {
  const info = await lstat(file);
  if (!info.isSymbolicLink()) return file;
  const link = await readlink(file);
  if (!link || link.includes("/") || link === "." || link === "..") throw Object.assign(new Error("not a sibling link"), { code: "ELINK" });
  return path.join(path.dirname(file), link);
}

export async function readInstructionsSnapshot(file: string): Promise<InstructionsSnapshot> {
  const none: InstructionsSnapshot = { file, digest: "", bytes: 0, text: null };
  if (!file) return none;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(await regularTarget(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return none;
    if (info.size > DIGEST_MAX_BYTES) {
      return { file, digest: `size:${info.size}:${Math.trunc(info.mtimeMs)}`, bytes: info.size, text: null };
    }
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(64 * 1024);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      bytes += bytesRead;
      if (bytes <= INSTRUCTIONS_INLINE_MAX_BYTES) chunks.push(Buffer.from(chunk));
      if (bytes > DIGEST_MAX_BYTES) return { file, digest: `size:${bytes}:${Math.trunc(info.mtimeMs)}`, bytes, text: null };
    }
    const text = bytes <= INSTRUCTIONS_INLINE_MAX_BYTES ? Buffer.concat(chunks).toString("utf8") : null;
    return { file, digest: `sha256:${hash.digest("hex").slice(0, 32)}`, bytes, text };
  } catch {
    return none;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const metaKey = (slug: string, sessionId: string): string => `${META_PREFIX}${slug}:${sessionId}`;

/** The digest of the instruction file `sessionId` last saw, or "" when none was recorded. */
export function recordedInstructionsDigest(slug: string, sessionId: string): string {
  if (!slug || !sessionId) return "";
  return String(metaGet(metaKey(slug, sessionId)) || "");
}

export function recordInstructionsDigest(slug: string, sessionId: string, digest: string): void {
  if (!slug || !sessionId || !digest) return;
  if (recordedInstructionsDigest(slug, sessionId) === digest) return;
  metaSet(metaKey(slug, sessionId), digest);
}

export function instructionsRefreshPreamble(snapshot: InstructionsSnapshot): string {
  const head = "[Gateway instructions changed for THIS conversation]\n"
    + "The gateway's instructions for this conversation (the switches, the hard rules, the admin's instructions and this conversation's own rules) "
    + `changed since this session started. The copy you were given when the session started no longer applies; the current file is \`${snapshot.file}\`.\n`;
  if (snapshot.text !== null) {
    return head
      + "The text below replaces that earlier copy. Where the two differ, follow this one.\n"
      + "----- BEGIN CURRENT GATEWAY INSTRUCTIONS -----\n"
      + snapshot.text.replace(/\s+$/, "") + "\n"
      + "----- END CURRENT GATEWAY INSTRUCTIONS -----\n"
      + "[End gateway instructions]\n\n";
  }
  return head
    + `It is too long to repeat here (${snapshot.bytes.toLocaleString("en-US")} bytes). Before doing anything else, read that file now with your file-reading tool, `
    + "and follow it where it differs from the copy you were given earlier.\n"
    + "[End gateway instructions]\n\n";
}

export interface InstructionsRefreshInput {
  slug: string;
  engine: string;
  /** The file this attempt's harness is handed (attempt-context.ts `instructionFile`). */
  file: string;
  session: { id: string; fresh: boolean };
  /** The session a fresh session forks natively: it inherits that session's first prompt. */
  forkSourceSessionId: string;
  /** `/compact`: the request is the whole prompt, and nothing is told or recorded. */
  compact: boolean;
}

export interface InstructionsRefresh {
  /** The preamble this attempt leads with, "" for none. */
  preamble: string;
  /** The digest to record for the answering session once the attempt completed, "" for none. */
  digest: string;
}

/**
 * What one attempt is told about its instruction file, and what it records when it completes. A
 * fresh session reads the current file when it starts and is told nothing. A resumed one — or a
 * fresh one that forks another, whose first prompt it inherits — is told when the file differs
 * from what that session last saw; a session with nothing recorded (it predates this record, or
 * was adopted from elsewhere) is told once, since what it was started with is unknown.
 */
export async function planInstructionsRefresh(input: InstructionsRefreshInput): Promise<InstructionsRefresh> {
  if (input.compact || !resumeKeepsInstructions(input.engine)) return { preamble: "", digest: "" };
  const snapshot = await readInstructionsSnapshot(input.file);
  if (!snapshot.digest) return { preamble: "", digest: "" };
  const continues = input.session.fresh ? input.forkSourceSessionId : input.session.id;
  if (!continues) return { preamble: "", digest: snapshot.digest };
  const seen = recordedInstructionsDigest(input.slug, continues);
  return { preamble: seen === snapshot.digest ? "" : instructionsRefreshPreamble(snapshot), digest: snapshot.digest };
}
