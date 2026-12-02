// Mute and unmute by voice on a call (gateway/voice/calls.js).
//
// A phrase counts only when it is the WHOLE utterance — "mute" or "mute the microphone", never a
// sentence that merely contains the word ("mute the alerts in the sales channel"). Fillers around
// it ("ok", "please", "te rog") are ignored and small transcription slips are tolerated, so the
// phrase survives Whisper and the providers' own transcription.
//
// Mute is recognised in the provider's transcript of the caller. Unmute cannot be: a muted call
// sends the provider nothing, so the gateway's own local listener (unmute-listener.ts) hears it.

export interface VoicePhrases { mute: string[]; unmute: string[] }

export const DEFAULT_MUTE_PHRASES: readonly string[] = Object.freeze([
  "mute", "mute microphone", "mute the microphone", "mute mic", "mute the mic", "mute me", "microphone off", "mic off",
  "oprește microfonul", "închide microfonul", "pune pe mut", "pune microfonul pe mut",
]);
export const DEFAULT_UNMUTE_PHRASES: readonly string[] = Object.freeze([
  "unmute", "unmute microphone", "unmute the microphone", "unmute mic", "unmute the mic", "unmute me", "microphone on", "mic on",
  "pornește microfonul", "activează microfonul", "deschide microfonul",
]);
// How a short "unmute" comes out of a small speech model; recognised only while muted.
const MISHEARD_UNMUTE: readonly string[] = Object.freeze(["un mute", "and mute", "an mute", "un mut"]);

export const VOICE_PHRASES_MAX_CHARS = 400;
export const VOICE_PHRASE_MAX_CHARS = 60;
export const VOICE_PHRASES_MAX_COUNT = 10;

const LEADING_FILLERS = ["ok", "okay", "hey", "please", "so", "now", "alright", "te rog", "hai", "acum", "bine"];
const TRAILING_FILLERS = ["please", "now", "thanks", "thank you", "te rog", "acum", "mersi"];

// Lower case, accents and punctuation gone, single spaces.
export function normalizeUtterance(text: unknown): string {
  return String(text ?? "")
    .normalize("NFKD").replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim().replace(/\s+/g, " ");
}

function stripFillers(text: string): string {
  let out = text, changed = true;
  while (changed && out) {
    changed = false;
    for (const word of LEADING_FILLERS) if (out.startsWith(word + " ")) { out = out.slice(word.length + 1); changed = true; }
    for (const word of TRAILING_FILLERS) if (out.endsWith(" " + word)) { out = out.slice(0, -word.length - 1); changed = true; }
  }
  return out;
}

function distance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (current[j] < best) best = current[j];
    }
    if (best > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length];
}

// Does this whole utterance say one of the phrases? About one slip per five letters is tolerated.
export function matchesPhrase(text: unknown, phrases: readonly string[]): boolean {
  const said = stripFillers(normalizeUtterance(text));
  if (!said || said.length > VOICE_PHRASE_MAX_CHARS + 20) return false;
  for (const phrase of phrases) {
    // Fillers are stripped from both sides, so a phrase like "quiet please" still matches itself.
    const target = stripFillers(normalizeUtterance(phrase));
    if (!target) continue;
    if (said === target) return true;
    const limit = Math.floor(target.length / 5);
    if (limit && distance(said, target, limit) <= limit) return true;
  }
  return false;
}

// The person's own extra phrases: comma, semicolon or line separated, bounded.
export function parsePhraseList(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const seen = new Set<string>(), out: string[] = [];
  for (const piece of value.slice(0, VOICE_PHRASES_MAX_CHARS).split(/[,;\n]+/)) {
    const phrase = piece.replace(/[\u0000-\u001f\u007f]/g, " ").trim().replace(/\s+/g, " ").slice(0, VOICE_PHRASE_MAX_CHARS);
    const key = normalizeUtterance(phrase);
    if (!key || seen.has(key)) continue;
    seen.add(key); out.push(phrase);
    if (out.length >= VOICE_PHRASES_MAX_COUNT) break;
  }
  return out;
}

// The phrases a call listens for: the defaults plus the caller's own. A phrase listed for both
// directions is dropped from both, so one word can never mute and unmute at once.
export function voicePhrases(preferences: { muteWords?: unknown; unmuteWords?: unknown } | null | undefined): VoicePhrases {
  const mute = [...DEFAULT_MUTE_PHRASES, ...parsePhraseList(preferences?.muteWords)];
  const unmute = [...DEFAULT_UNMUTE_PHRASES, ...parsePhraseList(preferences?.unmuteWords)];
  const muteKeys = new Set(mute.map(normalizeUtterance)), unmuteKeys = new Set(unmute.map(normalizeUtterance));
  return {
    mute: mute.filter((phrase) => !unmuteKeys.has(normalizeUtterance(phrase))),
    unmute: unmute.filter((phrase) => !muteKeys.has(normalizeUtterance(phrase))),
  };
}

// The phrases an unmute check accepts, including the common mishearings of "unmute".
export function unmuteCandidates(phrases: VoicePhrases): string[] {
  const muteKeys = new Set(phrases.mute.map(normalizeUtterance));
  return [...phrases.unmute, ...MISHEARD_UNMUTE.filter((phrase) => !muteKeys.has(normalizeUtterance(phrase)))];
}

// The words Whisper is primed with, so a two-syllable command is heard as one. The mute phrases
// are in it too: primed with "unmute" alone, a small model hears a spoken "mute" as "unmute".
export function listenerPrompt(phrases: VoicePhrases): string {
  const seen = new Set<string>(), parts: string[] = [];
  // The caller's own phrases first (the prompt is bounded), then the built-in pairs.
  const builtIn = new Set([...DEFAULT_MUTE_PHRASES, ...DEFAULT_UNMUTE_PHRASES].map(normalizeUtterance));
  const own = [...phrases.mute, ...phrases.unmute].filter((phrase) => !builtIn.has(normalizeUtterance(phrase)));
  const pairs: string[] = [];
  for (let i = 0; i < Math.max(DEFAULT_MUTE_PHRASES.length, DEFAULT_UNMUTE_PHRASES.length); i++) pairs.push(DEFAULT_MUTE_PHRASES[i], DEFAULT_UNMUTE_PHRASES[i]);
  for (const phrase of [...own, ...pairs]) {
    const key = normalizeUtterance(phrase);
    if (!phrase || !key || seen.has(key)) continue;
    seen.add(key); parts.push(phrase.charAt(0).toUpperCase() + phrase.slice(1) + ".");
  }
  let prompt = "";
  for (const part of parts) { if (prompt.length + part.length + 1 > 400) break; prompt += (prompt ? " " : "") + part; }
  return prompt;
}
