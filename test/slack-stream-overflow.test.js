import { test } from "node:test";
import assert from "node:assert/strict";

import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { startProgress } = await import("../src/slack/app.js");
const { continueOverflowFence, continueOverflowForSlack, fencesForMrkdwn } = await import("../src/slack/progress.js");
const { MAX_SLACK_CHARS } = await import("../src/slack/util.js");

// A streamed Slack answer stops at MAX_SLACK_CHARS on a whole-delta boundary; the rest is posted
// below it. When that cut falls inside a fenced code block, the head closes the fence and the
// remainder must reopen it, so the code on both sides of the cut stays code.

const NOTE = "\n\n…_(long answer — continued below)_";

function jsonAnswer(chars = 30_000) {
  const lines = [];
  for (let i = 0; lines.join("\n").length < chars; i++) {
    const n = String(i).padStart(5, "0");
    lines.push(`  "key${n}": { "id": ${i}, "name": "item ${n}", "tags": ["alpha", "beta", "gamma"] },`);
  }
  return `{\n${lines.join("\n")}\n  "end": true\n}`;
}

// CommonMark fences, the rule the live stream's markdown follows: backticks or tildes, closed by
// the same character at least as long with nothing after it.
function markdownBlocks(text) {
  const blocks = [];
  let open = null;
  let body = [];
  for (const line of text.split("\n")) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!open && m && !(m[1][0] === "`" && m[2].includes("`"))) { open = m[1]; body = []; continue; }
    if (open && m && m[1][0] === open[0] && m[1].length >= open.length && !m[2].trim()) {
      blocks.push(body.join("\n"));
      open = null;
      continue;
    }
    if (open) body.push(line);
  }
  return { blocks, open };
}

// Slack mrkdwn as the chunked poster writes it: a ``` line toggles a block.
function mrkdwnBlocks(text) {
  const blocks = [];
  let open = false;
  let body = [];
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) {
      if (open) blocks.push(body.join("\n"));
      else body = [];
      open = !open;
      continue;
    }
    if (open) body.push(line);
  }
  return { blocks, open };
}

// What the head shows: the streamed text, closed by its open fence's marker.
function closedHead(head) {
  const { open } = markdownBlocks(head);
  return open ? `${head}\n${open}` : head;
}

function assertContinues(original, cut, code) {
  const head = original.slice(0, cut);
  const overflow = continueOverflowFence(head, original.slice(cut));
  const shownHead = markdownBlocks(closedHead(head));
  const shownTail = markdownBlocks(overflow);
  assert.equal(shownHead.open, null, "the head ends with every fence closed");
  assert.equal(shownTail.open, null, "the remainder ends with every fence closed");
  assert.equal(shownHead.blocks.join("") + shownTail.blocks.join(""), code, `the code survives a cut at ${cut}`);
  return overflow;
}

test("a remainder cut mid-line in a code block reopens the fence with the rest of that line", () => {
  const code = jsonAnswer();
  const original = `Here is the JSON:\n\n\`\`\`json\n${code}\n\`\`\`\n\nDone.`;
  const cut = original.indexOf('"name": "item 00100"') + 9;
  const overflow = assertContinues(original, cut, code);
  assert.ok(overflow.startsWith('```json\nitem 00100"'), "the opener keeps its info string and the line continues");
  assert.ok(overflow.endsWith("```\n\nDone."), "the original closing fence closes the reopened block");
});

test("a remainder cut at a newline in a code block reopens the fence before the next line", () => {
  const code = jsonAnswer();
  const original = `Intro\n\n~~~~json\n${code}\n~~~~\nafter`;
  const cut = original.indexOf('  "key00200"');
  const overflow = assertContinues(original, cut, code);
  assert.ok(overflow.startsWith('~~~~json\n  "key00200"'), "a tilde fence reopens with the same marker length");
});

test("a cut inside a ``` block nested in a ~~~ block reopens the OUTER fence", () => {
  const inner = jsonAnswer(20_000);
  const code = `Example:\n\`\`\`json\n${inner}\n\`\`\`\nend of example`;
  const original = `Read this:\n~~~markdown\n${code}\n~~~\nThat is all.`;
  for (const cut of [original.indexOf('"key00150"') + 3, original.indexOf('  "key00151"')]) {
    const overflow = assertContinues(original, cut, code);
    assert.ok(overflow.startsWith("~~~markdown\n"), "the outer tilde fence is the one reopened");
  }
});

test("a cut inside a fence line moves that line whole", () => {
  const code = jsonAnswer(2_000);
  const original = `Intro\n\`\`\`json\n${code}\n\`\`\`\nafter the block`;
  // Inside the opener: the remainder carries the complete opener, never "on" as code.
  const opener = assertContinues(original, original.indexOf("```json") + 5, code);
  assert.ok(opener.startsWith("```json\n{"));
  // Inside the closer: the head closed the block already; the remainder starts on the next line.
  const closerAt = original.lastIndexOf("```");
  assert.equal(continueOverflowFence(original.slice(0, closerAt + 2), original.slice(closerAt + 2)), "after the block");
  // At a closer the head already carries whole, the remainder is plain prose.
  assert.equal(continueOverflowFence(original.slice(0, closerAt + 4), original.slice(closerAt + 4)), "after the block");
  // Right before the closer: the head closed the block, so no empty block is reopened for it.
  assert.equal(continueOverflowFence(original.slice(0, closerAt), original.slice(closerAt)), "after the block");
  assert.equal(continueOverflowFence("```json\n{\n}\n", "```\n\nDone."), "\nDone.");
  assert.equal(continueOverflowFence("```json\n{\n}\n", "```"), "", "nothing left to post when the closer ends the answer");
});

test("a remainder cut outside any code block is unchanged", () => {
  const original = `${"Plain prose line.\n".repeat(50)}\`\`\`\ncode\n\`\`\`\nmore`;
  for (const cut of [10, 18, original.length - 2]) {
    assert.equal(continueOverflowFence(original.slice(0, cut), original.slice(cut)), original.slice(cut));
  }
});

// Slack mrkdwn has only ``` blocks, cannot nest them and closes one at any ``` run: the Slack
// remainder rewrites a reopened block mrkdwn would misread, breaking inner ``` runs with
// zero-width spaces (the code still reads the same).
const ZWSP = /\u200b/g;

test("the Slack remainder of a ~~~ block reopens it as a ``` block", () => {
  const code = jsonAnswer(2_000);
  const original = `Intro\n~~~~json\n${code}\n~~~~\nafter`;
  const cut = original.indexOf('  "key00010"') + 5;
  const slack = continueOverflowForSlack(original.slice(0, cut), original.slice(cut));
  assert.ok(slack.startsWith('```json\ny00010"'), "a ``` opener with the same info string, the line continues");
  assert.ok(slack.endsWith("\n```\nafter"), "the closing ~~~~ becomes ```, the prose after it stays");
  const shown = mrkdwnBlocks(slack);
  assert.equal(shown.open, false);
  assert.equal(shown.blocks.length, 1);
});

test("the Slack remainder of a ``` block nested in ~~~ keeps one block and its inner fences as text", () => {
  const inner = jsonAnswer(3_000);
  const code = `Example:\n\`\`\`json\n${inner}\n\`\`\`\nend of example`;
  const original = `Read this:\n~~~markdown\n${code}\n~~~\nThat is all.`;
  const cut = original.indexOf('"key00010"') + 3;
  const slack = continueOverflowForSlack(original.slice(0, cut), original.slice(cut));
  assert.ok(slack.startsWith("```markdown\n"));
  const shown = mrkdwnBlocks(slack);
  assert.equal(shown.open, false);
  assert.equal(shown.blocks.length, 1, "the inner ``` lines no longer toggle a block");
  assert.ok(!/(^|\n)\s*```(?!markdown\n)/.test(slack.slice(slack.indexOf("\n"), slack.lastIndexOf("\n```"))), "no raw ``` inside");
  assert.equal(slack.slice(slack.lastIndexOf("\n```")), "\n```\nThat is all.");
  assert.equal(shown.blocks[0].replace(ZWSP, ""), original.slice(cut, original.indexOf("\n~~~\nThat")));
});

test("the Slack remainder of a plain ``` block is the Markdown remainder unchanged", () => {
  const code = jsonAnswer(2_000);
  const original = `Here\n\`\`\`json\n${code}\n\`\`\`\n\n- a bullet after`;
  for (const cut of [original.indexOf('"key00010"') + 3, original.indexOf('  "key00011"'), 3]) {
    const tail = original.slice(cut);
    assert.equal(continueOverflowForSlack(original.slice(0, cut), tail), continueOverflowFence(original.slice(0, cut), tail));
  }
});

function makeClient() {
  const appends = [];
  const posts = [];
  let stop = null;
  const streamer = {
    ts: "1720000000.000100",
    append: async (payload) => { appends.push(payload); },
    stop: async (payload) => { stop = payload; },
  };
  const client = {
    apiCall: async () => {},
    chatStream: () => streamer,
    chat: { postMessage: async (payload) => { posts.push(payload); }, update: async () => {}, delete: async () => {} },
  };
  return { client, appends, posts, get stop() { return stop; } };
}

// The real streamed path: deltas through onDelta, the final content through finalize, and the
// head and follow-ups read back from what Slack was sent.
async function streamAnswer(deltas, endText = "Done.") {
  const fake = makeClient();
  const progress = startProgress("stream", fake.client, "C_FENCE", "111.000", { isDM: true, teamId: "T1", dir: null });
  for (const delta of deltas) progress.onDelta(delta);
  await progress.finalize({ content: deltas.join(""), durationMs: 5, usage: {} });
  const head = fake.appends.map((p) => p.markdown_text || "").join("") + (fake.stop?.markdown_text || "");
  const followUps = fake.posts.map((p) => p.text || "").filter((t) => t.includes("```") || t.includes(endText));
  return { head, followUps };
}

for (const [label, split] of [
  ["97-character deltas (cut mid-line)", (text) => text.match(/[\s\S]{1,97}/g)],
  ["one delta per line (cut at a newline)", (text) => text.split(/(?<=\n)/)],
]) {
  test(`a streamed 30k JSON answer keeps its code block across the cap: ${label}`, async () => {
    const code = jsonAnswer();
    const original = `Here is the JSON:\n\n\`\`\`json\n${code}\n\`\`\`\n\nDone.`;
    const deltas = split(original);
    let streamedLength = 0;
    for (const d of deltas) { if (streamedLength + d.length > MAX_SLACK_CHARS) break; streamedLength += d.length; }
    const midLine = original[streamedLength - 1] !== "\n";
    assert.equal(midLine, label.includes("mid-line"), "the fixture cuts where the label says");

    const { head, followUps } = await streamAnswer(deltas);
    assert.ok(head.includes(NOTE), "the head says the answer continues");
    const headBlocks = markdownBlocks(head);
    assert.equal(headBlocks.open, null, "the streamed head closes its code block");
    assert.ok(followUps.length >= 2, "the 18k remainder is posted as chunked follow-ups");
    assert.ok(followUps[0].startsWith("```json\n"), "the first follow-up reopens the code block");
    const tail = [];
    for (const text of followUps) {
      const shown = mrkdwnBlocks(text);
      assert.equal(shown.open, false, "every follow-up balances its fences");
      tail.push(shown.blocks.join("\n"));
    }
    assert.ok(followUps.at(-1).includes("Done."), "the prose after the block stays prose at the end");
    assert.ok(!headBlocks.blocks.join("\n").includes("continued below"), "the note is not a line of the code block");
    assert.ok(head.endsWith(`\n\`\`\`${NOTE}`), "the block is closed first, then the note, and nothing after it");
    const headCode = headBlocks.blocks.join("");
    assert.equal(headCode + tail.join("\n"), code, "no code character is lost or repeated");
  });
}

// One delta larger than the whole streamed budget, with nothing streamed before it: the way Codex
// hands over an answer it did not narrate. The first message is the answer's first part.
test("an answer that arrives as one oversized delta starts its first message with its code block", async () => {
  const code = jsonAnswer();
  const original = `\`\`\`json\n${code}\n\`\`\`\n\nDone.`;
  const { head, followUps } = await streamAnswer([original]);
  assert.ok(head.startsWith("```json\n"), "the opening fence is the first thing in the message, on its own line");
  assert.equal(head.split("continued below").length, 2, "one note, under the first part");
  const headBlocks = markdownBlocks(head);
  assert.equal(headBlocks.open, null);
  assert.ok(!headBlocks.blocks.join("\n").includes("continued below"));
  const tail = [];
  for (const text of followUps) {
    const shown = mrkdwnBlocks(text);
    assert.equal(shown.open, false, "every follow-up balances its fences");
    tail.push(shown.blocks.join("\n"));
  }
  assert.equal(headBlocks.blocks.join("\n") + "\n" + tail.join("\n"), code, "no code character is lost or repeated");
});

// A narrated head, then the whole answer as one oversized delta that is not a continuation of it:
// the full answer is posted below, and a ~~~ block holding ``` lines stays ONE block there.
test("a full answer posted below a narrated head keeps a ~~~ block with inner ``` fences as one block", async () => {
  const inner = jsonAnswer(20_000);
  const nested = `Example:\n\`\`\`json\n${inner}\n\`\`\`\nend of example`;
  const answer = `~~~markdown\n${nested}\n~~~\nThat is all.`;
  const fake = makeClient();
  const progress = startProgress("stream", fake.client, "C_FENCE", "111.000", { isDM: true, teamId: "T1", dir: null });
  progress.onDelta("Let me write that out.");
  progress.onDelta(answer);
  await progress.finalize({ content: answer, durationMs: 5, usage: {} });
  const followUps = fake.posts.map((p) => p.text || "").filter((t) => t.includes("```") || t.includes("That is all."));
  assert.ok(followUps.length >= 2);
  assert.ok(!followUps.join("\n").includes("~~~"), "no tilde fence is left for mrkdwn to show as text");
  const tail = [];
  for (const text of followUps) {
    const shown = mrkdwnBlocks(text);
    assert.equal(shown.open, false, "every follow-up balances its ``` blocks");
    tail.push(shown.blocks.join("\n"));
  }
  assert.equal(tail.join("\n").replace(ZWSP, ""), nested, "the example is code throughout, its inner fences as text");
  const last = followUps.at(-1);
  assert.equal(mrkdwnBlocks(last.slice(0, last.lastIndexOf("That is all."))).open, false, "the closing prose is outside any block");
});

test("fencesForMrkdwn rewrites only the blocks mrkdwn would misread", () => {
  const plain = "Before\n\n```js\nconst a = 1;\n```\n\nAfter";
  assert.equal(fencesForMrkdwn(plain), plain);
  assert.equal(fencesForMrkdwn("~~~json\n{}\n~~~\nend"), "```json\n{}\n```\nend");
  assert.equal(fencesForMrkdwn("````md\n```js\nx\n```\n````"), "```md\n`\u200b`\u200b`js\nx\n`\u200b`\u200b`\n```");
  assert.equal(fencesForMrkdwn("a\n~~~\nopen to the end"), "a\n```\nopen to the end", "a block the text ends inside stays open");
  assert.equal(fencesForMrkdwn("```one``` is inline, not a block"), "```one``` is inline, not a block");
});

// A ~~~ block and a ``` block nested in ~~~, streamed for real: what Slack is sent below the head
// balances its ``` blocks, keeps the code (inner ``` runs only gain zero-width spaces) and leaves
// the closing prose as prose.
for (const [label, original, code, endText] of (() => {
  const json = jsonAnswer();
  const inner = jsonAnswer(20_000);
  const nested = `Example:\n\`\`\`json\n${inner}\n\`\`\`\nend of example`;
  return [
    ["~~~json answer", `Here is the JSON:\n\n~~~json\n${json}\n~~~\n\nDone.`, json, "Done."],
    ["``` block nested in ~~~", `Read this:\n~~~markdown\n${nested}\n~~~\nThat is all.`, nested, "That is all."],
  ];
})()) {
  for (const [split, deltasOf] of [
    ["97-character deltas", (text) => text.match(/[\s\S]{1,97}/g)],
    ["one delta per line", (text) => text.split(/(?<=\n)/)],
  ]) {
    test(`a streamed ${label} keeps its code block across the cap on Slack: ${split}`, async () => {
      const { head, followUps } = await streamAnswer(deltasOf(original), endText);
      assert.ok(head.includes(NOTE), "the head says the answer continues");
      const headBlocks = markdownBlocks(head);
      assert.equal(headBlocks.open, null, "the streamed head closes its code block");
      assert.ok(followUps.length >= 1);
      assert.match(followUps[0], /^```(json|markdown)\n/, "the first follow-up reopens the block as ```");
      const tail = [];
      for (const text of followUps) {
        const shown = mrkdwnBlocks(text);
        assert.equal(shown.open, false, "every follow-up balances its ``` blocks");
        tail.push(shown.blocks.join("\n"));
      }
      const last = followUps.at(-1);
      assert.ok(last.endsWith(endText) || last.includes(`\n${endText}`), "the closing prose is outside any block");
      assert.equal(mrkdwnBlocks(last.slice(0, last.lastIndexOf(endText))).open, false);
      const headCode = headBlocks.blocks.join("").replace(NOTE, "");
      assert.equal((headCode + tail.join("\n")).replace(ZWSP, ""), code, "no code character is lost or repeated");
    });
  }
}
