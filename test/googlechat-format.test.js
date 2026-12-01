// Google Chat outbound formatting after the 2026-11 live probe: Markdown tables and `#`–`###`
// headings render natively, a single newline must become a hard break (CommonMark renders a soft
// break as a space), and the mention defang uses a visible full-width `＜` instead of an invisible
// zero-width space.
import test from "node:test";
import assert from "node:assert/strict";
import { capabilitiesFor } from "../src/platforms/registry.js";
import { validatePlatformAdapter } from "../src/platforms/contract.js";
import { formatChatOutbound, defangChatControlSeqs, hardLineBreaks, DEFANGED_LT } from "../src/platforms/format/gchat.js";
import { chunkText, clampHeadings } from "../src/platforms/format/degrade.js";

const caps = capabilitiesFor("googlechat");
const INVISIBLE = /[\u200B-\u200F\u2060-\u2064\uFEFF]/;

test("Google Chat declares native tables, three heading levels, the delete tombstone and no native upload", () => {
  assert.equal(caps.markdownTables, true);
  assert.equal(caps.markdownHeadings, true);
  assert.equal(caps.markdownHeadingLevels, 3);
  assert.equal(caps.deleteTombstone, true);
  assert.equal(caps.fileUpload, false, "media.upload needs user OAuth; share_file posts download controls");
  assert.equal(capabilitiesFor("slack").deleteTombstone, false);
});

test("tables pass through as Markdown and headings deeper than ### are clamped, never inside code", () => {
  const md = "# One\n## Two\n### Three\n#### Four\n###### Six\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```\n#### code\n| x | y |\n|---|---|\n```";
  const out = formatChatOutbound(md, { capabilities: caps }).text;
  assert.match(out, /^# One {2}$/m);
  assert.match(out, /^### Three {2}$/m);
  assert.match(out, /^### Four {2}$/m);
  assert.match(out, /^### Six$/m);
  assert.match(out, /^\| A \| B \|/m, "the table is sent as a table, not a fixed-width block");
  assert.doesNotMatch(out, /^```\nA {2}B/m);
  assert.match(out, /```\n#### code\n\| x \| y \|\n\|---\|---\|\n```/, "fenced code is byte-identical");
  assert.equal(clampHeadings("##### x", 2), "## x");
});

test("a single prose newline becomes a hard break so lines are not joined into one paragraph", () => {
  assert.equal(hardLineBreaks("Status: ok\nCost: $3\n\nNext para"), "Status: ok  \nCost: $3\n\nNext para");
  assert.equal(hardLineBreaks("already  \nbroken\\\nlines"), "already  \nbroken\\\nlines");
  assert.equal(hardLineBreaks("```\na\nb\n```"), "```\na\nb\n```", "code keeps its exact lines");
  assert.equal(hardLineBreaks("trailing tab\t\nnext"), "trailing tab  \nnext");
  const out = formatChatOutbound("- one\n- two\n> a\n> b", { capabilities: caps }).text;
  assert.equal(out, "- one  \n- two  \n> a  \n> b");
});

test("the mention defang is visible: a full-width less-than sign, never an invisible character", () => {
  const hostile = '<users/all> <chat-user data-user="users/1"> < chat-emoji data-name="x"> </chat-user>';
  const out = defangChatControlSeqs(hostile);
  assert.doesNotMatch(out, INVISIBLE);
  assert.doesNotMatch(out, /<\s*\/?\s*(?:users\/|chat-)/i);
  assert.equal(out, `${DEFANGED_LT}users/all> ${DEFANGED_LT}chat-user data-user="users/1"> ${DEFANGED_LT} chat-emoji data-name="x"> ${DEFANGED_LT}/chat-user>`);
  assert.equal(DEFANGED_LT, "＜");
  const full = formatChatOutbound(`Hi ${hostile} \`<users/all>\` Vec<String>`, { capabilities: caps, requester: { id: "users/42" } }).text;
  assert.doesNotMatch(full, INVISIBLE);
  assert.match(full, /`<users\/all>`/);
  assert.match(full, /<chat-user data-user="users\/42">$/, "the sanctioned requester mention is added after the defang");
});

test("a table split across messages repeats its header, so the rest still renders as a table", () => {
  const rows = Array.from({ length: 40 }, (_, i) => `| row ${i} | ${"v".repeat(24)} |`);
  const text = ["Intro", "", "| Name | Value |", "| --- | --- |", ...rows, "", "Done"].join("\n");
  const chunks = chunkText(text, 500);
  assert.ok(chunks.length > 2);
  for (const chunk of chunks.slice(1)) {
    if (!/^\| row /m.test(chunk)) continue;
    assert.match(chunk, /^\| Name \| Value \|\n\| --- \| --- \|\n\| row /, "a continued table starts with its header");
  }
  assert.ok(chunks.every((chunk) => chunk.length <= 500));
  const rowsSeen = chunks.join("\n").match(/^\| row \d+ /gm);
  assert.equal(rowsSeen.length, 40, "no row is lost or duplicated");
});

test("an adapter that renders headings must say how many levels", () => {
  const base = { id: "probe", label: "Probe", idPrefix: "probe:", folderName: "probe", transport: "x", status: "scaffold", conversationKinds: ["dm"],
    formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null, health: async () => ({ ready: false }) };
  assert.throws(() => validatePlatformAdapter({ ...base, capabilities: { markdownHeadings: true } }), /markdownHeadingLevels/);
  assert.throws(() => validatePlatformAdapter({ ...base, capabilities: { markdownHeadings: true, markdownHeadingLevels: 7 } }), /markdownHeadingLevels/);
  assert.equal(validatePlatformAdapter({ ...base, capabilities: {} }).capabilities.deleteTombstone, false);
});
