// HUB-01 Codex (live QA 2026-12-02): asked "What's open in #channel?" and "tell the <title> thread
// to …" in the person's own direct message, Codex opened references/reading.md and messages.md
// (the "catch up / read a thread" and "post to another channel" rows), and both pointed only at
// Composio Slack. It read channel history and posted with SLACK_SEND_MESSAGE, so no hub, no
// persona post and no outcome. Every page the model may open for those phrasings must send the
// person's own conversations to `my_conversations` first, on every chat system (since 0.7.3 one
// tool with an action; the four older names are refused).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const guideDir = fileURLToPath(new URL("../src/gateway/gateway-usage/", import.meta.url));
const guide = (rel: string) => readFile(path.join(guideDir, rel), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ");

const pages = [
  "references/reading.md",
  "references/messages.md",
  "platforms/msteams/reading.md",
  "platforms/googlechat/reading.md",
];

for (const page of pages) {
  test(`${page} routes the person's own conversations to my_conversations`, async () => {
    const text = flat(await guide(page));
    assert.match(text, /The person's own conversations come first\./);
    assert.match(text, /`my_conversations` \(actions `list`, `read` and `send`\)/, `${page} names my_conversations and its actions`);
    assert.doesNotMatch(text, /list_my_conversations|read_my_conversation|send_to_my_conversation/, `${page} names no retired tool`);
    assert.ok(text.includes("references/my-conversations.md"), `${page} points to my-conversations.md`);
  });
}

test("the reading and posting pages put the own-conversations rule before the Composio account rule", async () => {
  for (const [page, heading] of [
    ["references/reading.md", "## Other channels / workspace search"],
    ["references/messages.md", "## Posting elsewhere, scheduling, reacting"],
  ]) {
    const text = await guide(page);
    const at = text.indexOf(heading);
    assert.ok(at >= 0, `${page} keeps ${heading}`);
    const section = text.slice(text.indexOf("\n", at) + 1, at + 1200);
    const rule = section.indexOf("own conversations come first"), composio = section.indexOf("Composio");
    assert.ok(rule >= 0 && composio >= 0, `${page}: both the rule and the Composio choice are in the section`);
    assert.ok(rule < composio,
      `${page}: own-conversation rule precedes the Composio account choice`);
  }
});

test("the SKILL.md routing rows for reading and posting defer to the my-conversations row", async () => {
  const lines = (await guide("SKILL.md")).split("\n");
  const reading = lines.find((l) => l.startsWith("| Catch up / summarize / read a thread"));
  const posting = lines.find((l) => l.startsWith("| Post to another channel / DM"));
  assert.ok(reading && /own conversations/.test(reading), "reading row names the own-conversations exception");
  assert.ok(posting && /`my_conversations` action `send`/.test(posting), "posting row names my_conversations with action send");
  const own = lines.find((l) => l.startsWith("| Work with the person's other conversations"));
  assert.ok(own && /`gateway` → `my_conversations` \(`list`, `read`, `send`, `done`\)/.test(own), "the own-conversations row names the tool and its actions");
});
