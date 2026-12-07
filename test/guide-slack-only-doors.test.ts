// Shared manual pages name Slack-only doors only on Slack. The mentions page sent Microsoft Teams
// and Google Chat people to Slack App Home for the mention and voice-clip toggles; the messages
// page lost Slack's `slack` toolkit slug and the table/snippet tool names when it was made
// neutral. Each now keeps the Slack text on a `<!--platform:slack-->` line, rendered here with the
// real resolver on every chat system.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { applyGatewayGuide } = await load("../src/gateway/guide.js");

async function page(platform: string, rel: string): Promise<string> {
  const root = tempDir("cg-guide-slack-doors-");
  try {
    const cwd = path.join(root, "channel");
    await mkdir(cwd, { recursive: true });
    await applyGatewayGuide(cwd, { platform });
    return await readFile(path.join(cwd, ".claude", "skills", "gateway-usage", rel), "utf8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the mention and voice-clip toggles name Slack App Home only on Slack", async () => {
  const slack = await page("slack", "references/mentions.md");
  assert.equal(slack.match(/App Home → \*\*Help & settings\*\*/g)?.length, 2);
  for (const platform of ["msteams", "googlechat"]) {
    const text = await page(platform, "references/mentions.md");
    assert.doesNotMatch(text, /App Home/, `${platform} must not offer Slack App Home`);
    assert.match(text, /`\/my mentions on\|off` on every chat system/);
    assert.match(text, /`\/my voice-clips on\|off` on every chat system/);
    assert.doesNotMatch(text, /<!--platform:/);
  }
});

test("the messages page keeps Slack's toolkit slug and rich-reply tools on Slack only", async () => {
  const slack = await page("slack", "references/messages.md");
  assert.match(slack, /toolkit slug is `slack`/);
  assert.match(slack, /`post_table`/);
  assert.match(slack, /`upload_snippet`/);
  assert.match(slack, /references\/charts\.md/);
  assert.match(slack, /references\/tables\.md/);
  for (const platform of ["msteams", "googlechat"]) {
    const text = await page(platform, "references/messages.md");
    assert.match(text, /entry of\s+this chat system's toolkit/);
    assert.doesNotMatch(text, /`slack`|post_table|references\/charts\.md|references\/tables\.md/,
      `${platform} must not name Slack's slug or a dropped page`);
    assert.doesNotMatch(text, /<!--platform:/);
  }
});

test("manager wording names every Who can manage it value, the older-channel default included", async () => {
  const text = await page("slack", "references/administration.md");
  assert.match(text, /approved members \(the default for new channels\), a listed set, or admins\s+only \(older channels without the setting\)/);
});
