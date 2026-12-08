// Slack stores the `text` of chat.postMessage in pieces of about 4,000 characters: a longer text
// becomes several messages, cut by Slack with no regard for code fences, so every piece after the
// first loses the code block. The chunked poster (src/slack/util.js) therefore never hands Slack
// a text Slack would cut, and makes each cut itself. The fake client below stores a posted text
// the way Slack does, so a poster that sends too much fails here the way it failed in a thread.
import test from "node:test";
import assert from "node:assert/strict";

import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

const { postChunkedReply, MAX_SLACK_POST_CHARS, MAX_SLACK_CHARS } = await import("../src/slack/util.js");
const { startProgress } = await import("../src/slack/progress.js");

const SLACK_STORED = 4000;

type Post = { text?: string; blocks?: unknown[] };

/** One posted text as Slack stores it: pieces of at most 4,000 characters, cut at a line end. */
function storedAs(text: string): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > SLACK_STORED) {
    const at = rest.lastIndexOf("\n", SLACK_STORED);
    const cut = at > 0 ? at : SLACK_STORED;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(at > 0 ? cut + 1 : cut);
  }
  pieces.push(rest);
  return pieces;
}

function slackLikeClient() {
  const sent: string[] = [];
  const stored: string[] = [];
  const appends: Array<{ markdown_text?: string }> = [];
  let stop: { markdown_text?: string } | null = null;
  const post = async (payload: Post) => {
    const text = payload.blocks?.length ? "" : payload.text || "";
    if (!text) return;
    sent.push(text);
    stored.push(...storedAs(text));
  };
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload: { markdown_text?: string }) => { appends.push(payload); },
    stop: async (payload: { markdown_text?: string }) => { stop = payload; },
  };
  const client = {
    apiCall: async () => {},
    chatStream: () => streamer,
    chat: { postMessage: post, update: async () => {}, delete: async () => {} },
  };
  return { client, sent, stored, appends, head: () => appends.map((p) => p.markdown_text || "").join("") + (stop?.markdown_text || "") };
}

function jsonAnswer(size = 30_000): string {
  const lines = ["{"];
  for (let i = 0; lines.join("\n").length < size; i++) lines.push(`  "key${String(i).padStart(5, "0")}": { "name": "item ${String(i).padStart(5, "0")}", "price": ${i} },`);
  lines.push('  "end": true', "}");
  return lines.join("\n");
}

/** Every `"keyNNNNN"` line of one stored message must sit between an opening and a closing fence. */
function assertCodeStaysInBlocks(message: string, label: string) {
  let open = false;
  for (const line of message.split("\n")) {
    if (/^\s*```/.test(line)) { open = !open; continue; }
    if (/^\s*"key\d{5}"/.test(line)) assert.ok(open, `${label}: a JSON line is outside a code block: ${line.slice(0, 40)}`);
  }
  assert.equal(open, false, `${label}: every code block is closed in the message that opened it`);
}

test("a long fenced answer is posted in messages Slack stores whole, each with its own code block", async () => {
  const code = jsonAnswer();
  const fake = slackLikeClient();
  await postChunkedReply(fake.client, "C1", "111.222", `Here is the JSON:\n\n\`\`\`\n${code}\n\`\`\`\n\nDone.`, "stats line");

  assert.ok(fake.sent.length > 3, "the answer takes several messages");
  for (const text of fake.sent) assert.ok(text.length <= SLACK_STORED, `a posted text of ${text.length} characters would be cut by Slack`);
  assert.deepEqual(fake.stored, fake.sent, "Slack stored exactly what the gateway sent, piece for piece");
  fake.stored.forEach((message, index) => assertCodeStaysInBlocks(message, `message ${index + 1}`));

  const keys = fake.stored.join("\n").match(/"key\d{5}"/g) || [];
  assert.equal(keys.length, (code.match(/"key\d{5}"/g) || []).length, "no line was lost or repeated at a cut");
  assert.ok(fake.stored.at(-1)?.endsWith("stats line"), "the stats line still rides the last message");
});

test("the stats line moves to its own message when it would push the last chunk past one stored message", async () => {
  const body = `${"x".repeat(79)}\n`.repeat(Math.floor(MAX_SLACK_POST_CHARS / 80)).trimEnd();
  const footer = "f".repeat(SLACK_STORED - body.length);
  const fake = slackLikeClient();
  await postChunkedReply(fake.client, "C1", "111.222", body, footer);
  assert.deepEqual(fake.sent, [body, footer]);
  assert.deepEqual(fake.stored, fake.sent);
});

test("a very long answer is still bounded, and says it was cut", async () => {
  const fake = slackLikeClient();
  await postChunkedReply(fake.client, "C1", "111.222", `${"word ".repeat(15)}\n`.repeat(2_000));
  assert.equal(fake.sent.length, 18);
  assert.ok(fake.sent.at(-1)?.includes("(truncated)"));
  for (const text of fake.sent) assert.ok(text.length <= SLACK_STORED);
});

test("the follow-ups of a streamed answer that passed the stream cap keep the code block in every stored message", async () => {
  const code = jsonAnswer(24_000);
  const original = `Here is the JSON:\n\n\`\`\`json\n${code}\n\`\`\`\n\nDone.`;
  const fake = slackLikeClient();
  const progress = startProgress("stream", fake.client, "C_SPLIT", "111.000", { isDM: true, teamId: "T1", dir: null });
  for (const delta of original.split(/(?<=\n)/)) progress.onDelta(delta);
  await progress.finalize({ content: original, durationMs: 5, usage: {} });

  assert.ok(fake.head().length <= MAX_SLACK_CHARS + 200, "the head is one streamed message");
  const followUps = fake.stored.filter((text) => text.includes('"key'));
  assert.ok(followUps.length >= 3, "the rest of the answer takes several posted messages");
  assert.deepEqual(fake.stored, fake.sent, "no posted text was long enough for Slack to cut");
  followUps.forEach((message, index) => assertCodeStaysInBlocks(message, `follow-up ${index + 1}`));
});

test("an answer that arrives as one piece after a short narration is delivered whole below it, in code blocks", async () => {
  // A harness that streams one sentence and then hands over the entire answer at once: the piece
  // that would cross the stream cap is not streamed, so the full answer is posted below the head.
  const code = jsonAnswer(20_000);
  const answer = `\`\`\`json\n${code}\n\`\`\`\n\nDone.`;
  const fake = slackLikeClient();
  const progress = startProgress("stream", fake.client, "C_SPLIT2", "112.000", { isDM: true, teamId: "T1", dir: null });
  progress.onDelta("I will write the array now.\n\n");
  progress.onDelta(answer);
  await progress.finalize({ content: answer, durationMs: 5, usage: {} });

  const followUps = fake.stored.filter((text) => text.includes('"key'));
  assert.ok(followUps.length >= 3);
  assert.deepEqual(fake.stored, fake.sent);
  followUps.forEach((message, index) => assertCodeStaysInBlocks(message, `follow-up ${index + 1}`));
  const keys = followUps.join("\n").match(/"key\d{5}"/g) || [];
  assert.equal(keys.length, (code.match(/"key\d{5}"/g) || []).length, "the whole answer is there once");
});
