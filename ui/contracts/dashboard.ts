// What the admin Overview reads (type-only): the usage rollups (GET /api/dashboard?range=&harness=
// &source=, src/web/routes/observability.js), the turns running now (GET /api/active-runs and the
// `active-runs` event of GET /api/active-runs/stream) and the approvals waiting on a human (GET
// /api/approvals, src/web/routes/approvals.js). All three are secret-free by construction on the
// server: names, counts and costs, never a prompt or a credential. Every field the page shows is
// checked again in ui/admin-pages/dashboard/model.ts, so an older or partial answer renders rather
// than breaks.

/** One model's share of a bucket, a person, a conversation or a source. */
export interface ModelUsage {
  cost?: number;
  runs?: number;
  tokens?: number;
}

/** A row the charts can split by model: its per-model usage, keyed by model id. */
export interface ModelSplit {
  models?: Record<string, ModelUsage>;
}

/** One time bucket ("2026-12-06", "2026-12-06T14" or "2026-12"). */
export interface DashboardPoint extends ModelSplit {
  key: string;
  cost?: number;
  runs?: number;
  tokens?: number;
}

/** One model, largest spend first. */
export interface DashboardModel {
  model: string;
  label: string;
  cost?: number;
  runs?: number;
  tokens?: number;
  externalRuns?: number;
  assumedRuns?: number;
}

export interface DashboardUser extends ModelSplit {
  userId?: string;
  name: string;
  runs: number;
  tokens?: number;
  cost?: number;
}

export interface DashboardChannel extends ModelSplit {
  channelId?: string;
  slug?: string;
  name: string;
  runs: number;
  cost?: number;
  tokens?: number;
}

export interface DashboardOrigin extends ModelSplit {
  origin: string;
  cost?: number;
  runs?: number;
  tokens?: number;
}

export interface DashboardSkill {
  name: string;
  slug?: string;
  uses: number;
}

/** When outside-the-gateway usage was last read, and how much of it was the gateway's own. */
export interface ExternalScan {
  since?: string;
  trackingStartedAt?: string;
  attributed?: Record<string, number>;
  pending?: boolean;
  errors?: number;
}

export interface DashboardTotals {
  cost?: number;
  /** The cost per harness id; claudeCost/codexCost repeat two of its figures until 0.7.4 removes them. */
  harnessCost?: Record<string, number>;
  /** The tokens per harness id. */
  harnessTokens?: Record<string, number>;
  /** How many runs of each harness carry a cost (0: its cost is not reported). */
  harnessPricedRuns?: Record<string, number>;
  /** Where each harness's cost comes from: the CLI's own figure, a rate-table estimate, or nowhere. */
  harnessCostBasis?: Record<string, "reported" | "estimated" | "none">;
  /** @deprecated read harnessCost.claude; removed in 0.7.4. */
  claudeCost?: number;
  /** @deprecated read harnessCost.codex; removed in 0.7.4. */
  codexCost?: number;
  externalCost?: number;
  externalSessions?: number;
  runs?: number;
  users?: number;
  channels?: number;
  tokens?: number;
  tokensIn?: number;
  tokensOut?: number;
  unpricedRuns?: number;
  assumedRuns?: number;
}

/** GET /api/dashboard */
export interface DashboardAnswer {
  start: string;
  end: string;
  unit: string;
  totals: DashboardTotals;
  series: DashboardPoint[];
  models: DashboardModel[];
  byUser: DashboardUser[];
  byChannel: DashboardChannel[];
  topSkills: DashboardSkill[];
  origins: DashboardOrigin[];
  externalScan: ExternalScan | null;
  /** Days of cost history the gateway's tier keeps, or null when unlimited. */
  historyDays: number | null;
}

/** One turn running now: who, where, on what and since when (never its prompt). */
export interface ActiveRun {
  channelName?: string;
  slug?: string;
  authorName?: string;
  authorId?: string;
  engine?: string;
  engineName?: string;
  model?: string;
  modelName?: string;
  startedAt?: number;
}

/** GET /api/active-runs, and each `active-runs` stream event. */
export interface ActiveRunsAnswer {
  runs: ActiveRun[];
}

/** An approval card waiting for a decision. */
export interface PendingApproval {
  id: string;
  kind?: string;
  tool?: string;
  label?: string;
  summary?: string;
  summaryTruncated?: boolean;
  channelId?: string;
  channelName?: string;
  requesterId?: string;
  requesterName?: string;
  createdAt?: string;
  /** The scopes this approval may be granted for (once, thread, forever). */
  scopes?: string[];
}

/** A busy thread whose new message waits on Steer / Queue / Cancel. */
export interface PendingThreadChoice {
  id: string;
  channelId?: string;
  channelName?: string;
  requesterId?: string;
  requesterName?: string;
  createdAt?: string;
}

/** GET /api/approvals */
export interface ApprovalsAnswer {
  approvals: PendingApproval[];
  threadChoices: PendingThreadChoice[];
}
