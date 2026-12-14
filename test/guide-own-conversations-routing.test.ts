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

// THREAD-REPLAY-FILES-01 Claude (live QA 2026-12-14): in the person's own direct message, "In the
// planning thread … in #channel, read what is there …" and then "Send this request into that
// thread: …" were answered with Composio's Slack search and Slack send as the person. The post had
// no mention, so no turn ran in the thread and no outcome came back. Reading one of their threads
// and sending into it are `my_conversations`, and a post with their own account is never a request.
const NOT_A_REQUEST = /A message posted with the person's own \{\{PLATFORM\}\} account through Composio is not a request to the agent there: it brings no answer back\./;

for (const page of pages) {
  test(`${page}: a Composio post as the person is not a request to the agent in their thread`, async () => {
    const text = flat(await guide(page));
    assert.match(text, NOT_A_REQUEST, page);
    // Said inside the own-conversations rule, before the account rules.
    assert.ok(text.indexOf("own conversations come first") < text.search(NOT_A_REQUEST), page);
  });
}

test("messages.md keeps a Composio post for posting as the person or outside their conversations, and says the agent was not asked", async () => {
  const text = flat(await guide("references/messages.md"));
  assert.match(text, /For any other post \(the person asks to post as themselves, or the thread is not one of their conversations with the agent; then say in your answer that the agent there was not asked\):/);
  // The identity rules for such a post are unchanged.
  assert.match(text, /“my Slack”, “my Teams”, “my Chat” → `composio-user`/);
  assert.match(text, /“your Slack”, “your Teams”, “your Chat” → `composio-agent`/);
});

test("my-conversations.md maps reading a named thread and sending into it, and says what a Composio post is not", async () => {
  const text = flat(await guide("references/my-conversations.md"));
  assert.match(text, /"read the planning thread in #sales and tell me who shared which files" \| `list` with `channel` and `query` to find it, then `my_conversations\(\{ action: "read", id, limit\? \}\)`/);
  assert.match(text, /"send this request into that thread", "ask #sales for the pipeline"/);
  assert.match(text, /Not replaceable by a post with the person's own chat account\. A message posted through Composio's \{\{PLATFORM\}\} toolkit as the person \(`composio-user`\) is not a request to the agent there: without a mention no turn runs, and no outcome comes back here, so the request is lost\. Use that toolkit only when the person explicitly asks to post as themselves, or for a thread that is not one of their conversations with the agent, and then say in your answer that the agent there was not asked\./);
  const lines = (await guide("SKILL.md")).split("\n");
  assert.match(lines.find((l) => l.startsWith("| Post to another channel / DM")) || "", /a post with their own account is not a request to the agent there/);
  assert.match(lines.find((l) => l.startsWith("| Catch up / summarize / read a thread")) || "", /"read the planning thread in #sales"/);
});
