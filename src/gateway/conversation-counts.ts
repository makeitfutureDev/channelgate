// How many of a person's conversations are in each state: ONE count, read by the Activity page's
// counters (src/web/activity.js `activityFeedWindow`) and by the conversation service's lists
// (./conversations.ts `list` / `listChannel`, which `my_conversations` `list` and a voice call's
// list read), so the page and the agent can never disagree.
//
// The agent used to receive a page of rows and a total, group the rows itself and state counts it
// computed, wrongly ("Idle (17)" naming 18 rows; "eight" where there were nine). It now receives
// these numbers, computed over EVERY match, not only the page.
//
// The rules are the Activity page's: a hidden row counts only as hidden; each other row counts
// under its own status, as `open` unless it is done, and as `active` unless it is in Later or a
// done row the person dismissed. A status outside the known ones counts in `open`/`active` only.

export const CONVERSATION_STATUS_ORDER = Object.freeze(["waiting", "working", "error", "idle", "later", "done"] as const);
export type ConversationStatus = (typeof CONVERSATION_STATUS_ORDER)[number];
export type ConversationCounts = Record<ConversationStatus | "active" | "open" | "hidden", number>;
export type CountedConversation = { status?: unknown; hidden?: unknown; dismissed?: unknown };

export function emptyConversationCounts(): ConversationCounts {
  return { active: 0, open: 0, working: 0, waiting: 0, error: 0, idle: 0, later: 0, done: 0, hidden: 0 };
}

/** Count one row into `counts` (the Activity page's feed counts while it groups its rows). */
export function countConversation(counts: ConversationCounts, row: CountedConversation): void {
  if (row.hidden) { counts.hidden++; return; }
  const status = String(row.status ?? "");
  if ((CONVERSATION_STATUS_ORDER as readonly string[]).includes(status)) counts[status as ConversationStatus]++;
  if (status !== "done") counts.open++;
  if (status !== "later" && !(status === "done" && row.dismissed)) counts.active++;
}

/** The counts of every row. */
export function conversationCounts(rows: Iterable<CountedConversation>): ConversationCounts {
  const counts = emptyConversationCounts();
  for (const row of rows) countConversation(counts, row);
  return counts;
}
