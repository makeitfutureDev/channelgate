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
  const card = read("src/platforms/queue-choice.ts");
  assert.match(queue, /runQueue\.acquire\(runKey[\s\S]*postQueuedMessageControls\(/, "the queue slot is taken before the card is posted");
  // Since the shared card (0.7.3), Slack posts the core's queuedCard, whose line says no action is needed.
  assert.match(choice, /renderUiBlocks\(queuedCard\(/);
  assert.match(card, /QUEUED_CARD_LINE = "[^"]*pick it up automatically — no action needed/);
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

test("the parity pages record Added to queue on Teams and Google Chat, because both post the shared card", () => {
  const card = read("src/platforms/queue-choice.ts");
  assert.match(card, /export function queuedCard\([^)]*\{ acknowledge = true(?:, merge = false)? \}/, "Added to queue is on unless a caller leaves it out");
  for (const file of ["src/platforms/msteams/queue-controls.js", "src/platforms/googlechat/queue-controls.js"]) {
    assert.match(read(file), /queuedCard\(position, queueRef\(queuedEvent\)\)/, `${file} posts the card with Added to queue`);
  }
  for (const [name, text] of [["TEAMS-PARITY.md", teams], ["GOOGLE-CHAT-PARITY.md", gchat]]) {
    const shared = text.split("## Shared with every chat system")[1].split("\n## ")[0];
    const row = shared.split("\n").find((line) => line.startsWith("| Busy-thread message |"));
    assert.ok(row, `${name} lists the busy-thread message among the shared behaviours`);
    assert.match(row, /queued automatically[\s\S]*Added to queue[\s\S]*Steer Conversation[\s\S]*Cancel Request/, name);
    const gaps = text.split("## Remaining gaps")[1].split("\n## ")[0];
    assert.doesNotMatch(gaps, /Busy-thread|Added to queue/, `${name} no longer lists the busy-thread card as a gap`);
  }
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

test("the parity pages list Slack's in-message runtime selectors, which only Slack's intake parses", () => {
  // Slack reads `:shortcut [:effort]` / `:low|:mid|:high` from an ordinary message; outside src/slack
  // only `/fork` parses a shortcut, and only where the adapter declares forkShortcuts.
  assert.match(read("src/slack/turn/runtime-selection.ts"), /parseModelShortcut\(prompt\)/);
  for (const file of ["src/platforms/ingest.js", "src/platforms/conversation-turn.ts", "src/gateway/message-flow.ts", "src/gateway/chat-feature.ts"]) {
    assert.doesNotMatch(read(file), /parseModelShortcut|effortShortcut/, `${file} does not parse runtime selectors`);
  }
  assert.doesNotMatch(read("src/platforms/msteams.js"), /forkShortcuts/, "Teams leaves forkShortcuts at its default (false)");
  assert.match(read("src/platforms/googlechat.js"), /forkShortcuts: true/);
  for (const [name, text] of [["TEAMS-PARITY.md", teams], ["GOOGLE-CHAT-PARITY.md", gchat]]) {
    const section = text.split("## Typed commands only Slack has")[1].split("\n## ")[0];
    const row = section.split("\n").find((line) => line.startsWith("| `@agent :shortcut [:effort] <message>`"));
    assert.ok(row, `${name} lists the in-message runtime selectors`);
    assert.match(row, /:low\\\|:mid\\\|:high/, name);
    assert.match(row, /\/model/, name);
  }
  assert.match(teams, /`\/fork :shortcut <message>` is refused with the `\/model` hint/);
  assert.match(gchat, /`\/fork :shortcut \[:effort\] <message>` does work here/);
});
