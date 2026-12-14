// What a session learns about the approval cards it asked for, on every chat system and harness.
//
// A durable card (a gated gateway tool's saved call, a background shell job, a standing-rule
// change, a fork batch, a hidden secret's server) is posted, the tool answers "awaiting
// approval" and the turn ENDS: nothing waits on the click. The click is then applied (or refused)
// by the daemon and drawn on the card, which the engine never reads. Without this note a resumed
// session still believes the card is open and answers "it is still pending" when the person asks
// again. The decided row carries `sessionNote: "due"` (approvals.ts applyApprovalDecision, and the
// restart recovery of approval-requests.js) unless the executor's own continuation told the
// session; the thread's next turn reads every due decision in one block ahead of its prompt
// (run-stages/grants.ts), and once that turn's first attempt starts, they are marked told
// (run-attempts/attempt.ts) — each decision reaches the session once. The rows are durable, so a
// decision made before a restart is still told after it. The in-memory cards (a tool permission
// prompt, `request_approval`) hold the tool call open and answer it directly: they need no note,
// except when that call ENDED before anyone decided (a steer, a stop, a dead process). The engine
// then sees only its own error ("Connection closed"), so the gateway closes the card
// (approvals.ts closeOrphanedApproval) and a `request_approval` card's closing is told here as a
// row with status `closed`: the card was posted, and it is closed.
import { listUntoldApprovalDecisions, markApprovalDecisionsTold } from "./approval-requests.js";

/** The block a turn leads with and the decisions it reports. */
export interface ApprovalDecisionNote {
  text: string;
  ids: string[];
}

interface DecidedRow {
  id: string;
  status: string;
  updatedAt?: number;
  toolName?: string;
  target?: string;
  reason?: string;
  comment?: string;
  result?: string;
  jobLabel?: string;
  error?: string;
  action?: { kind?: string; tool?: string; label?: string };
}

const MAX_NOTED = 10;
const list = listUntoldApprovalDecisions as (slug: string, threadKey: string, limit?: number) => DecidedRow[];

const clip = (value: unknown, max: number): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// "2026-12-14 10:32 UTC": the gateway's clock, never a person's time zone.
const when = (ms: number | undefined): string => (Number(ms) > 0 ? `${new Date(Number(ms)).toISOString().slice(0, 16).replace("T", " ")} UTC` : "an earlier time");

// Who decided, as the card itself names them ("Denied by <@U1>" → "<@U1>").
const decider = (row: DecidedRow): string => clip(String(row.reason || "").replace(/^(Denied|Approved|Changes requested) by /u, ""), 120) || "a person";

// What was asked, in the words the card showed: the gated tool's name, then the card's own
// preview (never a held secret argument: those are never saved on the row).
function requested(row: DecidedRow): string {
  const tool = row.action?.tool ? `\`${row.action.tool}\`` : clip(row.toolName, 120);
  const preview = clip(row.target, 240);
  return preview && preview !== tool ? `${tool} — ${preview}` : tool || "an approval";
}

function sentence(row: DecidedRow): string {
  const asked = `The approval you asked for (${requested(row)})`;
  const at = when(row.updatedAt);
  if (row.status === "closed") {
    return `${asked} was CLOSED without a decision at ${at}. The card WAS posted in this thread; your tool call that waited on it was ended because the turn was interrupted (a new message steered the turn, the turn was stopped, or its process ended), and the gateway then closed the card, which now says so. Nothing was approved: do not carry it out, and do not say the card may not have arrived. Call the tool again (a new card) only if the person still wants it.`;
  }
  if (row.status === "denied" && row.comment) {
    return `${asked} was NOT approved: ${decider(row)} requested changes at ${at}: "${clip(row.comment, 500)}". It was not carried out. Take the feedback into account; ask again (call the tool again, which posts a new card) only if the person still wants it.`;
  }
  if (row.status === "denied") {
    return `${asked} was DENIED by ${decider(row)} at ${at}; it was not carried out. Ask again (call the tool again, which posts a new card) only if the person asks for it again.`;
  }
  if (row.status === "failed") {
    return `${asked} was approved by ${decider(row)} at ${at}, but the gateway could not carry it out: ${clip(row.error, 400) || "no reason was given"}. Nothing was changed by it.`;
  }
  const outcome = clip(row.result, 400) || (row.jobLabel ? `it started as background job "${clip(row.jobLabel, 120)}", which reports in this thread when it finishes` : "");
  const ended = outcome ? `: ${/[.!?…]$/u.test(outcome) ? outcome : `${outcome}.`}` : ".";
  return `${asked} was APPROVED by ${decider(row)} at ${at}, and the gateway carried it out${ended} Do not call it again for the same change.`;
}

/** The decisions on this thread's cards its session has not been told yet, as one block, or none. */
export function approvalDecisionNote(slug: string, threadKey: string): ApprovalDecisionNote {
  let rows: DecidedRow[] = [];
  try {
    rows = list(slug, threadKey, MAX_NOTED + 1);
  } catch {
    rows = []; // a note is never a reason to fail a turn
  }
  if (!rows.length) return { text: "", ids: [] };
  const shown = rows.slice(0, MAX_NOTED);
  const more = rows.length > MAX_NOTED ? "\n- More decisions were made on earlier cards in this thread; they are reported on your next turn." : "";
  return {
    text: "[Approval decisions — the gateway reports what people decided on approval cards you asked for in this thread since you last heard, or that a card was closed without a decision. None of these cards is pending any more.]\n"
      + shown.map((row) => `- ${sentence(row)}`).join("\n") + more
      + "\n[End approval decisions.]\n\n",
    ids: shown.map((row) => row.id),
  };
}

/** The turn that carried the note has started: each decision is reported once. */
export function markApprovalDecisionNoteTold(note: ApprovalDecisionNote | null | undefined): void {
  if (!note?.ids?.length) return;
  try {
    (markApprovalDecisionsTold as (ids: string[]) => number)(note.ids);
  } catch {
    /* told again next turn: harmless */
  }
}
