// The memory reviewer's view of a large MEMORY.md: a pure excerpt within a UTF-8 byte budget, in
// whole lines and their original order, preferring the lines the conversation is about and the
// newest ones, with every omitted stretch marked. And the review prompt built on it stays well
// under the 131,072 bytes Linux allows one command-line argument, whatever the index's size.
import test from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { memoryIndexExcerpt, omittedMarker }: any = await import("../src/gateway/memory-review-index.ts");
const { buildMemoryReviewPrompt, REVIEW_PROMPT_MAX_BYTES }: any = await import("../src/gateway/memory-review.js");

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const ARG_MAX_ONE = 131_072;

// A big index in Romanian with emoji: every fact line multi-byte, numbered so order is checkable.
function bigIndex(targetBytes: number): { text: string; facts: string[] } {
  const facts: string[] = [];
  const out = ["# Memorie", "", "## Preferințe"];
  let i = 0;
  let size = bytes(out.join("\n"));
  while (size < targetBytes) {
    if (i % 400 === 0 && i) {
      out.push("", `## Secțiunea ${i / 400}`);
      size += bytes(`\n\n## Secțiunea ${i / 400}`);
    }
    const fact = `- Fapt ${String(i).padStart(5, "0")}: echipa preferă rapoarte scurte în română, cu diacritice șțăîâ 🚀 și termene clare.`;
    facts.push(fact);
    out.push(fact);
    size += bytes(fact) + 1;
    i += 1;
  }
  return { text: out.join("\n"), facts };
}

test("an index within the budget is returned unchanged", () => {
  const index = "## Decisions\nBot name is Jarvis.\n";
  const r = memoryIndexExcerpt(index, { budgetBytes: 1000, related: "anything" });
  assert.equal(r.text, index);
  assert.equal(r.reduced, false);
  assert.equal(r.shownBytes, bytes(index));
});

test("a larger index is reduced to whole lines in their original order, within the byte budget", () => {
  const { text, facts } = bigIndex(300_000);
  const budget = 40_000;
  const r = memoryIndexExcerpt(text, { budgetBytes: budget, related: "" });
  assert.equal(r.reduced, true);
  assert.ok(bytes(r.text) <= budget, `excerpt ${bytes(r.text)} bytes exceeds ${budget}`);
  assert.ok(bytes(r.text) > budget * 0.9, `the budget is mostly used (${bytes(r.text)} of ${budget})`);
  const sourceLines = new Set(text.split("\n"));
  const shown = r.text.split("\n").slice(1); // the first line says how much is shown
  const numbers: number[] = [];
  for (const line of shown) {
    if (!line || line.startsWith("[… ")) continue;
    assert.ok(sourceLines.has(line), `a line was cut or changed: ${line.slice(0, 60)}`);
    const m = line.match(/Fapt (\d{5})/);
    if (m) numbers.push(Number(m[1]));
  }
  assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b), "original order kept");
  // With nothing related, the newest facts are the ones shown, the last one included.
  assert.ok(shown.includes(facts.at(-1)));
  assert.ok(!shown.includes(facts[0]));
  // Headings show the index's shape; the omitted stretch is marked; the header says how much.
  assert.ok(shown.includes("## Preferințe"));
  assert.ok(shown.some((l: string) => /^\[… [\d,]+ lines of the index not shown …\]$/.test(l)));
  assert.match(r.text.split("\n")[0], /^\[Part of the memory index: [\d,]+ lines of [\d,]+ lines \(\d+ KB of \d+ KB\)/);
  assert.ok(r.shownLines < r.totalLines);
});

test("the lines related to the conversation are kept even when they are old", () => {
  const { text } = bigIndex(300_000);
  const special = "- Facturile clientului Zephyrion se trimit lunar pe adresa contabilitate.";
  const lines = text.split("\n");
  lines.splice(5, 0, special); // near the top: never reached by the newest lines
  const r = memoryIndexExcerpt(lines.join("\n"), { budgetBytes: 30_000, related: "Ana: unde trimitem facturile pentru Zephyrion?" });
  assert.ok(r.text.split("\n").includes(special));
  assert.ok(bytes(r.text) <= 30_000);
});

test("a line longer than what is left is skipped, never cut", () => {
  const huge = `- ${"ă".repeat(20_000)}`; // 40 KB alone
  const index = ["## A", "- short one", huge, "- short two"].join("\n");
  const r = memoryIndexExcerpt(index, { budgetBytes: 5_000, related: "" });
  assert.ok(bytes(r.text) <= 5_000);
  assert.ok(!r.text.includes("ăăă"));
  assert.ok(r.text.includes("- short one") && r.text.includes("- short two"));
  assert.ok(r.text.includes(omittedMarker(1)));
});

test("a budget too small for any line shows a plain note, never a broken index", () => {
  const r = memoryIndexExcerpt("x".repeat(5_000), { budgetBytes: 100 });
  assert.equal(r.reduced, true);
  assert.ok(bytes(r.text) <= 100);
  assert.equal(r.shownLines, 0);
});

test("the review prompt stays well under one argument's limit with a 300 KB index and a multi-byte transcript", () => {
  const { text } = bigIndex(300_000);
  const transcript = "Ana: 🚀 ".repeat(4_000); // over 16,000 characters, four-byte emoji
  const topics = Array.from({ length: 2_000 }, (_, i) => `subiect-${i}-cu-un-nume-lung`);
  const prompt = buildMemoryReviewPrompt({
    snapshot: { index: text, topics, usage: { used: text.length } },
    transcript, channelName: "test", preamble: "Admin permission bypass for THIS attempt: **disabled**.\n",
  });
  assert.ok(bytes(prompt) <= REVIEW_PROMPT_MAX_BYTES, `prompt is ${bytes(prompt)} bytes`);
  assert.ok(bytes(prompt) < ARG_MAX_ONE - 30_000);
  assert.match(prompt, /^Admin permission bypass/);
  assert.match(prompt, /Only part of the saved memory is shown above/);
  assert.match(prompt, /replace only text you can see here/);
  assert.match(prompt, /\[Part of the memory index:/);
  assert.match(prompt, /…and \d+ more topic files not listed/);
  assert.match(prompt, /earlier messages omitted/);
  assert.match(prompt, /prefer "Nothing to save\." over noise\.$/);
});

test("a small index gives today's prompt: whole, with no partial-index note", () => {
  const prompt = buildMemoryReviewPrompt({
    snapshot: { index: "## Decisions\nBot name is Jarvis.\n", topics: ["deploys"], usage: { used: 30 } },
    transcript: "Alex: call it Jarvis", channelName: "ops",
  });
  assert.match(prompt, /^You are the channel-memory reviewer for the Slack conversation "ops"/);
  assert.match(prompt, /Current memory index \(30 chars; uncapped storage\):\n## Decisions\nBot name is Jarvis\.\n\nTopic files: memory\/deploys\.md\n\n/);
  assert.doesNotMatch(prompt, /Only part of the saved memory/);
  assert.doesNotMatch(prompt, /Part of the memory index/);
});
