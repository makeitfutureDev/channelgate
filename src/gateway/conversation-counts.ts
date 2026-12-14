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

/** How many conversations the counts hold: every row is hidden, open or done, exactly once. */
export function countedTotal(counts: Partial<ConversationCounts> | null | undefined): number {
  if (!counts) return 0;
  const n = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0);
  return n(counts.hidden) + n(counts.open) + n(counts.done);
}

/** Add `from` into `into` (both counts of the same rules). */
export function addConversationCounts(into: ConversationCounts, from: Partial<ConversationCounts> | null | undefined): ConversationCounts {
  if (!from) return into;
  for (const key of Object.keys(into) as (keyof ConversationCounts)[]) {
    const value = Number(from[key]);
    if (Number.isSafeInteger(value) && value > 0) into[key] += value;
  }
  return into;
}

// ── A bounded read of a person's thread index ──────────────────────────────────────────────────
// A list of a person's own conversations reads the thread index newest first and LISTS at most a
// bound of them (the access check and the row it builds cost something per thread). It never stops
// COUNTING: a thread past the bound that the read's filter and search match, in a conversation the
// person may open, is counted in `beyond` — so the read's total is the real number, and a reader
// can say "the newest 1,000 of 1,028". Both thread indexes' reads (the default chat system's, and
// the gateway's own for the others) and every list built on them share this shape.

/** The default bound of one read: how many threads it lists. */
export const THREAD_INDEX_BOUND = 1000;
/** The most a read may be asked to list (the Activity page's "Load more" raises its bound). */
export const MAX_THREAD_INDEX_BOUND = 50_000;

/** The bound a read was asked for, kept within [THREAD_INDEX_BOUND, MAX_THREAD_INDEX_BOUND]. */
export function threadIndexBound(value: unknown): number {
  const asked = Number(value);
  return Number.isSafeInteger(asked) && asked > THREAD_INDEX_BOUND ? Math.min(asked, MAX_THREAD_INDEX_BOUND) : THREAD_INDEX_BOUND;
}

/** The matching threads past a read's bound in ONE conversation: counted, never listed. Kept per
 *  conversation so a list narrowed to a channel after the read counts only that channel's. */
export interface BeyondConversation { channel_id: string; channelName: string; isDM: boolean; counts: ConversationCounts; total: number }

/** What a bounded read hands back about the threads it did not list. */
export interface IndexCutResult { truncated: boolean; beyondTotal: number; beyond: BeyondConversation[] }

/** A bounded read's running cut, by conversation. */
export type IndexCut = Map<string, BeyondConversation>;

export function emptyIndexCut(): IndexCut { return new Map(); }

/** Count one matching thread the read did not list, under its conversation. */
export function countBeyond(cut: IndexCut, where: { channel_id: string; channelName?: unknown; isDM?: unknown }, row: CountedConversation): void {
  let place = cut.get(where.channel_id);
  if (!place) cut.set(where.channel_id, place = { channel_id: where.channel_id, channelName: String(where.channelName ?? ""), isDM: Boolean(where.isDM), counts: emptyConversationCounts(), total: 0 });
  countConversation(place.counts, row);
  place.total += 1;
}

/** The cut as a read returns it. */
export function indexCutResult(cut: IndexCut): IndexCutResult {
  const beyond = [...cut.values()];
  const beyondTotal = beyond.reduce((sum, place) => sum + place.total, 0);
  return { truncated: beyondTotal > 0, beyondTotal, beyond };
}

// ── A bounded read of ONE conversation's threads ("search everything in this channel") ─────────
// The channel-wide read is the same rule over a different index: every agent thread of one
// conversation the account may open (the caller's conversation-level check, made once before this
// runs), not only the account's own. It LISTS at most the bound and COUNTS every match past it; the
// filter, the search and an exact thread are applied to every thread before the bound, and a
// thread the account may not see (a `/sudo` thread for a non-admin: `hidden`) is neither listed
// nor counted. Both chat-system surfaces' `channelThreads` call this, so they cannot disagree.

/** One thread of a conversation's index, as the channel-wide read receives it. */
export interface ChannelIndexThread { thread_ts: string; title?: unknown; status?: unknown; last_message_ms?: unknown; updated_ms?: unknown }
/** One listed thread, the same row shape as a person's own list. */
export interface ChannelListedThread { channel_id: string; thread_ts: string; title: string; channelName: string; status: string; last_message_ms: number; isDM: boolean }

/** List at most `bound` (or `pageSize` when smaller) of a conversation's threads that match, and
 *  count the rest. `threads` is the conversation's whole index, newest first. */
export function boundedChannelThreads<T extends ChannelIndexThread>(threads: Iterable<T>, where: { channel_id: string; channelName: string; isDM: boolean },
  requested: { filter?: unknown; search?: unknown; pageSize?: unknown; bound?: unknown; threadKey?: unknown },
  { belongs = () => true, hidden = () => false }: { belongs?: (thread: T) => boolean; hidden?: (thread: T) => boolean } = {}): { rows: ChannelListedThread[]; total: number } & IndexCutResult {
  const filter = String(requested.filter || "all"), needle = String(requested.search ?? "").trim().toLowerCase();
  const only = typeof requested.threadKey === "string" ? requested.threadKey : "";
  const bound = threadIndexBound(requested.bound);
  const size = Math.min(Math.max(Number(requested.pageSize) || bound, 1), bound);
  const rows: ChannelListedThread[] = [];
  const cut = emptyIndexCut();
  for (const thread of threads) {
    if (only && thread.thread_ts !== only) continue;
    if (!belongs(thread)) continue;
    const status = String(thread.status ?? "");
    if (!(filter === "all-statuses" || (filter === "all" ? status !== "done" : status === filter))) continue;
    if (needle && !`${String(thread.title ?? "")} ${where.channelName}`.toLowerCase().includes(needle)) continue;
    if (hidden(thread)) continue;
    if (rows.length >= size) { countBeyond(cut, where, { status }); continue; }
    rows.push({ channel_id: where.channel_id, thread_ts: thread.thread_ts, title: String(thread.title ?? ""), channelName: where.channelName, status,
      last_message_ms: Number(thread.last_message_ms || thread.updated_ms) || 0, isDM: where.isDM });
  }
  const left = indexCutResult(cut);
  return { rows, total: rows.length + left.beyondTotal, ...left };
}

/** The counts of every conversation's threads past the bound, summed. */
export function beyondCounts(beyond: readonly { counts?: Partial<ConversationCounts> }[] | null | undefined): ConversationCounts {
  const counts = emptyConversationCounts();
  for (const place of beyond || []) addConversationCounts(counts, place.counts);
  return counts;
}

/** The words for a cut list, the same everywhere a list is said: "showing the newest 1,000 of 1,028". */
export function cutSentence(shown: number, total: number, how = "search to find older ones"): string {
  const fmt = (n: number) => n.toLocaleString("en-US");
  return `showing the newest ${fmt(shown)} of ${fmt(total)}${how ? `; ${how}` : ""}`;
}
