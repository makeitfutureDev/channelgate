// The Automations board's and ROI page's API (src/web/activity.js, src/web/routes/schedules.js,
// src/gateway/automations-view.js). API v3 added the person's saved day ranges: they live on their
// user record, never in the browser, and reach a page as boot `prefs` (ui/contracts/boot.ts) and,
// on the admin dashboard, as GET /api/automation-board/preferences.

/** The day ranges the board offers (src/gateway/automations-view.js BOARD_WINDOWS). */
export const AUTOMATION_BOARD_DAYS = [1, 7, 30] as const;
/** The day ranges the ROI page offers (src/gateway/roi.js ROI_WINDOWS). */
export const AUTOMATION_ROI_DAYS = [7, 30, 90] as const;
export type AutomationBoardDays = typeof AUTOMATION_BOARD_DAYS[number];
export type AutomationRoiDays = typeof AUTOMATION_ROI_DAYS[number];

/** A person's saved ranges; 7 and 30 days until they choose. */
export interface AutomationPreferences { automationDays: AutomationBoardDays; roiDays: AutomationRoiDays }

/**
 * The body of POST /activity/<id>/api/automations/preferences (with X-CG-CSRF) and of the admin
 * PUT /api/automation-board/preferences: one or both ranges, nothing else. The answer is the
 * saved AutomationPreferences; a value outside its set, an unknown key or an empty body is a 400.
 */
export interface AutomationPreferencesUpdate { days?: AutomationBoardDays; roiDays?: AutomationRoiDays }

/**
 * The admin answer (409) when the signed-in administrator account has no linked chat user to
 * store the ranges on. The page then keeps the choice in memory for the tab's life.
 */
export interface AutomationPreferencesUnlinked { code: "preference_unlinked"; error: string }

/** The ranges a person has until they choose (the server's defaults). */
export const AUTOMATION_DEFAULT_PREFERENCES: AutomationPreferences = { automationDays: 7, roiDays: 30 };

/**
 * The synthetic conversation of API runs that started in no conversation (src/gateway/api-runs.js
 * API_CHANNEL_ID): it has no chat system, so nothing links to it.
 */
export const API_CONVERSATION_ID = "cg-api";

// ── The board (GET …/board?days=, src/gateway/automations-view.js automationBoard) ─────────────

/** One square of a run strip: the run's tone on top, its delivery's below. */
export interface AutomationStripCell { id?: string; at: string | null; run: string; delivery: string; status: string; deliveryStatus: string; ack: boolean }

/** What is wrong with an automation now (src/gateway/automation-health.js). */
export interface AutomationProblem { key: string; label: string; message: string; outcome?: string; code?: string; since?: string | null }

/** One step of the fix an automation's problem names; `action` is a button the page offers. */
export interface AutomationFixStep { title: string; body?: string; copy?: string; action?: string }

/** The ROI of one item in the window (src/gateway/roi.js roiOf). */
export interface AutomationRoi {
  minutes: number; rate: number; effectiveRate: number; usesDefaultRate: boolean; configured: boolean; counted: number;
  hoursSaved: number; valueUsd: number; costUsd: number | null; netUsd: number | null; multiple: number | null;
}

/** ROI totals over several items (src/gateway/roi.js roiTotals). */
export interface AutomationRoiTotals {
  items: number; configured: number; counted: number; hoursSaved: number; valueUsd: number; costUsd: number;
  unconfiguredCostUsd: number; costKnown: boolean; netUsd: number; multiple: number | null;
}

export interface AutomationStats { runs: number; finished?: number; judged?: number; succeeded?: number; failed?: number; notDelivered: number; costUsd: number; successRate: number | null }

/** The newest run of an automation. `url` is its chat system's own stored thread link, when one is kept. */
export interface AutomationLastRun {
  id: string; status: string; deliveryStatus?: string | null; startedAt: string; thread?: string | null; url?: string;
  summary?: string | null; error?: string | null; costUsd?: number | null;
}

/** Someone the settings can name (the owner, who to ping), from the board's `people`. */
export interface AutomationPerson { id: string; name: string; isAdmin: boolean }

/**
 * Where a failed run's notice goes (src/gateway/automation-notify.ts FAILURE_DESTINATIONS). The
 * webhook URL itself never leaves the gateway: an item carries only its host
 * (`failureWebhookHost`), and a new URL replaces the saved one.
 */
export type AutomationFailureDestination = "run-thread" | "channel" | "thread" | "dm" | "webhook" | "none";

/** One automation on the board: a schedule (Task, Reminder, Thread loop) or an API source (API). */
export interface AutomationItem {
  id: string; channelId: string; conversation: string; personal?: boolean; platform?: string;
  kind: string; trigger: string; title: string; instructions: string; successCriteria: string; recurrence: string;
  timing: { cron: string; once: boolean; runAt: string | null; intervalDays: number; loop: boolean };
  nextRun: string | null; enabled: boolean;
  delivery: string; deliveryWords: string; posting: string; resultPolicy: string; executionVisibility: string;
  notify: string; notifyUserId: string; failureNotify: boolean; hasMatchPrefix: boolean; deliveryThread: string; sudo: boolean;
  failureDelivery: AutomationFailureDestination; failureThread: string; failureWebhookHost: string; failurePing: string; failurePingUserId: string;
  createdBy: string; createdByName: string; mine: boolean;
  canEdit: boolean; canDelete: boolean; canRunNow: boolean; canAcknowledge: boolean; canEditRoi: boolean;
  /**
   * The agent was removed from this automation's conversation: shown to its creator only, read
   * only (every can* is false and the endpoints refuse), without its runs' text or threads. Its
   * runs open again once the agent is back.
   */
  agentAbsent?: boolean;
  engine: { engine: string; model: string } | null;
  health: "broken" | "degraded" | "healthy" | "paused"; group: string; attention: boolean; running?: boolean; streak: number;
  problem: AutomationProblem | null; openErrors?: number;
  acknowledgement?: { runId: string; at: string; byName?: string; label: string } | null;
  lastRun: AutomationLastRun | null; strip: AutomationStripCell[]; stats: AutomationStats;
  roi: AutomationRoi; month?: { runs: number; costUsd: number }; fix: AutomationFixStep[];
  limits?: { cap: number; inFlight: number; inFlightAll: number; rejected: number; deduplicated: number };
}

export interface AutomationBoard {
  /** The people the settings can name, per chat system on this board. */
  people?: Record<string, AutomationPerson[]>;
  viewer: { isAdmin: boolean; adminConsole: boolean; userId: string };
  windowDays: number; generatedAt: string; botName?: string; teamId?: string;
  kpis: AutomationStats;
  totals?: { days: number; runs: number; costUsd: number; costSince: string; costLimited: boolean };
  roi: AutomationRoiTotals & { defaultRate: number; since: string; limited: boolean };
  counts: Record<"broken" | "degraded" | "healthy" | "paused", number>;
  attention: number;
  conversations: { channelId: string; name: string; personal?: boolean; count: number; attention: number }[];
  automations: AutomationItem[];
}

/** One run of an automation (GET …/<channel>/<id>/runs → { runs }). */
export interface AutomationRun {
  id: string; status: string | null; startedAt: string | null; durationMs?: number | null; costUsd?: number | null;
  deliveryStatus?: string | null; trigger?: string | null; summary?: string | null; error?: string | null; errorKind?: string | null;
  deliveryError?: string | null; deliveryAttempts?: number | null; engine?: string | null; model?: string | null;
  tokensIn?: number | null; tokensOut?: number | null; toolUseCount?: number | null;
  rejectedCount?: number | null; duplicates?: number | null; request?: string | null;
  connections?: { name: string; status: string }[] | null; events?: { at: string; kind: string; name?: string; status?: string }[] | null; eventsDropped?: number | null;
  acknowledgedAt?: string | null; acknowledgedByName?: string | null; thread?: string | null; url?: string; problem?: unknown;
}

/**
 * The writes, each POST …/<channel>/<id>/<action>: `update` (the settings form's fields, or
 * { enabled }), `run` ({}), `acknowledge` ({ runId?, undo? } → { acknowledged }), `delete` ({}) and
 * `roi` ({ minutesSaved, hourlyRate }); organization-wide ROI inputs are POST …/roi/skill
 * ({ slug, minutesSaved, hourlyRate }) and POST …/roi/default ({ hourlyRate }), which answer 403
 * to anyone but an organization administrator.
 */
export interface AutomationRoiInput { minutesSaved: number; hourlyRate: number }

// ── The ROI page (GET …/roi?days=, src/gateway/roi-view.js roiOverview) ─────────────────────────

/** One row of an ROI section: an automation, an API source or a skill (`id` is its slug). */
export interface RoiItem {
  id: string; channelId?: string; title: string; conversation?: string; kind?: string; enabled?: boolean;
  people?: number; channels?: number; canEditRoi: boolean; roi: AutomationRoi;
}

export interface RoiSection { items: RoiItem[]; totals: AutomationRoiTotals }

export interface RoiOverview {
  viewer: { isAdmin: boolean; adminConsole: boolean; userId: string };
  windowDays: number; since: string; limited: boolean; defaultRate: number;
  // Value from all three sections; cost is everything the gateway spent on AI in the scope and window.
  totals: Pick<AutomationRoiTotals, "items" | "configured" | "hoursSaved" | "valueUsd" | "costUsd" | "netUsd" | "multiple">
    & { cost?: { scope: string; runs?: number; attributedUsd: number; otherUsd?: number; unpricedRuns: number } };
  automations: RoiSection; api: RoiSection; skills: RoiSection;
}
