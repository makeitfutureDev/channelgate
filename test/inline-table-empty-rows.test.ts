// TABLE-EMPTY-ROWS-01 (0.7.3): asked for "one completely empty row at the end of the table", Claude
// Code and Codex both answered with an inline Markdown table whose last row was `|  |  |`. The
// gateway streamed it to Slack unchanged, and Slack's own Markdown renderer (proved against Slack)
// cannot take an all-blank row: it ended the table one data row BEFORE it and showed the rest as
// literal pipes — a one-row table, then "| Tue | 15 |" and "|  |  |". An all-blank row in the
// middle cut the table to its header. The shared rule (src/platforms/format/inline-tables.ts):
// trailing all-blank rows are dropped (as structured tables already did), a blank middle row is
// kept with a no-break space in its first cell, and fenced code is never touched.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { normalizeInlineTables, createInlineTableStream, EMPTY_CELL_FILLER } = await load("../src/platforms/format/inline-tables.ts");
const { degradeMarkdown } = await load("../src/platforms/format/degrade.js");
const { mdToMrkdwn } = await load("../src/slack/format.js");
const { formatChatOutbound } = await load("../src/platforms/format/gchat.js");
const { formatTeamsOutbound } = await load("../src/platforms/format/teams.js");
const { capabilitiesFor } = await load("../src/platforms/registry.js");
const { startProgress } = await load("../src/slack/app.js");

// The engines' exact final text (Claude Code's separator; Codex wrote `|---|---|`).
const CLAUDE = "| Day | Visits |\n|-----|--------|\n| Mon | 12 |\n| Tue | 15 |\n|  |  |";
const CODEX = "| Day | Visits |\n|---|---|\n| Mon | 12 |\n| Tue | 15 |\n|  |  |";
const NBSP = EMPTY_CELL_FILLER;

test("the exact replies lose their trailing all-blank row and keep every data row", () => {
  assert.equal(normalizeInlineTables(CLAUDE), "| Day | Visits |\n|-----|--------|\n| Mon | 12 |\n| Tue | 15 |");
  assert.equal(normalizeInlineTables(CODEX), "| Day | Visits |\n|---|---|\n| Mon | 12 |\n| Tue | 15 |");
  assert.equal(normalizeInlineTables(`${CLAUDE}\n|   |  |\n\nDone.`), "| Day | Visits |\n|-----|--------|\n| Mon | 12 |\n| Tue | 15 |\n\nDone.");
});

test("a blank middle row stays a visible row; rows with some blank cells are untouched", () => {
  const middle = "| Day | Visits |\n|---|---|\n| Mon | 12 |\n|  |  |\n| Tue | 15 |";
  assert.equal(normalizeInlineTables(middle), `| Day | Visits |\n|---|---|\n| Mon | 12 |\n|${NBSP}  |  |\n| Tue | 15 |`);
  const first = "| Day | Visits |\n|---|---|\n|  |  |\n| Mon | 12 |";
  assert.equal(normalizeInlineTables(first), `| Day | Visits |\n|---|---|\n|${NBSP}  |  |\n| Mon | 12 |`);
  const partial = "| Day | Visits |\n|---|---|\n| Mon |  |\n|  | 15 |\n| Wed | 9 |";
  assert.equal(normalizeInlineTables(partial), partial);
  assert.equal(normalizeInlineTables(normalizeInlineTables(middle)), normalizeInlineTables(middle), "idempotent");
});

test("a header-only table keeps its header; well-formed tables, lone pipes and code are unchanged", () => {
  assert.equal(normalizeInlineTables("| Day | Visits |\n|---|---|\n|  |  |"), "| Day | Visits |\n|---|---|");
  for (const same of [
    "| A | B |\n|---|---|\n| 1 | 2 |\n\ntext after",
    "a | b\nno table |  |\n|  |  |",
    "```\n| A | B |\n|---|---|\n| 1 | 2 |\n|  |  |\n```",
    "~~~md\n| A |\n|---|\n|  |\n~~~\nafter",
    "Use `|  |  |` as a blank row.",
  ]) assert.equal(normalizeInlineTables(same), same);
});

for (const id of ["slack", "googlechat", "msteams"]) {
  test(`${id}: the shared degrade entry sends the whole table and no blank trailing row`, () => {
    for (const reply of [CLAUDE, CODEX]) {
      const out = degradeMarkdown(reply, capabilitiesFor(id));
      assert.match(out, /Tue\s*\|?\s*15/, "the last data row is kept");
      assert.doesNotMatch(out, /\|\s+\|\s+\|/, "no all-blank row is sent");
      assert.doesNotMatch(out, /\n[ \t]*(\n```)?$/, "no blank line left behind");
    }
  });
}

test("Slack's mrkdwn path (final message, follow-ups, unattended delivery) has no blank grid line", () => {
  assert.equal(mdToMrkdwn(CLAUDE), "```\nDay  Visits\nMon  12\nTue  15\n```");
  assert.equal(mdToMrkdwn(CODEX), "```\nDay  Visits\nMon  12\nTue  15\n```");
});

test("Google Chat's outbound formatter ends the table on its last data row", () => {
  const chat = formatChatOutbound(CLAUDE, { capabilities: capabilitiesFor("googlechat") }).text;
  assert.match(chat, /\| Tue \| 15 \|$/);
  assert.doesNotMatch(chat, /\|\s+\|\s+\|/);
});

test("Teams' outbound formatter draws a fixed-width grid with no blank last line", () => {
  const teams = formatTeamsOutbound(CLAUDE, { capabilities: capabilitiesFor("msteams") }).text;
  assert.match(teams, /```\nDay\s+Visits\n-+\s+-+\nMon\s+12\nTue\s+15\n```$/);
});

test("the stream holds back only what is undecided, in any delta split", () => {
  const cases = [
    [CLAUDE, normalizeInlineTables(CLAUDE)],
    ["| A | B |\n|---|---|\n| 1 | 2 |\n|  |  |\n| 3 | 4 |\n\nend", `| A | B |\n|---|---|\n| 1 | 2 |\n|${NBSP}  |  |\n| 3 | 4 |\n\nend`],
    ["| A | B |\n|---|---|\n| 1 | 2 |\n|  |  |\nAfter the table.", "| A | B |\n|---|---|\n| 1 | 2 |\nAfter the table."],
  ];
  for (const [input, expected] of cases) {
    for (let size = 1; size <= input.length; size += 1) {
      const stream = createInlineTableStream();
      let out = "";
      for (let at = 0; at < input.length; at += size) out += stream.push(input.slice(at, at + size));
      out += stream.flush();
      assert.equal(out.replace(/\n$/, ""), expected, `delta size ${size}`);
    }
  }
  const stream = createInlineTableStream();
  assert.equal(stream.push("Plain prose streams "), "Plain prose streams ", "prose is never delayed");
  assert.equal(stream.push("| Mon | 1"), "| Mon | 1", "a row outside a table body is never held");
});

test("Slack's live answer stream never sends the trailing all-blank row (Claude deltas and Codex's single delta)", async () => {
  for (const deltas of [
    ["| Day | Visits |\n|-----|--------|\n| Mon", " | 12 |\n| Tue | 15 |\n|  ", "|  |"],
    [CODEX],
  ]) {
    const calls: unknown[][] = [];
    const streamer = {
      ts: "1720000000.000100",
      append: async (payload: unknown) => { calls.push(["append", payload]); },
      stop: async (payload: unknown) => { calls.push(["stopStream", payload]); },
    };
    const client = {
      apiCall: async () => { throw new Error("not an assistant thread"); },
      chatStream: () => streamer,
      chat: { postMessage: async () => {}, update: async () => {} },
    };
    const progress = startProgress("stream", client, "C_TABLE_ROWS", "1720000000.000000", { authorId: "U1", teamId: "T1", dir: null });
    for (const delta of deltas) progress.onDelta(delta);
    await progress.finalize({ content: deltas.join("") });
    const sent = calls
      .filter((c) => c[0] === "append" || c[0] === "stopStream")
      .map((c) => (c[1] as { markdown_text?: string })?.markdown_text || "")
      .join("");
    assert.match(sent, /\| Mon \| 12 \|\n\| Tue \| 15 \|/, "every data row is streamed");
    assert.doesNotMatch(sent, /\|\s+\|\s+\|/, "the all-blank row never reaches Slack");
  }
});
