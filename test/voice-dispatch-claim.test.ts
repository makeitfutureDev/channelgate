// The gateway's check of what the Gemini voice SAYS it sent (src/gateway/voice/dispatch-claim.ts):
// a claim in the past tense ("I have sent your request to the channel agent") with no run_task
// that started a task since the caller last spoke is false, and the voice is told to correct it
// (QA VOICE-DM-01: the voice said "sent" and no task existed).
import assert from "node:assert/strict";
import test from "node:test";
const { claimsDispatch, unbackedDispatchClaim, DISPATCH_BACKING_MS, UNSENT_CORRECTION } = await import("../src/gateway/voice/dispatch-claim.ts");

test("a claim that a request was sent just now is recognised in English and Romanian", () => {
  for (const said of [
    "I have sent your request to the channel agent in this conversation.",
    "I've sent it.",
    "I sent your request to the agent, I'll let you know.",
    "I have forwarded your request to the channel agent.",
    "I have dispatched your request to the agent, and I will let you know once the reply comes in.",
    "Okay. I've asked the agent to check your mail.",
    "Your request has been sent.",
    "Am trimis cererea agentului.",
    "Cererea a fost trimisă.",
  ]) assert.equal(claimsDispatch(said), true, said);
});

test("a negation, a question, an earlier sending or a future one is not a claim", () => {
  for (const said of [
    "I couldn't send it because we are not currently in a conversation.",
    "I have forwarded your request to the channel agent for assistance, but I couldn't send it because we are not currently in a conversation.",
    "Nothing was sent: I did not send it.",
    "Shall I send that to the agent?",
    "Should I have sent it?",
    "I'll send that to the agent now.",
    "I already sent that earlier; it is still running.",
    "You have 38 unread conversations, and I have only read the most recent eight.",
    "The agent confirmed the deploy note says Cedar release 4.2.",
    "Nu am trimis nimic.",
    "",
  ]) assert.equal(claimsDispatch(said), false, said);
});

test("a claim since the caller's newest line is unbacked unless a run_task started a task then, or is still being answered", () => {
  const caller = { who: "caller", text: "Yes, send it.", ms: 10_000 };
  const transcript = [{ who: "caller", text: "Check my mail.", ms: 1_000 }, { who: "agent", text: "You have 38 conversations.", ms: 2_000 }, caller,
    { who: "agent", text: "I have sent your request to the channel agent.", ms: 11_000 }];
  const late = 10_000 + DISPATCH_BACKING_MS + 1;
  // No task at all: the claim answers the caller's "Yes, send it." and is false.
  assert.equal(unbackedDispatchClaim(transcript, { nowMs: late }), caller);
  // A task started after that line backs it; one still being admitted does too.
  assert.equal(unbackedDispatchClaim(transcript, { lastDispatchMs: 10_500, nowMs: late }), null);
  assert.equal(unbackedDispatchClaim(transcript, { inFlight: 1, nowMs: late }), null);
  // A task started long before the caller's line does not; one a moment before it does.
  assert.equal(unbackedDispatchClaim(transcript, { lastDispatchMs: 1_500, nowMs: late }), caller);
  assert.equal(unbackedDispatchClaim(transcript, { lastDispatchMs: 9_000, nowMs: 12_000 }), null);
  // Words before the caller's newest line are not looked at; nothing claimed, nothing to correct.
  assert.equal(unbackedDispatchClaim([...transcript, { who: "caller", text: "Thanks.", ms: 20_000 }, { who: "agent", text: "You're welcome.", ms: 21_000 }], { nowMs: 60_000 }), null);
  assert.equal(unbackedDispatchClaim([{ who: "agent", text: "I've sent it.", ms: 1 }], { nowMs: 60_000 }), null, "no caller line, nothing to answer");
  assert.match(UNSENT_CORRECTION, /^\[gateway\] Nothing was sent to the agent[\s\S]*Tell the caller now, in one sentence, that it was NOT sent\./);
});
