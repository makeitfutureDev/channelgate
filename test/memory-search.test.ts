// Channel recall: what search_channel_memory finds and in what order. The search reads the
// conversation's own Markdown on every call (no index): MEMORY.md one saved line at a time, topic
// files and the work folder's documents one passage at a time.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { searchChannelMemory, searchChannelRecall, readChannelMemorySource, recallText }: any = await import("../src/gateway/memory-search.ts");
const { queryTerms, indexChunks, blockChunks }: any = await import("../src/gateway/recall-text.ts");
const { channelDocumentChunks, FILE_SCAN_BOUNDS }: any = await import("../src/gateway/channel-file-search.ts");

async function folder(t: any, files: Record<string, string>): Promise<string> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "cg-recall-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
    await writeFile(path.join(cwd, name), content);
  }
  return cwd;
}

// The conversation the search was reworked for: a recurring recipe that lives in a journal file,
// saved to memory in other words than the ones a later request uses.
const JOURNAL = {
  "MEMORY.md": "# Channel memory\n\n## People & preferences\n- Meals are logged in Food_Journal.md every day.\n\n## Decisions\n- Shake-ul obișnuit: 30 g pudră proteică, 200 ml lapte, o banană → [[nutrition]]\n",
  "memory/nutrition.md": "# Nutrition\n\n## Targets\nDaily protein target is 160 g.\n\n## Rețete\nRețeta de shake: pudră proteică 30 g, lapte 200 ml, banană.\n",
  "Food_Journal.md": "# Food journal\n\n## 2026-11-24\nMic dejun: shake ca de obicei\n- 30 g whey\n- 200 ml lapte\n\nPrânz: pui cu orez.\n",
};

test("Markdown stays canonical: a topic passage is found, read back by its source, and nothing else is readable", async (t) => {
  const cwd = await folder(t, {
    "MEMORY.md": "# Channel memory\n\nDeployment details → [[deployments]]\n",
    "memory/deployments.md": "Production deploys happen on Friday through the release workflow.\n",
    "memory/preferences.md": "The team prefers concise answers.\n",
  });
  const hits = await searchChannelMemory(cwd, "Friday release", 5);
  assert.equal(hits[0].source, "memory/deployments.md");
  assert.equal(hits[0].partial, false);
  assert.match(hits[0].excerpt, /\[Friday\]/);
  assert.match(hits[0].excerpt, /\[release\]/);
  assert.equal(typeof hits[0].rank, "number");
  assert.equal(await readChannelMemorySource(cwd, hits[0].source), "Production deploys happen on Friday through the release workflow.\n");
  // A source is accepted as a hit prints it.
  assert.match(await readChannelMemorySource(cwd, "memory/deployments.md (line 1)"), /Production deploys/);
  assert.match(await readChannelMemorySource(cwd, "MEMORY.md:3"), /Deployment details/);
  await assert.rejects(readChannelMemorySource(cwd, "../settings.json"), /source must be/);
  await assert.rejects(readChannelMemorySource(cwd, "Food_Journal.md"), /source must be/);
});

test("a hand edit is found by the very next search", async (t) => {
  const cwd = await folder(t, { "MEMORY.md": "Old deployment uses blue.\n" });
  assert.equal((await searchChannelMemory(cwd, "blue")).length, 1);
  await writeFile(path.join(cwd, "MEMORY.md"), "New deployment uses green.\n");
  assert.equal((await searchChannelMemory(cwd, "blue")).length, 0);
  assert.equal((await searchChannelMemory(cwd, "green")).length, 1);
});

test("the memory index is searched one saved line at a time, each hit naming its line and section", async (t) => {
  const cwd = await folder(t, {
    "MEMORY.md": [
      "# Channel memory", "", "## Decisions", "- Invoices are sent on the first Monday.", "- The staging database is refreshed on Monday night.",
      "  It takes about an hour.", "", "## Environment & gotchas", "- The VPN profile expires yearly.", "",
    ].join("\n"),
  });
  const hits = await searchChannelMemory(cwd, "monday", 5);
  assert.deepEqual(hits.map((hit: any) => [hit.source, hit.line, hit.title]), [["MEMORY.md", 4, "Decisions"], ["MEMORY.md", 5, "Decisions"]]
    .sort((a: any, b: any) => hits.findIndex((h: any) => h.line === a[1]) - hits.findIndex((h: any) => h.line === b[1])));
  assert.equal(hits.length, 2, "two facts, two hits — never one hit for the whole file");
  // A wrapped line belongs to the fact above it.
  const wrapped = await searchChannelMemory(cwd, "hour", 5);
  assert.equal(wrapped.length, 1);
  assert.match(wrapped[0].excerpt, /refreshed on Monday night|\[hour\]/);
});

test("passages with every word rank first; partial matches follow and say what they lack", async (t) => {
  const cwd = await folder(t, {
    "MEMORY.md": "# Channel memory\n\nDeployment details → [[deployments]]\n",
    "memory/deployments.md": "Production deploys happen on Friday through the release workflow.\n",
    "memory/preferences.md": "The team prefers concise answers. Deploys are reviewed on Friday too.\n",
  });
  const hits = await searchChannelMemory(cwd, "Friday release", 5);
  assert.deepEqual(hits.map((hit: any) => hit.source), ["memory/deployments.md", "memory/preferences.md"]);
  assert.deepEqual(hits.map((hit: any) => hit.partial), [false, true]);
  assert.deepEqual(hits[1].missing, ["release"]);
  assert.deepEqual(hits[1].matched, ["friday"]);
  const text = recallText({ terms: ["friday", "release"], memory: hits, files: [], filesScanned: 0, filesTruncated: false }, "Friday release");
  assert.match(text, /memory\/preferences\.md \(line 1\) — .*\(no match for: release\)/);
  assert.doesNotMatch(text, /memory\/deployments\.md[^\n]*no match for/);
});

test("a word missing from memory no longer hides the fact: the journal file answers the same search", async (t) => {
  const cwd = await folder(t, JOURNAL);
  const result = await searchChannelRecall(cwd, "shake whey");
  // Memory holds the recipe in other words: shown as partial matches, never as "nothing".
  assert.ok(result.memory.length >= 2);
  assert.ok(result.memory.every((hit: any) => hit.partial && hit.missing.join() === "whey"));
  // The journal in the work folder holds both words.
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].source, "Food_Journal.md");
  assert.equal(result.files[0].kind, "file");
  assert.equal(result.files[0].partial, false);
  assert.equal(result.files[0].line, 4);
  assert.match(result.files[0].excerpt, /\[shake\].*\[whey\]/);
  const text = recallText(result, "shake whey");
  assert.match(text, /Channel memory \(read a source with read_channel_memory\):/);
  assert.match(text, /Documents in this channel's work folder[^\n]*\n• Food_Journal\.md \(line 4\)/);
  assert.doesNotMatch(text, /No single passage/, "one passage held every word");
});

test("case, diacritics, longer words and a light stem all match; a short word matches whole words only", async (t) => {
  const cwd = await folder(t, {
    ...JOURNAL,
    "memory/ideas.md": "An idea for the onboarding flow.\nThe customer id is 4411.\n",
  });
  const sources = async (query: string) => [...new Set((await searchChannelMemory(cwd, query, 10)).filter((hit: any) => !hit.partial).map((hit: any) => hit.source))].sort();
  assert.deepEqual(await sources("PUDRA proteica"), ["MEMORY.md", "memory/nutrition.md"], "diacritics and case fold");
  assert.deepEqual(await sources("shakes"), ["MEMORY.md", "memory/nutrition.md"], "a plural finds the singular");
  assert.deepEqual(await sources("retete"), ["memory/nutrition.md"], "rețete finds rețeta through the stem");
  assert.deepEqual(await sources("prote"), ["MEMORY.md", "memory/nutrition.md"], "a word of four letters or more is a prefix");
  const id = await searchChannelMemory(cwd, "id", 10);
  assert.equal(id.length, 1);
  assert.match(id[0].excerpt, /customer \[id\] is 4411/);
  assert.doesNotMatch(id[0].excerpt, /\[idea\]/);
});

test("a question's function words are left out while it has other words", () => {
  const words = (query: string) => queryTerms(query).map((term: any) => term.text);
  assert.deepEqual(words("How do we deploy on Friday?"), ["deploy", "friday"]);
  assert.deepEqual(words("care este rețeta de shake"), ["reteta", "shake"]);
  assert.deepEqual(words("what is the"), ["what", "is", "the"], "a query of nothing else is searched as asked");
  assert.deepEqual(words("thread_key  thread_key x"), ["thread", "key"], "split on punctuation, deduplicated, single letters dropped");
  assert.deepEqual(words("!!!"), []);
  assert.equal(queryTerms(Array.from({ length: 40 }, (_, at) => `word${at}`).join(" ")).length, 16);
});

test("a long topic file cannot fill the list: at most three passages of one source", async (t) => {
  const many = Array.from({ length: 12 }, (_, at) => `## Run ${at}\n${"Deploy notes for the canary. ".repeat(30)}\n`).join("\n");
  const cwd = await folder(t, { "MEMORY.md": "- Canary deploys are tracked → [[runs]]\n", "memory/runs.md": many, "memory/other.md": "The canary is yellow.\n" });
  const hits = await searchChannelMemory(cwd, "canary", 10);
  assert.equal(hits.filter((hit: any) => hit.source === "memory/runs.md").length, 3);
  assert.ok(hits.some((hit: any) => hit.source === "memory/other.md"));
  assert.ok(hits.some((hit: any) => hit.source === "MEMORY.md"));
});

test("passages: headings give context, small paragraphs stay together, long text is cut at lines", () => {
  const index = indexChunks("MEMORY.md", "# Channel memory\n\n## Decisions\n- one\n- two\n  wrapped\n\nloose line\n");
  assert.deepEqual(index.map((chunk: any) => [chunk.line, chunk.title, chunk.body]), [[4, "Decisions", "- one"], [5, "Decisions", "- two\n  wrapped"], [8, "Decisions", "loose line"]]);
  const blocks = blockChunks("file", "notes.md", "notes", "# Top\nfirst\n\nsecond\n\n## Sub\nthird\n");
  assert.deepEqual(blocks.map((chunk: any) => [chunk.line, chunk.title, chunk.body]), [[2, "notes › Top", "first\n\nsecond"], [7, "notes › Sub", "third"]]);
  const long = blockChunks("file", "big.csv", "big", Array.from({ length: 100 }, (_, at) => `row ${at},${"x".repeat(60)}`).join("\n"));
  assert.ok(long.length > 3);
  assert.ok(long.every((chunk: any) => chunk.body.length <= 1300));
  assert.equal(long[1].line, long[0].body.split("\n").length + 1, "each passage knows the line it begins on");
});

test("the work folder scan reads documents only, never hidden trees, dependencies, protected names or links", async (t) => {
  const outside = await mkdtemp(path.join(os.tmpdir(), "cg-recall-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "leak.md"), "zebra outside the folder\n");
  const cwd = await folder(t, {
    "MEMORY.md": "- zebra in memory\n",
    "memory/topic.md": "zebra in a topic\n",
    "CLAUDE.md": "zebra in the instructions\n",
    "AGENTS.md": "zebra in the instructions\n",
    "notes.md": "zebra in the notes\n",
    "docs/deep/table.csv": "animal,count\nzebra,4\n",
    "src/code.js": "const zebra = 1;\n",
    "data.json": "{\"zebra\":true}\n",
    ".git/description.md": "zebra hidden\n",
    ".claude/skills/x/SKILL.md": "zebra hidden\n",
    "node_modules/pkg/README.md": "zebra dependency\n",
    "api-token.md": "zebra protected\n",
    "binary.txt": "zebra\u0000\u0001\u0002\n",
  });
  await symlink(path.join(outside, "leak.md"), path.join(cwd, "linked.md"));
  await symlink(outside, path.join(cwd, "linked-folder"));

  const result = await searchChannelRecall(cwd, "zebra", { limit: 20 });
  assert.deepEqual(result.files.map((hit: any) => hit.source).sort(), ["docs/deep/table.csv", "notes.md"]);
  assert.equal(result.filesTruncated, false);
  assert.deepEqual(result.memory.map((hit: any) => hit.source).sort(), ["MEMORY.md", "memory/topic.md"]);
  assert.ok(!JSON.stringify(result).includes("outside the folder"));
  // Memory alone, for callers that ask for it.
  assert.deepEqual((await searchChannelRecall(cwd, "zebra", { files: false })).files, []);
});

test("the scan is bounded, and reaching a bound is reported", async (t) => {
  const files: Record<string, string> = {};
  for (let at = 0; at < 6; at++) files[`notes-${at}.md`] = `zebra note ${at}\n`;
  files["a/b/c/deep.md"] = "zebra deep\n";
  files["huge.md"] = `zebra ${"x".repeat(5000)}\n`;
  const cwd = await folder(t, files);
  const terms = queryTerms("zebra");

  const all = await channelDocumentChunks(cwd, terms);
  assert.equal(all.files, 8);
  assert.equal(all.truncated, false);

  const fewFiles = await channelDocumentChunks(cwd, terms, { ...FILE_SCAN_BOUNDS, maxFiles: 3 });
  assert.equal(fewFiles.files, 3);
  assert.equal(fewFiles.truncated, true);

  const shallow = await channelDocumentChunks(cwd, terms, { ...FILE_SCAN_BOUNDS, maxDepth: 1 });
  assert.equal(shallow.truncated, true);
  assert.ok(!shallow.chunks.some((chunk: any) => chunk.source.includes("deep.md")));

  const small = await channelDocumentChunks(cwd, terms, { ...FILE_SCAN_BOUNDS, maxFileBytes: 1000 });
  assert.equal(small.truncated, true);
  assert.ok(!small.chunks.some((chunk: any) => chunk.source === "huge.md"));

  const text = recallText({ terms: ["zebra"], memory: [], files: [], filesScanned: 3, filesTruncated: true }, "zebra");
  assert.match(text, /Only part of the work folder was searched \(3 documents\)/);
});

test("a miss says what to try next instead of only saying nothing", async (t) => {
  const cwd = await folder(t, JOURNAL);
  const miss = recallText(await searchChannelRecall(cwd, "croissant"), "croissant");
  assert.match(miss, /^No channel memory and no document in the work folder matched “croissant”\./);
  assert.match(miss, /not proof the fact was never stated/);
  assert.match(miss, /other words \(a synonym, or the word in the other language/);
  assert.match(miss, /conversation_history/);
  assert.match(miss, /do not present an estimate as the established fact/);

  assert.match(recallText(await searchChannelRecall(cwd, "!!!"), "!!!"), /^No searchable words in “!!!”\. Pass one to three distinctive words\.$/);

  // Nothing holds every word: the closest matches are shown, and so is the advice.
  const partial = recallText(await searchChannelRecall(cwd, "shake croissant", { files: false }), "shake croissant");
  assert.match(partial, /\(no match for: croissant\)/);
  assert.match(partial, /No single passage holds all of: shake, croissant\./);
  // A long query's partial match says what it holds, the shorter of the two lists.
  const long = recallText(await searchChannelRecall(cwd, "shake croissant baguette brioche", { files: false }), "shake croissant baguette brioche");
  assert.match(long, /\(matches only: shake\)/);
});

test("the retired search index table is gone and a search writes nothing to the database", async (t) => {
  const { getDb }: any = await import("../src/db/index.js");
  const db = getDb();
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'channel_memory_fts'").get(), undefined);
  const cwd = await folder(t, JOURNAL);
  const before = db.prepare("PRAGMA data_version").get().data_version;
  const changes = db.prepare("SELECT total_changes() AS n").get().n;
  await searchChannelRecall(cwd, "shake whey");
  assert.equal(db.prepare("SELECT total_changes() AS n").get().n, changes);
  assert.equal(db.prepare("PRAGMA data_version").get().data_version, before);
});
