// What a person is told, privately, after pressing 👍 or 👎 under an answer.
//
// The two buttons are the thread owner's Done and Later actions (footer.js labels them so). A
// press that changed nothing must say that and why: the old reply to a 👎 that moved nothing
// asked what was wrong with the answer, which read as if the button were not Later at all.

/** Why a press changed nothing: the clicker did not start the thread, or the conversation cannot
 *  be changed from this press (no such conversation here, access since removed, a stale button). */
export type FeedbackRefusal = "not-owner" | "unavailable";
export type FeedbackVerdict = "up" | "down";
export type FeedbackOutcome = { changed: boolean; reason?: FeedbackRefusal; ownerId?: string };

/** One shape for what a feedback action answered: an outcome, or the older plain boolean. */
export function feedbackOutcome(result: unknown): FeedbackOutcome {
  if (result && typeof result === "object") {
    const { changed, reason, ownerId } = result as Partial<FeedbackOutcome>;
    if (changed === true) return { changed: true };
    return { changed: false, reason: reason === "not-owner" ? "not-owner" : "unavailable", ownerId: typeof ownerId === "string" ? ownerId : "" };
  }
  return result === true ? { changed: true } : { changed: false, reason: "unavailable", ownerId: "" };
}

const ACTION: Record<FeedbackVerdict, { mark: string; not: string; verb: string }> = {
  up: { mark: "✅", not: "Not marked done.", verb: "mark it done" },
  down: { mark: "🕒", not: "Not moved to Later.", verb: "move it to Later" },
};

/** The private line for one press; an empty string means nothing is said (a 👍 that marked the
 *  conversation done shows on the thread itself). */
export function feedbackReplyText(verdict: FeedbackVerdict, outcome: FeedbackOutcome): string {
  const action = ACTION[verdict];
  if (outcome.changed) {
    return verdict === "down" ? "🕒 Moved to Later. Resume it from My Activity when you’re ready. Running work continues." : "";
  }
  if (outcome.reason === "not-owner") {
    const owner = /^[UW][A-Z0-9_]+$/.test(outcome.ownerId || "") ? `<@${outcome.ownerId}>, who started this thread,` : "the person who started this thread";
    return `${action.mark} ${action.not} Only ${owner} can ${action.verb}.`;
  }
  return `${action.mark} ${action.not} This button works only in a conversation you started and can still use.`;
}
