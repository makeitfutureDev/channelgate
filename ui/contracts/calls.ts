// Activity → Calls (type-only): the person's own completed voice calls. The routes are in
// src/web/activity.js over src/gateway/voice/history.js:
//
//   GET /activity/<id>/api/calls[?before=<cursor>]      CallList (newest first, 30 at a time)
//   GET /activity/<id>/api/calls/<callId>               CallDetail
//   GET /activity/<id>/calls/<callId>/thread/<index>    a 303 to the visited thread, decided again
//
// A thread's `accessible` is the server's projection of today's access, not the call's receipt: a
// thread the person can no longer open is shown, never linked. Every field a page reads is checked
// again in ui/activity/pages/calls.ts, so an older or partial answer renders rather than breaks.

/** One completed call in the list. */
export interface CallListEntry {
  id: string;
  startedMs: number;
  durationMs: number;
  /** Estimated voice cost in USD; null when the call ended outside the plan's history window. */
  costUSD: number | null;
  threadCount: number;
}

export interface CallList {
  calls: CallListEntry[];
  /** The cursor of the next older page, or null at the end. */
  nextCursor: string | null;
}

/** A thread the call visited. */
export interface CallThread {
  channelName: string;
  title: string;
  threadTs: string;
  durationMs: number;
  /** The person may open it now (true only); anything else is shown without a link. */
  accessible?: boolean;
}

export interface CallDetail {
  summary: string;
  /** Why the call ended ("" when unknown). */
  reason: string;
  threads: CallThread[];
}
