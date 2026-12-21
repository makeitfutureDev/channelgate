// The part of a conversation's memory index (`MEMORY.md`) the post-reply memory reviewer is shown.
//
// Channel memory is deliberately UNCAPPED storage, but the reviewer's prompt reaches the engine as
// ONE command-line argument, and Linux refuses a single argument over 128 KiB (E2BIG: "couldn't
// start"). So a large index is shown in part, within a byte budget, and the stored file is never
// touched. What is kept, in this order of priority, each always as WHOLE lines (the reviewer may
// `replace` a fact, which needs its exact text):
//   1. the section headings, so the reviewer sees the index's shape;
//   2. the lines that share the most distinct words with the conversation (a plain lexical
//      measure: words of five letters or more, case-insensitive), so a fact the conversation
//      touched is there to refine instead of being added again;
//   3. the newest lines (the end of the file) until the budget is used.
// The kept lines are printed in their original order, every omitted stretch is marked, and the
// first line says plainly how much of the index is shown. Pure: no I/O, no dependency, about
// linear in the size of the index and the transcript.
import { Buffer } from "node:buffer";

export interface MemoryIndexExcerpt {
  /** The text to show: the index itself when it fits, else the marked excerpt. */
  text: string;
  /** True when the index was reduced to fit the budget. */
  reduced: boolean;
  totalLines: number;
  shownLines: number;
  totalBytes: number;
  shownBytes: number;
}

export interface MemoryIndexExcerptOptions {
  /** The most UTF-8 bytes the returned text may take. */
  budgetBytes: number;
  /** The conversation the review is about; its words decide which lines are related. */
  related?: string;
}

/** Bytes set aside per run of kept lines for the omission marker that may follow it (a marker is under 64). */
const MARKER_RESERVE = 64;
/** Bytes set aside for the opening line that says how much is shown (it is under 320). */
const HEADER_RESERVE = 320;
/** The share of the line budget the headings and the related lines may take; the newest lines get the rest. */
const HEADING_SHARE = 0.1;
const RELATED_SHARE = 0.5;

// Common words of five letters or more that say nothing about what a line is about.
const STOP_WORDS = new Set([
  "about", "above", "after", "again", "against", "always", "among", "another", "because", "before",
  "being", "below", "between", "both", "cannot", "could", "doesn", "doing", "during", "every",
  "first", "having", "however", "might", "never", "other", "otherwise", "people", "should",
  "since", "still", "their", "theirs", "there", "these", "thing", "things", "those", "through",
  "under", "until", "using", "where", "which", "while", "within", "without", "would", "yours",
]);

const WORD_RE = /[\p{L}\p{N}_]{5,}/gu;
const HEADING_RE = /^#{1,6}\s/;

function bytesOf(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function wordsOf(text: string): Set<string> {
  const words = new Set<string>();
  for (const match of text.toLowerCase().matchAll(WORD_RE)) {
    if (!STOP_WORDS.has(match[0])) words.add(match[0]);
  }
  return words;
}

function plural(n: number, word: string): string {
  return `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
}

export function omittedMarker(lines: number): string {
  return `[… ${plural(lines, "line")} of the index not shown …]`;
}

export function memoryIndexExcerpt(index: string, { budgetBytes, related = "" }: MemoryIndexExcerptOptions): MemoryIndexExcerpt {
  const source = String(index ?? "");
  const budget = Math.max(0, Math.floor(Number(budgetBytes) || 0));
  const totalBytes = bytesOf(source);
  const lines = source.split("\n");
  const totalLines = lines.length;
  if (totalBytes <= budget) {
    return { text: source, reduced: false, totalLines, shownLines: totalLines, totalBytes, shownBytes: totalBytes };
  }

  if (budget < HEADER_RESERVE + 2 * MARKER_RESERVE) {
    const none = "[The memory index is not shown.]";
    return { text: bytesOf(none) <= budget ? none : "", reduced: true, totalLines, shownLines: 0, totalBytes, shownBytes: 0 };
  }

  const lineBytes = lines.map((line) => bytesOf(line) + 1);
  const keep = new Uint8Array(totalLines);
  // The opening line and the marker of a leading gap are paid up front; every new run of kept
  // lines pays for the one marker that may follow it. Omitted stretches are never more than the
  // runs plus one, so the result cannot pass the budget.
  let left = Math.max(0, budget - HEADER_RESERVE - MARKER_RESERVE);
  // Takes a line when it fits in what is left of the whole budget AND of its phase's share; a
  // line too long for either is skipped, never cut.
  const take = (i: number, phaseLeft: number): number => {
    if (keep[i] || !lines[i].trim()) return 0;
    const joinsRun = (i > 0 && keep[i - 1]) || (i + 1 < totalLines && keep[i + 1]);
    const cost = lineBytes[i] + (joinsRun ? 0 : MARKER_RESERVE);
    if (cost > left || cost > phaseLeft) return 0;
    keep[i] = 1;
    left -= cost;
    return cost;
  };

  // 1. Section headings.
  let phase = Math.floor(left * HEADING_SHARE);
  for (let i = 0; i < totalLines; i += 1) if (HEADING_RE.test(lines[i])) phase -= take(i, phase);

  // 2. The lines most related to the conversation: most shared distinct words first, the newer
  //    line first among equals.
  const conversation = wordsOf(String(related ?? ""));
  if (conversation.size) {
    const scored: Array<{ i: number; score: number }> = [];
    for (let i = 0; i < totalLines; i += 1) {
      if (keep[i] || !lines[i].trim()) continue;
      let score = 0;
      for (const word of wordsOf(lines[i])) if (conversation.has(word)) score += 1;
      if (score) scored.push({ i, score });
    }
    scored.sort((a, b) => b.score - a.score || b.i - a.i);
    phase = Math.floor(left * RELATED_SHARE);
    for (const { i } of scored) {
      if (phase < MARKER_RESERVE) break;
      phase -= take(i, phase);
    }
  }

  // 3. The newest lines, from the end of the file back, until the budget is used.
  for (let i = totalLines - 1; i >= 0 && left > 1; i -= 1) take(i, left);

  // The kept lines in their original order; a run of omitted lines becomes one marker, except a
  // run of blank lines only, which stays one blank line.
  const out: string[] = [];
  let shownLines = 0;
  let gap = 0;
  let gapHasText = false;
  const flush = () => {
    if (gap) out.push(gapHasText ? omittedMarker(gap) : "");
    gap = 0;
    gapHasText = false;
  };
  for (let i = 0; i < totalLines; i += 1) {
    if (keep[i]) {
      flush();
      out.push(lines[i]);
      shownLines += 1;
    } else {
      gap += 1;
      if (lines[i].trim()) gapHasText = true;
    }
  }
  if (gap && !gapHasText) gap = 0; // trailing blank lines say nothing
  flush();
  const body = out.join("\n");
  const shownBytes = bytesOf(body);
  const header = `[Part of the memory index: ${plural(shownLines, "line")} of ${plural(totalLines, "line")} `
    + `(${Math.round(shownBytes / 1024).toLocaleString("en-US")} KB of ${Math.round(totalBytes / 1024).toLocaleString("en-US")} KB) — `
    + "the section headings, the lines most related to this conversation and the newest lines, in their original order. "
    + "Marked stretches are not shown.]";
  return { text: `${header}\n${body}`, reduced: true, totalLines, shownLines, totalBytes, shownBytes };
}
