// TEST-PLAN.md keeps the open items of 0.7.1 and later; the older open items moved, verbatim and
// under the same headings, to TEST-PLAN-ARCHIVE.md by owner decision on 2026-12-06. The rule (both
// files' headers state it): an open `- [ ]` item, with every nested line, is OLD when its unit (a
// `##` or `###` section) carries no "0.7.1" or "0.7.3" in its heading (a `###` also counts its
// `##` section's), is dated 2026-11-24 or earlier or undated (a `###` with no date takes its `##`
// section's), and lies in the legacy region: from the first `##` section dated 2026-11-24 or
// earlier to the end of TEST-PLAN.md.
//
// This file holds:
//   1. no OLD item is left in TEST-PLAN.md (a new section's heading carries its date or release);
//   2. the archive holds only unchecked items under headings, and no prose;
//   3. the moved items are still the archive's first items, byte for byte: their count and digest
//      were recorded once at the move, when TEST-PLAN.md's 1,345 open items became 312 left plus
//      1,033 archived. A later slice may append to the archive, never rewrite what moved.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (name: string) => readFileSync(path.join(repoRoot, name), "utf8").split("\n");

const CUTOFF = "2026-11-24";
const OPEN_BEFORE = 1345;
const OPEN_LEFT_AT_MOVE = 312;
const MOVED = 1033;
const MOVED_DIGEST = "625864dbcd2682d9a016ce5f7e8ac44849bd2b5b44a20d293743057f21239807";

interface Heading { line: number; level: number; text: string }
interface Item { line: number; open: boolean; block: string[]; path: Heading[] }

const latestDate = (heading: string) => [...heading.matchAll(/\b(20\d\d-\d\d-\d\d)\b/g)].map((m) => m[1]).sort().pop() ?? "";
const tagged = (heading: string) => /0\.7\.[13]\b/.test(heading);

// Headings and checkbox items outside fenced blocks, each item with its nested lines (indented
// lines, and blank lines that an indented line follows) and its heading path.
function parse(lines: string[]) {
  const headings: Heading[] = [];
  const items: Item[] = [];
  const stack: Heading[] = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*```/.test(l)) { fence = !fence; continue; }
    if (fence) continue;
    const h = /^(#{1,6}) (.*)$/.exec(l);
    if (h) {
      const heading = { line: i, level: h[1].length, text: h[2] };
      while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop();
      stack.push(heading);
      headings.push(heading);
      continue;
    }
    const box = /^\s*- \[([ xX])\]/.exec(l);
    if (!box) continue;
    const block = [l];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (/^\s+\S/.test(lines[j]) && !/^\s*```/.test(lines[j])) { block.push(lines[j]); continue; }
      if (lines[j].trim() !== "") break;
      let k = j; while (k < lines.length && lines[k].trim() === "") k++;
      if (k < lines.length && /^\s+\S/.test(lines[k]) && !/^\s*- \[/.test(lines[k])) { block.push(...lines.slice(j, k)); j = k - 1; continue; }
      break;
    }
    items.push({ line: i, open: box[1] === " ", block, path: [...stack] });
    i = j - 1;
  }
  return { headings, items };
}

// The unit of an item: its nearest `##`/`###` heading, unless a `#` heading comes first.
function unitOf(item: Item) {
  for (let k = item.path.length - 1; k >= 0; k--) {
    const h = item.path[k];
    if (h.level === 1) return null;
    if (h.level === 2 || h.level === 3) return { unit: h, section: h.level === 3 && item.path[k - 1]?.level === 2 ? item.path[k - 1] : null };
  }
  return null;
}

function isOld(item: Item, legacyStart: number) {
  const found = unitOf(item);
  if (!item.open || !found || found.unit.line < legacyStart) return false;
  const { unit, section } = found;
  if (tagged(unit.text) || (section && tagged(section.text))) return false;
  const date = latestDate(unit.text) || (section ? latestDate(section.text) : "");
  return !date || date <= CUTOFF;
}

const plan = read("TEST-PLAN.md");
const archive = read("TEST-PLAN-ARCHIVE.md");
const planParsed = parse(plan);
const archiveParsed = parse(archive);

test("no open item the archive rule calls old is left in TEST-PLAN.md", () => {
  const start = planParsed.headings.find((h) => h.level === 2 && latestDate(h.text) && latestDate(h.text) <= CUTOFF);
  assert.ok(start, "TEST-PLAN.md still has its legacy region");
  const old = planParsed.items.filter((item) => isOld(item, start.line));
  assert.deepEqual(
    old.map((item) => `TEST-PLAN.md:${item.line + 1} under "${item.path.at(-1)?.text}"`),
    [],
    "date the section's heading (or name its release), or move the item to TEST-PLAN-ARCHIVE.md",
  );
});

test("the archive holds only unchecked items under headings", () => {
  const first = archiveParsed.headings.find((h) => h.line > 0);
  assert.ok(first, "the archive has headings");
  const covered = new Set<number>();
  for (const item of archiveParsed.items) {
    assert.equal(item.open, true, `TEST-PLAN-ARCHIVE.md:${item.line + 1} is checked: a checked item stays in TEST-PLAN.md`);
    assert.ok(item.line > first.line && item.path.length > 1, `TEST-PLAN-ARCHIVE.md:${item.line + 1} sits under a heading`);
    item.block.forEach((_, k) => covered.add(item.line + k));
  }
  const headingLines = new Set(archiveParsed.headings.map((h) => h.line));
  const prose = archive
    .map((l, i) => ({ l, i }))
    .filter(({ l, i }) => i > first.line && l.trim() !== "" && !headingLines.has(i) && !covered.has(i));
  assert.deepEqual(prose.map(({ i, l }) => `${i + 1}: ${l}`), [], "prose stays in TEST-PLAN.md");
});

test("the moved items are the archive's first items, unchanged, and were moved rather than copied", () => {
  assert.equal(OPEN_LEFT_AT_MOVE + MOVED, OPEN_BEFORE);
  assert.ok(archiveParsed.items.length >= MOVED, `the archive keeps the ${MOVED} moved items`);
  const moved = archiveParsed.items.slice(0, MOVED);
  const digest = createHash("sha256").update(moved.map((item) => item.block.join("\n")).join("\n\0\n")).digest("hex");
  assert.equal(digest, MOVED_DIGEST, "an archived item was edited or reordered: move it back to TEST-PLAN.md instead");
  // The same item under the same headings (below the title) is not also in TEST-PLAN.md.
  const key = (item: Item) => `${item.path.filter((h) => h.line > 0).map((h) => h.text).join(" › ")}\n${item.block.join("\n")}`;
  const kept = new Set(planParsed.items.map(key));
  assert.deepEqual(moved.filter((item) => kept.has(key(item))).map((item) => item.line + 1), []);
  // Case IDs stay searchable: the note under TEST-PLAN.md's title names the archive.
  assert.match(plan.slice(0, 12).join("\n"), /TEST-PLAN-ARCHIVE\.md/);
  assert.match(archive.slice(0, 16).join("\n"), /Nothing in this file was executed or passed/);
});
