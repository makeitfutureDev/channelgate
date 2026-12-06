// A unified line diff for short texts (the chat operating manual's pages): what `gateway_guide`
// action `compare` shows between an admin-saved page and the shipped one.
//
// Myers' O(ND) algorithm after stripping the common head and tail, so an ordinary page edit costs a
// few small arrays. Each input is capped at MAX_LINES lines; when the two still differ in more than
// MAX_EDITS lines the diff is one hunk replacing the whole middle (bounded memory, still correct).
// The output is clipped at `maxChars` characters at a hunk boundary, with a count of the hunks left
// out.

export const MAX_LINES = 5000;
const MAX_EDITS = 2000;

type Op = { t: " " | "-" | "+"; line: string };

export interface LineDiffOptions {
  /** Label of the `---` side. */
  fromLabel?: string;
  /** Label of the `+++` side. */
  toLabel?: string;
  /** Unchanged lines kept around each change (3, as `diff -u`). */
  context?: number;
  /** Output size, in characters, after which whole hunks are left out (about 12000). */
  maxChars?: number;
}

export interface LineDiff {
  /** The unified diff, or "" when the texts are the same. */
  text: string;
  identical: boolean;
  /** Hunks in the whole diff. */
  hunks: number;
  /** Hunks left out of `text` because it reached maxChars. */
  omittedHunks: number;
  /** An input was longer than MAX_LINES lines and only its first MAX_LINES were compared. */
  inputClipped: boolean;
}

function splitLines(text: string): { lines: string[]; clipped: boolean } {
  const body = String(text ?? "");
  if (!body) return { lines: [], clipped: false };
  const lines = (body.endsWith("\n") ? body.slice(0, -1) : body).split("\n");
  return lines.length > MAX_LINES ? { lines: lines.slice(0, MAX_LINES), clipped: true } : { lines, clipped: false };
}

// The edit script between a and b (Myers, with the trace kept as one window per step), or null
// when it needs more than maxEdits insertions and deletions.
function myers(a: string[], b: string[], maxEdits: number): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds v before step d, for k in [-d-1, d+1].
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxEdits); d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d--) {
    const snap = trace[d];
    const at = (k: number) => snap[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ t: " ", line: a[x - 1] }); x--; y--; }
    if (d > 0) {
      if (x === prevX) ops.push({ t: "+", line: b[prevY] });
      else ops.push({ t: "-", line: a[prevX] });
    }
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

function editScript(a: string[], b: string[]): Op[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const middle = myers(midA, midB, MAX_EDITS)
    ?? [...midA.map((line): Op => ({ t: "-", line })), ...midB.map((line): Op => ({ t: "+", line }))];
  return [
    ...a.slice(0, head).map((line): Op => ({ t: " ", line })),
    ...middle,
    ...a.slice(a.length - tail).map((line): Op => ({ t: " ", line })),
  ];
}

/** The unified diff turning `from` into `to`. */
export function unifiedLineDiff(from: string, to: string, options: LineDiffOptions = {}): LineDiff {
  const context = options.context ?? 3;
  const maxChars = options.maxChars ?? 12_000;
  const left = splitLines(from);
  const right = splitLines(to);
  const inputClipped = left.clipped || right.clipped;
  const ops = editScript(left.lines, right.lines);
  const changed = ops.map((op, index) => (op.t === " " ? -1 : index)).filter((index) => index >= 0);
  if (!changed.length) return { text: "", identical: true, hunks: 0, omittedHunks: 0, inputClipped };

  // Group changes whose context windows touch into one hunk: [first op, last op] inclusive.
  const groups: [number, number][] = [];
  for (const index of changed) {
    const last = groups[groups.length - 1];
    if (last && index - last[1] <= 2 * context + 1) last[1] = index;
    else groups.push([index, index]);
  }
  // Line numbers before each op, on both sides.
  const aBefore: number[] = [];
  const bBefore: number[] = [];
  let aSeen = 0;
  let bSeen = 0;
  for (const op of ops) {
    aBefore.push(aSeen);
    bBefore.push(bSeen);
    if (op.t !== "+") aSeen++;
    if (op.t !== "-") bSeen++;
  }
  const hunks = groups.map(([first, last]) => {
    const start = Math.max(0, first - context);
    const end = Math.min(ops.length - 1, last + context);
    const slice = ops.slice(start, end + 1);
    const aCount = slice.filter((op) => op.t !== "+").length;
    const bCount = slice.filter((op) => op.t !== "-").length;
    const aStart = aBefore[start] + (aCount ? 1 : 0);
    const bStart = bBefore[start] + (bCount ? 1 : 0);
    return [`@@ -${aStart},${aCount} +${bStart},${bCount} @@`, ...slice.map((op) => `${op.t}${op.line}`)].join("\n");
  });

  let text = `--- ${options.fromLabel || "a"}\n+++ ${options.toLabel || "b"}\n`;
  let kept = 0;
  for (const hunk of hunks) {
    if (kept > 0 && text.length + hunk.length + 1 > maxChars) break;
    // A single hunk longer than the budget is cut at a line boundary.
    text += (hunk.length + text.length + 1 > maxChars ? clipLines(hunk, maxChars - text.length - 1) : hunk) + "\n";
    kept++;
  }
  const omittedHunks = hunks.length - kept;
  if (omittedHunks) text += `… ${omittedHunks} more change${omittedHunks === 1 ? "" : "s"} not shown (the diff is clipped at ${maxChars} characters).\n`;
  return { text, identical: false, hunks: hunks.length, omittedHunks, inputClipped };
}

function clipLines(hunk: string, budget: number): string {
  const lines = hunk.split("\n");
  const out: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (out.length && size + line.length + 1 > budget) break;
    out.push(line);
    size += line.length + 1;
  }
  return out.length < lines.length ? `${out.join("\n")}\n… (${lines.length - out.length} more lines of this change not shown)` : out.join("\n");
}
