// What a voice may send the channel agent as a spoken request — the gateway's own check, for both
// voices, before anything is posted into a thread.
//
// The briefings already say "send only requests" and "send the caller's complete words"; a live
// voice model still sometimes dispatched a remark ("This is the first thread.") or the first half
// of a sentence the recognizer cut short. Once posted, either one is a visible message in the
// caller's thread under their name, and the agent answers it. So the gateway holds back the two
// shapes it can recognise without guessing:
//   - a REMARK: a whole utterance that only says where the caller is or acknowledges something;
//   - a CUT-OFF request: one that stops on a word that cannot end a sentence ("…with the word",
//     "…to the"), on an ellipsis or a dash, or with a quotation left open.
// Both go back to the voice with a note instead of being sent; the voice asks the caller, and a
// request the caller confirmed is sent with `confirmed` (the check is a pause, never a refusal).
// Anything else is a request. The patterns are deliberately narrow: a false "request" costs what
// it cost before this check, a false "remark" costs one spoken question.

import { normalizeUtterance, routeDelegation } from "./delegation-router.ts";

export type SpokenRequestCheck =
  | { kind: "request" }
  | { kind: "remark" }
  | { kind: "cut-off"; ending: string };

// "This is the first thread", "that's the right channel", "I'm back", "OK thanks".
const REMARKS = [
  /^(?:so |ok(?:ay)? |and )?(?:this|that|it|here)(?: is|'s)(?: (?:the|my|our|a|an))? (?:(?:first|second|third|fourth|fifth|last|next|other|new|old|same|right|correct|wrong|current|main|original|sales|work) )?(?:thread|conversation|channel|chat|one|place)(?: (?:here|now|again))?$/,
  /^(?:ok(?:ay)? |so )?(?:i'm|i am|we're|we are) (?:back|here|ready|listening|still here|in (?:the|this|that) (?:thread|conversation|channel))(?: now| again)?$/,
  /^(?:ok(?:ay)?|ok(?:ay)? thanks|thanks|thank you|thanks a lot|great|cool|got it|alright|all right|perfect|nice|good|fine|understood|noted|sounds good|good (?:morning|afternoon|evening)|hello|hi|hey)$/,
];

// Words a spoken sentence does not end on: an article, a preposition that needs its object, a
// conjunction, a possessive, or a word that announces what comes next ("the word", "called").
// Words that do end ordinary requests are left out on purpose: "a" ("option A"), "her" ("give it
// to her"), "about", "from", "in", "on", "then", "number", "code".
const DANGLING = new Set([
  "the", "an", "with", "to", "of", "for", "and", "or", "but", "nor", "into", "onto", "than", "as",
  "my", "your", "our", "their", "its",
  "if", "because", "whether", "unless", "although",
  "word", "words", "phrase", "called", "named", "saying",
]);

/** Remark, cut-off request, or an ordinary request. */
export function checkSpokenRequest(text: unknown): SpokenRequestCheck {
  const raw = String(text ?? "").trim();
  if (!raw) return { kind: "request" };
  // Trailing "..." / "…" / a dash: the speaker trailed off.
  if (/(?:\.\.\.|…|[-–—])\s*$/.test(raw)) return { kind: "cut-off", ending: raw.slice(-12).trim() };
  // An opening quotation mark with no closing one: the quoted words were cut.
  const straight = (raw.match(/"/g) || []).length;
  const opened = (raw.match(/[“«„]/g) || []).length, closed = (raw.match(/[”»]/g) || []).length;
  if (straight % 2 === 1 || opened > closed) return { kind: "cut-off", ending: raw.slice(-12).trim() };
  const plain = normalizeUtterance(raw);
  if (!plain) return { kind: "request" };
  // A question is never a remark.
  if (!/\?\s*$/.test(raw) && REMARKS.some((re) => re.test(plain))) return { kind: "remark" };
  const words = plain.split(" ");
  const last = words.at(-1) || "";
  // One word ("the") is not a sentence at all; two or more ending on a dangling word were cut.
  if (words.length >= 2 && DANGLING.has(last)) return { kind: "cut-off", ending: last };
  return { kind: "request" };
}

// "Check what the last deploy said and tell me", "find out why the build failed", "ask the agent
// whether …": the caller's OWN words asking the agent to check, find out or look something up.
// The voice's rule makes such a request a task (WHO_ANSWERS_RULE in ./calls.js); a live Gemini
// voice still read the thread itself and answered it (QA VOICE-PERSONA-01). This only RECOGNISES
// the shape, for a reading tool's answer to point the voice back at run_task: the gateway never
// sends anything on it, so a misheard sentence costs one redirected read, never a post. English
// phrasings only, and narrow: a request the gateway answers itself (task status, a thread or list
// read, "what's in my DMs") is not one, also when it starts with "check".
const FILLER_LEAD = /^(?:(?:ok(?:ay)?|so|well|hey|um+|uh+|and|now|please|can you|could you|would you|will you|i want you to|i'd like you to|go ahead and)\s+)+/;
const ASKS_AGENT = /^(?:check|double[- ]check|find out|look up|look into|verify|investigate|ask (?:the agent|the bot|it|them)(?: to)?|have (?:the agent|it|them)|get (?:the agent|it|them) to|tell (?:the agent|it|them) to) (.+)$/;
/** True when the caller's words ask the agent to check, find out or look something up. */
export function asksAgentToCheck(text: unknown): boolean {
  const raw = String(text ?? "").trim();
  if (!raw || routeDelegation(raw).kind !== "task") return false;
  const plain = normalizeUtterance(raw).replace(FILLER_LEAD, "").trim();
  const asked = ASKS_AGENT.exec(plain);
  if (!asked) return false;
  // "check what's in my DMs", "check the thread": a read the gateway answers, said with "check".
  const rest = asked[1].trim();
  return routeDelegation(rest).kind === "task" && routeDelegation(`read ${rest}`).kind === "task";
}

// "yes", "yes send it", "correct", "da, trimite" — the caller confirming a request the voice
// read back to them (used for GPT-Live, which can only answer by delegating again).
const CONFIRM = /^(?:yes|yeah|yep|yup|sure|correct|right|exactly|that's right|that is right|that's it|go ahead|do it|send it|please do|confirm(?:ed)?|da|corect|exact|trimite)(?: (?:yes|please|send it|go ahead|do it|that's right|thanks|thank you|trimite|te rog))*$/;
export function isConfirmation(text: unknown): boolean {
  const plain = normalizeUtterance(String(text ?? "")).replace(/^(?:ok(?:ay)?|oh|um+|uh+)\s+/, "").trim();
  return Boolean(plain) && CONFIRM.test(plain);
}

// The caller's answer to a question the voice just read to them ("Change Effort from default to
// high?"), heard by the gateway in its own transcript of their microphone (./settings-tools.ts).
// It is wider than isConfirmation, which stays as it is for held requests: a call is held in the
// caller's language, so "ja", "oui" or "sí" is as much a yes as "yes"; after a question "okay"
// is one too; and so is a yes that goes on to repeat the order ("yes, change it"). It is still
// the WHOLE answer that must be a yes: one that names anything else ("yes, but use medium",
// "yes and also deploy it") is not, and the caller is asked again.
// Words are matched without their accents (the recognizer writes "sí" and "si" alike).
const YES_WORDS = [
  // English
  "yes", "yeah", "yep", "yup", "sure", "ok", "okay", "correct", "right", "exactly", "absolutely", "definitely", "of course",
  "confirm", "confirmed", "i confirm", "that's right", "that is right", "that's correct", "that is correct", "that's it",
  "go ahead", "go for it", "do it", "do that", "change it", "switch it", "please do", "sounds good",
  // Romanian
  "da", "sigur", "desigur", "corect", "exact", "de acord", "fa-o", "schimba",
  // German
  "ja", "jawohl", "genau", "richtig", "korrekt", "klar", "na klar", "gerne", "einverstanden", "in ordnung", "mach das", "mach es",
  // French
  "oui", "ouais", "d'accord", "bien sur", "exactement", "tout a fait", "vas-y", "allez-y", "c'est ca",
  // Spanish, Italian, Portuguese
  "si", "claro", "vale", "correcto", "exacto", "de acuerdo", "adelante", "hazlo", "por supuesto",
  "certo", "va bene", "esatto", "corretto", "procedi", "sim", "correto", "exato", "de acordo", "pode ser",
  // Dutch
  "jazeker", "zeker", "klopt", "akkoord", "doe maar", "graag",
];
// What may follow a yes without making it anything else.
const YES_TAILS = [
  "please", "thanks", "thank you", "te rog", "va rog", "multumesc", "mersi", "bitte", "danke", "s'il vous plait", "s'il te plait", "merci",
  "por favor", "gracias", "per favore", "grazie", "obrigado", "obrigada", "alsjeblieft", "alstublieft", "dank je",
];
const alternatives = (words: readonly string[]): string => [...words].sort((a, b) => b.length - a.length).join("|");
const SPOKEN_YES = new RegExp(`^(?:${alternatives(YES_WORDS)})(?: (?:${alternatives([...YES_WORDS, ...YES_TAILS])}))*$`);
/** The words isSpokenYes is sure to know, for telling a caller what to say. */
export const SPOKEN_YES_EXAMPLES = "yes, okay, da, ja, oui, sí";
export function isSpokenYes(text: unknown): boolean {
  if (isConfirmation(text)) return true;
  const plain = normalizeUtterance(String(text ?? "")).normalize("NFD").replace(/\p{M}+/gu, "").replace(/^(?:(?:oh|ah|um+|uh+|hm+|eh|well)\s+)+/, "").trim();
  return Boolean(plain) && SPOKEN_YES.test(plain);
}
