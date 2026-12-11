// The private line a 👍 / 👎 press is answered with (src/slack/feedback-reply.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { feedbackOutcome, feedbackReplyText } from "../src/slack/feedback-reply.ts";

test("a press that changed the conversation: Later is confirmed, Done needs no line", () => {
  assert.match(feedbackReplyText("down", { changed: true }), /^🕒 Moved to Later\./);
  assert.equal(feedbackReplyText("up", { changed: true }), "");
});

test("a press by someone who did not start the thread names who can, for both buttons", () => {
  assert.equal(feedbackReplyText("down", { changed: false, reason: "not-owner", ownerId: "U0OWNER1" }),
    "🕒 Not moved to Later. Only <@U0OWNER1>, who started this thread, can move it to Later.");
  assert.equal(feedbackReplyText("up", { changed: false, reason: "not-owner", ownerId: "W0OWNER1" }),
    "✅ Not marked done. Only <@W0OWNER1>, who started this thread, can mark it done.");
  // An id that is not a Slack member id is never written into a mention.
  for (const ownerId of ["", "<!channel>", "U1> <!here"]) {
    assert.equal(feedbackReplyText("down", { changed: false, reason: "not-owner", ownerId }),
      "🕒 Not moved to Later. Only the person who started this thread can move it to Later.");
  }
});

test("any other refusal says the button did nothing, and never asks what was wrong with the answer", () => {
  const down = feedbackReplyText("down", { changed: false, reason: "unavailable" });
  const up = feedbackReplyText("up", { changed: false, reason: "unavailable" });
  assert.equal(down, "🕒 Not moved to Later. This button works only in a conversation you started and can still use.");
  assert.equal(up, "✅ Not marked done. This button works only in a conversation you started and can still use.");
  for (const text of [down, up]) assert.doesNotMatch(text, /what was off|Thanks for the/);
});

test("what an action answered is read one way: an outcome, or the older plain boolean", () => {
  assert.deepEqual(feedbackOutcome(true), { changed: true });
  assert.deepEqual(feedbackOutcome({ changed: true, reason: "not-owner" }), { changed: true });
  assert.deepEqual(feedbackOutcome(false), { changed: false, reason: "unavailable", ownerId: "" });
  assert.deepEqual(feedbackOutcome(undefined), { changed: false, reason: "unavailable", ownerId: "" });
  assert.deepEqual(feedbackOutcome({ changed: false, reason: "not-owner", ownerId: "U0OWNER1" }), { changed: false, reason: "not-owner", ownerId: "U0OWNER1" });
  assert.deepEqual(feedbackOutcome({ changed: false, reason: "nonsense", ownerId: 7 }), { changed: false, reason: "unavailable", ownerId: "" });
});
