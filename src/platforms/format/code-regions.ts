// Which characters of (possibly still-streaming) Markdown are CODE, i.e. rendered literally by a
// CommonMark-style renderer such as Slack's markdown_text stream.
//
// Why this exists: model-authored control sequences (`<!channel>`, `<@U…>`, `<#C…>`) must never
// reach a native surface live, so prose is defanged (`<` → `&lt;`). Inside code a renderer shows an
// entity LITERALLY, so defanging code corrupts it (`console.log("&lt;!channel>")`). Code must
// therefore be left byte-exact, and prose defanged — and that split has to survive a fence or a
// code span arriving in arbitrary delta slices.
//
// The rule is asymmetric on purpose. Calling code "prose" only costs a visible `&lt;`; calling prose
// "code" would emit a live broadcast. So a region is code ONLY when that is certain:
//   • a fenced block counts only when its opener is at column 0 outside any other fence. Such a
//     line is always a top-level fence opener in CommonMark (it closes any list or blockquote), and
//     inside it nothing but a closer (same character, at least as long, 0-3 spaces, nothing after)
//     ends it. A fence-looking line anywhere else (indented, after a list marker or `>`, a tab) or
//     an HTML-block start makes fence state uncertain for the rest of the text: no fenced region is
//     trusted after it.
//   • an inline code span counts only on one line, with CommonMark's equal-length backtick runs and
//     backslash escapes. A `<` (autolink / raw HTML can claim a backtick) or an unmatched run (a
//     span could continue onto the next line) ends inline trust until the paragraph ends.
//   • a trailing backtick, backslash or `<` is never decided until the next character is known —
//     callers hold such a tail back (see `undecidedTail`).

export type Piece = { text: string; code: boolean };

type Fence = { ch: string; len: number };

const COLUMN0_FENCE = /^(`{3,}|~{3,})(.*)$/;
const CLOSER = /^ {0,3}(`{3,}|~{3,})(.*)$/;
// A fence marker as the first content after indentation, blockquote markers or list markers.
const FENCE_ANYWHERE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+[ \t>]*|$))*(?:`{3,}|~{3,})/;
const HTML_BLOCK_START = /^[ \t]{0,3}<[A-Za-z!?/]/;

// Length of the tail that cannot be classified yet: a backtick run may still grow, a backslash
// may escape the next character, a `<` may start a control sequence.
export function undecidedTail(text: string): number {
  const m = /[`\\<]+$/.exec(text);
  return m ? m[0].length : 0;
}

// Code spans on ONE prose line: [start, end) ranges including the backticks. `poisons` reports that
// later lines of the same paragraph must not trust inline spans.
function inlineSpans(line: string): { spans: Array<[number, number]>; poisons: boolean } {
  const spans: Array<[number, number]> = [];
  let i = 0;
  let poisons = false;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "<") return { spans, poisons: true };
    if (ch === "\\") { i += 2; continue; }
    if (ch !== "`") { i += 1; continue; }
    let j = i;
    while (line[j] === "`") j += 1;
    const n = j - i;
    let k = j;
    let close = -1;
    while (k < line.length) {
      if (line[k] !== "`") { k += 1; continue; }
      let m = k;
      while (line[m] === "`") m += 1;
      if (m - k === n) { close = m; break; }
      k = m;
    }
    if (close < 0) { poisons = true; i = j; continue; }
    spans.push([i, close]);
    i = close;
  }
  return { spans, poisons };
}

function pushPiece(out: Piece[], text: string, code: boolean): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.code === code) last.text += text;
  else out.push({ text, code });
}

// Incremental splitter: push() consumes the next slice (whose undecided tail the caller has held
// back) and returns it as code/prose pieces; their concatenation is exactly the slice.
export function createCodeSplitter() {
  let line = ""; // the current, incomplete line consumed so far
  let fence: Fence | null = null;
  let uncertain = false;
  let poisoned = false;

  function classifyLine(text: string, from: number, complete: boolean, out: Piece[]): void {
    if (fence) {
      pushPiece(out, text.slice(from) + (complete ? "\n" : ""), true);
      if (complete) {
        const m = CLOSER.exec(text);
        if (m && m[1][0] === fence.ch && m[1].length >= fence.len && !m[2].trim()) {
          fence = null;
          poisoned = false;
        }
      }
      return;
    }
    const { spans, poisons } = poisoned ? { spans: [], poisons: true } : inlineSpans(text);
    let at = from;
    for (const [s, e] of spans) {
      if (e <= at) continue;
      pushPiece(out, text.slice(at, Math.max(at, s)), false);
      pushPiece(out, text.slice(Math.max(at, s), e), true);
      at = e;
    }
    pushPiece(out, text.slice(at) + (complete ? "\n" : ""), false);
    if (!complete) return;
    const opener = COLUMN0_FENCE.exec(text);
    if (!uncertain && opener && !(opener[1][0] === "`" && opener[2].includes("`"))) {
      fence = { ch: opener[1][0], len: opener[1].length };
      poisoned = false;
    } else if (FENCE_ANYWHERE.test(text) || HTML_BLOCK_START.test(text)) {
      uncertain = true;
      poisoned = false;
    } else if (!text.trim()) {
      poisoned = false;
    } else if (poisons) {
      poisoned = true;
    }
  }

  return {
    push(slice: string): Piece[] {
      const out: Piece[] = [];
      const data = line + String(slice || "");
      let from = line.length;
      let start = 0;
      for (;;) {
        const nl = data.indexOf("\n", start);
        if (nl < 0) break;
        classifyLine(data.slice(start, nl), from, true, out);
        start = nl + 1;
        from = 0;
      }
      line = data.slice(start);
      classifyLine(line, from, false, out);
      return out;
    },
  };
}

// One-shot form for complete text.
export function splitCode(text: string): Piece[] {
  return createCodeSplitter().push(String(text || ""));
}
