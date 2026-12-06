// The chat-system pages describe two behaviours that are easy to misstate: Slack queues a message
// sent to a busy thread automatically (its card only offers Added to queue / Steer / Cancel), and
// the reminder Acknowledge button exists only where the conversation's cards carry buttons, which
// on Google Chat is the HTTP endpoint connection. These checks tie the docs to those code facts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel: string): string => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

const platforms = read("docs/PLATFORMS.md");
const teams = read("docs/TEAMS-PARITY.md");
const gchat = read("docs/GOOGLE-CHAT-PARITY.md");

test("Slack's busy-thread card is posted for a message that is already queued", () => {
  const queue = read("src/slack/turn/queue.ts");
  const choice = read("src/slack/busy-thread-choice.js");
  assert.match(queue, /runQueue\.acquire\(runKey[\s\S]*postQueuedMessageControls\(/, "the queue slot is taken before the card is posted");
  assert.match(choice, /already queued and will run automatically/);
  assert.match(choice, /busyThreadChoiceBlocks\(id, \{ queued: true/);
});

test("the docs never say Slack asks before queueing a busy-thread message", () => {
  for (const [name, text] of [["PLATFORMS.md", platforms], ["TEAMS-PARITY.md", teams], ["GOOGLE-CHAT-PARITY.md", gchat]]) {
    assert.doesNotMatch(text, /asks (first|before queueing)|Steer \/ Queue \/ Cancel/, name);
  }
  const row = platforms.split("\n").find((line) => line.startsWith("| Busy-thread message |"));
  assert.ok(row, "PLATFORMS.md has the busy-thread row");
  assert.equal(row.split("|").slice(2, 5).every((cell) => cell.includes("queued automatically")), true, row);
  assert.match(row, /Added to queue/);
});

test("the reminder Acknowledge button follows the buttons capability, so Google Chat qualifies Pub/Sub", () => {
  const acks = read("src/gateway/reminder-acks.ts");
  const adapter = read("src/platforms/googlechat.js");
  assert.match(acks, /platformSupports\(platformOfConversation\(conversationId\), "buttons"\)/);
  assert.match(adapter, /liveCapabilityKeys: \["buttons"/, "Google Chat buttons depend on the live connection");
  const row = platforms.split("\n").find((line) => line.startsWith("| Reminder **Acknowledge** button |"));
  assert.ok(row, "PLATFORMS.md has the reminder row");
  const gchatCell = row.split("|")[3];
  assert.match(gchatCell, /HTTP endpoint/);
  assert.match(gchatCell, /Pub\/Sub/);
  assert.match(gchat, /Acknowledge on the HTTP endpoint connection[^|]*over Pub\/Sub no button/);
});
