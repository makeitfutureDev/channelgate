// The text side of channel recall: how a query is read, how Markdown is cut into the passages a
// hit points at, which passages a query matches and in what order they are shown. Pure functions,
// no filesystem and no database: memory and the work folder's documents are searched by one rule.
//
// The rule, in the order a person would state it:
//   1. A query is words, never a sentence to match whole. Case and diacritics are folded, and the
//      function words of a question ("how do we …", "care este …") are left out while the query
//      has other words.
//   2. A word of four letters or more also matches longer words that begin with it ("shake" finds
//      "shakes"), and a word of five or more also matches on all but its last letter ("recipes"
//      finds "recipe", "rețeta" finds "rețete"): a light stem that needs no language table.
//   3. A passage holding every word ranks first. A passage holding only some follows, marked with
//      the words it lacks, so a miss on one word is shown as a near match and not as "nothing".
//   4. Among equals, the rarer a word is in this conversation's own passages, the more it counts.

export const MAX_TERMS = 16;
const PREFIX_FROM = 4; // shorter words match whole words only: "id" must not find "idea"
const STEM_FROM = 5;
const MERGE_BELOW = 600; // paragraphs under one heading are kept together up to this size
const BLOCK_MAX = 1200;
const LINE_MAX = 4000; // one unbroken line (a minified table row) is matched on its first part
const EXCERPT_MAX = 300;

const WORD = /[\p{L}\p{N}\p{M}]+/gu;

export function fold(text: unknown): string {
  return String(text ?? "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

export interface QueryTerm {
  /** The folded word as asked. */
  text: string;
  /** What a passage's word must begin with to count as a loose match (the word itself when short). */
  stem: string;
  /** Finds every word of a folded text that begins with the stem. */
  pattern: RegExp;
}

// Words that carry a question's grammar and none of its subject, for the languages most
// conversations here are held in (English, German, Romanian, French, Spanish, Italian), folded.
// They are left out only while the query has other words: a query made of nothing else is
// searched as asked. A function word of one language that is a plain noun in another (German
// "die", "war", "man"; French "son") is deliberately not listed.
const FUNCTION_WORDS = new Set((
  "a about after again all also am an and any are as at be been before but by can could did do does for from had has have " +
  "he her here him his how if in into is it its just me my no not of on or our she so some than that the their them then " +
  "there these they this those to up us was we were what when where which who why will with would you your " +
  "aber als am auch auf aus bei bin bis das dass dem den der des doch du durch ein eine einem einen einer er es fur hat " +
  "habe haben ich ihr im ist ja kann mein mich mir mit nach nicht noch nur oder sein sich sie sind um und uns von wann " +
  "warum was wer wie wir wird wo zu zum zur " +
  "ai al am ar as ati au ca cand care ce cel cei cele cu cum da dar de deci despre din doar e este eu fi fost iar " +
  "il imi in intr intre la le li lui mai mi ne noi nu o ori pe pentru prin sa sau se si sunt te tu un una unde unei unui va voi " +
  "au aux avec ce ces dans des du elle en est et il ils je la le les leur mais ne nous on ou pour que qui sa se ses " +
  "sur un une vous " +
  "como con del el ella ellos en es esta este la las lo los para pero por que se su sus una uno y " +
  "che chi con del della di gli i il lo ma nel non per piu sono su tra un una"
).split(" "));

function term(word: string): QueryTerm {
  const stem = word.length >= STEM_FROM && !/^\p{N}+$/u.test(word) ? word.slice(0, -1) : word;
  // Folded words hold letters and digits only, so nothing in them needs escaping.
  return { text: word, stem, pattern: new RegExp(`(?<![\\p{L}\\p{N}])${stem}[\\p{L}\\p{N}]*`, "gu") };
}

export function queryTerms(query: unknown): QueryTerm[] {
  const words = [...new Set(fold(query).match(/[\p{L}\p{N}]+/gu) || [])].filter((word) => word.length >= 2);
  const subject = words.filter((word) => !FUNCTION_WORDS.has(word));
  return (subject.length ? subject : words).slice(0, MAX_TERMS).map(term);
}

// ── Passages ───────────────────────────────────────────────────────────────────────────────────

export type RecallKind = "memory" | "file";

export interface Chunk {
  kind: RecallKind;
  /** `MEMORY.md`, `memory/<topic>.md` or a document's path inside the work folder. */
  source: string;
  /** 1-based line of the passage's first line in its source. */
  line: number;
  /** The context a passage stands under: its section, its topic, its file name. */
  title: string;
  body: string;
}

const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const clip = (line: string) => (line.length > LINE_MAX ? line.slice(0, LINE_MAX) : line);

/** The memory index: one passage per saved line, under the section it was saved in. */
export function indexChunks(source: string, text: string): Chunk[] {
  const chunks: Chunk[] = [];
  let section = "";
  let open: Chunk | null = null;
  String(text).split("\n").forEach((raw, at) => {
    const line = raw.replace(/\s+$/, "");
    const heading = HEADING.exec(line);
    if (heading) {
      section = heading[1];
      open = null;
      return;
    }
    if (!line.trim()) {
      open = null;
      return;
    }
    // An indented line continues the entry above it (a wrapped fact).
    if (open && /^\s/.test(line)) {
      open.body += `\n${clip(line)}`;
      return;
    }
    open = { kind: "memory", source, line: at + 1, title: section, body: clip(line) };
    chunks.push(open);
  });
  return chunks;
}

/** A topic file or a document: paragraphs under a heading, kept together while they stay small. */
export function blockChunks(kind: RecallKind, source: string, label: string, text: string): Chunk[] {
  const chunks: Chunk[] = [];
  let heading = "";
  let lines: string[] = [];
  let first = 0;
  let size = 0;
  const flush = () => {
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length) chunks.push({ kind, source, line: first, title: heading ? `${label} › ${heading}` : label, body: lines.join("\n") });
    lines = [];
    size = 0;
  };
  String(text).split("\n").forEach((raw, at) => {
    const line = clip(raw.replace(/\s+$/, ""));
    const found = HEADING.exec(line);
    if (found) {
      flush();
      heading = found[1];
      return;
    }
    if (!line.trim()) {
      if (size >= MERGE_BELOW) flush();
      else if (lines.length) lines.push("");
      return;
    }
    if (lines.length && size + line.length > BLOCK_MAX) flush();
    if (!lines.length) first = at + 1;
    lines.push(line);
    size += line.length + 1;
  });
  flush();
  return chunks;
}

// ── Matching ───────────────────────────────────────────────────────────────────────────────────

// How strongly one word of a passage answers one query word: 1 the word (or a longer word that
// begins with it), 0.6 only its stem, 0 not at all.
function strength(word: string, term: QueryTerm): number {
  if (word === term.text) return 1;
  if (term.text.length >= PREFIX_FROM && word.startsWith(term.text)) return 1;
  if (term.stem !== term.text && word.startsWith(term.stem)) return 0.6;
  return 0;
}

interface Analysis {
  /** Per query word: the best strength found anywhere in the passage or its title. */
  best: number[];
  /** Per query word: how often the body holds it. */
  count: number[];
  /** Per query word: whether the title holds it. */
  inTitle: boolean[];
}

function analyse(chunk: Chunk, terms: QueryTerm[]): Analysis | null {
  const body = fold(chunk.body);
  const title = fold(chunk.title);
  const best = terms.map(() => 0);
  const count = terms.map(() => 0);
  const inTitle = terms.map(() => false);
  terms.forEach((asked, at) => {
    // A substring test first: most passages hold none of the words.
    if (body.includes(asked.stem)) {
      for (const word of body.match(asked.pattern) || []) {
        const found = strength(word, asked);
        if (!found) continue;
        count[at] += 1;
        if (found > best[at]) best[at] = found;
      }
    }
    if (title.includes(asked.stem)) {
      for (const word of title.match(asked.pattern) || []) {
        const found = strength(word, asked);
        if (!found) continue;
        inTitle[at] = true;
        if (found > best[at]) best[at] = found;
      }
    }
  });
  return best.some(Boolean) ? { best, count, inTitle } : null;
}

export interface Candidate {
  chunk: Chunk;
  /** Higher is better. */
  score: number;
  /** The query words the passage holds, and the ones it lacks. */
  matched: string[];
  missing: string[];
}

/**
 * The passages that hold at least one query word, scored: each word counts by how rare it is
 * among the passages (a name weighs much, a word in every passage little), saturating with
 * repetition; a word found only in the passage's title counts a little.
 */
export function scoreChunks(chunks: Chunk[], terms: QueryTerm[]): Candidate[] {
  const read: { chunk: Chunk; found: Analysis }[] = [];
  const holding = terms.map(() => 0);
  for (const chunk of chunks) {
    const found = analyse(chunk, terms);
    if (!found) continue;
    read.push({ chunk, found });
    found.best.forEach((value, at) => {
      if (value) holding[at] += 1;
    });
  }
  const total = Math.max(chunks.length, 1);
  const rarity = holding.map((n) => Math.log(1 + (total - n + 0.5) / (n + 0.5)));
  return read.map(({ chunk, found }) => {
    let score = 0;
    terms.forEach((_asked, at) => {
      if (!found.best[at]) return;
      const repeated = found.count[at] / (found.count[at] + 1.2);
      score += rarity[at] * found.best[at] * (repeated + (found.inTitle[at] ? 0.3 : 0));
    });
    return {
      chunk,
      score,
      matched: terms.filter((_asked, at) => found.best[at]).map((asked) => asked.text),
      missing: terms.filter((_asked, at) => !found.best[at]).map((asked) => asked.text),
    };
  });
}

export interface RecallHit {
  kind: RecallKind;
  source: string;
  /** The line the excerpt begins on. */
  line: number;
  title: string;
  excerpt: string;
  /** The query words this passage holds, and the ones it lacks (empty for a full match). */
  matched: string[];
  missing: string[];
  partial: boolean;
  /** Lower is better. */
  rank: number;
}

const holds = (word: string, terms: QueryTerm[]) => terms.some((asked) => strength(fold(word), asked));

function bracket(text: string, terms: QueryTerm[]): string {
  return text.replace(WORD, (word) => (holds(word, terms) ? `[${word}]` : word));
}

// The excerpt is the line of the passage that holds the most query words, with the lines after
// it while they fit: a recipe's heading line alone says little, its next lines say the rest.
function excerptOf(chunk: Chunk, terms: QueryTerm[]): { line: number; text: string } {
  const lines = chunk.body.split("\n");
  let bestAt = 0;
  let bestHeld = -1;
  lines.forEach((line, at) => {
    const folded = fold(line);
    const held = terms.filter((asked) => (folded.match(asked.pattern) || []).some((word) => strength(word, asked))).length;
    if (held > bestHeld) {
      bestHeld = held;
      bestAt = at;
    }
  });
  let text = lines[bestAt].trim();
  if (text.length > EXCERPT_MAX) {
    // A long line: a window around its first matching word.
    let from = 0;
    for (const found of text.matchAll(WORD)) {
      if (holds(found[0], terms)) {
        from = Math.max(0, found.index - 80);
        break;
      }
    }
    const end = Math.min(text.length, from + EXCERPT_MAX);
    text = `${from > 0 ? "… " : ""}${text.slice(from, end)}${end < text.length ? " …" : ""}`;
  } else {
    for (let next = bestAt + 1; next < lines.length; next++) {
      const more = lines[next].trim();
      if (!more) continue;
      if (text.length + more.length + 3 > EXCERPT_MAX) {
        text += " …";
        break;
      }
      text += ` / ${more}`;
    }
  }
  return { line: chunk.line + bestAt, text: bracket(text, terms) };
}

/**
 * The hits a search shows, from its scored passages: those holding every word first, then the
 * closest partial matches, at most `perSource` passages of one topic file or document so one
 * long file cannot fill the list (the memory index, one fact per line, is never capped).
 */
export function rankHits(candidates: Candidate[], terms: QueryTerm[], limit: number, perSource: number): RecallHit[] {
  const ordered = [...candidates].sort((a, b) =>
    Number(a.missing.length > 0) - Number(b.missing.length > 0) ||
    b.score - a.score ||
    a.chunk.source.localeCompare(b.chunk.source) ||
    a.chunk.line - b.chunk.line);
  const hits: RecallHit[] = [];
  const shown = new Map<string, number>();
  for (const entry of ordered) {
    if (hits.length >= limit) break;
    const capped = !(entry.chunk.kind === "memory" && !entry.chunk.source.includes("/"));
    const already = shown.get(entry.chunk.source) || 0;
    if (capped && already >= perSource) continue;
    shown.set(entry.chunk.source, already + 1);
    const excerpt = excerptOf(entry.chunk, terms);
    hits.push({
      kind: entry.chunk.kind,
      source: entry.chunk.source,
      line: excerpt.line,
      title: entry.chunk.title,
      excerpt: excerpt.text,
      matched: entry.matched,
      missing: entry.missing,
      partial: entry.missing.length > 0,
      rank: -entry.score,
    });
  }
  return hits;
}

// ── The answer in words ────────────────────────────────────────────────────────────────────────

export interface RecallResult {
  terms: string[];
  memory: RecallHit[];
  files: RecallHit[];
  /** Documents of the work folder that were read, and whether the folder held more than the scan's bounds. */
  filesScanned: number;
  filesTruncated: boolean;
}

// A partial match says what it lacks, or, when it lacks most of a long query, what it holds.
function hitLine(hit: RecallHit): string {
  const note = !hit.partial ? ""
    : hit.missing.length <= hit.matched.length ? ` (no match for: ${hit.missing.join(", ")})`
    : ` (matches only: ${hit.matched.join(", ")})`;
  return `• ${hit.source} (line ${hit.line}) — ${hit.excerpt}${note}`;
}

// What to do after a miss is part of the answer: a search that only says "nothing" reads as "the
// fact does not exist", and the next step taken on that reading is an estimate.
const NEXT_STEPS =
  "A miss here is not proof the fact was never stated: memory holds only what was saved. Before answering from an estimate, " +
  "search again with one or two other words (a synonym, or the word in the other language this conversation uses), then look in " +
  "this conversation's earlier messages (conversation_history). If it stays unverified, say so or ask; do not present an estimate as the established fact.";

export function recallText(result: RecallResult, query: unknown): string {
  const asked = String(query ?? "").slice(0, 120);
  if (!result.terms.length) return `No searchable words in “${asked}”. Pass one to three distinctive words.`;
  const scanned = result.filesTruncated
    ? ` Only part of the work folder was searched (${result.filesScanned} documents): look in the folder with your own file tools too.`
    : "";
  if (!result.memory.length && !result.files.length) {
    return `No channel memory and no document in the work folder matched “${asked}”.${scanned} ${NEXT_STEPS}`;
  }
  const parts: string[] = [];
  if (result.memory.length) {
    parts.push("Channel memory (read a source with read_channel_memory):", ...result.memory.map(hitLine));
  } else {
    parts.push(`No channel memory matched “${asked}”.`);
  }
  if (result.files.length) {
    parts.push("", "Documents in this channel's work folder (open them with your file tools; paths are relative to the work folder):", ...result.files.map(hitLine));
  }
  const full = [...result.memory, ...result.files].some((hit) => !hit.partial);
  if (!full && result.terms.length > 1) {
    parts.push("", `No single passage holds all of: ${result.terms.join(", ")}. These are the closest partial matches. ${NEXT_STEPS}`);
  }
  if (scanned) parts.push("", scanned.trim());
  return parts.join("\n");
}
