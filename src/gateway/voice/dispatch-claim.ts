// The gateway's check that the Gemini voice never tells the caller a request was sent when none
// was: the same family as ./request-check.ts (what the voice may send), on the other side of
// run_task (what the voice may SAY it sent).
//
// The briefing tells the voice to say a request was sent only after run_task returned status
// "started". A live voice still said "I have sent your request to the channel agent" with no
// run_task behind it (QA VOICE-DM-01), and the caller believed a mail check was running. The
// gateway hears the voice's own words (its output transcript) and knows every task it started, so
// it checks, once the voice's turn is over: when the voice's words since the caller last spoke
// claim a sending and no run_task started a task in that time (and none is still being admitted),
// it sends the voice a [gateway] note that nothing was sent, and the voice corrects itself to the
// caller. One note per caller line.
//
// The patterns are narrow on purpose, like the request check's: a claim in the past tense
// ("I've sent", "I asked the agent", "your request was forwarded") in English or Romanian. A
// sentence with a negation ("I couldn't send it"), a question, or one about an earlier sending
// ("I already sent it", "earlier") is not a claim. A missed claim costs what it cost before this
// check; a false one costs one spoken correction.

import { normalizeUtterance } from "./delegation-router.ts";

export interface SpokenRow { who: string; text: string; ms?: number }

const CLAIMS = [
  // "I sent / I've sent / I have just forwarded / I passed it on / I handed it over"
  /\bi(?:'ve| have)? (?:just |now |already )?(?:sent|forwarded|dispatched|posted|passed|handed|relayed|submitted|delegated)\b/,
  // "I asked the agent", "I've asked the channel agent"
  /\bi(?:'ve| have)? (?:just |now )?asked (?:the |your )?(?:channel )?agent\b/,
  // "your request has been sent", "the task was posted"
  /\b(?:your|the|this|that) (?:request|task|question|message) (?:has been|was|is|got) (?:sent|forwarded|posted|dispatched|submitted|passed on)\b/,
  // Romanian: "am trimis", "am transmis", "cererea a fost trimisă"
  // (Letters, not \b: a word may end on "ă".)
  /(?<!\p{L})am (?:trimis|transmis|redirecționat|redirectionat)(?!\p{L})/u,
  /(?<!\p{L})(?:cererea|solicitarea|întrebarea|intrebarea) (?:a fost|e|este) (?:trimisă|trimisa|transmisă|transmisa)(?!\p{L})/u,
];
// A sentence that says it did NOT send, or speaks of an earlier sending, claims nothing new.
const NOT_A_CLAIM = /(?<![\p{L}'])(?:not|never|cannot|unable|nu|n-am|earlier|already|before|previously|deja|înainte|inainte)(?![\p{L}'])|n't(?!\p{L})/u;

/** Whether the voice's words claim that a request was sent to the agent just now. */
export function claimsDispatch(text: unknown): boolean {
  const sentences = String(text ?? "").split(/(?<=[.!?…])\s+/);
  return sentences.some((sentence) => {
    if (/\?\s*$/.test(sentence)) return false;
    const plain = normalizeUtterance(sentence);
    return Boolean(plain) && !NOT_A_CLAIM.test(plain) && CLAIMS.some((re) => re.test(plain));
  });
}

/** A start within this long before the voice's words backs them, even across a new caller line. */
export const DISPATCH_BACKING_MS = 20_000;

/**
 * The caller line a false claim answers (the newest one), or null when the voice's words since
 * that line claim nothing, or a run_task backs them: one is still being admitted (`inFlight`), or
 * one started a task (`lastDispatchMs`) since that line or within DISPATCH_BACKING_MS.
 */
export function unbackedDispatchClaim(transcript: readonly SpokenRow[], { lastDispatchMs = 0, inFlight = 0, nowMs }: { lastDispatchMs?: number; inFlight?: number; nowMs: number }): SpokenRow | null {
  if (inFlight > 0) return null;
  let from = -1;
  for (let i = transcript.length - 1; i >= 0; i--) if (transcript[i].who === "caller" && String(transcript[i].text || "").trim()) { from = i; break; }
  if (from < 0) return null;
  const callerLine = transcript[from];
  if (lastDispatchMs && (lastDispatchMs >= Number(callerLine.ms || 0) || nowMs - lastDispatchMs <= DISPATCH_BACKING_MS)) return null;
  const said = transcript.slice(from + 1).filter((row) => row.who === "agent").map((row) => row.text).join(" ");
  return claimsDispatch(said) ? callerLine : null;
}

/** What the voice is told when it claimed a sending no run_task made. */
export const UNSENT_CORRECTION = "[gateway] Nothing was sent to the agent: you told the caller a request was sent, but no run_task started a task since they last spoke, so nothing was posted and no task is running. Tell the caller now, in one sentence, that it was NOT sent. Then ask whether to send it to the agent, and call run_task only if they want it.";
