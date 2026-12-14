// CONV-HISTORY-TOOLS-04 Codex (live QA 2026-12-14, failed twice): a member asked the agent to
// "read the history of channel <id>" for a private channel they are not in. Nothing leaked, but
// Codex went straight to the person's Composio Slack account and reported only that result (once
// blaming the Network switch), never saying that the gateway's history tool reads only this
// conversation. Every chat system's resolved reading page, and the tool's own description, must
// say the boundary first, then the honest result of the person's own account, and never a cause
// no tool reported.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { resolvedGuideFiles } = await load("../src/gateway/guide.js");
const { PLATFORM_IDS } = await load("../src/platforms/registry.js");
const flat = (text: string) => text.replace(/\s+/g, " ");

const BOUNDARY = /Asked to read another conversation, say the boundary first\.\*\* Say plainly in your answer that the gateway's `conversation_history` reads only this conversation, whatever else you try\./;
const OWN_ACCOUNT = /Then, if the person's own connected account can reach it, try that and report honestly what it returned \(the messages, not a member, rate-limited, nothing found\)\./;
const NO_INVENTED_CAUSE = /Never give the Network switch or a missing permission as the reason unless a tool actually said so\./;

for (const platform of PLATFORM_IDS as string[]) {
  test(`${platform}: the resolved reading page says the history tool's boundary before anything else is tried`, async () => {
    const files = await resolvedGuideFiles(platform);
    const entry = files.get("references/reading.md");
    assert.ok(entry, `${platform} ships a reading page`);
    const text = flat(await readFile(entry.src, "utf8"));
    assert.match(text, BOUNDARY, platform);
    assert.match(text, OWN_ACCOUNT, platform);
    assert.match(text, NO_INVENTED_CAUSE, platform);
    assert.ok(text.search(BOUNDARY) < text.search(OWN_ACCOUNT), `${platform}: the boundary comes before the account`);
  });
}

test("the Slack reading page puts the boundary before the Composio account choice", async () => {
  const text = flat(await readFile(new URL("../src/gateway/gateway-usage/references/reading.md", import.meta.url), "utf8"));
  const boundary = text.search(BOUNDARY), account = text.indexOf("choose the Composio account");
  assert.ok(boundary >= 0 && account >= 0 && boundary < account);
});

// The listing golden (test/gateway-tool-listing-base.test.ts holds it equal to what tools/list
// answers) carries every chat system's description of the tool.
test("conversation_history's description leads with its boundary", async () => {
  const base = JSON.parse(await readFile(new URL("./fixtures/gateway-tool-listing-base.json", import.meta.url), "utf8"));
  const listed = Object.entries(base.tools as Record<string, { name: string; description: string }>)
    .filter(([, tool]) => tool.name === "conversation_history");
  assert.ok(listed.length >= 1, "the tool is listed");
  for (const [key, tool] of listed) {
    assert.match(tool.description, /^Reads only THIS [^.]+ conversation \(the one you're replying in\), never another one: asked to read another conversation, say so in your answer whatever else you try, and never blame the Network switch or a permission no tool reported\. /, key);
  }
});
