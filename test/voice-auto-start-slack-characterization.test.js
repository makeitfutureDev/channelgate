// Slack's voice auto-start, pinned before its rule moved to the shared module
// (src/platforms/voice-auto-start.ts): every event shape below answers exactly what the Slack-only
// rule answered, and the checks run in the same order (the author's setting before any Slack
// API call; no user lookup for a message that is not a candidate).
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { isVoiceAutoStartCandidate, shouldAutoStartVoice } = await import("../src/slack/voice-auto-trigger.js");

const BOT = "U0VCHARBOT";
const clip = { id: "F1", name: "voice.webm", mimetype: "audio/webm" };
const base = { type: "message", subtype: "file_share", channel: "C0VCHAR", channel_type: "channel", user: "U0VCHARME", text: "", files: [clip], ts: "7.002", thread_ts: "7.000" };
const event = (extra = {}) => ({ ...base, ...extra });

const CASES = [
  ["voice clip reply in a channel thread", event(), true],
  ["plain message subtype", event({ subtype: undefined }), true],
  ["private channel", event({ channel_type: "group" }), true],
  ["multi-person DM thread", event({ channel_type: "mpim" }), true],
  ["no channel_type", event({ channel_type: undefined }), true],
  ["audio by extension only", event({ files: [{ name: "memo.m4a" }] }), true],
  ["audio by path only", event({ files: [{ path: "/tmp/memo.ogg" }] }), true],
  ["audio mimetype beats a video extension", event({ files: [{ name: "x.mp4", mimetype: "audio/mp4" }] }), true],
  ["video mimetype beats an audio extension", event({ files: [{ name: "x.m4a", mimetype: "video/mp4" }] }), false],
  ["one audio file among others", event({ files: [{ name: "a.png", mimetype: "image/png" }, clip] }), true],
  ["text beside the clip", event({ text: "listen to this" }), true],
  ["a channel mention token is not a person", event({ text: "<!here> listen" }), true],
  ["top-level message", event({ thread_ts: undefined }), false],
  ["thread root itself", event({ thread_ts: base.ts }), false],
  ["direct message", event({ channel_type: "im" }), false],
  ["no files", event({ files: undefined }), false],
  ["files not a list", event({ files: clip }), false],
  ["empty files", event({ files: [] }), false],
  ["image only", event({ files: [{ name: "shot.png", mimetype: "image/png" }] }), false],
  ["mentions a person", event({ text: "for <@U0COLLEAG1>" }), false],
  ["mentions a person with a label", event({ text: "for <@U0COLLEAG1|ana>" }), false],
  ["mentions a W user", event({ text: "for <@W0COLLEAG1>" }), false],
  ["bot author", event({ bot_id: "B1" }), false],
  ["app author", event({ app_id: "A1" }), false],
  ["no author", event({ user: undefined }), false],
  ["edited message", event({ subtype: "message_changed" }), false],
  ["thread broadcast", event({ subtype: "thread_broadcast" }), false],
  ["me message", event({ subtype: "me_message" }), false],
];

test("every event shape answers what the Slack rule answered", () => {
  for (const [label, shape, expected] of CASES) assert.equal(isVoiceAutoStartCandidate(shape), expected, label);
  assert.equal(isVoiceAutoStartCandidate(null), false);
  assert.equal(isVoiceAutoStartCandidate(undefined), false);
  assert.equal(isVoiceAutoStartCandidate("message"), false);
});

function recorder({ user = { voiceAutoStart: true }, replies = [[{ ts: "7.000", user: "U0VCHARME" }, { ts: "7.001", user: BOT }]] } = {}) {
  const calls = [];
  const client = { conversations: { replies: async (args) => { calls.push(["replies", args]); return { messages: replies[0], response_metadata: {} }; } } };
  const loadUser = async (id) => { calls.push(["user", id]); if (user instanceof Error) throw user; return user; };
  return { calls, client, loadUser };
}

test("the decision reads the setting before Slack and never looks anyone up for a non-candidate", async () => {
  let r = recorder();
  assert.equal(await shouldAutoStartVoice(event(), r.client, { botUserId: BOT, loadUser: r.loadUser }), true);
  assert.deepEqual(r.calls.map(([kind]) => kind), ["user", "replies"]);
  assert.equal(r.calls[0][1], "U0VCHARME");
  assert.deepEqual(r.calls[1][1], { channel: "C0VCHAR", ts: "7.000", limit: 200 });

  r = recorder();
  assert.equal(await shouldAutoStartVoice(event({ thread_ts: undefined }), r.client, { botUserId: BOT, loadUser: r.loadUser }), false);
  assert.deepEqual(r.calls, [], "a non-candidate costs nothing");

  r = recorder();
  assert.equal(await shouldAutoStartVoice(event(), r.client, { botUserId: "", loadUser: r.loadUser }), false);
  assert.deepEqual(r.calls, [], "no bot id: nothing is asked");

  for (const user of [{ voiceAutoStart: false }, {}, null, new Error("store down"), { voiceAutoStart: "true" }]) {
    r = recorder({ user });
    assert.equal(await shouldAutoStartVoice(event(), r.client, { botUserId: BOT, loadUser: r.loadUser }), false, JSON.stringify(user));
    assert.deepEqual(r.calls.map(([kind]) => kind), ["user"], "the setting is read, Slack is not");
  }

  r = recorder();
  assert.equal(await shouldAutoStartVoice(event(), r.client, { botUserId: BOT }), false, "no user loader reads as off");
  assert.deepEqual(r.calls, []);

  r = recorder({ replies: [[{ ts: "7.000", user: "U0VCHARME" }, { ts: "7.001", bot_id: "B_OTHER", subtype: "bot_message" }]] });
  assert.equal(await shouldAutoStartVoice(event(), r.client, { botUserId: BOT, loadUser: r.loadUser }), false, "another agent spoke last");
});
