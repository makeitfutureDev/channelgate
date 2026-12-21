import test from "node:test";
import assert from "node:assert/strict";
import {
  isIgnorable,
  isPendingCommand,
  isStopCommand,
  mentionsBot,
  parseSlashCommand,
  parseSudoCommand,
  stripMentions,
} from "../src/slack/message-normalize.js";

test("message controls normalize case, spacing, and trailing punctuation", () => {
  assert.equal(isStopCommand("  Please   STOP! "), true);
  assert.equal(isStopCommand("stop reviewing"), false);
  assert.equal(isPendingCommand("  Pending? "), true);
  // `my follow-ups` and the other extra names were removed in 0.7.3: ordinary text.
  assert.equal(isPendingCommand("My Follow-Ups?"), false);
  assert.equal(isPendingCommand("pending review my PR"), false);
  assert.deepEqual(parseSlashCommand(" /MODEL high "), { cmd: "model", arg: "high" });
  assert.deepEqual(parseSlashCommand(" /SUDO off "), { cmd: "sudo", arg: "off" });
  assert.equal(parseSlashCommand("/unknown"), null);
});

test("mention normalization targets only the configured bot", () => {
  const text = "hello <@B123|gateway> and <@U456>";
  assert.equal(mentionsBot(text, "B123"), true);
  assert.equal(mentionsBot(text, "B999"), false);
  assert.equal(stripMentions(text, "B123"), "hello  and <@U456>");
});

test("inbound subtype and trusted-bot gating fails closed", () => {
  assert.equal(isIgnorable({ user: "B123" }, "B123"), true);
  assert.equal(isIgnorable({ user: "U1", subtype: "message_changed" }, "B123"), true);
  assert.equal(isIgnorable({ user: "U1", bot_id: "APP1", subtype: "bot_message" }, "B123", []), true);
  assert.equal(isIgnorable({ user: "U1", bot_id: "APP1", subtype: "bot_message" }, "B123", ["APP1"]), false);
});

test("a notice from Slack's own system account is never a message to answer", () => {
  // "You have been removed from #…" arrives in the bot's Slackbot conversation as a plain message.
  for (const user of ["USLACKBOT", "USLACK"]) {
    assert.equal(isIgnorable({ type: "message", channel_type: "im", user, text: "You have been removed from #general" }, "B123"), true, user);
  }
  assert.equal(isIgnorable({ type: "message", channel_type: "im", user: "USLACKER1", text: "hello" }, "B123"), false, "a person whose id only starts the same way");
});

test("the gateway's own post under a person's name never starts a turn, even from a trusted app", async () => {
  // Slack delivers a post with a custom username as a bot_message with our bot id and no `user`.
  const { rememberSlackBot } = await import("../src/gateway/slack-own-posts.ts");
  rememberSlackBot({ ok: true, user_id: "U0NORMBOT01", bot_id: "B0NORMBOT01" });
  const own = { bot_id: "B0NORMBOT01", app_id: "A0NORMAPP01", subtype: "bot_message", username: "Ana Pop", text: "🎙️ <@U0NORMBOT01> ship it" };
  assert.equal(isIgnorable(own, "U0NORMBOT01", ["B0NORMBOT01", "A0NORMAPP01"]), true);
  assert.equal(isIgnorable({ ...own, bot_id: "B0TRUSTED01", app_id: "A0TRUSTED01" }, "U0NORMBOT01", ["B0TRUSTED01"]), false, "a trusted app's own message still gets through");
});

test("loop Stop phrases enter cancellation without swallowing requests about code", () => {
  for (const text of ["stop the loop", "Stop the check loop now!", "please cancel this loop", "halt my watch loop please"]) assert.equal(isStopCommand(text), true, text);
  for (const text of ["how do I stop the loop", "stop the loop when done", "stop reviewing", "please stop the loop and deploy"]) assert.equal(isStopCommand(text), false, text);
});


test("sudo preserves inline prompt formatting and reserves exact controls", () => {
  assert.deepEqual(parseSudoCommand(" /SUDO "), { action: "on", task: "" });
  assert.deepEqual(parseSudoCommand("/sudo ON"), { action: "on", task: "" });
  assert.deepEqual(parseSudoCommand("/sudo status"), { action: "status", task: "" });
  assert.deepEqual(parseSudoCommand("/sudo off"), { action: "off", task: "" });
  const task = "Review these paths:\n```text\na  b\n```";
  assert.deepEqual(parseSudoCommand(`/sudo ${task}`), { action: "on", task });
  assert.deepEqual(parseSudoCommand(`/sudo on ${task}`), { action: "on", task });
  assert.deepEqual(parseSudoCommand("/sudo off now"), { action: "off", task: "now", invalid: true });
  assert.deepEqual(parseSudoCommand("/sudo status details"), { action: "status", task: "details", invalid: true });
  for (const text of ["/sudoer task", "/help", "please /sudo task"]) assert.equal(parseSudoCommand(text), null);
});
