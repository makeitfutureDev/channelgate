// Stopped-turn replay markers: request 2+ in a Slack thread can be killed before Codex records
// that request, so the next turn gets a one-shot copy of only the stopped user request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { clearStoppedTurn, formatStoppedTurnContext, releaseStoppedTurn, saveStoppedTurn, takeStoppedTurn } = await import("../src/gateway/stopped-turns.js");

test("stopped turn markers are one-shot per Slack thread", () => {
  clearStoppedTurn("chan", "111.1");
  assert.equal(takeStoppedTurn("chan", "111.1"), null);

  assert.equal(saveStoppedTurn({ channelId: "C1", slug: "chan", threadKey: "111.1", authorId: "U1", text: "roll back this feature" }), true);
  assert.equal(saveStoppedTurn({ channelId: "C1", slug: "chan", threadKey: "222.2", authorId: "U1", text: "different thread" }), true);

  const first = takeStoppedTurn("chan", "111.1");
  assert.equal(first.text, "roll back this feature");
  assert.equal(first.authorId, "U1");
  assert.equal(takeStoppedTurn("chan", "111.1"), null);

  const other = takeStoppedTurn("chan", "222.2");
  assert.equal(other.text, "different thread");
});

test("a claimed stopped request stays with the claiming turn until it settles, and is handed to nobody else", () => {
  const save = (text) => saveStoppedTurn({ channelId: "C1", slug: "chan", threadKey: "claim", authorId: "U1", text });
  save("first request");
  assert.equal(takeStoppedTurn("chan", "claim", "turn-a").text, "first request");
  assert.equal(takeStoppedTurn("chan", "claim", "turn-a").text, "first request", "the same turn, re-run, reads it again");
  assert.equal(releaseStoppedTurn("chan", "claim", "turn-b"), false, "another turn settling does not spend it");
  assert.equal(releaseStoppedTurn("chan", "claim", "turn-a"), true);
  assert.equal(takeStoppedTurn("chan", "claim", "turn-a"), null);

  // A turn that never settled does not pass its request on: not to a claiming turn, not to a plain take.
  save("second request");
  takeStoppedTurn("chan", "claim", "turn-a");
  assert.equal(takeStoppedTurn("chan", "claim", "turn-b"), null);
  assert.equal(takeStoppedTurn("chan", "claim", "turn-a"), null, "and it is gone");
  save("third request");
  takeStoppedTurn("chan", "claim", "turn-a");
  assert.equal(takeStoppedTurn("chan", "claim"), null);

  // The claiming turn was itself stopped: its own request replaces the claim and survives its settle.
  save("fourth request");
  takeStoppedTurn("chan", "claim", "turn-a");
  save("the claiming turn's own request");
  assert.equal(releaseStoppedTurn("chan", "claim", "turn-a"), false);
  assert.equal(takeStoppedTurn("chan", "claim").text, "the claiming turn's own request");
});

test("empty stopped prompts are ignored", () => {
  clearStoppedTurn("chan", "empty");
  assert.equal(saveStoppedTurn({ slug: "chan", threadKey: "empty", text: "   " }), false);
  assert.equal(takeStoppedTurn("chan", "empty"), null);
});

test("formats stopped request as context with current message authoritative", () => {
  const block = formatStoppedTurnContext({ text: "please finish the migration" });
  assert.match(block, /previous user request/i);
  assert.match(block, /current user message below is authoritative/i);
  assert.match(block, /<previous_stopped_request>\nplease finish the migration\n<\/previous_stopped_request>/);
  assert.equal(formatStoppedTurnContext(null), "");
});

// The shared rules every chat system's stop path and next message go through
// (src/gateway/stopped-turn-context.ts).
const { rememberStoppedWork, stoppedTurnContext, forgetStoppedTurn } = await import("../src/gateway/stopped-turn-context.ts");

test("a stop saves only running work that resumes an existing session and has a request", () => {
  const where = { channelId: "C2", slug: "chan", sessionKey: "ctx.1", stoppedBy: "U_STOPPER" };
  assert.equal(rememberStoppedWork(null, where), false);
  assert.equal(rememberStoppedWork({ replayStoppedTurn: false, stoppedPrompt: "first request of a fresh session" }, where), false);
  assert.equal(rememberStoppedWork({ replayStoppedTurn: true, stoppedPrompt: "" }, where), false);
  assert.equal(stoppedTurnContext("chan", "ctx.1"), "");

  assert.equal(rememberStoppedWork({ replayStoppedTurn: true, stoppedPrompt: "x".repeat(20_500), attachments: ["/tmp/a.png"] }, where), true);
  const block = stoppedTurnContext("chan", "ctx.1");
  assert.match(block, /in this Slack thread was stopped/);
  assert.match(block, /x{20000}\n\.\.\.\(truncated\)\n<\/previous_stopped_request>/, "bounded like the store");
  assert.equal(stoppedTurnContext("chan", "ctx.1"), "", "taken exactly once");
});

test("the frame names the chat system from its adapter, and a cleared session forgets the request", () => {
  const where = { channelId: "C3", slug: "chan", sessionKey: "ctx.2" };
  for (const [platform, label] of [["googlechat", "Google Chat"], ["msteams", "Microsoft Teams"], ["slack", "Slack"], [undefined, "Slack"]]) {
    rememberStoppedWork({ replayStoppedTurn: true, stoppedPrompt: "finish the report", authorId: "U1" }, where);
    assert.match(stoppedTurnContext("chan", "ctx.2", platform), new RegExp(`in this ${label} thread was stopped`));
  }
  rememberStoppedWork({ replayStoppedTurn: true, stoppedPrompt: "finish the report" }, where);
  assert.equal(forgetStoppedTurn("chan", "ctx.2"), true);
  assert.equal(stoppedTurnContext("chan", "ctx.2", "msteams"), "");
});


test("a project run cannot recover a stop from an unclassified or private request", () => {
  saveStoppedTurn({ slug: "channel", threadKey: "scope", text: "legacy request" });
  assert.equal(takeStoppedTurn("channel", "scope", "", true), null);
  saveStoppedTurn({ slug: "channel", threadKey: "scope", text: "project request", projectWork: true });
  assert.equal(takeStoppedTurn("channel", "scope", ""), null);
  assert.equal(takeStoppedTurn("channel", "scope", "", true).text, "project request");
});
