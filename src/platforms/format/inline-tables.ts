// Inline Markdown pipe tables in a reply, made safe for every chat system's renderer — the ONE
// place the outbound path judges an inline table's rows (Slack's streamed `markdown_text`, Slack's
// mrkdwn conversion, and `degradeMarkdown` for Google Chat and Microsoft Teams all call it).
//
// Why this exists: a model asked for "an empty row at the end" writes a row whose cells are all
// blank (`|  |  |`). Slack's own Markdown renderer cannot take such a row: it ends the table one
// data row BEFORE it and shows everything from there on as literal pipes (proved against Slack on
// 2026-12-14: `| Mon | 12 |`, `| Tue | 15 |`, `|  |  |` rendered a one-row table followed by the
// text "| Tue | 15 |" and "|  |  |"; an all-blank row in the middle cut the table to its header).
// A row with at least one non-blank cell renders fine, a no-break space included.
//
// The rule, the same one structured tables follow (`withoutTrailingEmptyRows` in
// src/platforms/reply-blocks.ts):
//   • trailing all-blank body rows are dropped — a table that is only a header keeps its header;
//   • an all-blank body row in the MIDDLE is kept, its first cell carrying one no-break space, so
//     the renderer keeps it as a (visibly empty) row instead of cutting the table;
//   • rows with some blank cells, the header and the separator are never touched;
//   • nothing inside a fenced code block is rewritten (an all-blank row cannot hold inline code).
// Fence detection here errs toward "code": calling prose code only leaves a row as written.
//
// One implementation serves whole texts and live streams: `normalizeInlineTables` runs the stream
// over the whole text. The stream holds back only what cannot be decided yet — a line that so far
// is blanks and pipes inside a table body, and complete all-blank body rows until the next line
// says whether the table goes on — so ordinary text streams through unchanged.

export const EMPTY_CELL_FILLER = " ";

const BLANK = /^[ \t\r]*$/;
const SEPARATOR_CELL = /^:?-+:?$/;
// A fence marker as the first content after indentation, blockquote or list markers.
const FENCE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+[ \t>]*)*(`{3,}|~{3,})/;
// What a line can look like while it may still become an all-blank pipe row.
const BLANK_ROW_PREFIX = /^[ \t\r]*(?:\|[ \t\r|]*)?$/;

export function isPipeRow(line: string): boolean {
  return line.trim().startsWith("|");
}

export function splitPipeRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/);
}

export function isSeparatorRow(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitPipeRow(line).map((cell) => cell.trim());
  return cells.length > 0 && cells.every((cell) => SEPARATOR_CELL.test(cell));
}

export function isBlankPipeRow(line: string): boolean {
  return isPipeRow(line) && splitPipeRow(line).every((cell) => BLANK.test(cell));
}

function fillFirstCell(line: string): string {
  return line.replace("|", `|${EMPTY_CELL_FILLER}`);
}

type Fence = { ch: string; len: number };

export type InlineTableStream = { push(text: string): string; flush(): string };

export function createInlineTableStream(): InlineTableStream {
  let line = ""; // the current, still incomplete line (all of it)
  let emitted = 0; // how much of `line` has already been emitted
  let fence: Fence | null = null;
  let prevLine: string | null = null; // the last complete line outside code
  let inBody = false; // inside a table, after its separator
  let heldRows: string[] = []; // complete all-blank body rows waiting for the next line

  // The current line is being released (or completed): the table either goes on or has ended.
  const settleHeld = (lineText: string): string => {
    if (!heldRows.length) return "";
    const continues = isPipeRow(lineText) && !isBlankPipeRow(lineText);
    const out = continues ? heldRows.map((row) => `${fillFirstCell(row)}\n`).join("") : "";
    heldRows = [];
    return out;
  };

  const completeLine = (text: string): string => {
    const rest = text.slice(emitted);
    if (fence) {
      const m = FENCE.exec(text);
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && BLANK.test(text.slice(text.indexOf(m[1]) + m[1].length))) fence = null;
      return `${rest}\n`;
    }
    const opener = FENCE.exec(text);
    if (opener) {
      const dropped = settleHeld(text); // a fence ends the table: held rows were trailing
      fence = { ch: opener[1][0], len: opener[1].length };
      inBody = false;
      prevLine = null;
      return `${dropped}${rest}\n`;
    }
    if (inBody) {
      if (isBlankPipeRow(text) && emitted === 0) {
        heldRows.push(text);
        prevLine = text;
        return "";
      }
      const before = emitted === 0 ? settleHeld(text) : "";
      if (!isPipeRow(text)) inBody = false;
      prevLine = text;
      return `${before}${rest}\n`;
    }
    if (prevLine !== null && isPipeRow(prevLine) && isSeparatorRow(text)) inBody = true;
    prevLine = text;
    return `${rest}\n`;
  };

  // A partial line goes out now unless it may still become an all-blank body row.
  const releasePartial = (): string => {
    if (emitted >= line.length) return "";
    if (!fence && inBody && BLANK_ROW_PREFIX.test(line)) return "";
    const before = !fence && emitted === 0 ? settleHeld(line) : "";
    if (before === "" && !fence && inBody && emitted === 0 && !isPipeRow(line)) inBody = false;
    const out = `${before}${line.slice(emitted)}`;
    emitted = line.length;
    return out;
  };

  return {
    push(text: string): string {
      let out = "";
      const parts = String(text ?? "").split("\n");
      for (let i = 0; i < parts.length; i += 1) {
        line += parts[i];
        if (i < parts.length - 1) {
          out += completeLine(line);
          line = "";
          emitted = 0;
        }
      }
      return out + releasePartial();
    },
    flush(): string {
      // The end of the answer: held rows were trailing, and so is a blank row still being written.
      let out = "";
      if (line.length > emitted) {
        const trailingBlankRow = !fence && inBody && emitted === 0 && isBlankPipeRow(line);
        if (!trailingBlankRow) out = line.slice(emitted);
      }
      line = "";
      emitted = 0;
      fence = null;
      prevLine = null;
      inBody = false;
      heldRows = [];
      return out;
    },
  };
}

export function normalizeInlineTables(markdown: unknown): string {
  const text = String(markdown ?? "");
  if (!text.includes("|")) return text;
  const stream = createInlineTableStream();
  const out = stream.push(text) + stream.flush();
  // Rows dropped at the very end leave the line break of the row above them behind.
  return !text.endsWith("\n") && out.endsWith("\n") ? out.slice(0, -1) : out;
}
