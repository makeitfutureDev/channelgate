import { test } from "node:test";
import assert from "node:assert/strict";
const { asksAgentToCheck, checkSpokenRequest, isConfirmation, isSpokenYes, SPOKEN_YES_EXAMPLES } = await import("../src/gateway/voice/request-check.ts");
const { routeDelegation } = await import("../src/gateway/voice/delegation-router.ts");

test("a remark that asks for nothing is recognised; a question or a request never is (CALL-SWITCH-01)", () => {
  for (const text of ["This is the first thread.", "This is the first thread", "this is the right channel", "That's the other one.", "OK", "Thanks!", "Got it.",
    "I'm back", "We are in the thread now", "Hello"]) {
    assert.deepEqual(checkSpokenRequest(text), { kind: "remark" }, text);
  }
  for (const text of ["Is this the first thread?", "This is the first thread, reply with hello", "Reply with the words switch marker bravo seven in the current thread",
    "Choose option A", "Give it to her", "What is it about?", "Where is it from", "Log me in", "yes", "no", "Deploy it then", "What's the phone number"]) {
    assert.deepEqual(checkSpokenRequest(text), { kind: "request" }, text);
  }
  assert.deepEqual(checkSpokenRequest(""), { kind: "request" });
});

test("a request that stops mid-phrase is recognised as cut off", () => {
  assert.deepEqual(checkSpokenRequest("Reply with the words switch marker bravo seven in the"), { kind: "cut-off", ending: "the" });
  assert.deepEqual(checkSpokenRequest("Reply with the word"), { kind: "cut-off", ending: "word" });
  assert.deepEqual(checkSpokenRequest("Send the report to"), { kind: "cut-off", ending: "to" });
  assert.deepEqual(checkSpokenRequest("Rename the file and"), { kind: "cut-off", ending: "and" });
  assert.equal(checkSpokenRequest("Send it to...").kind, "cut-off");
  assert.equal(checkSpokenRequest("Reply with the marker bravo —").kind, "cut-off");
  assert.equal(checkSpokenRequest('Say "switch marker bravo').kind, "cut-off");
  assert.equal(checkSpokenRequest("Say “switch marker").kind, "cut-off");
  assert.equal(checkSpokenRequest('Say "switch marker bravo seven"').kind, "request");
  assert.equal(checkSpokenRequest("the").kind, "request", "one word is not a cut sentence");
});

test("a yes confirms a held request; anything more is a new request", () => {
  for (const text of ["Yes", "yes, send it", "OK yes", "Yeah go ahead", "Correct.", "Da, trimite", "That's right"]) assert.equal(isConfirmation(text), true, text);
  for (const text of ["No", "yes and also deploy it", "Reply with hello", "", "send the report"]) assert.equal(isConfirmation(text), false, text);
  // Held requests keep their own narrow rule (GPT-Live): the wider yes below is not theirs.
  for (const text of ["Ja.", "Oui", "okay", "yes, change it"]) assert.equal(isConfirmation(text), false, text);
});

test("an answer to a read-back is a yes in the caller's language, alone or with the order repeated; never with anything else in it", () => {
  for (const text of ["Yes.", "Yes please", "sure, go ahead", "Okay", "OK, yes.", "Um, yeah.", "yes, change it", "Yes do that", "That's correct.", "Of course!",
    "Da.", "Da, te rog", "Sigur, da", "De acord.", "Ja.", "Ja, bitte.", "Genau, mach das.", "In Ordnung", "Oui", "D'accord, merci.", "Bien sûr", "Vas-y",
    "Sí", "Si, por favor", "Claro, sí", "Va bene, grazie", "Sim, obrigado", "Jazeker", "Doe maar", "Da, trimite"]) assert.equal(isSpokenYes(text), true, text);
  for (const text of ["", "No", "Nein", "Non", "Nu", "No, leave it", "yes but use medium", "Yes, change it to medium", "yes and also deploy it", "Ja, aber nicht jetzt",
    "okay what does that mean", "right now I am busy", "sure about that", "bitte", "please", "thanks", "what", "maybe", "set the effort to high", "Ye"]) assert.equal(isSpokenYes(text), false, text);
  // Every word a refused caller is told to say is one that counts.
  for (const word of SPOKEN_YES_EXAMPLES.split(", ")) assert.equal(isSpokenYes(word), true, word);
});

test("\"read me the last messages of <title>\" is a read of that conversation; of this thread, the current one (CONV-SERVICE-VOICE-01)", () => {
  assert.deepEqual(routeDelegation("Read me the last messages of the Otter thread."), { kind: "read_thread", target: "otter" });
  assert.deepEqual(routeDelegation("What are the latest messages in the pipeline review conversation?"), { kind: "read_thread", target: "pipeline review" });
  assert.deepEqual(routeDelegation("Read the recent replies from Heron notes"), { kind: "read_thread", target: "heron notes" });
  assert.deepEqual(routeDelegation("What are the last messages in this thread?"), { kind: "read_thread" });
  assert.deepEqual(routeDelegation("Read me the last messages of it"), { kind: "read_thread" });
  // A channel is not a thread to read, and anything compound stays the agent's.
  assert.equal(routeDelegation("Read me the last messages of the sales channel").kind, "task");
  assert.equal(routeDelegation("Read me the last messages of Otter and reply to them").kind, "task");
});

// QA VOICE-PERSONA-01: the caller's words that ask the agent to check, find out or look up.
test("a request for the agent to check, find out or look something up is recognised; a read the gateway answers, a misheard verb and a remark are not", () => {
  for (const text of ["Check what the last deploy said and tell me.", "check what the last deploy said and tell me", "Can you check whether the build passed?",
    "Please find out why the deploy failed", "Look up the invoice total for March", "Ask the agent what the deploy said", "Ask it to check the logs",
    "Have the agent check the staging health", "Okay, verify the release notes", "Double-check the migration", "Look into the slow cache warmup"]) {
    assert.equal(asksAgentToCheck(text), true, text);
  }
  for (const text of ["Read me the last messages", "What did the agent say?", "Read me the last messages of the Otter thread",
    // The gateway answers these itself, also when they start with "check".
    "Check on my task", "Check on the tasks", "Check what's in my direct messages", "check the thread", "check this thread",
    // A misheard verb, a remark, a plain question, a request with no verb of checking: not this shape.
    "Chuck what the last deploy said", "This is the first thread.", "What did the last deploy say?", "Reply with the word bravo", "check", "", null]) {
    assert.equal(asksAgentToCheck(text), false, String(text));
  }
});
