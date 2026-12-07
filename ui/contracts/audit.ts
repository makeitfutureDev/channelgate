// What the admin Activity page reads (type-only): the usage ledger and its all-time totals
// (GET /api/audit?limit=, src/web/routes/observability.js) and the event log (GET
// /api/audit/events?limit=). Both are secret-free by construction on the server. Every field the
// page shows is checked again in ui/admin-pages/audit.ts, so an older or partial answer renders
// rather than breaks.

/** One run in the usage ledger, with the conversation's and the author's display names attached. */
export interface AuditRun {
  ts: string | number;
  channelId?: string;
  slug?: string;
  /** The conversation's name from the channel index, else its slug or id. */
  channelName?: string;
  authorId?: string;
  /** The author's display name, else their id. */
  authorName?: string;
  /** The engine (license) id that answered. */
  engine?: string;
  model?: string;
  taskKind?: string;
  tokensIn?: number;
  tokensOut?: number;
  costUSD?: number | null;
  costEstimated?: boolean;
  durationMs?: number;
}

export interface AuditSummary {
  totalRuns?: number;
  totalTokens?: number;
  totalCostUSD?: number | null;
}

/** GET /api/audit */
export interface AuditAnswer {
  usage: AuditRun[];
  summary: AuditSummary;
}

/** One row of the `events` table: its kind, where, who and its own fields. */
export interface AuditEvent {
  ts: string | number;
  event: string;
  slug?: string;
  channel?: string;
  actor?: string;
  author?: string;
  keys?: string[];
  changes?: Record<string, unknown>;
  [field: string]: unknown;
}

/** GET /api/audit/events */
export interface AuditEventsAnswer {
  events: AuditEvent[];
}
