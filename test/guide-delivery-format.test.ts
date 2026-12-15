// JSON and manifests are delivered as copyable fenced code blocks on every chat system: rule 1 of
// the shipped manual says so everywhere, the sentence that routes a form to `ask_questions` is
// kept exactly where a question form can be answered (it names a tool and a page that exist only
// there), and Slack's file-sharing page does not send such text to a snippet upload instead.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { applyGatewayGuide } = await load("../src/gateway/guide.js");
const { platformSupports } = await load("../src/platforms/registry.js");

async function materialize(platform: string) {
  const root = tempDir("cg-guide-format-");
  const cwd = path.join(root, "channel");
  await mkdir(cwd, { recursive: true });
  await applyGatewayGuide(cwd, { platform });
  const dir = path.join(cwd, ".claude", "skills", "gateway-usage");
  const read = (rel: string) => readFileSync(path.join(dir, rel), "utf8");
  return { skill: read("SKILL.md"), replies: read(path.join("references", "writing-replies.md")), cleanup: () => rm(root, { recursive: true, force: true }) };
}

const JSON_RULE = /\*\*Deliver JSON and manifests directly in fenced code blocks by default\.\*\*/;
const FORM_SENTENCE = /A request for a \*\*form\*\* \("formular", survey, questionnaire\) is NOT a request for JSON: post a\s+real `ask_questions` card/;

test("every chat system's manual carries the JSON/manifest rule; the form sentence follows questionForms", async () => {
  for (const platform of ["slack", "msteams", "googlechat"]) {
    const guide = await materialize(platform);
    try {
      assert.match(guide.skill, JSON_RULE, platform);
      assert.match(guide.skill, /language tag \(`json`, `yaml`, …\) and include the complete requested content/, platform);
      assert.match(guide.skill, /an explicit delivery-format\s+request\s+always wins/, platform);
      assert.match(guide.skill, /No long\s+logs, unsolicited file dumps, or step-by-step narration/, platform);
      // Rule 1 is still rule 1, and the rule count is unchanged.
      assert.match(guide.skill, /1\. \*\*Keep it short and write standard Markdown\.\*\*[\s\S]*?Deliver JSON and manifests[\s\S]*?\n2\. \*\*Tag people/, platform);
      if (platformSupports(platform, "questionForms") === true) assert.match(guide.skill, FORM_SENTENCE, platform);
      else assert.doesNotMatch(guide.skill, /is NOT a request for JSON/, platform);
      assert.doesNotMatch(guide.skill, /<!--/, `${platform}: no marker leaks`);
      assert.doesNotMatch(guide.replies, /<!--/, `${platform}: no marker leaks on the replies page`);
    } finally { await guide.cleanup(); }
  }
});

// The catalog listing (name + description) is the one part of the manual an engine that opens a
// skill only on demand always sees, and a long description is cut there (Claude Code cut this one
// after "clarification questions,", ~540 characters). The form trigger therefore sits in the
// description's first 400 characters, wherever a question form can be answered, and nowhere else.
const { parseFrontmatter } = await load("../src/gateway/skills/frontmatter.js");
const FORM_TRIGGER = /A request for a form, survey or questionnaire gets a real question card \(`gateway` → `ask_questions`\), not a file/;
test("the manual's description names the form trigger early, only where question forms work", async () => {
  for (const platform of ["slack", "msteams", "googlechat"]) {
    const guide = await materialize(platform);
    try {
      const description = String(parseFrontmatter(guide.skill).data.description || "");
      assert.match(description, /operating manual for every ChannelGate turn/, `${platform}: the description parses`);
      if (platformSupports(platform, "questionForms") === true) {
        const at = description.search(FORM_TRIGGER);
        assert.ok(at >= 0, `${platform}: the description routes a form to ask_questions: ${description}`);
        assert.ok(at < 400, `${platform}: the form trigger starts within the first 400 characters (at ${at})`);
      } else {
        assert.doesNotMatch(description, /questionnaire|ask_questions/, platform);
      }
      assert.doesNotMatch(description, /<!--/, `${platform}: no marker leaks into the description`);
    } finally { await guide.cleanup(); }
  }
});

test("Slack's file page keeps manifests out of the snippet upload", async () => {
  const guide = await materialize("slack");
  try {
    assert.match(guide.replies, /\*\*Text you generate that isn't on disk\*\*[^\n]*\n[^\n]*\n- \*\*JSON, YAML and manifests the person will paste are not such text\.\*\* They stay in a fenced\s+code block in the reply \(rule 1 of the skill\), not a snippet or a file, unless they asked for a\s+file\./);
  } finally { await guide.cleanup(); }
});
