import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { matchesPhrase, normalizeUtterance, parsePhraseList, voicePhrases, unmuteCandidates, listenerPrompt, DEFAULT_MUTE_PHRASES, DEFAULT_UNMUTE_PHRASES } = await import("../src/gateway/voice/mute-words.ts");
const { createUnmuteListener, wavFile, unmuteListenerAvailable, LISTENER_SAMPLE_RATE } = await import("../src/gateway/voice/unmute-listener.ts");

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

test("a mute phrase counts only as the whole utterance, with fillers, accents and small slips tolerated", () => {
  const { mute, unmute } = voicePhrases(null);
  for (const said of ["Mute.", "mute", "Okay, mute the microphone please.", "Mute the mic!", "Oprește microfonul.", "opreste microfonul", "te rog oprește microfonul", "Hey, mute."]) assert.equal(matchesPhrase(said, mute), true, said);
  for (const said of ["Mute the alerts in the sales channel", "I muted him yesterday", "What does mute do?", "", "   ", "unmute", "music"]) assert.equal(matchesPhrase(said, mute), false, said);
  for (const said of ["Unmute.", "Unmute the microphone.", "Pornește microfonul.", "Activează microfonul.", "Aktiveaza microfonul", "unmut"]) assert.equal(matchesPhrase(said, unmuteCandidates({ mute, unmute })), true, said);
  assert.equal(matchesPhrase("And mute.", unmuteCandidates({ mute, unmute })), true, "the small model's usual mishearing of 'unmute'");
  assert.equal(matchesPhrase("And mute.", mute), false);
  assert.equal(matchesPhrase("Activează. Unmute. Unmute.", unmuteCandidates({ mute, unmute })), false, "a hallucinated string of prompts is not one phrase");
  assert.equal(normalizeUtterance("  Pornește, MICROFONUL! "), "porneste microfonul");
});

test("the caller's own phrases are bounded, deduplicated and never both mute and unmute", () => {
  assert.deepEqual(parsePhraseList(" pause listening ,silence; Silence\n\n back "), ["pause listening", "silence", "back"]);
  assert.deepEqual(parsePhraseList(42), []);
  assert.equal(parsePhraseList(Array.from({ length: 30 }, (_, i) => `p${i}`).join(",")).length, 10);
  const phrases = voicePhrases({ muteWords: "silence, quiet please", unmuteWords: "I'm back, silence" });
  assert.ok(phrases.mute.includes("quiet please")); assert.ok(phrases.unmute.includes("I'm back"));
  assert.ok(!phrases.mute.includes("silence") && !phrases.unmute.includes("silence"), "a phrase listed both ways is dropped from both");
  assert.equal(matchesPhrase("Quiet please.", phrases.mute), true);
  assert.deepEqual(voicePhrases({}).mute, [...DEFAULT_MUTE_PHRASES]);
  assert.match(listenerPrompt(voicePhrases({ unmuteWords: "I'm back" })), /^I'm back\. Mute\. Unmute\. /, "the caller's own phrase comes first, then mute and unmute side by side");
  assert.ok(listenerPrompt(voicePhrases(null)).length <= 400);
  assert.equal(DEFAULT_UNMUTE_PHRASES.some((p) => DEFAULT_MUTE_PHRASES.includes(p)), false);
});

// 16 kHz mono PCM: `ms` of a tone (speech stand-in) or of near silence.
function pcm(ms, amplitude) {
  const samples = Math.round(LISTENER_SAMPLE_RATE * ms / 1000), out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) out.writeInt16LE(Math.round(Math.sin(i / 8) * amplitude * 32767), i * 2);
  return out;
}
// Fed the way the browser sends it: ~120 ms chunks, deliberately split at odd byte offsets.
function feed(listener, buffer) { for (let offset = 0; offset < buffer.length; offset += 3841) listener.push(buffer.subarray(offset, offset + 3841)); }

test("the unmute listener transcribes short utterances only, unmutes once on a match and then stops", async () => {
  const heard = [], unmuted = [];
  let reply = "Something else.";
  const listener = createUnmuteListener({
    phrases: voicePhrases(null),
    transcribe: async (audio, { prompt }) => { heard.push({ ms: audio.length / 32, prompt }); return reply; },
    onUnmute: (text) => unmuted.push(text),
  });
  feed(listener, pcm(2000, 0.001)); // room noise
  await tick();
  assert.equal(heard.length, 0, "quiet is never transcribed");
  feed(listener, Buffer.concat([pcm(800, 0.3), pcm(900, 0.001)]));
  await tick();
  assert.equal(heard.length, 1, "one short utterance");
  assert.ok(heard[0].ms >= 800 && heard[0].ms <= 2100, `utterance length ${heard[0].ms} ms`);
  assert.match(heard[0].prompt, /Unmute\./);
  assert.deepEqual(unmuted, [], "other words do not unmute");
  feed(listener, Buffer.concat([pcm(6000, 0.3), pcm(900, 0.001)]));
  await tick();
  assert.equal(heard.length, 1, "six seconds of talk is conversation, not a command, and is not transcribed");
  feed(listener, Buffer.concat([pcm(100, 0.3), pcm(900, 0.001)]));
  await tick();
  assert.equal(heard.length, 1, "a click is too short to be a phrase");
  reply = "Unmute.";
  feed(listener, Buffer.concat([pcm(700, 0.3), pcm(900, 0.001)]));
  await tick();
  assert.deepEqual(unmuted, ["Unmute."]);
  assert.equal(listener.closed, true);
  feed(listener, Buffer.concat([pcm(700, 0.3), pcm(900, 0.001)]));
  await tick();
  assert.equal(heard.length, 2, "nothing is heard after the unmute");
});

test("a failing transcription is reported and the listener keeps listening; a closed listener drops everything", async () => {
  const errors = [], unmuted = [];
  let fail = true;
  const listener = createUnmuteListener({
    phrases: voicePhrases(null),
    transcribe: async () => { if (fail) throw new Error("whisper broke"); return "unmute"; },
    onUnmute: (text) => unmuted.push(text), onError: (error) => errors.push(error.message),
  });
  feed(listener, Buffer.concat([pcm(700, 0.3), pcm(900, 0.001)]));
  await tick();
  assert.deepEqual(errors, ["whisper broke"]);
  fail = false;
  feed(listener, Buffer.concat([pcm(700, 0.3), pcm(900, 0.001)]));
  await tick();
  assert.deepEqual(unmuted, ["unmute"]);
  const closed = createUnmuteListener({ phrases: voicePhrases(null), transcribe: async () => { throw new Error("never called"); }, onUnmute: () => assert.fail("closed") });
  closed.close();
  feed(closed, Buffer.concat([pcm(700, 0.3), pcm(900, 0.001)]));
  await tick();
});

test("the utterance reaches whisper as a 16 kHz mono WAV, and the listener is unavailable without its model", () => {
  const wav = wavFile(Buffer.alloc(320));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF"); assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000); assert.equal(wav.readUInt16LE(22), 1); assert.equal(wav.readUInt16LE(34), 16); assert.equal(wav.readUInt32LE(40), 320);
  assert.equal(unmuteListenerAvailable(), false, "the scratch test root has no whisper runtime or listener models");
});
