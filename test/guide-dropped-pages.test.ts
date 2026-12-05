// A reference page a chat system does not get must not be advertised there either. The
// clarification-questions page describes `ask_questions`, a tool only Slack registers, so it is
// dropped on Microsoft Teams and Google Chat; and the SKILL.md index never keeps a capability-map
// row whose reference file was not materialized for the channel's chat system.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { applyGatewayGuide, pruneGuideIndex, resolvedGuideFiles } = await load("../src/gateway/guide.js");
const { PLATFORM_IDS } = await load("../src/platforms/registry.js");

async function materialize(platform: string) {
  const root = tempDir("cg-guide-dropped-");
  const cwd = path.join(root, "channel");
  await mkdir(cwd, { recursive: true });
  await applyGatewayGuide(cwd, { platform });
  const dir = path.join(cwd, ".claude", "skills", "gateway-usage");
  return { dir, skill: readFileSync(path.join(dir, "SKILL.md"), "utf8"), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("the questions page ships on Slack and is dropped on Teams and Google Chat", async () => {
  assert.ok((await resolvedGuideFiles("slack")).has("references/questions.md"));
  for (const platform of ["msteams", "googlechat"]) {
    assert.equal((await resolvedGuideFiles(platform)).has("references/questions.md"), false, platform);
    const guide = await materialize(platform);
    try {
      assert.equal(existsSync(path.join(guide.dir, "references", "questions.md")), false, `${platform}: no questions page`);
      assert.doesNotMatch(guide.skill, /references\/questions\.md/, `${platform}: nothing points at it`);
      assert.doesNotMatch(guide.skill, /prefer its interactive\s+question card/, `${platform}: the Slack-only card is not taught`);
      // What remains true everywhere stays: ask in the conversation, approvals use request_approval.
      assert.match(guide.skill, /ask your clarification questions in the conversation/);
      assert.match(guide.skill, /`request_approval`, following `references\/approvals\.md`/);
    } finally { await guide.cleanup(); }
  }
  const slack = await materialize("slack");
  try {
    assert.ok(existsSync(path.join(slack.dir, "references", "questions.md")));
    assert.match(slack.skill, /prefer its interactive\s+question card or form\. Read `references\/questions\.md` first/);
    assert.match(slack.skill, /\| `references\/questions\.md` \| `gateway` → `ask_questions`/);
  } finally { await slack.cleanup(); }
});

test("no chat system's SKILL.md names a reference file that was not materialized", async () => {
  for (const platform of PLATFORM_IDS) {
    const guide = await materialize(platform);
    try {
      const shipped = new Set(readdirSync(path.join(guide.dir, "references")).map((name) => `references/${name}`));
      const named = [...new Set(guide.skill.match(/references\/[A-Za-z0-9._-]+\.md/g) || [])];
      assert.ok(named.length > 10, `${platform}: the index still lists its pages`);
      assert.deepEqual(named.filter((rel) => !shipped.has(rel)), [], `${platform}: dangling index entries`);
    } finally { await guide.cleanup(); }
  }
  // Slack ships every page, so its index is the source's, row for row.
  const slack = await materialize("slack");
  try {
    for (const rel of ["tables", "charts", "canvases", "questions", "code-channels"]) assert.match(slack.skill, new RegExp(`\\| \`references/${rel}\\.md\``));
  } finally { await slack.cleanup(); }
});

test("index pruning removes only table rows whose reference file is absent", () => {
  const present = new Set(["references/a.md", "references/b.md"]);
  const source = ["Read `references/gone.md` first.", "| x | `references/a.md` | t |", "| y | `references/gone.md` | t |",
    "  | z | `references/a.md` and `references/gone.md` | t |", "| heading | Read | Key |", "| --- | --- | --- |", "end"].join("\n");
  assert.equal(pruneGuideIndex(source, present), ["Read `references/gone.md` first.", "| x | `references/a.md` | t |", "| heading | Read | Key |", "| --- | --- | --- |", "end"].join("\n"));
});
