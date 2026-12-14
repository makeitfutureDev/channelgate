// Whose words end a turn. Most turns end on the engine's own final answer; some end on a sentence
// the GATEWAY wrote in its place: an answerless turn's notice (run-attempts/after-answer.ts), or a
// refusal returned as the turn's result (run-admission-result.js: a harness the conversation no
// longer approves, its spending limit, the product license, access). Several of those can come
// AFTER the engine already streamed text — the approved-harness refusal of a license taken away
// mid-turn (run-attempts/revoked-harness.ts), or the harness or budget check asked again before a
// retry, a pool move or a takeover (run-attempts/attempt.ts, takeover.ts).
//
// The one rule, for every chat system and every harness: such an ending is what the person reads
// as the reply. Text streamed before it is interim text, never the answer. A surface that shows
// the stream live (Slack) closes that text marked as interim and posts the ending below it as the
// reply, with its footer and menu, as a stopped turn's partial text is marked and its notice
// follows. A surface that never shows the stream (Teams, Google Chat, voice, the run API) delivers
// `content` as it always does, which already is the ending alone. The saved final reply is
// `content` on every surface, so it agrees with what was posted.
import { runAdmissionRefusalKind } from "./run-admission-result.js";

const refusalKind = runAdmissionRefusalKind as (result: unknown) => string;

/** Does this result end the turn in the gateway's words rather than the engine's own final answer? */
export function endsInGatewayWords(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return (result as { answerless?: unknown }).answerless === true || Boolean(refusalKind(result));
}

/** The line that closes text streamed before such an ending, so it does not read as the answer. */
export const INTERIM_TEXT_MARK = "⏸️ _Interim text, not the answer: the turn ended as said below._";
