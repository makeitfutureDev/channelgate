// Read-only mode steers to the agent's own file tools: a shell command asks for approval in this
// mode, so "list the files, find TODO" must not start with one, and a file in an additional folder
// is named by its full path. The sentence rides every attempt's posture facts (both harnesses,
// every turn); it stays out of the managed instruction block, whose worst case is held at its byte
// ceiling (test/folders-generator-paths.test.js). It names no harness and no tool.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { READ_ONLY_FILE_TOOLS } = await load("../src/gateway/modes.js");
const { gatewayInstructionsBlock } = await load("../src/gateway/folders.js");
const { postureSwitchesNote } = await load("../src/gateway/runtime-access.js");

const SENTENCE = "List, search and read files with your own file listing, search and read tools, not a shell command (which asks for approval here), and name a file in an additional folder by its full path.";

test("a Read-only attempt with Auto off is told to use the file tools and full paths", () => {
  assert.equal(READ_ONLY_FILE_TOOLS, SENTENCE);
  const note = postureSwitchesNote("read", false);
  assert.ok(note.includes(`require approval. ${SENTENCE} These are this conversation's current switches`), note);
});

test("other modes, Auto on and the managed block do not carry it, and it names no harness or tool", () => {
  for (const [mode, auto] of [["worker", false], ["admin", true], ["read", true]] as const) assert.ok(!postureSwitchesNote(mode, auto).includes(SENTENCE), `${mode}/${auto}`);
  assert.ok(!gatewayInstructionsBlock({ allowBash: false, autoMode: false }).includes(SENTENCE));
  assert.doesNotMatch(SENTENCE, /\b(claude|codex|Bash|Glob|Grep|ls)\b/i);
});

test("the manual's mode page says the same", () => {
  const page = readFileSync(new URL("../src/gateway/gateway-usage/references/administration.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  assert.match(page, /In Read-only, list, search and read files with your own file tools, not a shell command \(a shell command asks for approval there\), and name a file in an additional folder by its full path\./);
});
