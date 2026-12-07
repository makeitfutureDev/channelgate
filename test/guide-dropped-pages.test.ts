// A reference page a chat system does not get must not be advertised there either. The
// clarification-questions page describes `ask_questions`, a tool registered by the `questionForms`
// capability, so it ships on Slack and Microsoft Teams and is dropped on Google Chat while its
// connection delivers no clicks; and the SKILL.md index never keeps a capability-map row whose
// reference file was not materialized for the channel's chat system.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { applyGatewayGuide, pruneGuideIndex, resolvedGuideFiles } = await load("../src/gateway/guide.js");
const { PLATFORM_IDS, platformSupports } = await load("../src/platforms/registry.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");

async function materialize(platform: string) {
  const root = tempDir("cg-guide-dropped-");
  const cwd = path.join(root, "channel");
  await mkdir(cwd, { recursive: true });
  await applyGatewayGuide(cwd, { platform });
  const dir = path.join(cwd, ".claude", "skills", "gateway-usage");
  return { dir, skill: readFileSync(path.join(dir, "SKILL.md"), "utf8"), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("the questions page ships where a question form can be answered, and is dropped elsewhere", async () => {
  assert.ok((await resolvedGuideFiles("slack")).has("references/questions.md"));
  // Google Chat with no connection that delivers clicks: no tool, so no page.
  assert.equal(platformSupports("googlechat", "questionForms"), false);
  assert.equal((await resolvedGuideFiles("googlechat")).has("references/questions.md"), false);
  const dropped = await materialize("googlechat");
  try {
    assert.equal(existsSync(path.join(dropped.dir, "references", "questions.md")), false, "no questions page");
    assert.doesNotMatch(dropped.skill, /references\/questions\.md/, "nothing points at it");
    assert.doesNotMatch(dropped.skill, /prefer its interactive\s+question card/, "the card is not taught");
    assert.doesNotMatch(dropped.skill, /<!--if:|<!--endif-->/);
    // What remains true everywhere stays: ask in the conversation, approvals use request_approval.
    assert.match(dropped.skill, /ask your clarification questions in the conversation/);
    assert.match(dropped.skill, /`request_approval`, following `references\/approvals\.md`/);
  } finally { await dropped.cleanup(); }
  const slack = await materialize("slack");
  try {
    assert.ok(existsSync(path.join(slack.dir, "references", "questions.md")));
    assert.match(slack.skill, /prefer its interactive\s+question card or form\. Read `references\/questions\.md` first/);
    assert.match(slack.skill, /\| `references\/questions\.md` \| `gateway` → `ask_questions` when available — a real form, never Block Kit JSON or a Slack List \|/);
    const page = readFileSync(path.join(slack.dir, "references", "questions.md"), "utf8");
    assert.match(page, /It renders real Slack controls/);
    assert.match(page, /Scheduled Slack tasks can use this tool/);
    assert.doesNotMatch(page, /<!--platform:|<!--endplatform-->|Microsoft Teams|Google Chat/);
  } finally { await slack.cleanup(); }
});

test("Teams, and Google Chat over a connection that delivers clicks, get the page in their own words", async () => {
  const live = { snapshot: () => ({ connected: true }), getConnector: () => ({ platform: "googlechat", capabilities: { buttons: true, modals: true, questionForms: true } }) };
  registerTransport("googlechat", live);
  try {
    for (const [platform, name] of [["msteams", "Microsoft Teams"], ["googlechat", "Google Chat"]]) {
      assert.ok((await resolvedGuideFiles(platform)).has("references/questions.md"), platform);
      const guide = await materialize(platform);
      try {
        assert.match(guide.skill, /prefer its interactive\s+question card or form\. Read `references\/questions\.md` first/, platform);
        assert.match(guide.skill, /\| `references\/questions\.md` \| `gateway` → `ask_questions`/, platform);
        const page = readFileSync(path.join(guide.dir, "references", "questions.md"), "utf8");
        assert.match(page, new RegExp(`It renders real ${name} controls`));
        assert.match(page, /One card in the thread holds the whole form/);
        assert.match(page, /and in a scheduled task, where it\s+asks the task's creator/);
        assert.match(page, /A\s+background agent does not have it/);
        assert.match(page, /organization admin in the (conversation|space) may submit a\s+form on the requester's behalf/);
        assert.doesNotMatch(page, /Slack List|Block Kit|paged modal|Scheduled Slack tasks|<!--platform:|<!--endplatform-->/, platform);
      } finally { await guide.cleanup(); }
    }
  } finally { unregisterTransport("googlechat"); }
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

// The table, chart and composed-reply pages describe post_table, post_chart, upload_snippet and
// compose_reply, which only a chat system declaring those capabilities registers (Slack): Teams and
// Google Chat get none of the pages, and their index points at none of the tools.
test("the native table, chart and composed-reply pages ship only where those tools are registered", async () => {
  const pages = ["references/tables.md", "references/charts.md", "references/composed-replies.md", "references/canvases.md"];
  for (const platform of PLATFORM_IDS) {
    const files = await resolvedGuideFiles(platform);
    const native = platformSupports(platform, "nativeTables") && platformSupports(platform, "nativeCharts") && platformSupports(platform, "composedReplies");
    for (const rel of pages) assert.equal(files.has(rel), native, `${platform}: ${rel}`);
    const guide = await materialize(platform);
    try {
      for (const tool of ["post_table", "post_chart", "upload_snippet", "compose_reply"]) {
        if (native) assert.match(guide.skill, new RegExp(`\`gateway\` → \`${tool}\``), `${platform}: ${tool}`);
        else assert.doesNotMatch(guide.skill, new RegExp(`\`${tool}\``), `${platform}: ${tool}`);
      }
    } finally { await guide.cleanup(); }
  }
  assert.ok(platformSupports("slack", "composedReplies"));
});

test("index pruning removes only table rows whose reference file is absent", () => {
  const present = new Set(["references/a.md", "references/b.md"]);
  const source = ["Read `references/gone.md` first.", "| x | `references/a.md` | t |", "| y | `references/gone.md` | t |",
    "  | z | `references/a.md` and `references/gone.md` | t |", "| heading | Read | Key |", "| --- | --- | --- |", "end"].join("\n");
  assert.equal(pruneGuideIndex(source, present), ["Read `references/gone.md` first.", "| x | `references/a.md` | t |", "| heading | Read | Key |", "| --- | --- | --- |", "end"].join("\n"));
});
